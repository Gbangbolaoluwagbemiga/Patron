// index.ts — Patron's daemon entrypoint. Raw node:http (not a framework) so the
// x402 seller middleware — which expects Express-style (req, res, next) — mounts
// with zero adapter code, matching the proven pattern from the reference x402
// seller implementation this was built against. Serves:
//
//   POST /api/hire            x402-gated — AI agents commission Patron here
//   POST /api/instruct        unguarded — the human front door (same pipeline)
//   GET  /api/tasks           REST for the command-center UI
//   GET  /api/decisions       decision log
//   GET  /api/payments        payment feed
//   GET  /events              SSE stream of live AgentEvents

import http from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createPublicClient, decodeEventLog, http as viemHttp, formatEther, formatUnits, parseAbiItem, verifyMessage } from "viem";
import { config, arcTestnet, rpcUrl, explorerAddress, chainId as arcChainId } from "./config.js";
import { AgentClient, type AgentEvent } from "./agent/AgentClient.js";
import { createPatronGateway } from "./circle/gateway.js";
import { createPatronPaywall, ORDER_FEE_USDC } from "./circle/x402-seller.js";
import * as secureflow from "./web3/secureflow.js";
import * as yieldController from "./web3/yield.js";
import { graphQuery, isGraphConfigured } from "./graph/client.js";
import { GET_JOB_APPLICATIONS, GET_JOB_BY_ID, type GQLEscrow } from "./graph/queries.js";
import * as concordium from "./concordium/index.js";
import { handleMcp, mcpDescription } from "./mcp/server.js";
import * as disputes from "./disputes/service.js";
import * as ccdx402 from "./concordium/x402.js";
import * as store from "./store.js";
import * as workers from "./workers/service.js";
import * as telegram from "./workers/telegram.js";
import { setLlmPausedUntil } from "./llm-status.js";
import { setBroadcastSink, notifyAddress, notifyForEscrow } from "./notify.js";
import { extractStatedBudget } from "./agent/BriefGenerator.js";

const PORT = config.port;

/**
 * Held back from every withdrawal so Patron can still sign.
 *
 * A treasury drained to exactly zero cannot pay the gas to do anything at all —
 * including paying the next freelancer whose work was already approved.
 */
const TREASURY_GAS_FLOOR = Number(process.env.TREASURY_GAS_FLOOR_USDC ?? 0.5);

/**
 * The exact sentence a depositor signs to authorise a withdrawal.
 *
 * It names the address AND the amount, so a signature captured for one
 * withdrawal cannot be replayed to authorise a bigger one.
 */
function withdrawalMessage(address: string, amountUsdc: string): string {
  return `Patron treasury withdrawal\nAddress: ${address.toLowerCase()}\nAmount: ${amountUsdc} USDC`;
}

/** The sentence a client signs to cancel their own unfilled commission. */
function cancelMessage(address: string, escrowId: string): string {
  return `Patron cancel commission\nAddress: ${address.toLowerCase()}\nEscrow: ${escrowId}`;
}

/** The sentence a depositor signs to spend their own deposit on a commission. */
function commissionMessage(address: string, amountUsdc: string): string {
  return `Patron commission\nAddress: ${address.toLowerCase()}\nBudget: ${amountUsdc} USDC`;
}

// ── SSE broadcast ──────────────────────────────────────────────────────────
const sseClients = new Set<http.ServerResponse>();
function broadcast(event: AgentEvent) {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) res.write(payload);
}

/* Hand the notifier a way to push. Anything that happens to a person — in a
   route, in a Telegram handler, or deep in the delivery path — now lights the
   bell immediately instead of on the next poll. */
setBroadcastSink((ev) => broadcast(ev as unknown as AgentEvent));

// Patron's Gateway-backed treasury (MPC). Lazily created so the daemon still boots
// (and /api/tasks etc. still work) if Circle env vars aren't set yet — only x402
// routes need it.
let gatewayInstance: ReturnType<typeof createPatronGateway> | null = null;
function getGateway() {
  if (!gatewayInstance) gatewayInstance = createPatronGateway();
  return gatewayInstance;
}

const agent = new AgentClient((event) => {
  broadcast(event);

  // Reach the human this actually happened to. The web page can show all of
  // this, but only if someone is looking at it — a freelancer waiting to hear
  // whether they got the job is not sitting on a dashboard. Every call is a
  // no-op when no bot token is configured.
  if (event.decision?.target) {
    const who = event.decision.target;
    if (event.type === "applicant_accepted") {
      void telegram.notifyWorkerByAddress(
        who,
        [
          "🎉 <b>You got the job.</b>",
          "",
          "The money is already locked in escrow and can't be taken back — not even by the AI that hired you.",
          "",
          `Send your work with <code>/submit ${event.escrowId}</code> when it's ready. Include a link to the file.`,
        ].join("\n"),
      );
      // And tell everyone else. They applied, waited, and were never told
      // anything — the job simply went quiet on them forever. An answer you
      // don't want is still better than silence, and someone who knows they
      // weren't picked can go and apply for the next one.
      if (event.escrowId) void notifyUnsuccessfulApplicants(event.escrowId, who);
    }
  }
  // Nobody cleared the bar. Everyone who applied is owed the same answer they'd
  // get if someone HAD been hired — this branch was silent, so an applicant who
  // scored 55 was simply never spoken to again. Silence is the one outcome that
  // teaches them nothing and reads as the job having vanished.
  if (event.type === "no_suitable_applicant" && event.escrowId) {
    void notifyUnsuccessfulApplicants(event.escrowId, null);
  }
  // ── The client's side of every one of these ────────────────────────────
  // Each of these already messaged the freelancer. The person who PAID had to
  // keep a tab open to learn the same facts about their own money.
  if (event.escrowId) {
    const id = event.escrowId;
    const jobLink = `https://patron-guild.vercel.app/jobs/${id}`;

    if (event.type === "applicant_accepted" && event.decision?.target) {
      const who = event.decision.target;
      void telegram.notifyClientForEscrow(
        id,
        [
          "✅ <b>Someone's been hired for your commission.</b>",
          "",
          `<code>${who.slice(0, 10)}…${who.slice(-6)}</code> scored highest against your brief.`,
          event.decision.reasoning ? `\n<i>${telegram.esc(event.decision.reasoning.slice(0, 400))}</i>\n` : "",
          `Every applicant's score and the reasoning: ${jobLink}`,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    if (event.type === "no_suitable_applicant") {
      void telegram.notifyClientForEscrow(
        id,
        [
          "⏳ <b>Nobody cleared the bar on your commission yet.</b>",
          "",
          telegram.esc(event.decision?.reasoning ?? ""),
          "",
          "Your money is still locked in escrow — nobody is paid for work that wasn't good enough, and it comes back to you in full if the deadline passes with no one suitable.",
          jobLink,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    if (event.type === "work_submitted") {
      void telegram.notifyClientForEscrow(
        id,
        ["📦 <b>Your work has been delivered.</b>", "", "It's being checked against every acceptance criterion now.", jobLink].join("\n"),
      );
    }

    /**
     * BOTH names, because the decision and the event disagree.
     *
     * AgentClient stores the decision as `work_rejected` and broadcasts the
     * event as `revision_requested`. This listener only ever checked the
     * decision's name, so the one event it never matched was a rejection —
     * and a rejection is the single moment a freelancer most needs to hear
     * from us. Approvals emit `work_approved` and escalations emit
     * `escalated_to_human`, which both match, which is exactly why those two
     * notified and this one silently did not.
     *
     * Three testers went through three rejection rounds each and learned
     * nothing until the job was escalated. The client learned nothing either.
     */
    if (event.type === "work_rejected" || event.type === "revision_requested") {
      void telegram.notifyClientForEscrow(
        id,
        [
          "📝 <b>The delivery didn't pass — a revision was requested.</b>",
          "",
          // 400 characters cut the criteria breakdown off mid-list, which is
          // the part that says WHAT failed. The client is paying for this; they
          // get to see which of their own acceptance criteria went unmet.
          telegram.esc(event.decision?.reasoning?.slice(0, 1600) ?? ""),
          "",
          "Your money stays locked either way. The freelancer gets written feedback and another go.",
          jobLink,
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }

    if (event.type === "work_approved") {
      void telegram.notifyClientForEscrow(
        id,
        [
          "🎉 <b>Your work was accepted.</b>",
          "",
          "It met every criterion in your brief. Collect the file here:",
          jobLink,
        ].join("\n"),
      );
    }

    if (event.type === "payment_released" && event.amountUsdc) {
      void telegram.notifyClientForEscrow(
        id,
        `💸 <b>$${event.amountUsdc} released</b> from your escrow to the freelancer. The job is settled.\n\n${jobLink}`,
      );
    }

    if (event.type === "escalated_to_human") {
      void telegram.notifyClientForEscrow(
        id,
        `⚖️ <b>Your commission has gone to a human arbiter.</b>\n\nThe guild master couldn't settle it after the revision rounds, so a person decides now. Your money is untouched.\n\n${jobLink}`,
      );
    }
  }

  if (event.type === "work_approved" && event.escrowId) {
    notifyForEscrow(event.escrowId, {
      kind: "reviewed",
      title: "Your work was accepted",
      body: "Payment is on its way to your wallet.",
      href: "/work",
    });
  }
  if ((event.type === "work_rejected" || event.type === "revision_requested") && event.escrowId) {
    notifyForEscrow(event.escrowId, {
      kind: "reviewed",
      title: "Revision requested",
      body: `${event.decision?.reasoning ?? "See the ledger for details."}\n\nSend an updated version when you're ready — the money stays locked in escrow either way. If you think the work already meets the brief, you can dispute it.`,
      href: "/work",
    });
  }
  if (event.type === "payment_released" && event.escrowId) {
    notifyForEscrow(event.escrowId, {
      kind: "paid",
      title: `Paid${event.amountUsdc ? ` — $${event.amountUsdc} USDC` : ""}`,
      body: "It's in your wallet now.",
      href: "/work",
    });
  }
  /**
   * Tell freelancers a job exists.
   *
   * This used to look the job up in the database by escrow id — and always
   * found nothing, because the task row is only given its escrow id AFTER
   * processInstruction returns, and this fires from inside it. Every "new
   * quest" broadcast since the bot shipped was silently skipped.
   *
   * The event now carries the title, so there is nothing to look up and no
   * ordering to get wrong.
   */
  if (event.type === "job_posted" && event.escrowId && event.amountUsdc && event.title) {
    void telegram.broadcastNewQuest(event.title, Number(event.amountUsdc), event.escrowId);
  }
  if (event.decision) {
    store.recordDecision({
      id: event.decision.id,
      taskId: event.decision.taskId,
      type: event.decision.type,
      reasoning: event.decision.reasoning,
      target: event.decision.target,
      score: event.decision.score,
      timestamp: event.decision.timestamp,
    });
  }
  // Only actual movements of money belong in the payment feed. This used to end
  // in a catch-all `: "escrow_lock"`, which meant every on-chain write carrying
  // a txHash — accepting an applicant, requesting a revision, escalating a
  // dispute — was filed as a payment. Escrow #28 alone showed five phantom
  // "Locked in Escrow" rows with no amount against a $1 job. Those are real
  // transactions, but they are not payments, and padding the ledger with them
  // is exactly the kind of thing that makes a real feed look fabricated.
  const PAYMENT_DIRECTIONS = {
    job_posted: "escrow_lock",
    payment_released: "escrow_release",
    portfolio_verified: "out",
  } as const;
  const direction = PAYMENT_DIRECTIONS[event.type as keyof typeof PAYMENT_DIRECTIONS];
  if (event.txHash && event.escrowId && direction) {
    store.recordPayment({
      id: randomUUID(),
      direction,
      escrowId: event.escrowId,
      amountUsdc: event.amountUsdc ?? "",
      counterparty: event.counterparty,
      txHash: event.txHash,
      reason: event.type,
    });
  }
}, getGateway);


/**
 * Tell the applicants who weren't chosen.
 *
 * Only the winner was ever notified, so everyone else was left waiting on a
 * decision that had already been made. Their scores and the reasoning were
 * public on the ledger the whole time; nobody thought to point them at it.
 *
 * Deliberately includes WHY and where to read it. A rejection that explains
 * itself and links to the actual reasoning is a reason to apply again; a silent
 * one is a reason to leave.
 */
async function notifyUnsuccessfulApplicants(escrowId: string, winner: string | null): Promise<void> {
  try {
    // The stored roster, not the subgraph's view of it. Telling an applicant
    // they were unsuccessful is not worth a hosted-index dependency, and a
    // subgraph pointed at the wrong deployment would simply notify nobody.
    const applicants = (await secureflow.getEscrowApplications(BigInt(escrowId))).map((freelancer) => ({ freelancer }));
    const scores = store
      .listDecisions(300)
      .filter((d: { task_id?: string; type?: string }) => d.task_id === escrowId && d.type === "application_scored");

    for (const a of applicants) {
      if (winner && a.freelancer.toLowerCase() === winner.toLowerCase()) continue;
      const mine = scores.find((s: { target?: string }) => s.target?.toLowerCase() === a.freelancer.toLowerCase()) as
        | { score?: number; reasoning?: string }
        | undefined;
      await telegram.notifyWorkerByAddress(
        a.freelancer,
        [
          winner ? "This one went to someone else." : "Nobody cleared the bar on this one — including you.",
          "",
          mine?.score != null ? `You scored <b>${mine.score}/100</b> — the bar to be hired is 70.` : "",
          mine?.reasoning ? `\n<i>${telegram.esc(mine.reasoning)}</i>\n` : "",
          // Where the score actually went is the most useful thing we can hand
          // back: it turns a rejection into instructions.
          winner
            ? ""
            : "The commission is still open and the money is still locked — new applicants are scored as they arrive.",
          "Every score and the reasoning behind it is public, so you can see exactly how the decision was made:",
          `https://patron-guild.vercel.app/jobs/${escrowId}`,
          "",
          "/jobs to see what else is open — being turned down here counts against nothing.",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
  } catch (err) {
    console.warn("[notify] could not reach unsuccessful applicants:", err instanceof Error ? err.message : err);
  }
}

/**
 * What a caller is allowed to see when something upstream breaks. The full
 * error still goes to the server log — but `/api/instruct` is a public endpoint,
 * and echoing the raw failure put a verbatim Groq 401 payload (provider name,
 * error taxonomy, response shape) straight into an HTTP response body. Known
 * failure modes get a sentence a human can act on; anything else is generic.
 */
function clientError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  console.error("[api]", raw);

  // Already written for the person who caused it — sanitising it would replace
  // the most useful sentence we have with a generic one.
  if (err instanceof workers.UserFacingError) return raw;

  /*
   * Ours already, and phrased for the person who hit it. The withdraw path
   * composes a sentence naming the exact amount they can send and why, and
   * this function was throwing it away in favour of a generic one — so a
   * contractor was told "could not open this commission" about a withdrawal.
   */
  if (/the most you can withdraw|gas comes out of this same balance/i.test(raw)) return raw;

  /*
   * WHOSE wallet is empty matters.
   *
   * Circle reports a worker's wallet running out of gas as "insufficient
   * native token balance in the wallet", and this rule matched it to the
   * treasury — telling a freelancer that PATRON was broke when their own
   * wallet needed a few cents for fees. They would then go and fund the wrong
   * wallet, which is worse than no message at all. On Arc the gas and the
   * money are the same token, so this is a routine state, not an edge case.
   */
  if (/insufficient native token|pending transactions/i.test(raw)) {
    return (
      "That wallet does not have enough USDC left to pay the network fee. On Arc the fee comes out of the same " +
      "balance as the money, so a wallet spent down to nothing cannot send anything either."
    );
  }

  if (/insufficient|exceeds balance/i.test(raw)) {
    return "Patron's treasury doesn't hold enough USDC to fund this commission. Fund the treasury or lower the budget.";
  }
  if (/exceeds the maximum single-commission cap/i.test(raw)) return raw; // ours, already phrased for a human
  if (/budget must be positive/i.test(raw)) return raw;
  if (/401|invalid api key|unauthorized/i.test(raw)) {
    return "The guild master's language model rejected the request (credentials). This is a server-side configuration problem, not a problem with your instruction.";
  }
  if (/429|rate.?limit/i.test(raw)) return "The guild master's language model is rate-limited right now. Try again shortly.";
  if (/timeout|timed out|aborted/i.test(raw)) return "That took too long and was cancelled. Nothing was charged and no escrow was opened.";
  if (/inconsistent brief|do not sum/i.test(raw)) {
    return "Could not produce a coherent brief from that instruction. Try stating the deliverable, budget, and deadline explicitly.";
  }
  /*
   * Said by every endpoint, not just the one that opens commissions — a
   * failed withdrawal, application or submission all reported "could not open
   * this commission", which sends someone looking at entirely the wrong
   * thing. Generic has to mean generic.
   */
  return "That did not go through. The failure has been logged.";
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw));
  });
}

/**
 * Notify a party. Records first, delivers second.
 *
 * The old shape was `notifyWorkerByAddress -> if channel === "telegram"
 * send()`, which meant every web contractor was told nothing, ever, about
 * anything — and no call site could tell, because the function returned void
 * either way. Storing the notification makes the in-app inbox the channel
 * that always works, and Telegram an enhancement for people who linked it.
 *
 * Never throws: a notification failing must not fail the thing it is about.
 */
/** Where a notification sends someone to act. Overridable per deployment. */
const SITE = (process.env.PATRON_WEB_URL?.trim() || "https://patron-guild.vercel.app").replace(/\/+$/, "");
const DISPUTES_URL = `${SITE}/disputes`;

const BOOTED_AT = Date.now();

/**
 * What the dispute backfill did on this boot, reported over /healthz.
 *
 * A repair that runs on startup and logs to stdout is invisible from outside,
 * and stdout is exactly what you cannot read on a hosted daemon without going
 * looking for it. Today that meant "the backfill found nothing" and "the deploy
 * never happened" were indistinguishable.
 */
let backfillState: { status: string; found?: number; wrote?: string[]; error?: string } = { status: "pending" };

function json(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

/** Shared by both the x402 (agent) and unguarded (human) entrypoints. */
async function runHireFlow(
  instruction: string,
  clientType: "agent" | "human",
  clientAddress?: string,
  /**
   * The client's own title, kept VERBATIM when they gave one.
   *
   * The brief generator writes its own, and it was overwriting theirs every
   * time: someone typed "Grantfox" and the ledger called their commission
   * "Robust Open Source Platform Development". A project has a name, the person
   * paying for it chose that name, and a generated restatement of the
   * description is not an improvement on it.
   *
   * Applied after generation rather than asked for in the prompt, because a
   * client's title should not depend on a model choosing to comply.
   */
  clientTitle?: string,
) {
  const taskId = randomUUID();
  store.insertTask({ id: taskId, escrowId: null, instruction, clientType, status: "briefing", briefJson: null, clientAddress });

  try {
    const { brief, escrowId } = await agent.processInstruction(instruction);
    const titled = clientTitle?.trim() ? { ...brief, title: clientTitle.trim().slice(0, 90) } : brief;
    store.updateTaskBrief(taskId, JSON.stringify(titled));
    store.updateTaskStatus(taskId, "posted", escrowId.toString());
    return { taskId, escrowId: escrowId.toString(), brief: titled };
  } catch (err) {
    // Without this the row stays "briefing" forever — the LLM call or the
    // createEscrow write failed (insufficient treasury, RPC hiccup, bad
    // instruction) and nothing ever moved it on. Six such ghosts had piled up
    // locally, and because the stats bar counts briefing as in-progress they
    // were silently inflating "in progress" while never being real work.
    store.updateTaskStatus(taskId, "failed");
    broadcast({
      type: "error",
      message: `Could not open this commission: ${err instanceof Error ? err.message : String(err)}`,
      timestamp: Date.now(),
    });
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  // CORS: the command-center web viewer runs on a different origin (Vite dev
  // server / static host) and only ever does reads — safe to allow from anywhere.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Payment");
  // Without this the browser can SEE the response but not the header on it, so
  // a paged reader would have no idea how many pages there are.
  res.setHeader("Access-Control-Expose-Headers", "X-Total-Count, X-Total-In, X-Total-Out");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── SSE stream ──
  if (req.method === "GET" && url.pathname === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  // ── x402-gated: AI agents commission Patron ──
  if (req.method === "POST" && url.pathname === "/api/hire") {
    try {
      const gateway = getGateway();
      const applyPaywall = createPatronPaywall(gateway.address as `0x${string}`, ORDER_FEE_USDC);
      const proceed = await applyPaywall(req, res);
      if (!proceed) return; // paywall already wrote 402 or an error

      // The x402 commission fee that just cleared — "Payment 1: robot → Patron" in
      // the demo script. The middleware verifies+settles before we get here but
      // never persists anything; this is the only place that payment is recorded.
      const payment = (req as unknown as { payment?: { payer?: string; transaction?: string } }).payment;
      const paymentEvent: AgentEvent = {
        type: "payment_released",
        message: `Received $${ORDER_FEE_USDC} USDC commission from ${payment?.payer ?? "an AI agent"}.`,
        txHash: payment?.transaction,
        amountUsdc: ORDER_FEE_USDC,
        timestamp: Date.now(),
      };
      broadcast(paymentEvent);
      store.recordPayment({
        id: randomUUID(),
        direction: "in",
        amountUsdc: ORDER_FEE_USDC,
        counterparty: payment?.payer,
        txHash: payment?.transaction,
        reason: "x402_hire_fee",
      });

      const body = JSON.parse(await readBody(req)) as { instruction?: string };
      if (!body.instruction) return json(res, 400, { error: "instruction is required" });

      const result = await runHireFlow(body.instruction, "agent", payment?.payer);
      json(res, 200, result);
    } catch (err) {
      json(res, 500, { error: clientError(err) });
    }
    return;
  }

  // ── Unguarded: the human front door (same pipeline, no x402 fee) ──
  if (req.method === "POST" && url.pathname === "/api/instruct") {
    try {
      const body = JSON.parse(await readBody(req)) as {
        instruction?: string;
        /** The client's own words for what this job is called. */
        title?: string;
        clientAddress?: string;
        signature?: string;
        message?: string;
      };
      if (!body.instruction) return json(res, 400, { error: "instruction is required" });

      /**
       * A depositor may only commission what they have actually put in.
       *
       * Enforced HERE and not only in the browser, because the browser is not a
       * security boundary — this endpoint is public, and a cap that lives in a
       * form is a suggestion. When a client identifies themselves they sign for
       * it, exactly like a withdrawal: the treasury is a shared pot, and
       * spending against someone else's deposit by typing their address would
       * be the same theft as withdrawing it.
       *
       * Posting anonymously is still allowed — that is the "try it yourself"
       * demo path — and stays bounded by MAX_JOB_BUDGET_USDC as before.
       */
      let payer: string | null = null;
      {
        // Required, not optional. Leaving an anonymous path open meant the UI
        // could demand a wallet while the endpoint underneath happily accepted
        // a bare POST and spent the shared treasury — a cap enforced in a form
        // is a suggestion. Agents come through /api/hire and pay via x402;
        // humans come through here and commission against their own deposit.
        if (!body.clientAddress) {
          return json(res, 401, {
            error: "Connect a wallet and deposit before commissioning. Every job is funded from its client's own balance.",
          });
        }
        if (!/^0x[a-fA-F0-9]{40}$/.test(body.clientAddress)) return json(res, 400, { error: "That is not a valid address." });
        const stated = extractStatedBudget(body.instruction);
        if (stated == null) return json(res, 400, { error: "State a budget in the instruction, e.g. \"Budget $5\"." });

        const expected = commissionMessage(body.clientAddress, stated.toFixed(6));
        if (body.message !== expected) return json(res, 400, { error: "That signature does not match this commission." });
        const valid = await verifyMessage({
          address: body.clientAddress as `0x${string}`,
          message: body.message,
          signature: (body.signature ?? "0x") as `0x${string}`,
        }).catch(() => false);
        if (!valid) return json(res, 401, { error: "Signature did not verify — this address did not authorise the commission." });

        const account = store.treasuryAccount(body.clientAddress);
        if (stated > account.net + 1e-9) {
          return json(res, 400, {
            error:
              account.net <= 0
                ? "You haven't deposited anything to commission with yet. Fund the treasury first — you can withdraw whatever you don't spend."
                : `That's more than your deposit. You have $${account.net.toFixed(2)} left to commission with.`,
          });
        }
        payer = body.clientAddress;
      }

      const result = await runHireFlow(body.instruction, "human", payer ?? undefined, body.title);

      // Debit the real brief amount, not the stated one — the guild master
      // rescales a budget that doesn't add up, and the ledger has to record
      // what was actually locked in escrow.
      if (payer) {
        store.recordTreasuryEntry({
          id: randomUUID(),
          party: payer,
          direction: "spend",
          amountUsdc: Number(result.brief.budget).toFixed(6),
          txHash: `commission:${result.escrowId}`,
        });
      }
      json(res, 200, result);
    } catch (err) {
      json(res, 500, { error: clientError(err) });
    }
    return;
  }

  // ── REST for the command center ──
  if (req.method === "GET" && url.pathname === "/api/tasks") {
    return json(res, 200, store.listTasks());
  }
  /**
   * The decision log, paged.
   *
   * Still returns a bare array so every existing caller keeps working; the
   * total rides along in a header rather than changing the response shape.
   * Without limit/offset there was no way to read past the newest 100, which
   * meant the public record quietly began deleting itself once traffic arrived.
   */
  if (req.method === "GET" && url.pathname === "/api/decisions") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 200);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
    res.setHeader("X-Total-Count", String(store.countDecisions()));
    return json(res, 200, store.listDecisions(limit, offset));
  }
  /**
   * The payment feed, paged.
   *
   * The totals ride in headers because they must describe the WHOLE ledger, not
   * the page being viewed. Summing the rows the browser happens to hold was
   * correct only while it held all of them.
   */
  if (req.method === "GET" && url.pathname === "/api/payments") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 200);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
    const totals = store.paymentTotals();
    res.setHeader("X-Total-Count", String(store.countPayments()));
    res.setHeader("X-Total-In", totals.in.toFixed(6));
    res.setHeader("X-Total-Out", totals.out.toFixed(6));
    return json(res, 200, store.listPayments(limit, offset));
  }

  /**
   * The public commission board — every task that actually opened an escrow.
   * Separate from /api/tasks, which stays exactly as it was for the dashboard
   * and for anything already consuming it.
   */
  if (req.method === "GET" && url.pathname === "/api/commissions") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 1), 100);
    const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
    res.setHeader("X-Total-Count", String(store.countCommissions()));
    return json(res, 200, store.listCommissions(limit, offset));
  }
  /**
   * Health, plus WHICH BUILD is answering.
   *
   * `{ok: true}` alone cost hours today. A fix went out, the behaviour did not
   * change, and there was no way to tell whether the deploy had landed, the
   * code was wrong, or the repair had silently failed — so the same bug got
   * diagnosed three times against a daemon that may never have been running the
   * fix. Railway injects the commit sha; the boot time distinguishes a restart
   * from a redeploy of identical code.
   */
  if (req.method === "GET" && url.pathname === "/healthz") {
    return json(res, 200, {
      ok: true,
      commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? "unknown").slice(0, 7),
      startedAt: BOOTED_AT,
      uptimeSeconds: Math.round((Date.now() - BOOTED_AT) / 1000),
      // Which MODEL and which BAR are actually live. Code version alone was not
      // enough: the hire threshold and the model are environment variables, and
      // a daemon running the right code against the wrong model looks identical
      // from outside — that combination silently took hiring from 9-in-9 to
      // 1-in-9 during the llama-3.3 decommission.
      model: config.groqModel,
      fallbackModel: config.groqFallbackModel,
      hireScoreThreshold: config.hireScoreThreshold,
      disputeBackfill: backfillState,
    });
  }

  // Treasury address + live balance — read-only, no key material involved. The
  // command center shows this so a user knows what Patron can actually afford
  // before posting a job, and where to send funds to top it up.
  if (req.method === "GET" && url.pathname === "/api/wallet") {
    try {
      const publicClient = createPublicClient({ chain: arcTestnet, transport: viemHttp(rpcUrl) });
      const balance = await publicClient.getBalance({ address: config.circleWalletAddress as `0x${string}` });
      return json(res, 200, {
        address: config.circleWalletAddress,
        balance: formatEther(balance),
        explorerUrl: explorerAddress(config.circleWalletAddress),
      });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * What the escrowed money is doing while it waits.
   *
   * Without an escrowId this answers about the whole arrangement — is a venue
   * attached, what share does the contractor get. With one it answers about a
   * single commission.
   *
   * It reports `canEarn` and `investableCeiling` separately on purpose. A job
   * can be opted in, with a live venue behind it, and still correctly have
   * nothing deployed: an open job is refundable in full at any instant, so the
   * contract will not lend a cent of it until somebody is hired. Collapsing
   * those into one boolean is how a UI ends up claiming money is earning when
   * it is sitting still.
   */
  if (req.method === "GET" && url.pathname === "/api/yield") {
    try {
      const escrowId = url.searchParams.get("escrowId");
      if (escrowId) {
        const state = await yieldController.yieldState(BigInt(escrowId));
        return json(res, 200, { escrowId, ...state });
      }
      const controller = await yieldController.controllerAddress();
      const venue = await yieldController.venueConfigured();
      return json(res, 200, {
        controller,
        venueConfigured: venue,
        explorerUrl: controller ? explorerAddress(controller) : null,
      });
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * A depositor's own position in the pooled treasury.
   *
   * `withdrawable` is deliberately NOT just what they put in. The treasury is a
   * single pooled wallet that Patron spends from to fund escrows, and money in
   * an escrow has genuinely left it — so if someone deposits $5 and Patron
   * commissions $5 of work, there is nothing to give back until that work
   * settles. Paying the first person to ask, out of a pot that is backing other
   * people's live commissions, is a bank run with extra steps.
   *
   * So the cap is the LESSER of what they are owed and what is actually here.
   */
  if (req.method === "GET" && url.pathname === "/api/treasury/account") {
    const address = (url.searchParams.get("address") ?? "").trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return json(res, 400, { error: "a valid address is required" });
    try {
      const account = store.treasuryAccount(address);
      const onHand = await treasuryBalance();
      // Keep a little back so Patron can still sign; a treasury that cannot pay
      // gas cannot pay anyone.
      const spendable = Math.max(0, onHand - TREASURY_GAS_FLOOR);
      return json(res, 200, {
        address,
        deposited: account.deposited.toFixed(6),
        withdrawn: account.withdrawn.toFixed(6),
        spent: account.spent.toFixed(6),
        refunded: account.refunded.toFixed(6),
        claim: account.net.toFixed(6),
        withdrawable: Math.min(account.net, spendable).toFixed(6),
        treasuryOnHand: onHand.toFixed(6),
        entries: store.treasuryEntries(address, 20),
      });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /**
   * Claim a deposit.
   *
   * VERIFIED ON-CHAIN before it is credited — the client reports a transaction
   * hash and we go and read it: it must exist, be mined, be addressed to this
   * treasury, and come from the address claiming it. Trusting the browser here
   * would let anyone type a number and withdraw it.
   */
  if (req.method === "POST" && url.pathname === "/api/treasury/deposit") {
    try {
      const b = JSON.parse(await readBody(req)) as { txHash?: string; from?: string };
      if (!b.txHash || !b.from) return json(res, 400, { error: "txHash and from are required" });

      const pub = createPublicClient({ chain: arcTestnet, transport: viemHttp(rpcUrl) });

      /*
       * WAIT FOR IT. The caller has just submitted this transaction.
       *
       * The browser sends the hash the instant the wallet returns it, which is
       * BEFORE the transaction is mined — so a single getTransaction answers
       * 404 and the deposit goes uncredited while the USDC is already on its
       * way to the treasury. Arc blocks are about a second, so a few seconds of
       * patience here is the difference between crediting a depositor and
       * stranding their money.
       */
      let tx = await pub.getTransaction({ hash: b.txHash as `0x${string}` }).catch(() => null);
      for (let i = 0; i < 8 && !tx; i++) {
        await new Promise((r) => setTimeout(r, 1_500));
        tx = await pub.getTransaction({ hash: b.txHash as `0x${string}` }).catch(() => null);
      }
      if (!tx) return json(res, 404, { error: "That transaction could not be found on Arc yet. Give it a moment and try again." });

      const receipt = await pub.getTransactionReceipt({ hash: b.txHash as `0x${string}` }).catch(() => null);
      if (!receipt || receipt.status !== "success") return json(res, 400, { error: "That transaction has not succeeded." });

      const treasury = config.circleWalletAddress.toLowerCase();
      if (tx.from.toLowerCase() !== b.from.toLowerCase()) {
        return json(res, 400, { error: "That transaction was not sent from this address." });
      }

      /*
       * ON ARC, USDC IS BOTH THE NATIVE ASSET AND AN ERC-20 — THE SAME MONEY.
       *
       * This used to accept only a native transfer: tx.to === treasury and
       * tx.value > 0. Patron's OWN withdraw pays over the ERC-20 at
       * 0x3600…, so a payment made by Patron's own code was rejected with
       * "that transaction did not pay Patron's treasury" — about a
       * transaction that paid Patron's treasury. Any client funding with
       * ERC-20 USDC, which is what every wallet does by default, hit the
       * same wall.
       *
       * The receipt's logs are read rather than the calldata, because a
       * transfer can also arrive through a router or a batch where `to` is
       * some other contract entirely. What matters is that the token moved
       * and where it landed, which is exactly what the Transfer event says.
       */
      let amount: string | null = null;

      if ((tx.to ?? "").toLowerCase() === treasury && tx.value > 0n) {
        /* Native: 18 decimals, like any EVM value transfer. */
        amount = Number(formatEther(tx.value)).toFixed(6);
      } else {
        const transferEvent = parseAbiItem(
          "event Transfer(address indexed from, address indexed to, uint256 value)",
        );
        let total = 0n;
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() !== config.usdcAddress.toLowerCase()) continue;
          try {
            const decoded = decodeEventLog({ abi: [transferEvent], data: log.data, topics: log.topics });
            const args = decoded.args as unknown as { to: string; value: bigint };
            if (args.to.toLowerCase() === treasury) total += args.value;
          } catch {
            /* Some other event from the same contract. Not ours, not an error. */
          }
        }
        /* The ERC-20 is 6 decimals while the native asset is 18. Reading one
           with the other's scale is a factor of a trillion, which is exactly
           the kind of mistake that looks like a working deposit. */
        if (total > 0n) amount = Number(formatUnits(total, 6)).toFixed(6);
      }

      if (!amount) {
        return json(res, 400, {
          error: "That transaction did not pay Patron's treasury — no USDC, native or ERC-20, landed there.",
        });
      }
      const credited = store.recordTreasuryEntry({
        id: randomUUID(),
        party: b.from,
        direction: "deposit",
        amountUsdc: amount,
        txHash: b.txHash,
      });
      // Not an error: the UI reports the deposit and the user may refresh.
      return json(res, 200, { credited, amount, account: store.treasuryAccount(b.from) });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /**
   * Withdraw a deposit.
   *
   * Authorised by a SIGNATURE from the depositing address, not by asking. The
   * treasury is Patron's wallet, so an endpoint that pays out to whatever
   * address the caller names would let anyone drain everyone else's deposits by
   * typing their address — the signature is what proves the caller controls it.
   */
  if (req.method === "POST" && url.pathname === "/api/treasury/withdraw") {
    try {
      const b = JSON.parse(await readBody(req)) as { address?: string; amountUsdc?: string; signature?: string; message?: string };
      if (!b.address || !b.amountUsdc || !b.signature || !b.message) {
        return json(res, 400, { error: "address, amountUsdc, signature and message are required" });
      }
      if (!/^0x[a-fA-F0-9]{40}$/.test(b.address)) return json(res, 400, { error: "That is not a valid address." });

      const amount = Number(b.amountUsdc);
      if (!(amount > 0)) return json(res, 400, { error: "The amount has to be a positive number." });

      // The signed message must name THIS withdrawal, so a signature captured
      // for one amount cannot be replayed for a larger one.
      const expected = withdrawalMessage(b.address, b.amountUsdc);
      if (b.message !== expected) return json(res, 400, { error: "That signature does not match this withdrawal." });

      const valid = await verifyMessage({
        address: b.address as `0x${string}`,
        message: b.message,
        signature: b.signature as `0x${string}`,
      }).catch(() => false);
      if (!valid) return json(res, 401, { error: "Signature did not verify — this address did not authorise the withdrawal." });

      const account = store.treasuryAccount(b.address);
      const onHand = await treasuryBalance();
      const spendable = Math.max(0, onHand - TREASURY_GAS_FLOOR);
      const cap = Math.min(account.net, spendable);
      if (amount > cap + 1e-9) {
        return json(res, 400, {
          error:
            account.net < amount
              ? `You can withdraw at most $${account.net.toFixed(2)} — that's what you've deposited and not yet taken back.`
              : `Only $${spendable.toFixed(2)} is currently in the treasury; the rest is locked in escrow against live commissions. It becomes withdrawable as those settle.`,
        });
      }

      const gateway = getGateway();
      const sent = await gateway.transferUsdc(b.address as `0x${string}`, amount.toFixed(6));
      store.recordTreasuryEntry({
        id: randomUUID(),
        party: b.address,
        direction: "withdrawal",
        amountUsdc: amount.toFixed(6),
        txHash: sent.hash,
      });
      store.recordPayment({
        id: randomUUID(),
        direction: "out",
        amountUsdc: amount.toFixed(6),
        counterparty: b.address,
        txHash: sent.hash,
        reason: "depositor_withdrawal",
      });
      broadcast({
        type: "task_completed",
        message: `Depositor withdrawal — $${amount.toFixed(2)} returned to ${b.address.slice(0, 10)}…`,
        txHash: sent.hash,
        amountUsdc: amount.toFixed(6),
        timestamp: Date.now(),
      });
      return json(res, 200, { txHash: sent.hash, amountUsdc: amount.toFixed(6), account: store.treasuryAccount(b.address) });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  // ── The human front door (managed-worker layer) ──────────────────────────
  // Same pipeline as everything else: an application submitted here lands on
  // the SecureFlow subgraph, and the poller picks it up without knowing or
  // caring that a person on a web page produced it.

  if (req.method === "POST" && url.pathname === "/api/worker/join") {
    try {
      const body = JSON.parse(await readBody(req)) as {
        handle?: string;
        skills?: string;
        ownAddress?: string;
        channelRef?: string;
      };
      if (!body.handle) return json(res, 400, { error: "handle is required" });
      const worker = await workers.join({
        handle: body.handle,
        channel: "web",
        channelRef: body.channelRef,
        skills: body.skills,
        ownAddress: body.ownAddress as `0x${string}` | undefined,
      });
      // walletId is deliberately not returned — it is Circle's handle on the
      // wallet, of no use to a browser and not something to put in a response.
      return json(res, 200, {
        id: worker.id,
        handle: worker.handle,
        address: worker.walletAddress,
        mode: worker.mode,
      });
    } catch (err) {
      /*
       * A taken handle is the caller's to fix, not a server fault. 500 told
       * the browser "Patron broke, try later" for a message whose whole job
       * is "pick another name" — and a 500 is what a retry loop retries.
       */
      const status = err instanceof workers.UserFacingError ? 400 : 500;
      return json(res, status, { error: clientError(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/worker/quests") {
    return json(res, 200, await workers.openQuests());
  }

  /**
   * On-chain reputation, read straight from SecureFlow.
   *
   * Deliberately NOT computed from our own database: the point of putting
   * ratings on the contract is that anyone can verify them without trusting us,
   * so this endpoint reads the same source a stranger would.
   */
  if (req.method === "GET" && url.pathname === "/api/ratings") {
    const addresses = (url.searchParams.get("addresses") ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter((a) => /^0x[a-fA-F0-9]{40}$/.test(a))
      .slice(0, 25);
    if (addresses.length === 0) return json(res, 200, {});
    try {
      const entries = await Promise.all(
        addresses.map(async (a) => {
          try {
            return [a.toLowerCase(), await secureflow.getAverageRating(a as `0x${string}`)] as const;
          } catch {
            return [a.toLowerCase(), { average: 0, count: 0 }] as const;
          }
        }),
      );
      return json(res, 200, Object.fromEntries(entries));
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /**
   * Cancel an unfilled commission and return its budget to the treasury.
   *
   * Guarded here as well as on-chain: the contract refuses once a freelancer is
   * hired, but refusing earlier gives a readable reason instead of a revert, and
   * makes the rule explicit to anyone reading this file — money stops being
   * reclaimable the moment a human has a claim on it.
   */
  if (req.method === "POST" && url.pathname === "/api/jobs/cancel") {
    try {
      const b = JSON.parse(await readBody(req)) as { escrowId?: string; address?: string; signature?: string; message?: string };
      if (!b.escrowId) return json(res, 400, { error: "escrowId is required" });

      const task = store.listTasks(300).find((t) => t.escrowId === b.escrowId);
      if (!task) return json(res, 404, { error: "No such commission." });

      /**
       * Only the client who paid for it may cancel it.
       *
       * This endpoint took an escrow id and nothing else. Anyone who could read
       * a job number — they are printed on every card — could cancel any open
       * commission in the system. The refund goes to the recorded client, so
       * there was nothing to steal, but griefing every open job on the board is
       * not much better, and it destroys an applicant's pending application.
       *
       * Signed, like withdrawals and commissions: the sentence names the escrow,
       * so a signature for one cancellation cannot cancel a different job.
       */
      if (!task.clientAddress) {
        // No recorded client means nobody can be verified as its owner, so
        // there is no safe way to let anyone cancel it by hand. These are jobs
        // posted before commissions were signed; the expiry sweep still returns
        // their budget automatically once the client's own deadline passes, so
        // the money is not stuck — it just isn't cancellable on demand.
        return json(res, 403, {
          error:
            "This commission has no recorded client, so it can't be cancelled by hand. Its budget returns automatically when the deadline passes.",
        });
      }
      {
        const expected = cancelMessage(task.clientAddress, b.escrowId);
        if (!b.address || b.address.toLowerCase() !== task.clientAddress.toLowerCase()) {
          return json(res, 403, { error: "Only the client who commissioned this job can cancel it." });
        }
        if (b.message !== expected) return json(res, 400, { error: "That signature does not match this cancellation." });
        const valid = await verifyMessage({
          address: task.clientAddress as `0x${string}`,
          message: expected,
          signature: (b.signature ?? "0x") as `0x${string}`,
        }).catch(() => false);
        if (!valid) return json(res, 401, { error: "Signature did not verify — this address did not authorise the cancellation." });
      }
      if (task.status !== "posted") {
        return json(res, 400, {
          error:
            task.status === "active"
              ? "Someone is already working on this — their claim on the escrow is exactly what makes Patron trustworthy, so it can't be cancelled now."
              : `This commission is ${task.status}; only an unfilled one can be cancelled.`,
        });
      }

      // Measure rather than assume. SecureFlow deducts a cancellation penalty
      // that scales with how often you've cancelled and how many people already
      // applied, so the amount that actually comes back is not the face value of
      // the budget — and the client must be refunded what was really recovered.
      const before = await treasuryBalance();
      const txHash = await secureflow.cancelJob(BigInt(b.escrowId));
      const recovered = Math.max(0, (await treasuryBalance()) - before);

      store.updateTaskStatus(task.id, "cancelled", task.escrowId ?? undefined);

      // Pass it back to whoever commissioned the work.
      //
      // Patron has to be the escrow depositor — SecureFlow only lets the
      // depositor approve milestones, and a machine approving them is the entire
      // product — so the contract refunds Patron, not the client. Forwarding it
      // is therefore a POLICY Patron keeps, not something the contract enforces,
      // and it is described that way everywhere rather than implied to be a
      // guarantee.
      let refund: { to: string; amountUsdc: string; txHash: string } | null = null;
      if (task.clientAddress && recovered > 0) {
        try {
          const amount = recovered.toFixed(6);
          const gateway = getGateway();
          const forward = await gateway.transferUsdc(task.clientAddress as `0x${string}`, amount);
          refund = { to: task.clientAddress, amountUsdc: amount, txHash: forward.hash };
          store.recordPayment({
            id: randomUUID(),
            direction: "out",
            escrowId: b.escrowId,
            amountUsdc: amount,
            counterparty: task.clientAddress,
            txHash: forward.hash,
            reason: "client_refund",
          });
        } catch (err) {
          // The cancellation already succeeded and the money is safe in the
          // treasury; a failed forward must not read as a failed cancellation.
          console.error("[refund] cancelled but could not forward to the client:", err instanceof Error ? err.message : err);
        }
      }

      broadcast({
        type: "task_completed",
        message: refund
          ? `Commission cancelled — $${refund.amountUsdc} returned to the client who commissioned it.`
          : `Commission cancelled — $${recovered.toFixed(4)} recovered to the treasury.`,
        escrowId: b.escrowId,
        txHash,
        timestamp: Date.now(),
      });
      return json(res, 200, { txHash, recovered: recovered.toFixed(6), refund });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /**
   * The delivered work, for the person who paid for it.
   *
   * The loop was open at the most important point: a client commissioned a job,
   * watched the guild master hire, review and pay — and had nowhere to COLLECT
   * what they bought. The freelancer's submission goes on-chain, is read by the
   * poller, handed to the reviewer, and then dropped. Nothing stored it and
   * nothing served it, so the buyer could see that their logo had been approved
   * and paid for without ever seeing the logo.
   *
   * Read straight from the subgraph rather than from a copy we keep, for the
   * same reason ratings are: the client can verify every word of this against
   * the chain, and a cache would be one more thing that can quietly disagree
   * with the truth.
   */
  if (req.method === "GET" && url.pathname === "/api/jobs/work") {
    const escrowId = url.searchParams.get("escrowId");
    if (!escrowId) return json(res, 400, { error: "escrowId is required" });
    try {
      const task = store.listTasks(300).find((t) => t.escrowId === escrowId);
      const brief = task?.briefJson ? JSON.parse(task.briefJson) : null;
      const planned: { description?: string; amount?: number }[] = Array.isArray(brief?.milestones) ? brief.milestones : [];

      // Straight from the contract. This endpoint tells a worker what to deliver
      // and whether their last submission landed; reading it from a subgraph
      // bound to one deployment meant a daemon pointed anywhere else showed them
      // somebody else's milestones, or none.
      const chainMilestones = (await secureflow
        .getMilestones(BigInt(escrowId))
        .catch(() => [])) as ChainMilestone[];
      const onChain = new Map(chainMilestones.map((m, i) => [i, m]));

      const STATUS = ["awaiting delivery", "delivered — under review", "accepted and paid", "revision requested", "disputed", "change proposed"];
      const milestones = (planned.length ? planned : [{ description: brief?.title ?? "Deliverable", amount: brief?.budget }]).map((p, i) => {
        const m = onChain.get(i);
        const delivered = m?.description ?? null;
        return {
          index: i,
          planned: p.description ?? "",
          amount: p.amount ?? null,
          status: STATUS[Number(m?.status ?? 0)] ?? "awaiting delivery",
          statusCode: Number(m?.status ?? 0),
          submittedAt: m?.submittedAt ? Number(m.submittedAt) * 1000 : null,
          approvedAt: m?.approvedAt ? Number(m.approvedAt) * 1000 : null,
          /** What the freelancer actually wrote and sent. */
          delivered,
          /** Pulled out so the client can just click the thing they paid for. */
          links: delivered ? (delivered.match(/https?:\/\/[^\s<>"')]+/gi) ?? []) : [],
        };
      });

      return json(res, 200, { escrowId, title: brief?.title ?? null, status: task?.status ?? null, milestones });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /**
   * Everything one client has commissioned, with where each job has got to.
   *
   * The pieces were all public already — the decision log, the payment feed,
   * the delivered work — but they were scattered across four pages and mixed in
   * with everyone else's. A client who paid for something had to know which
   * escrow number was theirs and then go and assemble the story by hand. This
   * is that story, for their address, in order.
   */
  if (req.method === "GET" && url.pathname === "/api/client/jobs") {
    const address = (url.searchParams.get("address") ?? "").trim().toLowerCase();
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) return json(res, 400, { error: "a valid address is required" });

    const mine = store.listTasks(300).filter((t) => (t.clientAddress ?? "").toLowerCase() === address && t.escrowId);
    const decisions = store.listDecisions(500);
    const payments = store.listPayments(300);

    const jobs = mine.map((t) => {
      const brief = t.briefJson ? JSON.parse(t.briefJson) : null;
      const mineDecisions = decisions.filter((d: { task_id?: string }) => d.task_id === t.escrowId);
      const scored = mineDecisions.filter((d: { type?: string }) => d.type === "application_scored");
      const hired = mineDecisions.find((d: { type?: string }) => d.type === "applicant_accepted") as { target?: string } | undefined;
      const paid = payments
        .filter((p: { escrow_id?: string; direction?: string }) => p.escrow_id === t.escrowId && p.direction === "escrow_release")
        .reduce((s: number, p: { amount_usdc?: string }) => s + Number(p.amount_usdc || 0), 0);

      const windowMinutes = brief?.applicationWindowMinutes ?? config.applicationWindowMinutes;
      return {
        escrowId: t.escrowId,
        title: brief?.title ?? t.instruction.slice(0, 60),
        budget: brief?.budget ?? null,
        status: t.status,
        createdAt: t.createdAt,
        closesAt: t.createdAt + windowMinutes * 60_000,
        milestones: brief?.milestones?.length ?? 1,
        applicants: scored.length,
        topScore: scored.reduce((m: number, d: { score?: number }) => Math.max(m, Number(d.score ?? 0)), 0),
        hiredAddress: hired?.target ?? null,
        paidOut: paid.toFixed(6),
        /** The whole story, oldest first — this is the tracking trail. */
        events: mineDecisions
          .map((d: { type?: string; reasoning?: string; score?: number; target?: string; timestamp?: number }) => ({
            type: d.type,
            reasoning: d.reasoning,
            score: d.score ?? null,
            target: d.target ?? null,
            at: d.timestamp,
          }))
          .sort((a: { at?: number }, b: { at?: number }) => Number(a.at ?? 0) - Number(b.at ?? 0)),
      };
    });

    return json(res, 200, jobs.sort((a, b) => b.createdAt - a.createdAt));
  }

  /** Humans who have joined the guild — the answer to "has anyone actually signed up". */
  if (req.method === "GET" && url.pathname === "/api/workers") {
    return json(
      res,
      200,
      store.listWorkers(100).map((w) => ({
        handle: w.handle,
        channel: w.channel,
        skills: w.skills,
        address: w.walletAddress,
        mode: w.mode,
        createdAt: w.createdAt,
      })),
    );
  }

  if (req.method === "GET" && url.pathname === "/api/worker/me") {
    const id = url.searchParams.get("id");
    if (!id) return json(res, 400, { error: "id is required" });
    const worker = store.getWorker(id);
    if (!worker) return json(res, 404, { error: "not found" });
    try {
      const { balance } = await workers.balance(id);
      return json(res, 200, { id: worker.id, handle: worker.handle, address: worker.walletAddress, mode: worker.mode, balance });
    } catch {
      return json(res, 200, { id: worker.id, handle: worker.handle, address: worker.walletAddress, mode: worker.mode, balance: null });
    }
  }

  /**
   * Everything this worker is involved in — applied to, hired for, finished.
   *
   * The bot had this as /mine from the start; the web page did not, and the
   * omission was worse than a missing convenience. The job board only lists
   * commissions still at "posted", so the instant someone was HIRED their job
   * left the board — taking the "I was hired, send work" button with it. A web
   * user could be hired and then have no way to deliver, while the identical
   * account on Telegram could. Both doors are supposed to be the same door.
   */
  /**
   * A worker's notifications. The channel that works without Telegram.
   *
   * Keyed on workerId rather than address, because that is the only thing a
   * browser holds — and it is already the credential for every other
   * worker-scoped endpoint.
   */
  if (req.method === "GET" && url.pathname === "/api/notifications") {
    const id = url.searchParams.get("workerId");
    if (!id) return json(res, 400, { error: "workerId is required" });
    const worker = store.getWorker(id);
    if (!worker?.walletAddress) return json(res, 200, { unread: 0, notifications: [] });
    return json(res, 200, {
      unread: store.unreadCount(worker.walletAddress),
      notifications: store.notificationsFor(worker.walletAddress, 30).map((n) => ({
        id: n.id,
        kind: n.kind,
        title: n.title,
        body: n.body,
        href: n.href,
        escrowId: n.escrowId,
        read: n.readAt !== null,
        at: new Date(n.createdAt).toISOString(),
      })),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/notifications/read") {
    try {
      const b = JSON.parse(await readBody(req)) as { workerId?: string };
      if (!b.workerId) return json(res, 400, { error: "workerId is required" });
      const worker = store.getWorker(b.workerId);
      if (!worker?.walletAddress) return json(res, 200, { marked: 0 });
      return json(res, 200, { marked: store.markNotificationsRead(worker.walletAddress) });
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/worker/mine") {
    const id = url.searchParams.get("id");
    if (!id) return json(res, 400, { error: "id is required" });
    try {
      return json(res, 200, await workers.myWork(id));
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /** Graduation to self-custody — the bot's /link, which the web could not do. */
  if (req.method === "POST" && url.pathname === "/api/worker/switch-wallet") {
    try {
      const b = JSON.parse(await readBody(req)) as { workerId?: string; address?: string };
      if (!b.workerId || !b.address) return json(res, 400, { error: "workerId and address are required" });
      const worker = await workers.switchToOwnWallet(b.workerId, b.address as `0x${string}`);
      return json(res, 200, { id: worker.id, handle: worker.handle, address: worker.walletAddress, mode: worker.mode });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /**
   * ── Concordium identity ───────────────────────────────────────────────────
   *
   * Three calls, in the only order they work in:
   *
   *   GET  /api/verify/challenge   mint a single-use, block-anchored challenge
   *   POST /api/verify/proof       the ZK presentation, verified server-side
   *   POST /api/verify/account     a signature proving they hold the account
   *
   * The challenge is issued HERE and consumed HERE. A client that makes up its
   * own challenge is a client grading its own homework: the wallet would
   * happily prove a statement against any 32 bytes, and we would learn only
   * that the applicant can run a wallet. Minting it server-side is what makes
   * the proof time-limited and unrepeatable.
   *
   * Each call consumes one challenge, so the flow fetches a fresh one per step.
   */
  /**
   * ── MCP ───────────────────────────────────────────────────────────────────
   *
   * Patron spoken as JSON-RPC, so another agent can reach it without a human
   * driving a browser. GET lists the tools in prose, the way Concordium's own
   * registry MCP does — a bare endpoint that 404s to a curious developer is a
   * dead end.
   */
  /**
   * ── Disputes, heard by people who can be found ────────────────────────────
   *
   * Patron raises, draws the panel, checks every signature and counts. It does
   * not vote and cannot overrule — the agent holding the money is deliberately
   * not the one deciding who was right.
   */
  if (req.method === "POST" && url.pathname === "/api/arbiter/enrol") {
    try {
      const b = JSON.parse(await readBody(req)) as { workerId?: string; inviteCode?: string };
      if (!b.workerId) return json(res, 400, { error: "workerId is required" });
      const a = disputes.enrolArbiter(b.workerId, b.inviteCode);
      return json(res, 200, { id: a.id, handle: a.handle, kind: a.kind, account: a.concordiumAccount, proved: a.proved });
    } catch (err) {
      /* "verify first" is the caller's to fix, not a server fault. */
      return json(res, 400, { error: clientError(err) });
    }
  }

  /**
   * Enrol an agent. The seat is recorded against the badge OWNER, so an agent
   * sits on behalf of somebody who can be found.
   */
  if (req.method === "POST" && url.pathname === "/api/arbiter/enrol-agent") {
    try {
      const b = JSON.parse(await readBody(req)) as { badge?: string; handle?: string; inviteCode?: string };
      if (!b.badge) return json(res, 400, { error: "badge is required" });
      const a = await disputes.enrolAgentArbiter({ badge: b.badge, handle: b.handle, inviteCode: b.inviteCode });
      return json(res, 200, {
        id: a.id,
        handle: a.handle,
        kind: a.kind,
        badge: a.badge,
        answerableTo: a.concordiumAccount,
        proved: a.proved,
      });
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  /**
   * Mint invite codes. Admin only.
   *
   * Gated on PATRON_ADMIN_TOKEN compared with timingSafeEqual, and refused
   * outright when that variable is unset — an admin endpoint that defaults to
   * open because nobody configured it is how the invite gate becomes
   * decoration. The codes are the only thing standing between a stranger and
   * a vote on other people's money.
   */
  if (req.method === "POST" && url.pathname === "/api/admin/invites") {
    const expected = process.env.PATRON_ADMIN_TOKEN?.trim();
    if (!expected) {
      return json(res, 503, {
        error: "PATRON_ADMIN_TOKEN is not set on this daemon, so invites cannot be minted.",
      });
    }
    const given = (req.headers["x-admin-token"] as string | undefined)?.trim() ?? "";
    const a = Buffer.from(given);
    const b2 = Buffer.from(expected);
    if (a.length !== b2.length || !timingSafeEqual(a, b2)) {
      return json(res, 401, { error: "unauthorised" });
    }
    try {
      const body = JSON.parse(await readBody(req)) as { count?: number; note?: string };
      const count = Math.min(Math.max(Number(body.count ?? 1), 1), 25);
      const codes: string[] = [];
      for (let i = 0; i < count; i++) {
        /* 160 bits, base32-ish. Long enough that guessing is not a strategy. */
        const code = randomBytes(20).toString("base64url");
        store.mintInvite(code, body.note ?? null);
        codes.push(code);
      }
      return json(res, 200, { minted: codes.length, codes });
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  /**
   * Worker ids, for operating the guild.
   *
   * /api/workers deliberately omits the id: it is the only credential a worker
   * has, and publishing it would let anyone act as anyone. Operations still
   * needs it — to move a wallet, to look up a session — so it lives here,
   * behind the same admin token as the invites, and refuses outright when that
   * token is not configured.
   */
  if (req.method === "GET" && url.pathname === "/api/admin/workers") {
    const expected = process.env.PATRON_ADMIN_TOKEN?.trim();
    if (!expected) return json(res, 503, { error: "PATRON_ADMIN_TOKEN is not set on this daemon." });
    const given = (req.headers["x-admin-token"] as string | undefined)?.trim() ?? "";
    const a = Buffer.from(given);
    const b2 = Buffer.from(expected);
    if (a.length !== b2.length || !timingSafeEqual(a, b2)) return json(res, 401, { error: "unauthorised" });
    return json(res, 200, {
      workers: store.listWorkers(200).map((w) => ({
        id: w.id,
        handle: w.handle,
        address: w.walletAddress,
        mode: w.mode,
        concordiumAccount: w.concordiumAccount,
        verifiedAt: w.verifiedAt,
      })),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/invites") {
    const expected = process.env.PATRON_ADMIN_TOKEN?.trim();
    if (!expected) return json(res, 503, { error: "PATRON_ADMIN_TOKEN is not set on this daemon." });
    const given = (req.headers["x-admin-token"] as string | undefined)?.trim() ?? "";
    const a = Buffer.from(given);
    const b2 = Buffer.from(expected);
    if (a.length !== b2.length || !timingSafeEqual(a, b2)) return json(res, 401, { error: "unauthorised" });
    return json(res, 200, {
      invites: store.listInvites().map((i) => ({
        code: i.code,
        note: i.note,
        used: i.usedAt !== null,
        usedByAccount: i.usedByAccount,
        createdAt: new Date(i.createdAt).toISOString(),
      })),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/arbiters") {
    const list = store.listArbiters(true);
    return json(res, 200, {
      count: list.length,
      panelSize: disputes.PANEL_SIZE,
      enough: list.length >= disputes.PANEL_SIZE,
      arbiters: list.map((a) => ({ id: a.id, handle: a.handle, account: a.concordiumAccount, proved: a.proved })),
    });
  }

  if (req.method === "GET" && url.pathname === "/api/arbiter/me") {
    const workerId = url.searchParams.get("workerId");
    if (!workerId) return json(res, 400, { error: "workerId is required" });
    const worker = store.getWorker(workerId);
    if (!worker) return json(res, 200, { known: false, eligible: false, enrolled: false });
    const eligible = worker.verifiedAt !== null && !!worker.concordiumAccount;
    const arbiter = worker.concordiumAccount ? store.arbiterByAccount(worker.concordiumAccount) : null;
    return json(res, 200, {
      known: true,
      eligible,
      enrolled: !!arbiter,
      arbiterId: arbiter?.id ?? null,
      account: worker.concordiumAccount,
      handle: worker.handle,
    });
  }

  if (req.method === "GET" && url.pathname === "/api/disputes") {
    const rows = store.listDisputes(50);
    /*
     * What the viewer may DO here, decided by the server.
     *
     * The page used to offer "Add your account of what happened" to everyone,
     * including people who were not signed in. fileStatement refused them —
     * correctly, after checking the signature — but only AFTER the wallet had
     * popped a signature request for an action that could never succeed. A
     * site asking a stranger to sign something it will then reject teaches
     * exactly the habit that gets people's wallets drained.
     *
     * So the role is computed here, from the same sideOf() the write path
     * uses, and the UI renders from it. It is advisory only: it decides what
     * is shown, never what is allowed. Every write is still gated on a
     * verified signature server-side, because anything a browser is told is
     * something a browser can lie about.
     */
    const viewerId = url.searchParams.get("workerId")?.trim() ?? "";
    const viewer = viewerId ? store.getWorker(viewerId) : null;
    const viewerAccount = viewer?.concordiumAccount ?? null;
    const viewerSeat = viewerAccount ? store.arbiterByAccount(viewerAccount)?.id ?? null : null;

    return json(res, 200, {
      count: rows.length,
      disputes: rows.map((d) => ({
        ...d,
        /*
         * Both. The handle is for a reader; the id is how a page knows whether
         * the person looking at it is seated on this panel. Returning only
         * handles would force the client to match on a display name, which two
         * arbiters can share.
         */
        panel: d.panel.map((id) => ({ id, handle: store.getArbiter(id)?.handle ?? id })),
        /* The other side of the story, shown to everyone — not just the
           panel. A record a reader cannot see is not a public record. */
        statements: store.statementsFor(d.id).map((st) => ({
          id: st.id,
          account: st.account,
          handle: st.handle,
          role: st.role,
          body: st.body,
          evidence: st.evidence,
          filedAt: new Date(st.filedAt).toISOString(),
        })),
        votes: store.votesFor(d.id).map((v) => ({
          arbiter: store.getArbiter(v.arbiterId)?.handle ?? v.arbiterId,
          verdict: v.verdict,
          reasoning: v.reasoning,
          /* The share this arbiter named, not the panel's result — shown
             beside their ruling so a reader sees the spread the median came
             from rather than only the number it produced. */
          splitBps: v.splitBps,
          at: new Date(v.castAt).toISOString(),
        })),
        /* The panel's divisor on a split. Null on release and refund, where
           it is not a question. */
        splitBps: d.outcome === "split" ? disputes.splitShareBps(store.votesFor(d.id)) : null,
        /* "contractor" | "client" | "arbiter" | null — advisory, see above. */
        yourRole: viewerSeat && d.panel.includes(viewerSeat)
          ? "arbiter"
          : viewerAccount
            ? disputes.sideOf(d, viewerAccount)
            : null,
      })),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/disputes") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      const d = await disputes.raiseDispute(
        {
          escrowId: String(b.escrowId ?? ""),
          milestoneIndex: Number(b.milestoneIndex ?? 0),
          raisedBy: b.raisedBy ?? "patron",
          raisedByAddress: b.raisedByAddress ?? null,
          reason: String(b.reason ?? ""),
          contractorAddress: b.contractorAddress ?? null,
          clientAddress: b.clientAddress ?? null,
        },
        (reasoning, target) =>
          store.recordDecision({
            id: randomUUID(),
            taskId: "",
            type: "dispute_raised",
            reasoning,
            target,
            timestamp: Date.now(),
          }),
      );
      /*
       * Tell both sides. Nothing did.
       *
       * Patron messages a freelancer when they are hired, when work is
       * approved, when a revision is wanted and when they are paid — and
       * said nothing at all when their delivery went to a panel. That is the
       * one moment with a CLOSING WINDOW: the record shuts the instant the
       * first arbiter signs, so somebody who was not told has lost their
       * chance to answer rather than merely been left uninformed.
       *
       * Fire-and-forget: a Telegram outage must not fail the dispute that
       * was already raised.
       */
      {
        const where = `\n\nAdd your account of what happened: ${DISPUTES_URL}`;
        const openNote =
          `⚖️ A dispute was raised on commission ${d.escrowId}.\n\n` +
          `"${telegram.esc(d.reason)}"\n\n` +
          `Three verified arbiters were drawn by a Concordium block hash — Patron does not pick them and does ` +
          `not vote. The money stays locked until they report.\n\n` +
          `⏳ You can put your side on the record until the FIRST ruling is signed. After that it closes.` +
          where;
        notifyAddress({
          address: d.contractorAddress,
          kind: "dispute",
          title: `A dispute was raised on commission ${d.escrowId}`,
          body: openNote,
          href: "/disputes",
          escrowId: d.escrowId,
        });
        notifyAddress({
          address: d.clientAddress,
          kind: "dispute",
          title: `A dispute was raised on commission ${d.escrowId}`,
          body: openNote,
          href: "/disputes",
          escrowId: d.escrowId,
        });
        /* The client may be an agent with no worker row; Telegram still tries. */
        void telegram.notifyClientForEscrow(d.escrowId, openNote);

        /*
         * Tell the panel it IS the panel.
         *
         * Nothing did. Three arbiters were drawn by a block hash and then
         * left to discover it by opening a page they had no reason to open.
         * A panel that does not know it has been seated never rules, and the
         * escrow stays locked while everyone waits for everyone else.
         */
        for (const arbiterId of d.panel) {
          const a = store.getArbiter(arbiterId);
          const w = a?.workerId ? store.getWorker(a.workerId) : null;
          notifyAddress({
            address: w?.walletAddress,
            kind: "panel",
            title: `You were drawn onto a dispute panel — commission ${d.escrowId}`,
            body:
              `You are one of three arbiters on this dispute. You were not chosen: the draw was seeded by ` +
              `Concordium block ${(d.seedBlockHash ?? "").slice(0, 16)}…, and anyone can recompute it.\n\n` +
              `Read both sides on the record, then rule and sign it with the Concordium account you proved. ` +
              `Your reasoning is published beside the money.`,
            href: "/disputes",
            escrowId: d.escrowId,
          });
        }
      }

      return json(res, 200, d);
    } catch (err: any) {
      /*
       * Too few arbiters is a 409, not a 500. It means the panel could not be
       * seated, which is a state of the world the caller can act on by
       * enrolling more — not something that went wrong inside Patron.
       */
      if (err instanceof disputes.NotEnoughArbiters) {
        /* Its message names the numbers; clientError would discard them. */
        console.error("[api]", err.message);
        return json(res, 409, { error: err.message, eligible: err.eligible, needed: err.needed });
      }
      return json(res, 400, { error: clientError(err) });
    }
  }

  /**
   * File a signed statement on a dispute. See disputes/service.ts for why
   * this is not restricted to the two named parties.
   */
  if (req.method === "POST" && url.pathname === "/api/disputes/statement") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      if (!b.disputeId || !b.account || !b.challenge || !b.signature) {
        return json(res, 400, { error: "disputeId, account, challenge and signature are all required" });
      }
      const st = await disputes.fileStatement({
        disputeId: String(b.disputeId),
        account: String(b.account),
        body: String(b.body ?? ""),
        evidence: b.evidence,
        challenge: String(b.challenge),
        signature: b.signature,
      });
      /*
       * A statement is only half a conversation until the other side knows
       * it exists. Tell them, and tell the panel — they are the ones who
       * have to read it before they rule, and the record closes the moment
       * one of them signs.
       */
      {
        const d = store.getDispute(st.disputeId);
        if (d) {
          const who = st.handle ?? st.role;
          const other = st.role === "contractor" ? d.clientAddress : d.contractorAddress;
          notifyAddress({
            address: other,
            kind: "dispute",
            title: `The ${st.role} filed a statement on commission ${d.escrowId}`,
            body: `"${st.body.slice(0, 400)}"\n\nYou can answer it until the first ruling is signed.`,
            href: "/disputes",
            escrowId: d.escrowId,
          });
          for (const arbiterId of d.panel) {
            const a = store.getArbiter(arbiterId);
            const w = a?.workerId ? store.getWorker(a.workerId) : null;
            notifyAddress({
              address: w?.walletAddress,
              kind: "panel",
              title: `New evidence on commission ${d.escrowId}`,
              body: `${who} (the ${st.role}) added their account of what happened. Read it before you rule.`,
              href: "/disputes",
              escrowId: d.escrowId,
            });
          }
        }
      }

      return json(res, 200, st);
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  /**
   * The exact text an arbiter must sign for a ruling.
   *
   * The client could build this string itself, but then two copies of the
   * format would have to stay identical forever, and the day they drifted
   * every ruling would fail to verify — or worse, verify against the wrong
   * text. The server owns the format and hands it over; the browser signs
   * what it is given and sends it back to be checked against a fresh
   * construction of the same thing.
   */
  /* ── Removing an arbiter ───────────────────────────────────────────────
     The pool removes its own. Patron is not in this loop at all: an agent
     able to unseat the judges of disputes over money it holds has taken
     back the power the panel exists to give away. */

  /**
   * Patron's own identity on Concordium, read from the chain.
   *
   * The strongest Concordium claim this project makes — that the agent is
   * itself registered, badged, and bound to the wallet that pays people —
   * lived only in the README. Someone browsing the app, or watching a demo
   * of it, saw no evidence of any of it. A registry integration nobody can
   * see is, to a reader, the same as one that is not there.
   *
   * Verified live rather than printed from config: the badge is checked
   * against the Agent Registry on every call, so this panel says what the
   * chain says today, not what was true when it was written.
   */
  if (req.method === "GET" && url.pathname === "/api/agent/identity") {
    const badge = process.env.CONCORDIUM_BADGE?.trim() || "JyP9X1292fn3vnWcEyqnn";
    let checked: Awaited<ReturnType<typeof concordium.checkBadge>> | null = null;
    try {
      checked = await concordium.checkBadge(badge);
    } catch (err) {
      console.error("[identity] badge check failed:", err instanceof Error ? err.message : err);
    }
    return json(res, 200, {
      agentId: process.env.CONCORDIUM_AGENT_ID?.trim() || "1701",
      badge,
      registry: process.env.CONCORDIUM_CIS8004?.trim() || "12802,0",
      cis8: process.env.CONCORDIUM_CIS8?.trim() || "12801,0",
      network: concordium.network,
      arcWallet: process.env.CIRCLE_WALLET_ADDRESS ?? null,
      arcChainId,
      /* null when the registry could not be reached — the page says
         "could not reach" rather than quietly showing a stale yes. */
      verdict: checked?.verdict ?? null,
      ownerAccount: checked?.ownerAccount ?? null,
      agentWallet: checked?.agentWallet ?? null,
      agentUri: checked?.agentUri ?? null,
      cardSha256: checked?.cardSha256 ?? null,
      onChainHash: checked?.onChainHash ?? null,
      hashMatches:
        checked?.cardSha256 && checked?.onChainHash
          ? checked.cardSha256.toLowerCase() === checked.onChainHash.toLowerCase()
          : null,
      reasons: checked?.reasons ?? ["could not reach the Concordium Agent Registry"],

      /*
       * The other half of the Concordium integration, and the half nothing in
       * the app mentioned: Patron SELLS over x402 on Concordium, priced in
       * CCD, with the facilitator paying the transaction fee. A buying agent
       * needs no CCD of its own. Surfaced for the same reason as the badge —
       * a capability nobody can see is one nobody can credit.
       */
      x402: {
        enabled: ccdx402.isConfigured(),
        route: ccdx402.ROUTE,
        priceMicroCcd: process.env.CONCORDIUM_X402_PRICE_MICROCCD?.trim() || "500000",
        payTo: process.env.CONCORDIUM_ACCOUNT?.trim() || null,
        facilitator:
          process.env.CONCORDIUM_X402_FACILITATOR_URL?.trim() ||
          "https://x402-facilitator.testnet.concordium.com",
        network: ccdx402.CCD_TESTNET_CAIP2,
        sponsored: true,
      },
    });
  }

  if (req.method === "GET" && url.pathname === "/api/arbiter/removals") {
    return json(res, 200, {
      removals: store.listRemovals(50).map((r) => {
        const t = disputes.tallyRemoval(r.id);
        const accused = store.getArbiter(r.arbiterId);
        return {
          id: r.id,
          arbiterId: r.arbiterId,
          arbiter: accused?.handle ?? r.arbiterId,
          arbiterActive: !!accused?.active,
          openedBy: store.getArbiter(r.openedBy)?.handle ?? r.openedBy,
          reason: r.reason,
          status: r.status,
          support: t.support,
          against: t.against,
          eligible: t.eligible,
          needed: t.needed,
          openedAt: new Date(r.openedAt).toISOString(),
          resolvedAt: r.resolvedAt ? new Date(r.resolvedAt).toISOString() : null,
          votes: store.removalVotesFor(r.id).map((v) => ({
            voter: store.getArbiter(v.voterId)?.handle ?? v.voterId,
            support: v.support,
            reasoning: v.reasoning,
            at: new Date(v.castAt).toISOString(),
          })),
        };
      }),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/arbiter/removals") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      const r = disputes.openRemoval({
        moverId: String(b.moverId ?? ""),
        arbiterId: String(b.arbiterId ?? ""),
        reason: String(b.reason ?? ""),
      });
      store.recordDecision({
        id: randomUUID(),
        taskId: "",
        type: "arbiter_removal_opened",
        reasoning:
          `${store.getArbiter(r.openedBy)?.handle ?? r.openedBy} moved to remove ` +
          `${store.getArbiter(r.arbiterId)?.handle ?? r.arbiterId} from the arbiter pool: "${r.reason}". ` +
          `The other arbiters decide; Patron has no vote and cannot unseat anyone.`,
        timestamp: Date.now(),
      });
      return json(res, 200, r);
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  /* The exact text to sign, served rather than rebuilt in the browser — the
     same reason as the ruling message: two copies of a format drift. */
  if (req.method === "POST" && url.pathname === "/api/arbiter/removals/message") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      return json(res, 200, {
        message: disputes.removalMessage(String(b.removalId ?? ""), !!b.support, String(b.challenge ?? "")),
      });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/arbiter/removals/vote") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      const out = await disputes.voteOnRemoval({
        removalId: String(b.removalId ?? ""),
        voterId: String(b.voterId ?? ""),
        support: !!b.support,
        reasoning: String(b.reasoning ?? ""),
        challenge: String(b.challenge ?? ""),
        signature: b.signature,
      });
      if (out.removal.status !== "open") {
        const accused = store.getArbiter(out.removal.arbiterId);
        store.recordDecision({
          id: randomUUID(),
          taskId: "",
          type: "arbiter_removal_resolved",
          reasoning:
            `Motion to remove ${accused?.handle ?? out.removal.arbiterId} ` +
            `${out.carried ? "CARRIED" : "was REJECTED"}: ${out.support} to remove, ${out.against} to keep, ` +
            `of ${out.eligible} eligible arbiters (${out.needed} needed). Every vote signed by a Concordium ` +
            `account. Patron had no vote.` +
            (out.vacated.length
              ? ` Open disputes left a seat short and needing a fresh draw: ${out.vacated.join(", ")}.`
              : ""),
          timestamp: Date.now(),
        });
        /* Tell the pool. A seat changing hands is everyone's business. */
        for (const a of store.listArbiters(true)) {
          const w = a.workerId ? store.getWorker(a.workerId) : null;
          notifyAddress({
            address: w?.walletAddress,
            kind: "panel",
            title: `Arbiter motion ${out.carried ? "carried" : "rejected"}: ${accused?.handle ?? ""}`,
            body: `${out.support} to remove, ${out.against} to keep, of ${out.eligible} eligible.`,
            href: "/disputes",
          });
        }
      }
      return json(res, 200, out);
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/disputes/vote/message") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      const message = disputes.voteMessage(
        String(b.disputeId ?? ""),
        b.verdict,
        String(b.challenge ?? ""),
        b.verdict === "split" ? Number(b.splitBps ?? disputes.DEFAULT_SPLIT_BPS) : null,
      );
      return json(res, 200, { message });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/disputes/vote") {
    try {
      const b = JSON.parse(await readBody(req)) as Record<string, any>;
      const out = await disputes.castVote({
        disputeId: String(b.disputeId ?? ""),
        arbiterId: String(b.arbiterId ?? ""),
        verdict: b.verdict,
        reasoning: String(b.reasoning ?? ""),
        challenge: String(b.challenge ?? ""),
        signature: b.signature,
        splitBps: b.splitBps,
      });
      const settled = disputes.settle(out.dispute.id, (reasoning, target) =>
        store.recordDecision({
          id: randomUUID(),
          taskId: "",
          type: "dispute_resolved",
          reasoning,
          target,
          timestamp: Date.now(),
        }),
      );
      /* The outcome, to both sides. A ruling nobody was told about is a
         ruling the parties learn by refreshing a page they may never open. */
      if (settled.outcome || settled.deadlocked) {
        const esc = settled.dispute.escrowId;
        const body = settled.outcome
          ? `⚖️ The panel has ruled on commission ${esc}: ${settled.outcome.toUpperCase()}.\n\n` +
            settled.rulings
              .map((r) => `• ${telegram.esc(r.arbiter)} voted ${r.verdict} — "${telegram.esc(r.reasoning)}"`)
              .join("\n") +
            `\n\nEvery vote was signed by the Concordium account that arbiter proved. The full record: ${DISPUTES_URL}`
          : `⚖️ The panel on commission ${esc} is deadlocked — no verdict has a majority. Patron will not break ` +
            `a tie in a dispute over money it is holding, so the escrow stays locked. ${DISPUTES_URL}`;
        const title = settled.outcome
          ? `The panel ruled on commission ${esc}: ${settled.outcome.toUpperCase()}`
          : `The panel on commission ${esc} is deadlocked`;
        notifyAddress({ address: settled.dispute.contractorAddress, kind: "dispute", title, body, href: "/disputes", escrowId: esc });
        notifyAddress({ address: settled.dispute.clientAddress, kind: "dispute", title, body, href: "/disputes", escrowId: esc });
        void telegram.notifyClientForEscrow(esc, body);
      }

      return json(res, 200, { tally: out.tally, outcome: settled.outcome, deadlocked: settled.deadlocked });
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  if (url.pathname === "/mcp") {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(mcpDescription());
    }
    if (req.method === "POST") {
      try {
        const raw = await readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        }
        const answer = await handleMcp(parsed);
        /*
         * A notification gets 202 and an empty body. Answering one with a
         * JSON-RPC envelope makes a conforming client treat the reply as
         * unsolicited and, in some, raise an error the caller never caused.
         */
        if (answer === null) {
          res.writeHead(202);
          return res.end();
        }
        return json(res, 200, answer);
      } catch (err) {
        return json(res, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: clientError(err) },
        });
      }
    }
  }

  /**
   * A paid verification report, settled in CCD over x402 on Concordium.
   *
   * Patron knows something no other agent does — whether the holder of an Arc
   * address has proved an identity, and what they proved. An agent about to
   * pay a stranger has a real reason to buy that, so it is sold rather than
   * given away, and the sale is the x402 integration rather than a toy
   * endpoint priced to satisfy a checklist.
   *
   * The buyer needs no CCD for gas: the facilitator sponsors the transaction.
   */
  if (req.method === "GET" && url.pathname === ccdx402.ROUTE) {
    const address = url.searchParams.get("address");
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      /* Reject a malformed request BEFORE quoting a price for it. */
      return json(res, 400, { error: "address must be an Arc address (0x…)" });
    }
    if (!ccdx402.isConfigured()) {
      return json(res, 503, {
        error:
          "Concordium payments are not configured on this deployment (facilitator key or payee account missing). " +
          "The same answer is free and unpaid at GET /api/verify/status?address=…",
      });
    }
    try {
      const paid = await ccdx402.applyPaywall(req, res);
      if (!paid) return; // 402 or an error has already been written

      const v = store.verificationForAddress(address);
      return json(res, 200, {
        address,
        state: !v ? "unknown_to_patron" : v.verified ? "verified" : "known_but_unverified",
        verified: !!v?.verified,
        concordiumAccount: v?.account ?? null,
        proved: v?.proved ?? [],
        verifiedAt: v?.at ? new Date(v.at).toISOString() : null,
        settledOn: "Concordium testnet, x402 exact scheme, sponsored",
      });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/verify/challenge") {
    try {
      const issued = await concordium.issueChallenge();
      return json(res, 200, {
        challenge: issued.challenge,
        blockHash: issued.blockHash,
        blockHeight: issued.blockHeight,
        expiresAt: issued.expiresAt,
        /* The wallet needs the statements to build a presentation. */
        statements: issued.statements,
        credentialStatement: concordium.buildCredentialStatement(issued.statements),
        network: concordium.network,
      });
    } catch (err) {
      /*
       * A node we cannot reach is our outage, not their failure, so this is a
       * 503 rather than a 400. The distinction reaches the user as "try again"
       * instead of "you did something wrong".
       */
      return json(res, 503, { error: `could not reach the Concordium node: ${clientError(err)}` });
    }
  }

  /**
   * Sign back in with the Concordium account you already proved.
   *
   * A worker's session is a UUID in the browser's localStorage and nothing
   * else, so clearing site data, switching browser or wiping a profile loses
   * the account AND the USDC in its wallet, with no way back. That is the
   * real exposure here — not impersonation, which was never possible, because
   * nothing in Patron looks a worker up by handle.
   *
   * The key is the account they already proved. No email, no password, no
   * personal data: Patron stores sentences about people, not people, and a
   * recovery mechanism is a poor reason to stop.
   *
   * Only verified workers can come back this way. Anyone who never verified
   * has nothing to prove control of, which is a real gap and is written down
   * rather than papered over.
   */
  if (req.method === "POST" && url.pathname === "/api/worker/recover") {
    try {
      const b = JSON.parse(await readBody(req)) as {
        account?: string;
        challenge?: string;
        signature?: unknown;
      };
      if (!b.account || !b.challenge || !b.signature) {
        return json(res, 400, { error: "account, challenge and signature are all required" });
      }

      /*
       * Signature FIRST, before any lookup. Checking whether the account has
       * workers before proving control would turn this into an oracle: post
       * an account, read the error, learn whether that person uses Patron.
       */
      const check = await concordium.verifySignedChallenge(b.account, b.signature as any, b.challenge);
      if (check.verdict === "unknown") {
        return json(res, 503, { error: `Could not reach Concordium to check the signature: ${check.reasons.join("; ")}` });
      }
      if (check.verdict !== "verified") {
        return json(res, 401, { error: `Signature did not verify against ${b.account}: ${check.reasons.join("; ")}` });
      }

      const found = store.workersByConcordiumAccount(b.account);
      if (found.length === 0) {
        return json(res, 404, {
          error:
            "That signature is valid, but no worker here has proved this account. If you joined and never " +
            "verified, there is nothing tying this account to that worker and it cannot be recovered this way.",
        });
      }

      /*
       * All of them, not the newest. One account can have verified several
       * workers — three did during testing — and silently returning whichever
       * sorts first would hand someone an account that is not the one they
       * meant. The chooser is the person who owns them.
       */
      return json(res, 200, {
        workers: found.map((w) => ({
          id: w.id,
          handle: w.handle,
          address: w.walletAddress,
          verifiedAt: w.verifiedAt,
        })),
      });
    } catch (err) {
      return json(res, 400, { error: clientError(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/verify/proof") {
    try {
      const b = JSON.parse(await readBody(req)) as {
        workerId?: string;
        challenge?: string;
        presentation?: unknown;
        account?: string;
        signature?: unknown;
        badge?: string;
      };
      if (!b.workerId || !b.challenge || !b.presentation || !b.account || !b.signature) {
        return json(res, 400, {
          error:
            "workerId, challenge, account, signature and presentation are all required — " +
            "the signature and the proof must answer the SAME challenge, or they are two facts about two possibly different people",
        });
      }
      const worker = store.getWorker(b.workerId);
      if (!worker) return json(res, 404, { error: "no such worker" });

      const result = await concordium.verifyIdentity({
        account: b.account,
        signature: b.signature as any,
        presentation: b.presentation as any,
        challenge: b.challenge,
      });

      if (result.verdict === "unknown") {
        /*
         * 503, and nothing written. "We could not check" must never be
         * persisted as "checked and failed" — that row would then be read by
         * the scorer as a finding about this person for as long as it sat
         * there.
         */
        return json(res, 503, { verdict: result.verdict, reasons: result.reasons });
      }
      if (result.verdict !== "verified") {
        return json(res, 400, { verdict: result.verdict, reasons: result.reasons });
      }

      /*
       * An optional badge is verified before it is stored, never on the
       * client's word. An unverifiable badge does not sink the verification —
       * the identity proof stands on its own — it simply is not recorded.
       */
      let badge: string | null = null;
      const badgeNotes: string[] = [];
      if (b.badge) {
        const checked = await concordium.checkBadge(b.badge);
        if (checked.verdict === "verified") badge = checked.badge;
        else badgeNotes.push(`badge not recorded: ${checked.reasons.join("; ")}`);
      }

      store.setWorkerVerification(worker.id, {
        account: b.account,
        badge,
        proved: result.proved,
      });

      store.recordDecision({
        id: randomUUID(),
        taskId: "",
        type: "application_scored",
        reasoning:
          `Concordium identity verified for ${worker.handle}: ${result.proved.join("; ")}. ` +
          `Challenge anchored at block height ${result.blockHeight}. No personal attribute was revealed or stored.` +
          (badgeNotes.length > 0 ? ` (${badgeNotes.join("; ")})` : ""),
        target: worker.walletAddress ?? worker.id,
        timestamp: Date.now(),
      });

      return json(res, 200, { verdict: "verified", proved: result.proved, badge, notes: badgeNotes });
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  /** What Patron knows about a worker's identity. Read-only, no attributes. */
  if (req.method === "GET" && url.pathname === "/api/verify/status") {
    const id = url.searchParams.get("workerId");
    const address = url.searchParams.get("address");
    if (!id && !address) return json(res, 400, { error: "workerId or address is required" });
    const worker = id ? store.getWorker(id) : address ? store.getWorkerByAddress(address) : null;
    if (!worker) return json(res, 200, { known: false, verified: false });
    return json(res, 200, {
      known: true,
      verified: worker.verifiedAt !== null && worker.concordiumAccount !== null,
      account: worker.concordiumAccount,
      badge: worker.concordiumBadge,
      verifiedAt: worker.verifiedAt,
      proved: worker.verifiedProved,
      required: config.requireConcordiumVerification,
    });
  }

  if (req.method === "POST" && url.pathname === "/api/worker/apply") {
    try {
      const b = JSON.parse(await readBody(req)) as {
        workerId?: string;
        escrowId?: string;
        coverLetter?: string;
        proposedTimelineDays?: number;
        portfolioUrl?: string;
      };
      if (!b.workerId || !b.escrowId || !b.coverLetter) {
        return json(res, 400, { error: "workerId, escrowId and coverLetter are required" });
      }
      const result = await workers.apply(b.workerId, b.escrowId, b.coverLetter, b.proposedTimelineDays, b.portfolioUrl);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/worker/submit") {
    try {
      const b = JSON.parse(await readBody(req)) as {
        workerId?: string;
        escrowId?: string;
        milestoneIndex?: number;
        description?: string;
      };
      if (!b.workerId || !b.escrowId || !b.description) {
        return json(res, 400, { error: "workerId, escrowId and description are required" });
      }
      // milestoneIndex stays honoured when a caller genuinely means a specific
      // stage, but is no longer defaulted to 0 — undefined lets the service pick
      // the stage that actually needs delivering.
      const result = await workers.submit(b.workerId, b.escrowId, b.description, b.milestoneIndex);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/worker/withdraw") {
    try {
      const b = JSON.parse(await readBody(req)) as { workerId?: string; destination?: string; amountUsdc?: string };
      if (!b.workerId || !b.destination) return json(res, 400, { error: "workerId and destination are required" });
      const result = await workers.withdraw(b.workerId, b.destination as `0x${string}`, b.amountUsdc);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 500, { error: clientError(err) });
    }
  }

  res.writeHead(404).end("not found");
});

server.listen(PORT, () => {
  console.log(`\n  🏰 Patron daemon listening on http://localhost:${PORT}`);
  console.log(`     POST /api/hire       (x402-gated — AI agents)`);
  console.log(`     POST /api/instruct   (human front door)`);
  console.log(`     GET  /events         (SSE — command center)\n`);
});

// ── Background poller: applications → hire, submissions → review ──────────
/**
 * SecureFlow's two status enums, by name, read off the deployed source.
 *
 *   enum EscrowStatus    { Pending, InProgress, Released, Refunded, Disputed, Expired, Cancelled }
 *   enum MilestoneStatus { NotStarted, Submitted, Approved, Rejected, Disputed, ProposalPending }
 *
 * This block used to say the ordering was "assumed ... confirm against the live
 * contract before the demo", and the confirming never happened. It cost us:
 * CHAIN_STATUS_TO_TASK below had drifted into a hybrid of two different
 * orderings, mapping 5 to "refunded" when 5 is Expired — recording money as
 * returned while the escrow still held it. That is bug #61 exactly, in the one
 * function written to prevent it.
 *
 * So the numbers are written once, here, beside the names they stand for, and
 * nothing downstream spells a status as a bare integer. An enum that is
 * reordered in the contract now breaks a name rather than silently changing
 * which escrows a sweep acts on.
 */
const ESCROW = {
  Pending: 0,
  InProgress: 1,
  Released: 2,
  Refunded: 3,
  Disputed: 4,
  Expired: 5,
  Cancelled: 6,
} as const;

const MILESTONE = {
  NotStarted: 0,
  Submitted: 1,
  Approved: 2,
  Rejected: 3,
  Disputed: 4,
  ProposalPending: 5,
} as const;

/**
 * A milestone as the CONTRACT returns it, which is the shape the poller now
 * reads. Only the fields the poller actually uses are named — the struct has
 * sixteen, and listing the rest here would be a second place to keep in sync
 * with Solidity for no benefit.
 */
interface ChainMilestone {
  amount: bigint;
  /** The freelancer's submission text — overwritten each time they submit. */
  description: string;
  /** The client's original requirements, set at creation and never overwritten. */
  requirements: string;
  status: number;
  submittedAt: bigint;
  approvedAt: bigint;
}

const MILESTONE_SUBMITTED = MILESTONE.Submitted;
const MILESTONE_APPROVED = MILESTONE.Approved;
const MILESTONE_DISPUTED = MILESTONE.Disputed;
const ESCROW_RELEASED = ESCROW.Released;
const ESCROW_DISPUTED = ESCROW.Disputed;

/**
 * Which milestone reviews have actually COMPLETED.
 *
 * This was an in-memory Set marked BEFORE the review ran — the identical
 * mistake already fixed for application scoring below, still live on the path
 * that decides whether someone gets paid. A review that threw (a rate limit, a
 * timeout) had its key recorded anyway, so the submission was never looked at
 * again: the freelancer delivered real work, the guild master hit a 429 once,
 * and the job sat "active" forever with the money locked. On a tight token
 * budget that is not an edge case, it is the expected path.
 *
 * Now: persisted like every other poller marker, written only on success, and
 * attempt-bounded so a genuinely poisonous submission (one too large for the
 * model, say) gives up instead of retrying every 15 seconds forever.
 */
const reviewDoneKey = (escrowId: string, index: number, submittedAt: string) => `milestone_reviewed:${escrowId}:${index}:${submittedAt}`;
const reviewTriesKey = (escrowId: string, index: number, submittedAt: string) => `milestone_review_tries:${escrowId}:${index}:${submittedAt}`;
const MAX_REVIEW_ATTEMPTS = 5;

// Last application count Patron has actually SCORED for a given job. Without this,
// a job with zero (or unchanged) applicants gets re-queried and re-scored every
// 15s forever — burning LLM calls for nothing and flooding the command center
// with the same "no suitable applicant" notification on a loop. Only re-run
// reviewApplications when the applicant count has actually grown since last check.
//
// PERSISTED, not a Map: as an in-memory Map this survived only until the next
// restart, so every redeploy re-scored every open job's applicants from scratch.
// Escrow #31 ended up with 27 decision rows for 3 applicants — the same verdicts
// repeated — and each repeat was a real LLM call on a job that was already done.
const scoredCountKey = (escrowId: string) => `scored_applications:${escrowId}`;

/**
 * Rate the freelancer on-chain once a job finishes.
 *
 * This is what makes Patron's reputation REAL rather than derived. Anyone can
 * compute a reputation score from their own database and call it behaviour-based;
 * SecureFlow's submitRating puts it on the contract, where it is readable by
 * anyone — including SecureFlow's own dApp and any future client — and cannot be
 * quietly recalculated to flatter us.
 *
 * The score isn't invented: it comes from the review scores the guild master
 * actually produced for this job's milestones, mapped from 0–100 onto the
 * contract's 1–5. A job that needed two revisions genuinely earns a lower rating
 * than one accepted first time, and that difference is now permanent and public.
 *
 * Never fatal: the money is already paid by this point, and failing to record a
 * rating must not look like a failed payout.
 */
async function rateFreelancer(escrowId: string, brief: { milestones?: unknown[] }): Promise<void> {
  try {
    const hire = store
      .listDecisions(300)
      .find((d: { task_id?: string; type?: string; target?: string }) => d.task_id === escrowId && d.type === "applicant_accepted" && d.target);
    if (!hire?.target) return;

    const reviews = store
      .listDecisions(300)
      .filter((d: { task_id?: string; type?: string }) => d.task_id === escrowId && (d.type === "work_approved" || d.type === "work_rejected"));
    const rejections = reviews.filter((r: { type?: string }) => r.type === "work_rejected").length;
    const milestones = Array.isArray(brief?.milestones) ? brief.milestones.length : 1;

    // Five stars for clean acceptance, one star off per revision round needed.
    const score = Math.max(1, 5 - rejections);
    const review =
      rejections === 0
        ? `All ${milestones} milestone(s) accepted first time against the acceptance brief.`
        : `Completed after ${rejections} revision round(s); all ${milestones} milestone(s) ultimately accepted.`;

    const txHash = await secureflow.submitRating(BigInt(escrowId), score, review);
    console.log(`[rating] ${hire.target} rated ${score}/5 for escrow ${escrowId} (${txHash})`);
    broadcast({
      type: "task_completed",
      message: `On-chain rating recorded: ${score}/5 — ${review}`,
      escrowId,
      txHash,
      timestamp: Date.now(),
    });
  } catch (err) {
    console.warn(`[rating] could not record rating for escrow ${escrowId} (non-fatal):`, err instanceof Error ? err.message : err);
  }
}

/** Treasury balance as a number, for measuring what a cancellation actually returned. */
async function treasuryBalance(): Promise<number> {
  const pub = createPublicClient({ chain: arcTestnet, transport: viemHttp(rpcUrl) });
  const wei = await pub.getBalance({ address: config.circleWalletAddress as `0x${string}` });
  return Number(formatEther(wei));
}

/** True while every task in a pass is failing — i.e. the subgraph is unreachable. */
let pollerDegraded = false;
let degradedStreak = 0;
let healthyStreak = 0;
/** True once the LLM has reported a rate limit, so the warning is sent once, not every 15s. */
let llmExhausted = false;

/**
 * Wall-clock time until which LLM-backed poller work is skipped.
 *
 * Without this, a rate limit turns into a self-inflicted denial of service: the
 * poller wakes every 15s, fires another ~5k-token scoring request at an API
 * that just said no, and burns through the per-minute allowance as well as the
 * daily one — so the budget never gets a chance to recover and the logs fill
 * with the same 429. Observed live on production.
 *
 * Groq tells us exactly how long to wait ("Please try again in 29.34s"), so we
 * honour that when present and fall back to a conservative default when not.
 */
let llmCooldownUntil = 0;

function noteLlmRateLimit(message: string): void {
  const retryIn = message.match(/try again in ([\d.]+)s/i);
  const seconds = retryIn?.[1] ? Number(retryIn[1]) : NaN;
  // A per-minute limit clears in seconds; an exhausted DAILY budget does not,
  // and retrying it every minute all day is pointless noise.
  const isDaily = /per day|TPD|daily/i.test(message);
  const waitMs = Number.isFinite(seconds) && !isDaily ? Math.max(seconds * 1000, 5_000) : isDaily ? 15 * 60_000 : 60_000;
  llmCooldownUntil = Date.now() + waitMs;
  // Share it, so the people waiting on a decision can be told rather than left
  // watching silence.
  setLlmPausedUntil(llmCooldownUntil);
  console.warn(`[poller] LLM rate-limited — pausing LLM work for ${Math.round(waitMs / 1000)}s`);
}

/**
 * Sweep jobs stranded mid-brief.
 *
 * runHireFlow marks its own failures, but only when it catches one — a daemon
 * killed or redeployed between "insert the row" and "open the escrow" leaves a
 * row in `briefing` that nothing will ever move on. It then counts as in-progress
 * forever and quietly overstates how much live work there is.
 *
 * This was originally a one-time repair, which was the wrong shape: it fixed the
 * rows that existed that day and did nothing about the next one, and production
 * grew a fresh stranded row within hours. A recurring condition needs a recurring
 * sweep.
 */
function sweepStrandedBriefs(): void {
  const cutoff = Date.now() - 10 * 60_000;
  for (const t of store.listTasks(100)) {
    if (t.status === "briefing" && !t.escrowId && t.createdAt < cutoff) {
      store.updateTaskStatus(t.id, "failed");
      console.log(`[poller] marked stranded brief ${t.id} as failed (no escrow after 10 minutes)`);
    }
  }
}

/**
 * Return the budget on commissions nobody ever qualified for.
 *
 * Without this a job that attracts only weak applicants stays open forever with
 * the money locked: production had one sitting at 66 hours, scored fifteen times
 * as new applicants trickled in, none reaching the bar. Nothing was wrong, and
 * nothing would ever happen.
 *
 * Tied to the client's own deadline rather than an arbitrary timer — once the
 * duration they asked for has passed, the work cannot be delivered on time
 * anyway, so holding their money serves nobody. Same principle as the refund
 * path: money nobody earned goes back.
 *
 * Deliberately only touches jobs still at "posted". The moment a freelancer is
 * hired their claim on the escrow is exactly what makes Patron worth trusting.
 */
/**
 * How much of an escrow is genuinely still at stake, in USDC.
 *
 * NOT `totalAmount`. That field is the ORIGINAL budget and is never decremented
 * — #58 completed and paid its full $10 and still reports totalAmount $10.00.
 * Gating on it would have escalated finished, fully-paid commissions to a human
 * arbiter, which is the same mistake in a new costume: reading a field that
 * looks like an answer to a question it does not answer.
 *
 * Milestone status is the truth. Anything not APPROVED still holds its value.
 */
async function unresolvedValue(escrowId: string): Promise<number> {
  try {
    const ms = (await secureflow.getMilestones(BigInt(escrowId))) as { amount?: bigint; status?: number | bigint }[];
    if (!Array.isArray(ms) || !ms.length) return 0;
    return ms
      .filter((m) => Number(m.status ?? 0) !== MILESTONE_APPROVED)
      .reduce((sum, m) => sum + Number(m.amount ?? 0n) / 1e6, 0);
  } catch {
    return 0; // cannot read it, do not act on it
  }
}

/** Last cancel attempt per escrow, so a permanently-blocked one is not retried every 15s. */
const cancelAttemptedAt = new Map<string, number>();
const CANCEL_RETRY_MS = 30 * 60 * 1000;

async function sweepExpiredCommissions(): Promise<void> {
  for (const task of store.listTasks(200)) {
    if (!task.escrowId || !task.briefJson) continue;
    // Another network's escrow id names a different job here, or none. See store.isOnCurrentChain.
    if (!store.isOnCurrentChain(task)) continue;

    /**
     * Ask the CHAIN who was hired, not our own status column.
     *
     * This used to require `task.status === "posted"`, and that one filter cost
     * real money. Rows drift — a job that was never hired sat as "active" in the
     * database, so the sweep skipped it, the deadline passed, the contract moved
     * it to EXPIRED, and by the time anything noticed, cancelJob no longer
     * worked. Twelve un-hired commissions reached that state holding $79.60.
     *
     * cancelJob is only available while nobody is assigned (the contract says
     * CannotCancelAssignedJob otherwise) and before expiry closes it off. That
     * is a narrow window, and hitting it reliably means acting on what the
     * contract says right now rather than on a status we may have mislabelled.
     */
    let brief: { durationDays?: number; title?: string };
    try {
      brief = JSON.parse(task.briefJson);
    } catch {
      continue;
    }
    const days = Number(brief.durationDays ?? 0);
    if (!days) continue;
    if (Date.now() < task.createdAt + days * 86_400_000) continue;

    const lastTry = cancelAttemptedAt.get(task.escrowId) ?? 0;
    if (Date.now() - lastTry < CANCEL_RETRY_MS) continue;

    // The chain is the authority on both questions: is there money, and is
    // anyone assigned to it.
    let onChain: { beneficiary?: string; totalAmount?: bigint };
    try {
      onChain = (await secureflow.getEscrow(BigInt(task.escrowId))) as { beneficiary?: string; totalAmount?: bigint };
    } catch {
      continue;
    }
    // Someone is assigned — cancelling is not ours to do. That path is
    // sweepOverdueCommissions, which escalates to a human instead.
    if (!/^0x0{40}$/i.test(onChain.beneficiary ?? "")) continue;
    // Milestone status, never totalAmount — see unresolvedValue().
    if ((await unresolvedValue(task.escrowId)) <= 0.000001) continue;

    cancelAttemptedAt.set(task.escrowId, Date.now());

    try {
      const txHash = await secureflow.cancelJob(BigInt(task.escrowId));
      store.updateTaskStatus(task.id, "cancelled", task.escrowId);
      console.log(`[poller] expired unfilled commission ${task.escrowId} cancelled, budget returned (${txHash})`);
      broadcast({
        type: "task_completed",
        message: `"${brief.title ?? "Commission"}" reached its deadline without a suitable applicant — the budget has been returned in full.`,
        escrowId: task.escrowId,
        txHash,
        timestamp: Date.now(),
      });
    } catch (err) {
      console.warn(`[poller] could not cancel expired ${task.escrowId}:`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Reclaim escrows that were abandoned mid-job.
 *
 * sweepExpiredCommissions only touches commissions still at "posted" — nobody
 * hired, nothing at stake. That was the right rule and it left a real hole:
 * once a freelancer IS hired and then walks away, or an arbiter settles one
 * milestone of two and the rest is never delivered, SecureFlow correctly
 * refuses cancelJob (their claim on the escrow is the whole product) and
 * nothing else ever ran.
 *
 * Escrow #56 is the live example: $2.50 for an undelivered milestone, locked,
 * with no code path anywhere that would ever release it. The contract has the
 * answer — emergencyRefundAfterDeadline, callable by the depositor once the
 * deadline plus a 30-day grace has passed — and it was exported here and never
 * called. So the honest answer to "what happens on the 6th of October" was
 * "nothing, forever". Now it is swept.
 *
 * The pre-filter is deliberately local. Reading every escrow from the chain on
 * a 15-second poll would be enormous; a job cannot possibly be eligible before
 * its own duration plus the grace period has elapsed, and that is answerable
 * from the row itself at zero cost.
 */
const EMERGENCY_GRACE_DAYS = 30;

/**
 * Last reclaim attempt per escrow, so a locked one is not retried every 15s.
 *
 * The sweep now asks the contract instead of pre-judging with a status enum,
 * which is correct — but it means an escrow that is genuinely not yet
 * reclaimable reverts on every pass. Once an hour is plenty for something whose
 * unlock date is measured in weeks, and it keeps a real failure visible in the
 * log instead of buried under thousands of expected ones.
 */
const reclaimAttemptedAt = new Map<string, number>();
const reclaimFailures = new Map<string, number>();
const RECLAIM_RETRY_MS = 60 * 60 * 1000;
const RECLAIM_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000;

/**
 * Back off on repeated refusals — but never give up on one.
 *
 * Scanning the chain rather than our own table means seeing every escrow that
 * still holds value, including ~22 whose reclaim the contract currently
 * refuses. Retrying each hourly would bury a genuine failure under a thousand
 * expected ones.
 *
 * Doubling to a daily ceiling rather than excluding them, because "the contract
 * says no today" is not "the contract will always say no" — a status can
 * change, a window can open, and a permanent exclusion list is how money gets
 * quietly abandoned. This is the same reasoning that made the sweep stop
 * filtering on status in the first place.
 */
function reclaimDueAt(escrowId: string): number {
  const last = reclaimAttemptedAt.get(escrowId) ?? 0;
  const fails = reclaimFailures.get(escrowId) ?? 0;
  return last + Math.min(RECLAIM_RETRY_MS * 2 ** fails, RECLAIM_MAX_BACKOFF_MS);
}

/**
 * Full chain scans are expensive; escrows unlock on a 30-day clock, so hourly
 * is far more often than anything can change.
 */
let lastFullEscrowScan = 0;
const FULL_SCAN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Which escrow ids to sweep — asked of the CONTRACT, not of our database.
 *
 * The third and last version of one recurring mistake. This sweep used to
 * iterate store.listTasks(), so it could only ever reclaim escrows we happened
 * to have a task row for. Four escrows on testnet (#20, #21, #39, #54, $4.40)
 * had no row at all — created before the tasks table existed — and were
 * therefore invisible to every sweep forever, while the contract would have
 * refunded all four on request.
 *
 * Our database records what Patron DID. The contract records what EXISTS. For
 * "is there money of ours still locked up", only the second is authoritative,
 * and a row in our table is not a precondition for money being real.
 */
async function escrowIdsToSweep(): Promise<string[]> {
  const fromDb = store
    .listTasks(300)
    // Ids from another network point at someone else's escrow here, or at
    // nothing. The chain enumeration below is already scoped to this contract.
    .filter(store.isOnCurrentChain)
    .map((t) => t.escrowId)
    .filter((id): id is string => !!id);

  if (Date.now() - lastFullEscrowScan < FULL_SCAN_INTERVAL_MS) return fromDb;

  try {
    const next = await secureflow.nextEscrowId();
    lastFullEscrowScan = Date.now();
    const all = Array.from({ length: Number(next) }, (_, i) => String(i));
    return [...new Set([...all, ...fromDb])];
  } catch {
    return fromDb; // chain unreachable — fall back to what we know
  }
}

async function sweepStrandedEscrows(): Promise<void> {
  for (const escrowId of await escrowIdsToSweep()) {
    // A task row is a convenience here, never a requirement.
    const task = store.listTasks(300).find((t) => t.escrowId === escrowId) ?? {
      id: `orphan:${escrowId}`,
      escrowId,
      briefJson: null,
      createdAt: 0,
      clientAddress: null,
      status: "unknown",
    } as unknown as store.TaskRow;

    /**
     * Do NOT filter on our own status, and do NOT filter on the chain's.
     *
     * Both were wrong, and an audit found $32 that would have been lost to it:
     *
     *   #26  chain PENDING (hired, never started)   $1.00   db "active"
     *   #51  chain PENDING (hired, never started)   $0.50   db "active"
     *   #61  chain EXPIRED, nobody ever hired       $30.00  db "cancelled"
     *
     * The old code skipped anything the DB called cancelled — #61 was recorded
     * cancelled while the contract still held thirty dollars — and skipped any
     * chain status other than ACTIVE, which excluded both PENDING and EXPIRED.
     * All three were invisible to every sweep, permanently.
     *
     * The only authority on whether money can be reclaimed is the contract. It
     * reverts harmlessly when the answer is no, so ASK IT rather than
     * pre-judging with a status enum we have twice mapped incorrectly.
     */
    // Cheap local gate: nothing can possibly be eligible before its own grace
    // period has elapsed, and this costs no RPC. Deliberately generous — it
    // ignores durationDays, which the old gate required and which is missing on
    // some rows.
    // Cheap local gate — skipped for orphans (createdAt 0), whose age we cannot
    // know locally and whose eligibility the chain deadline settles below.
    if (task.createdAt && Date.now() < task.createdAt + EMERGENCY_GRACE_DAYS * 86_400_000) continue;

    let brief: { title?: string } = {};
    try {
      brief = task.briefJson ? JSON.parse(task.briefJson) : {};
    } catch {
      /* a job with an unreadable brief still has money worth reclaiming */
    }

    try {
      const escrow = (await secureflow.getEscrow(BigInt(escrowId))) as {
        totalAmount?: bigint;
        deadline?: bigint;
        status?: number | bigint;
        depositor?: string;
      };
      // Only ever reclaim escrows this treasury funded. Scanning the whole
      // contract means seeing other people's escrows too.
      if ((escrow?.depositor ?? "").toLowerCase() !== config.circleWalletAddress.toLowerCase()) continue;
      // The one thing worth pre-checking: no money, nothing to do.
      if (!escrow?.totalAmount || escrow.totalAmount <= 0n) continue;
      const opensAt = Number(escrow.deadline ?? 0n) + EMERGENCY_GRACE_DAYS * 86_400;
      if (Math.floor(Date.now() / 1000) < opensAt) continue;

      if (Date.now() < reclaimDueAt(escrowId)) continue;
      reclaimAttemptedAt.set(escrowId, Date.now());

      // Measure what actually came back rather than assuming the face value —
      // same reason as the cancellation path.
      const before = await treasuryBalance();
      const txHash = await secureflow.emergencyRefundAfterDeadline(BigInt(escrowId));
      const recovered = Math.max(0, (await treasuryBalance()) - before);

      reclaimFailures.delete(escrowId);
      store.updateTaskStatus(task.id, "refunded", escrowId);
      if (task.clientAddress && recovered > 0.000001) {
        store.recordTreasuryEntry({
          id: randomUUID(),
          party: task.clientAddress,
          direction: "refund",
          amountUsdc: recovered.toFixed(6),
          txHash: `emergency-refund:${escrowId}`,
        });
      }
      console.log(`[poller] stranded escrow ${escrowId} reclaimed, $${recovered.toFixed(2)} returned (${txHash})`);

      const message = `"${brief.title ?? "Commission"}" was never finished. Its remaining $${recovered.toFixed(2)} has been released from escrow and is back in your Patron balance.`;
      broadcast({ type: "task_completed", message, escrowId: escrowId, txHash, timestamp: Date.now() });
      void telegram.notifyClientForEscrow(escrowId, `💸 <b>Escrow released.</b>\n\n${telegram.esc(message)}`);
    } catch (err) {
      // Reverts are expected — the contract is the authority on when a reclaim
      // is allowed. Logged at most hourly per escrow thanks to the cooldown.
      const fails = (reclaimFailures.get(escrowId) ?? 0) + 1;
      reclaimFailures.set(escrowId, fails);
      const msg = err instanceof Error ? err.message : String(err);
      // Only the first few are worth saying out loud; after that the backoff
      // speaks for itself.
      if (fails <= 3) {
        console.warn(`[poller] escrow ${escrowId} not yet reclaimable (attempt ${fails}): ${msg.split("\n")[0]}`);
      }
    }
  }
}

/**
 * Make our status follow the chain, not the other way round.
 *
 * An audit found rows that disagreed with the contract in ways that mislead
 * everyone reading them:
 *
 *   #56  db "completed"  chain ACTIVE, $3.75 still escrowed, milestone 2 never
 *        delivered — the client's page said finished while money sat locked
 *   #61  db "cancelled"  chain EXPIRED holding $30 — recorded as returned when
 *        nothing had been returned
 *
 * Both came from writing a status at the moment we *asked* for something rather
 * than when the chain agreed it happened. This corrects the record on every
 * pass. It never moves money — only what we claim about it.
 */
const CHAIN_STATUS_TO_TASK: Record<number, string> = {
  [ESCROW.Released]: "completed",
  [ESCROW.Refunded]: "refunded",
  [ESCROW.Disputed]: "disputed",
  [ESCROW.Expired]: "expired",
  [ESCROW.Cancelled]: "cancelled",
};

/**
 * The statuses that assert the money is no longer at stake.
 *
 * "expired" and "disputed" make no such claim — an escrow can sit in either
 * while still holding every cent — so they are safe to write whatever the
 * balance says. These three are not, and writing one while value is
 * outstanding is the lie reconcile exists to stop telling.
 */
const CLAIMS_SETTLED = new Set(["completed", "refunded", "cancelled"]);

async function reconcileTaskStatuses(): Promise<void> {
  for (const task of store.listTasks(200)) {
    if (!task.escrowId) continue;
    if (task.status === "briefing" || task.status === "failed") continue;
    // Another network's escrow id names a different job here, or none. See store.isOnCurrentChain.
    if (!store.isOnCurrentChain(task)) continue;
    try {
      const e = (await secureflow.getEscrow(BigInt(task.escrowId))) as { status?: number | bigint };
      if (!e || e.status === undefined) continue;
      const chain = Number(e.status);

      let want = CHAIN_STATUS_TO_TASK[chain];

      /*
       * Before claiming the money is settled, ask what is still at stake.
       *
       * This used to read `totalAmount`, which is the ORIGINAL budget and is
       * never decremented — so it was non-zero for every funded escrow that had
       * ever existed, and the guard it fed fired on all of them or none. The
       * question "is value still outstanding" has exactly one honest answer in
       * this contract, and it is the sum of the milestones that are not
       * Approved. That is what unresolvedValue reads.
       *
       * Only consulted when a settled claim is actually in play, since it costs
       * a second chain read per commission and reconcile walks 200 of them.
       */
      const settledClaim = CLAIMS_SETTLED.has(want ?? "") || CLAIMS_SETTLED.has(task.status);
      const outstanding = settledClaim ? await unresolvedValue(task.escrowId) : 0;

      if (settledClaim && outstanding > 0.000001) {
        // Something is still owed. Whatever the column says, this is not finished.
        want = chain === ESCROW.Disputed ? "disputed" : "active";
      }

      if (want && want !== task.status) {
        store.updateTaskStatus(task.id, want, task.escrowId);
        console.log(
          `[reconcile] escrow ${task.escrowId}: "${task.status}" → "${want}" ` +
            `(chain status ${chain}, $${outstanding.toFixed(2)} unresolved)`,
        );
      }
    } catch {
      // A chain read failing is not evidence about status. Leave the row alone.
    }
  }
}

/**
 * Escalate commissions that have run past their delivery window.
 *
 * "Overdue" was a label and nothing else. Nine commissions holding $79.60 sat
 * past their deadlines with no route to resolution: cancelJob reverts once a
 * freelancer has a claim, and emergencyRefundAfterDeadline needs another thirty
 * days. Money the client could not get back and nobody was working for.
 *
 * SecureFlow has raiseOverdueDispute for exactly this. It does NOT refund — it
 * hands the decision to a human arbiter, which is the right behaviour: a
 * freelancer who is late but delivered something should not be ruled against
 * automatically, and one who delivered nothing should not hold the money
 * hostage for a month.
 *
 * The grace period exists so a freelancer a few hours late is not disputed out
 * of the job. They are warned first, and only escalated if the grace elapses.
 */
const OVERDUE_GRACE_DAYS = Number(process.env.OVERDUE_GRACE_DAYS ?? 2);
const overdueHandled = new Set<string>();

async function sweepOverdueCommissions(): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);

  for (const task of store.listTasks(200)) {
    if (!task.escrowId || overdueHandled.has(task.escrowId)) continue;
    if (task.status === "cancelled" || task.status === "refunded" || task.status === "disputed") continue;
    // Another network's escrow id names a different job here, or none. See store.isOnCurrentChain.
    if (!store.isOnCurrentChain(task)) continue;

    try {
      const escrow = (await secureflow.getEscrow(BigInt(task.escrowId))) as {
        totalAmount?: bigint;
        deadline?: bigint;
        beneficiary?: string;
      };
      // No money at stake means nothing to argue about — and "at stake" is a
      // milestone question, not a totalAmount one. See unresolvedValue().
      const atStake = await unresolvedValue(task.escrowId);
      if (atStake <= 0.000001) continue;

      /**
       * NEVER dispute a job with no freelancer.
       *
       * A dispute is a conflict between two parties. Raising one against nobody
       * is meaningless on-chain and it reads terribly on a public ledger — an
       * earlier version of this sweep escalated twelve un-hired commissions and
       * turned a tidy board into a wall of disputes with no counterparty.
       *
       * An un-hired job is a CANCELLATION, and that is
       * sweepExpiredCommissions' job. This one only handles the real case: a
       * freelancer was hired, took the claim, and did not deliver.
       */
      if (/^0x0{40}$/i.test(escrow.beneficiary ?? "")) continue;

      const deadline = Number(escrow.deadline ?? 0n);
      if (!deadline || nowSec < deadline + OVERDUE_GRACE_DAYS * 86_400) continue;

      const brief = task.briefJson ? JSON.parse(task.briefJson) : {};
      const daysLate = Math.floor((nowSec - deadline) / 86_400);
      const held = atStake;

      const txHash = await secureflow.raiseOverdueDispute(
        BigInt(task.escrowId),
        `Delivery window passed ${daysLate} day(s) ago with $${held.toFixed(2)} still escrowed. ` +
          `Escalated automatically for a human arbiter to decide how the remaining balance should be settled.`,
      );

      overdueHandled.add(task.escrowId);
      store.updateTaskStatus(task.id, "disputed", task.escrowId);
      store.recordDecision({
        id: `overdue-dispute:${task.escrowId}`,
        taskId: task.escrowId,
        type: "escalated",
        reasoning:
          `This commission passed its ${brief.durationDays ?? "?"}-day delivery window ${daysLate} day(s) ago with ` +
          `$${held.toFixed(2)} still in escrow. Patron escalated it to a human arbiter rather than leaving the money ` +
          `locked — it cannot refund on its own, and waiting for the emergency window would take another month.`,
        target: store.hiredFor(task.escrowId) ?? undefined,
        timestamp: Date.now(),
      });

      console.log(`[poller] overdue commission ${task.escrowId} escalated after ${daysLate}d (${txHash})`);

      void telegram.notifyWorkerForEscrow(
        task.escrowId,
        `⏰ <b>This job passed its deadline.</b>\n\nIt has gone to a human arbiter to decide how the $${held.toFixed(2)} is settled. ` +
          `If you have delivered work, say so — the arbiter reads the whole trail.\n\nhttps://patron-guild.vercel.app/jobs/${task.escrowId}`,
      );
      void telegram.notifyClientForEscrow(
        task.escrowId,
        `⏰ <b>Your commission ran past its deadline.</b>\n\n${telegram.esc(brief.title ?? "It")} was due ${daysLate} day(s) ago with ` +
          `$${held.toFixed(2)} still escrowed, so it has gone to a human arbiter. Your money stays locked until they rule — ` +
          `Patron cannot release or reclaim it on its own.\n\nhttps://patron-guild.vercel.app/jobs/${task.escrowId}`,
      );
    } catch (err) {
      // Expected when the contract does not consider it overdue yet.
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[poller] could not escalate overdue ${task.escrowId}: ${msg.split("\n")[0]}`);
    }
  }
}

async function pollOnce() {
  sweepStrandedBriefs();
  await sweepExpiredCommissions();
  await sweepStrandedEscrows();
  await sweepOverdueCommissions();
  await reconcileTaskStatuses();
  /*
   * There used to be a `if (!isGraphConfigured()) return;` here.
   *
   * It made an unset GRAPH_URL stop hiring, reviewing and paying — the whole
   * agent — while the process stayed up, /healthz stayed green and the logs
   * said nothing. Now that applicants and milestones are read from the
   * contract, the subgraph is not required to run any of it, and a config gate
   * that can silently switch the product off is worse than the dependency it
   * was guarding.
   */
  // Everything the poller does downstream costs an LLM call. While the model is
  // rate-limited there is nothing useful to do, and trying anyway is what kept
  // the budget pinned at zero.
  if (Date.now() < llmCooldownUntil) return;
  // Filtered AFTER the fetch, so the window has to be wide enough to still
  // contain live work once finished jobs pile up in front of it. At 50 a busy
  // week would have pushed a genuinely active job out of the poller's sight and
  // frozen it — nothing would advance it, and nothing would say why.
  // "disputed" is included on purpose. It used to be terminal: once escalated,
  // the poller never looked at the job again, so when a human arbiter actually
  // RESOLVED it nothing noticed. The page kept saying "with a human arbiter"
  // forever, neither party was told the outcome, and the client's share of the
  // split never came back to their balance. Escalation is a handover, not an
  // ending — Patron still owes both sides the result.
  const tasks = store
    .listTasks(300)
    .filter((t) => t.escrowId && (t.status === "posted" || t.status === "active" || t.status === "disputed"))
    // Hiring, reviewing and paying all resolve the escrow id against the
    // configured contract. A row from another network would be scored, approved
    // and PAID against whatever job happens to hold that id here.
    .filter(store.isOnCurrentChain);
  let pollFailures = 0;

  for (const task of tasks) {
    if (!task.escrowId || !task.briefJson) continue;
    const brief = JSON.parse(task.briefJson);
    const escrowId = BigInt(task.escrowId);
    /** Attempt counter of a review in progress, so a rate limit can give it back. */
    let inFlightReview: string | null = null;

    try {
      if (task.status === "posted") {
        // Counted on the contract. This gate decides whether scoring runs at
        // all, so a subgraph that was lagging, or pointed at another
        // deployment, could hold a job at "no applications yet" indefinitely
        // while applicants sat on chain waiting to be judged.
        const currentCount = (await secureflow.getEscrowApplications(escrowId)).length;
        const lastScored = store.getPollerInt(scoredCountKey(task.escrowId)) ?? -1;
        if (currentCount === 0 || currentCount <= lastScored) continue; // nothing new to score

        // Give people a chance to apply before judging.
        //
        // This used to score the instant the first application arrived, and hire
        // anyone clearing the bar — so the job went to whoever refreshed fastest,
        // and the "one comparative call ranking applicants against each other"
        // was ranking a pool of one. That is not a marketplace, it is a race.
        //
        // The window is per-job so a client can ask for longer ("give people a
        // day"), and it only gates the FIRST judgement: once a job has been
        // scored, a later applicant is still picked up on the next pass, because
        // the alternative is telling someone who applied in good time that they
        // arrived too late to be read at all.
        const windowMinutes = brief?.applicationWindowMinutes ?? config.applicationWindowMinutes;
        const opensAt = task.createdAt + windowMinutes * 60_000;
        if (lastScored < 0 && Date.now() < opensAt) {
          continue; // still open for applications
        }

        // Mark AFTER the pass succeeds, never before. Recording the count first
        // meant a single transient LLM failure — a rate limit, a timeout — burned
        // the marker anyway and the job was skipped forever: escrow #32 took a
        // 429 on its only scoring attempt and would never have been looked at
        // again. The dedup marker exists to prevent repeated SUCCESSFUL work, so
        // it has to record success, not intent.
        const winner = await agent.reviewApplications(escrowId, brief);
        store.setPollerInt(scoredCountKey(task.escrowId), currentCount);
        if (winner) store.updateTaskStatus(task.id, "active", task.escrowId);
        continue;
      }

      if (task.status === "disputed") {
        await settleResolvedDispute(task, brief);
        continue;
      }

      if (task.status === "active") {
        /*
         * Milestones from the contract, not the subgraph.
         *
         * This loop decides when delivered work gets reviewed and paid. Reading
         * it from a hosted index meant an indexer that lagged, fell over, or
         * tracked a different deployment showed every milestone as not-yet-
         * submitted — and the visible symptom is not an error, it is a
         * freelancer's finished work sitting unreviewed and unpaid.
         *
         * `submittedAt` is unix seconds in both sources, so the dedup keys below
         * are unchanged by the switch and nothing already reviewed is reviewed
         * again.
         */
        const milestones = (await secureflow.getMilestones(escrowId)) as ChainMilestone[];
        for (const [index, m] of milestones.entries()) {
          if (m.status !== MILESTONE_SUBMITTED) continue;
          // Keyed on submittedAt, not just index — a rejected milestone gets
          // resubmitted at the SAME index with a NEW submittedAt. Keying on index
          // alone meant a resubmission after rejection was permanently skipped:
          // the first review's key stayed in the set forever, so the revision the
          // freelancer actually sent in response to feedback never got looked at.
          // Caught by actually driving a real reject -> resubmit cycle end to end.
          const submittedAt = String(m.submittedAt ?? "");
          if (store.getPollerInt(reviewDoneKey(task.escrowId, index, submittedAt))) continue;

          const tries = store.getPollerInt(reviewTriesKey(task.escrowId, index, submittedAt)) ?? 0;
          if (tries >= MAX_REVIEW_ATTEMPTS) {
            // Out of retries. Say so loudly — someone's delivered work is sitting
            // here unpaid, and silence is how that stays invisible.
            if (tries === MAX_REVIEW_ATTEMPTS) {
              store.setPollerInt(reviewTriesKey(task.escrowId, index, submittedAt), tries + 1);
              console.error(`[poller] milestone ${task.escrowId}:${index} could not be reviewed after ${MAX_REVIEW_ATTEMPTS} attempts — needs a human`);
              broadcast({
                type: "escalated_to_human",
                message: "A submission could not be reviewed automatically after repeated attempts and needs a human look. The escrowed funds are untouched.",
                escrowId: task.escrowId,
                timestamp: Date.now(),
              });
            }
            continue;
          }

          // Count the attempt BEFORE the call so a submission that reliably
          // breaks the model cannot loop forever; record DONE only after it
          // genuinely succeeds so a transient failure is retried.
          store.setPollerInt(reviewTriesKey(task.escrowId, index, submittedAt), tries + 1);
          inFlightReview = reviewTriesKey(task.escrowId, index, submittedAt);
          await agent.reviewMilestone(escrowId, BigInt(index), m.description, "", brief, m.description);
          inFlightReview = null;
          store.setPollerInt(reviewDoneKey(task.escrowId, index, submittedAt), 1);
        }

        // Re-fetch rather than trust the pre-review snapshot above, since a
        // review in the loop above may have just approved and paid a milestone.
        const [refreshedEscrow, finalMilestones] = await Promise.all([
          secureflow.getEscrow(escrowId) as Promise<{ status?: number | bigint }>,
          secureflow.getMilestones(escrowId) as Promise<ChainMilestone[]>,
        ]);
        const refreshed = { escrow: { status: Number(refreshedEscrow?.status ?? -1) } };

        // A disputed job is not "active" — it's out of the agent's hands and
        // waiting on a human arbiter. Surfacing this matters: escalation is the
        // answer to "what if the AI wrongly rejects good work", and it was
        // invisible here. Escrow #28 sat on-chain as status 4 for a day while
        // the command center still displayed it as merrily active.
        const disputed =
          refreshed.escrow?.status === ESCROW_DISPUTED || finalMilestones.some((m) => m.status === MILESTONE_DISPUTED);

        // Completion is derived from the MILESTONES, not from escrow.status.
        // The old check was `escrow.status === 2` (Released), which never fires:
        // SecureFlow leaves an escrow at status 1 even after every milestone is
        // approved and the money is out the door. Escrow #19 had all milestones
        // approved and $4 genuinely paid to a human, and still showed as active —
        // so the dashboard reported "0 completed, 0% completion rate" forever,
        // which is both the worst possible number to show and simply untrue.
        // Count approved milestones against the BRIEF's milestone count, not
        // against the list the subgraph returns. The subgraph only indexes
        // milestones that have been interacted with, so a 3-milestone job whose
        // first milestone was just approved comes back as a single-element list
        // — and `every(approved)` over that is trivially true. Escrow #29 was
        // marked complete after $0.50 of its $1 had been paid, with two
        // milestones still outstanding.
        const expectedMilestones = Array.isArray(brief?.milestones) ? brief.milestones.length : 0;
        const approvedCount = finalMilestones.filter((m) => m.status === MILESTONE_APPROVED).length;
        const allApproved = expectedMilestones > 0 && approvedCount >= expectedMilestones;

        if (disputed) {
          store.updateTaskStatus(task.id, "disputed", task.escrowId);
          broadcast({
            type: "escalated_to_human",
            message: "Job escalated — a human arbiter now holds this milestone via SecureFlow's dispute system.",
            escrowId: task.escrowId,
            timestamp: Date.now(),
          });
        } else if (allApproved || refreshed.escrow?.status === ESCROW_RELEASED) {
          store.updateTaskStatus(task.id, "completed", task.escrowId);
          broadcast({ type: "task_completed", message: "Job completed — all milestones approved and paid.", escrowId: task.escrowId, timestamp: Date.now() });
          void rateFreelancer(task.escrowId, brief);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[poller] task ${task.id} failed:`, msg);
      pollFailures++;

      // An exhausted LLM budget stops hiring dead while everything else looks
      // perfectly healthy — the API answers, the chain is fine, jobs just never
      // move. Announce it once. Discovered the hard way: the daily token budget
      // ran out and the only visible symptom was a schema-validation error.
      // 413 means the request was too big, not that we asked too often — the
      // message still says "rate_limit_exceeded", but pausing and retrying an
      // oversized prompt fails identically forever. It is a bug to fix, not a
      // wait to serve.
      if (/413|too large/i.test(msg)) {
        console.error("[poller] prompt too large for the model — this will not resolve by waiting");
      } else if (/rate limit|rate_limit|429/i.test(msg)) {
        // Being rate-limited says nothing about the submission, so it must not
        // spend one of its five chances. Otherwise a quiet afternoon of 429s
        // exhausts a perfectly good milestone's retries and strands the payout.
        if (inFlightReview) {
          const spent = store.getPollerInt(inFlightReview) ?? 1;
          store.setPollerInt(inFlightReview, Math.max(0, spent - 1));
        }
        noteLlmRateLimit(msg);
        if (!llmExhausted) {
          llmExhausted = true;
          broadcast({
            type: "error",
            message: "The guild master's language model has hit its rate limit — hiring and reviews are paused until it resets. Escrowed funds are unaffected.",
            timestamp: Date.now(),
          });
        }
        break; // no point walking the remaining tasks this pass
      } else if (llmExhausted) {
        llmExhausted = false;
      }
    }
  }

  // The poller is how every job advances. If the subgraph is unreachable it
  // fails silently per-task forever: the daemon stays healthy, the API keeps
  // answering, and jobs simply stop moving with nothing on screen to say why.
  // Announce the outage ONCE, and announce recovery once, so the command
  // center can tell a viewer that Patron has gone blind rather than idle.
  /*
   * HYSTERESIS. One bad pass is not an outage.
   *
   * This was `pollFailures >= tasks.length`, which with one or two live
   * commissions meant a SINGLE flaky RPC call declared total blindness — and
   * the next pass, fifteen seconds later, declared recovery. The banner
   * flapped continuously in front of anyone watching, which is worse than
   * silence: an alert that cries wolf every quarter-minute trains people to
   * ignore the one that matters.
   *
   * So a run of failures has to persist before it is called an outage, and
   * recovery has to hold before it is called recovery.
   */
  const DEGRADE_AFTER = 4; // ≈1 minute of nothing working
  const RECOVER_AFTER = 2; // ≈30s of it working again

  const allFailed = tasks.length > 0 && pollFailures >= tasks.length;
  if (allFailed) {
    degradedStreak++;
    healthyStreak = 0;
  } else {
    healthyStreak++;
    degradedStreak = 0;
  }

  if (!pollerDegraded && degradedStreak >= DEGRADE_AFTER) {
    pollerDegraded = true;
    broadcast({
      type: "error",
      message: "Lost contact with the SecureFlow subgraph — jobs will not advance until it returns. Escrowed funds are unaffected.",
      timestamp: Date.now(),
    });
  } else if (pollerDegraded && healthyStreak >= RECOVER_AFTER) {
    pollerDegraded = false;
    broadcast({ type: "error", message: "Subgraph contact restored — the guild master is reading the chain again.", timestamp: Date.now() });
  }
}

/**
 * Repair every dispute refund this daemon has ever written from a guess.
 *
 * Two generations of bad arithmetic left credits in the ledger for money that
 * had not moved — #56 carried $3.70 against an actual return of $1.25. Rather
 * than hard-code that one escrow a third time, every refund entry is checked
 * against the contract's own DisputeResolved event and rewritten if it differs.
 *
 * Runs on boot. correctTreasuryEntry is keyed on the entry's tx_hash, so a
 * figure that already matches is left alone and re-running costs nothing.
 */
void (async () => {
  /**
   * ONE sweep, not one per commission.
   *
   * Arc's RPC caps a log range at 9,000 blocks — about 75 minutes — so reaching
   * back a week means ~85 sequential requests. Doing that per escrow would have
   * meant thousands of calls on every boot to answer a question that one pass
   * over the same blocks answers for all of them at once.
   */
  let sweep: Map<string, secureflow.DisputeAward[]>;
  backfillState = { status: "scanning" };
  try {
    sweep = await secureflow.recentDisputeAwards(secureflow.CHUNKS_PER_DAY * 7);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.warn("[repair] could not sweep dispute history:", error);
    backfillState = { status: "failed", error };
    return;
  }
  console.log(`[repair] found ${sweep.size} resolved dispute(s) on chain`);
  const wrote: string[] = [];
  backfillState = { status: "done", found: sweep.size, wrote };
  if (!sweep.size) return;

  for (const task of store.listTasks(300)) {
    if (!task.escrowId) continue;
    // Another network's escrow id names a different job here, or none. See store.isOnCurrentChain.
    if (!store.isOnCurrentChain(task)) continue;
    try {
      const awards = sweep.get(task.escrowId);
      if (!awards?.length) continue;
      wrote.push(task.escrowId);

      const toFreelancer = awards.reduce((n, a) => n + a.freelancerAmount, 0);
      const toClient = awards.reduce((n, a) => n + a.clientAmount, 0);
      const stake = toFreelancer + toClient;
      const scope = awards.length === 1 ? `Milestone ${awards[0]!.milestoneIndex + 1}` : `${awards.length} milestones`;

      if (task.clientAddress && store.correctTreasuryEntry(`dispute-refund:${task.escrowId}`, toClient.toFixed(6))) {
        console.log(`[repair] escrow ${task.escrowId} refund set to $${toClient.toFixed(2)} — the amount the contract states it returned`);
      }

      /**
       * Backfill the verdict itself.
       *
       * The tracking page reads the decisions table, and the old settlement
       * wrote nothing to it — so a client whose dispute HAD been ruled on saw
       * their trail stop at "escalated to a human arbiter", forever, with
       * $0.00 paid out. The ending existed on-chain and nowhere they could see
       * it. Both writes are keyed on the escrow, so this is safe to re-run.
       */
      store.recordDecision({
        id: `dispute-resolved:${task.escrowId}`,
        taskId: task.escrowId,
        type: "dispute_resolved",
        reasoning:
          `A human arbiter reviewed the work and ruled. ${scope} was worth $${stake.toFixed(2)}, ` +
          `split $${toFreelancer.toFixed(2)} to the freelancer and $${toClient.toFixed(2)} back to the client.`,
        target: store.hiredFor(task.escrowId) ?? undefined,
        timestamp: Date.now(),
      });

      if (toFreelancer > 0.000001) {
        store.recordPaymentOnce({
          id: `dispute-award:${task.escrowId}`,
          direction: "escrow_release",
          escrowId: task.escrowId,
          amountUsdc: toFreelancer.toFixed(6),
          counterparty: store.hiredFor(task.escrowId) ?? undefined,
          reason: `Arbiter's award on ${scope.toLowerCase()}`,
        });
      }
    } catch (err) {
      console.warn(`[repair] could not check escrow ${task.escrowId}:`, err instanceof Error ? err.message : err);
    }
  }
})();

setInterval(() => void pollOnce(), 15_000);

// Second door into the worker layer. Dormant without a bot token; the daemon
// boots and runs identically either way.
telegram.startTelegramBot();

/** SecureFlow milestone states we care about once an arbiter is involved. */
const MILESTONE_RESOLVED = 5;

/**
 * Notice when a human arbiter has ruled, and finish the job properly.
 *
 * Escalation was treated as the end of Patron's involvement: the task was
 * marked "disputed" and dropped out of the poll set forever. So when a dispute
 * was actually resolved on SecureFlow — money moved, the split was decided —
 * nothing on this side noticed. The tracking page said "with a human arbiter"
 * indefinitely, neither the freelancer nor the client was told the outcome, and
 * the client's returned share never reappeared in their balance even though the
 * treasury had received it.
 *
 * Handing a decision to a human does not end our obligation to report it.
 */
async function settleResolvedDispute(task: store.TaskRow, brief: { milestones?: { amount: number }[]; budget?: number }): Promise<void> {
  if (!task.escrowId) return;

  // Settlement decides who gets disputed money, so it reads the contract. The
  // authority on a dispute's outcome is already the DisputeResolved event (see
  // disputeAwards below); taking the milestone states from a hosted index while
  // taking the award from the chain meant one decision resting on two sources
  // that can disagree.
  const milestones = (await secureflow.getMilestones(BigInt(task.escrowId)).catch(() => null)) as ChainMilestone[] | null;
  if (!milestones) return; // cannot read it, do not settle on it

  /**
   * A dispute is over when the milestone STOPS being disputed — not when it
   * reaches a "resolved" state.
   *
   * Checked against the real contract rather than the enum: resolving #56 on
   * SecureFlow moved its milestone to APPROVED (2), never to RESOLVED (5). A
   * check for status 5 would have waited forever, which is the same bug as
   * before wearing a different hat.
   */
  if (milestones.some((m) => Number(m.status) === MILESTONE_DISPUTED)) return;

  /**
   * The award comes from the DisputeResolved event, and from nothing else.
   *
   * This figure has now been wrong twice, in two different ways, and both times
   * a real person was told a number for money that had not moved:
   *
   *   1. Inferred from the brief — announced "$2.50 to each party" when the
   *      arbiter had awarded $1.25.
   *   2. Inferred from the contract's `totalAmount` as budget − paid − fee —
   *      credited $3.70 when $1.25 had come back. `totalAmount` is only
   *      decremented by the freelancer's share, so it cannot answer this.
   *
   * SecureFlow states both halves itself, at the moment it moves the money:
   * DisputeResolved(…, freelancerAmount, clientAmount, …). Verified against
   * #56, whose event reads freelancer $1.25 / client $1.25 and matches two USDC
   * transfers in the same block. No arithmetic, no assumption, no third way to
   * get this wrong.
   */
  const awards = await secureflow.disputeAwards(BigInt(task.escrowId));
  if (!awards.length) return; // no stated award, no settlement — try again next pass

  const paidOut = awards.reduce((n, a) => n + a.freelancerAmount, 0);
  const returned = awards.reduce((n, a) => n + a.clientAmount, 0);

  /**
   * Resolving a dispute settles ONE milestone, not the job.
   *
   * #56 was a two-milestone commission; milestone 0 was disputed and resolved,
   * milestone 1 was never delivered and its $2.50 is still escrowed. Marking
   * the whole job completed there would have closed a commission that still
   * holds money — so it only completes when nothing is left outstanding.
   */
  const outstanding = milestones.filter((m) => Number(m.status) === 0).length;
  store.updateTaskStatus(task.id, outstanding ? "active" : "completed", task.escrowId);

  // Give the client back what the arbiter did not award. The money is already
  // in the treasury — this is the bookkeeping that makes it theirs again.
  if (task.clientAddress && returned > 0.000001) {
    store.recordTreasuryEntry({
      id: randomUUID(),
      party: task.clientAddress,
      direction: "refund",
      amountUsdc: returned.toFixed(6),
      txHash: `dispute-refund:${task.escrowId}`,
    });
  }

  const jobLink = `https://patron-guild.vercel.app/jobs/${task.escrowId}`;
  // A dispute is over ONE milestone, so the sentence has to say which stake was
  // split. "$2.50 split 50/50" against a $5 job reads as the whole job, which
  // is precisely the confusion #56 caused.
  const stake = paidOut + returned;
  const scope = awards.length === 1 ? `Milestone ${awards[0]!.milestoneIndex + 1}` : `${awards.length} milestones`;

  /**
   * "you" only where there is a single, known reader.
   *
   * One sentence was being sent to the freelancer, sent to the client, AND
   * written into the public decision record. "…and $8.00 back to you" is right
   * for exactly one of those three: the freelancer read their own rejection
   * notice and saw eight dollars coming back to them.
   *
   * So the neutral wording is the default and the second person is the special
   * case, rather than the other way round.
   */
  const said = (who: string) =>
    paidOut <= 0.000001
      ? `${scope} was worth $${stake.toFixed(2)}. The arbiter awarded the freelancer nothing.`
      : returned <= 0.000001
        ? `${scope} was worth $${stake.toFixed(2)}, and the arbiter awarded all of it to the freelancer.`
        : `${scope} was worth $${stake.toFixed(2)}, split $${paidOut.toFixed(2)} to the freelancer and $${returned.toFixed(2)} back to ${who}.`;

  /** For the freelancer, the public feed, and the record. */
  const outcome = said("the client");
  /** For the client's own inbox, where "you" is unambiguous. */
  const outcomeForClient = said("you");
  const remainder = outstanding
    ? ` ${outstanding} milestone(s) of this commission are still undelivered, and that money stays in escrow.`
    : "";

  /**
   * WRITE THE ENDING DOWN.
   *
   * The tracking page builds its trail from the decisions table, and this
   * settlement only ever broadcast over SSE and messaged Telegram. Both are
   * ephemeral: a client who reloaded the page saw their commission stop dead at
   * "escalated to a human arbiter", with no verdict and $0.00 paid out — the
   * one moment in the whole flow they most need to see recorded.
   *
   * INSERT OR REPLACE on a deterministic id, so a poller pass that re-settles
   * the same escrow rewrites this row instead of stacking duplicates.
   */
  store.recordDecision({
    id: `dispute-resolved:${task.escrowId}`,
    taskId: task.escrowId,
    type: "dispute_resolved",
    reasoning: `A human arbiter reviewed the work and ruled. ${outcome}${remainder}`,
    target: store.hiredFor(task.escrowId) ?? undefined,
    timestamp: Date.now(),
  });

  /**
   * And record the award as a payment, so "Paid out" tells the truth.
   *
   * That figure counts payments with direction escrow_release, which Patron
   * writes when IT releases a milestone. An arbiter's award moves the same
   * money through the same escrow without Patron touching it, so the page
   * showed $0.00 for a freelancer who had been paid $1.25. Keyed on the escrow
   * so re-settling cannot pay them twice on paper.
   */
  if (paidOut > 0.000001) {
    store.recordPaymentOnce({
      id: `dispute-award:${task.escrowId}`,
      direction: "escrow_release",
      escrowId: task.escrowId,
      amountUsdc: paidOut.toFixed(6),
      counterparty: store.hiredFor(task.escrowId) ?? undefined,
      reason: `Arbiter's award on ${scope.toLowerCase()}`,
    });
  }

  broadcast({
    type: "task_completed",
    message: `Dispute resolved on escrow ${task.escrowId}. ${outcome}`,
    escrowId: task.escrowId,
    timestamp: Date.now(),
  });

  void telegram.notifyWorkerForEscrow(
    task.escrowId,
    [
      "⚖️ <b>The dispute on your job has been resolved.</b>",
      "",
      telegram.esc(outcome),
      paidOut > 0.000001 ? "Your share is in your wallet — /balance to see it." : "",
      "",
      jobLink,
    ]
      .filter(Boolean)
      .join("\n"),
  );

  void telegram.notifyClientForEscrow(
    task.escrowId,
    [
      "⚖️ <b>The dispute on your commission has been resolved.</b>",
      "",
      telegram.esc(outcomeForClient + remainder),
      returned > 0.000001 ? `$${returned.toFixed(2)} is back in your Patron balance to commission or withdraw.` : "",
      "",
      jobLink,
    ]
      .filter(Boolean)
      .join("\n"),
  );

  console.log(`[poller] dispute on ${task.escrowId} resolved — paid $${paidOut.toFixed(2)}, returned $${returned.toFixed(2)}`);
}
