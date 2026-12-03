import * as concordium from "../concordium/index.js";
import * as store from "../store.js";
import * as workers from "../workers/service.js";
import { ORDER_FEE_USDC } from "../circle/x402-seller.js";
import { explorerAddress, config } from "../config.js";
import { PANEL_SIZE as DISPUTE_PANEL_SIZE } from "../disputes/panel.js";

/**
 * Patron, as an MCP server.
 *
 * WHY AN AGENT NEEDS THIS
 *
 * Patron's whole position is that it sits at the human end of the agent
 * economy: other agents bring work, Patron finds a person to do it. That only
 * means anything if another agent can actually reach it without a human
 * driving a browser. A website is not an interface for an agent.
 *
 * So this is the same capability surface the website has, spoken as JSON-RPC:
 * see the open work, read any decision Patron has made and why, ask whether a
 * contractor is answerable, check Patron's own badge, and commission work.
 *
 * WHAT IT DELIBERATELY WILL NOT DO
 *
 * It does not move money. `commission_work` returns the price and the x402
 * endpoint rather than opening an escrow, because a tool that spends on a
 * caller's behalf with no payment proof is a tool that drains a treasury the
 * first time something loops. Payment goes through the existing paywall on
 * POST /api/hire, which verifies and settles before Patron does any work —
 * one payment path, already tested, rather than a second one bolted on here.
 *
 * It also never returns a personal attribute. `check_contractor` answers with
 * the same sentences the decision ledger carries: that someone is over 18, not
 * that they were born on a date.
 */

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, any>) => Promise<unknown>;
}

const noArgs = { type: "object", properties: {}, additionalProperties: false } as const;

/** Patron's own agent badge, as registered on the CIS-8004 registry. */
const PATRON_BADGE = process.env.CONCORDIUM_BADGE?.trim() || "JyP9X1292fn3vnWcEyqnn";

const tools: Tool[] = [
  {
    name: "patron_badge",
    description:
      "Patron's own Verified by Concordium badge, checked live against the CIS-8004 registry. " +
      "Use this before commissioning work: it tells you whether a verified human is answerable for this agent. " +
      "Returns the verdict, the owner account, and every reason if it does not pass.",
    inputSchema: noArgs,
    run: async () => {
      const r = await concordium.checkBadge(PATRON_BADGE);
      return {
        badge: r.badge,
        verdict: r.verdict,
        /*
         * The reasons go out even on success (where they are empty), so a
         * caller writing `if (result.reasons.length)` behaves the same on
         * every verdict. An absent field is the kind of thing that turns into
         * a crash in someone else's agent at 3am.
         */
        reasons: r.reasons,
        ownerAccount: r.ownerAccount,
        agentCard: r.agentUri,
        network: r.network,
        summary: concordium.describe(r),
      };
    },
  },

  {
    name: "list_commissions",
    description:
      "Open commissions on Patron's board: work that is funded and accepting applications. " +
      "The budget is already locked in escrow on Arc before anyone applies.",
    inputSchema: noArgs,
    run: async () => {
      const quests = await workers.openQuests();
      return {
        count: quests.length,
        commissions: quests.map((q) => ({
          escrowId: q.escrowId,
          title: q.title,
          budgetUsdc: q.budget,
          durationDays: q.durationDays,
          criteria: q.criteria,
          milestones: q.milestones,
          applicationsCloseAt: new Date(q.closesAt).toISOString(),
          managedBy: q.managedBy,
        })),
      };
    },
  },

  {
    name: "check_contractor",
    description:
      "Is the holder of this Arc address answerable? Returns whether they have proved a Concordium identity " +
      "to Patron, and what was proved — never the underlying attribute. " +
      "Three distinct answers: verified, known but unverified, and unknown to Patron. They are not the same thing.",
    inputSchema: {
      type: "object",
      properties: {
        address: { type: "string", description: "The contractor's Arc address (0x…)" },
      },
      required: ["address"],
      additionalProperties: false,
    },
    run: async ({ address }) => {
      if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
        throw new Error(`"${address}" is not an Arc address`);
      }
      const v = store.verificationForAddress(address);
      if (!v) {
        return {
          address,
          state: "unknown_to_patron",
          verified: false,
          explanation:
            "Patron has no record of this address. That is not a finding against the holder — they may simply have never worked here.",
        };
      }
      return {
        address,
        state: v.verified ? "verified" : "known_but_unverified",
        verified: v.verified,
        concordiumAccount: v.account,
        proved: v.proved,
        verifiedAt: v.at ? new Date(v.at).toISOString() : null,
        explanation: v.verified
          ? "A verified human is answerable for this address, and can be identified through due process if a payout turns out to be fraud."
          : "Patron knows this worker but they have not completed verification. Unassessed, not failed — verification is optional and only settles ties.",
      };
    },
  },

  {
    name: "decision_ledger",
    description:
      "Every decision Patron's agent has made, verbatim, with its reasoning and the identity state of the " +
      "applicant it concerns. This is the audit trail: an escrow release traces to a decision here, to a badge, " +
      "to a revocable human.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "How many, newest first (default 20, max 100)" },
      },
      additionalProperties: false,
    },
    run: async ({ limit }) => {
      const n = Math.min(100, Math.max(1, Number(limit) || 20));
      const rows = store.listDecisions(n);
      return {
        total: store.countDecisions(),
        returned: rows.length,
        decisions: rows.map((d: any) => ({
          type: d.type,
          reasoning: d.reasoning,
          target: d.target,
          score: d.score,
          at: new Date(d.timestamp).toISOString(),
        })),
      };
    },
  },

  {
    name: "commission_work",
    description:
      "How to commission a human through Patron. Returns the price and the x402 endpoint to pay it. " +
      "This tool does NOT open an escrow — payment is verified and settled at POST /api/hire before Patron " +
      "does any work, so there is one payment path rather than an unpaid second one here.",
    inputSchema: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description: "What you want done, in a sentence. Patron writes the brief and prices the milestones.",
        },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
    run: async ({ instruction }) => {
      if (typeof instruction !== "string" || instruction.trim().length < 8) {
        throw new Error("instruction must be a sentence describing the work");
      }
      return {
        next: "POST /api/hire with { instruction }, behind x402",
        feeUsdc: ORDER_FEE_USDC,
        settlement: "Arc mainnet, USDC",
        maxBudgetUsdc: config.maxJobBudgetUsdc,
        note:
          "Patron fronts the job budget from its own treasury and takes the x402 fee for the service. " +
          "The escrow is non-custodial: the contract can release to the contractor and Patron can never route it to itself.",
        instruction,
      };
    },
  },

  {
    name: "disputes",
    description:
      "How contested deliveries are settled. Returns every dispute with its panel, the Concordium block hash the " +
      "panel was drawn from, each signed ruling and its written reasoning, and the outcome. " +
      "Patron does not pick the panel and does not vote — the block hash is there so you can recompute the draw.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", description: "How many, newest first (default 20)" } },
      additionalProperties: false,
    },
    run: async ({ limit }) => {
      const n = Math.min(50, Math.max(1, Number(limit) || 20));
      const rows = store.listDisputes(n);
      const arbiters = store.listArbiters(true);
      return {
        panelSize: DISPUTE_PANEL_SIZE,
        enrolledArbiters: arbiters.length,
        /*
         * Said plainly rather than left for a caller to infer from a count.
         * An agent deciding whether to trust this marketplace needs to know
         * that the arbitration it is relying on cannot currently be seated.
         */
        canSeatAPanel: arbiters.length >= DISPUTE_PANEL_SIZE,
        count: rows.length,
        disputes: rows.map((d) => ({
          escrowId: d.escrowId,
          milestoneIndex: d.milestoneIndex,
          raisedBy: d.raisedBy,
          reason: d.reason,
          status: d.status,
          outcome: d.outcome,
          drawnFromBlock: d.seedBlockHash,
          drawnAtHeight: d.seedBlockHeight,
          panel: d.panel.map((id) => store.getArbiter(id)?.handle ?? id),
          rulings: store.votesFor(d.id).map((v) => ({
            arbiter: store.getArbiter(v.arbiterId)?.handle ?? v.arbiterId,
            verdict: v.verdict,
            reasoning: v.reasoning,
          })),
        })),
      };
    },
  },

  {
    name: "patron_treasury",
    description:
      "Patron's treasury address on Arc and where to inspect it. Provided so a counterparty can audit what " +
      "Patron holds before trusting it with a commission, rather than taking the claim on faith.",
    inputSchema: noArgs,
    run: async () => ({
      address: config.circleWalletAddress || null,
      chain: "Arc",
      explorer: config.circleWalletAddress ? explorerAddress(config.circleWalletAddress) : null,
      escrowContract: config.secureflowAddress,
      escrowExplorer: explorerAddress(config.secureflowAddress),
    }),
  },
];

const byName = new Map(tools.map((t) => [t.name, t]));

// ── JSON-RPC 2.0 ────────────────────────────────────────────────────────────

type Req = { jsonrpc?: string; id?: unknown; method?: string; params?: any };

function result(id: unknown, value: unknown) {
  return { jsonrpc: "2.0", id, result: value };
}
function failure(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * Handle one MCP request.
 *
 * Returns null for a notification (a request with no id), which must not be
 * answered at all — replying to one makes a conforming client treat the
 * response as unsolicited.
 */
export async function handleMcp(body: unknown): Promise<unknown | null> {
  const req = (body ?? {}) as Req;
  const id = req.id;
  const isNotification = id === undefined || id === null;

  switch (req.method) {
    case "initialize":
      return result(id, {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "patron", version: "1.0.0" },
        capabilities: { tools: { listChanged: false } },
        instructions:
          "Patron hires, reviews and pays human contractors through non-custodial escrow on Arc. " +
          "Call patron_badge first to confirm a verified human is answerable for this agent.",
      });

    case "notifications/initialized":
      return null;

    case "tools/list":
      return result(id, {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case "tools/call": {
      const name = req.params?.name;
      const tool = byName.get(String(name));
      if (!tool) return failure(id, -32602, `no such tool: ${name}`);
      try {
        const value = await tool.run(req.params?.arguments ?? {});
        return result(id, {
          content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
        });
      } catch (err: any) {
        /*
         * A tool that failed is reported as a tool result with isError, not as
         * a JSON-RPC error. The distinction is what lets the calling model see
         * the message and decide what to do, instead of its transport layer
         * swallowing the call as a protocol fault.
         */
        return result(id, {
          content: [{ type: "text", text: String(err?.message ?? err) }],
          isError: true,
        });
      }
    }

    default:
      if (isNotification) return null;
      return failure(id, -32601, `unsupported method: ${req.method}`);
  }
}

/** For the service-discovery text at GET /mcp. */
export function mcpDescription(): string {
  return [
    "patron-mcp — hire, review and pay human contractors through on-chain escrow",
    "",
    "MCP (JSON-RPC 2.0):  POST /mcp        initialize · tools/list · tools/call",
    "",
    "Tools:",
    ...tools.map((t) => `  ${t.name.padEnd(18)} ${t.description.split(".")[0]}.`),
    "",
    `Agent Card:  https://raw.githubusercontent.com/Gbangbolaoluwagbemiga/Patron/main/web/public/agent-card.json`,
    `Badge:       https://agent-registry-mcp.concordium.com/v1/check-badge/${PATRON_BADGE}`,
    "",
    "Patron does not move money over MCP. commission_work returns the price and",
    "the x402 endpoint; payment is verified and settled at POST /api/hire.",
    "",
  ].join("\n");
}
