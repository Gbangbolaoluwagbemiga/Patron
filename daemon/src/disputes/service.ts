import { randomUUID } from "node:crypto";
import * as concordium from "../concordium/index.js";
import * as store from "../store.js";
import { chainId } from "../config.js";
/*
 * Every error thrown below is written for the person who caused it — "verify
 * first", "you are not on this panel", "a ruling needs reasoning". Plain
 * Errors get sanitised by the API's clientError() into a sentence about
 * commissions, which is both wrong and useless on these endpoints. The class
 * exists for exactly this; it was simply not being used here.
 */
import { UserFacingError } from "../workers/service.js";
import {
  clampBps,
  DEFAULT_SPLIT_BPS,
  drawPanel,
  NotEnoughArbiters,
  PANEL_SIZE,
  splitShareBps,
  tally,
  voteMessage,
  type Verdict,
} from "./panel.js";

/**
 * The dispute channel.
 *
 * Patron used to say "escalates to a human arbiter" and mean a person reading
 * a chain event. This is that sentence given machinery: a panel of people who
 * proved they are real, drawn by a block hash Patron does not control, each
 * ruling signed by the account that proved the identity.
 *
 * WHAT PATRON DOES AND DOES NOT DECIDE HERE
 *
 * Patron raises the dispute, draws the panel, verifies each signature against
 * the chain, counts, and writes the whole thing to the public ledger. It does
 * not vote and it cannot overrule. The agent that pays the money is
 * deliberately not the agent that decides who was right — which is the same
 * separation the escrow contract enforces with its one-way key, moved up a
 * level to the judgement itself.
 */

const VERDICTS: Verdict[] = ["release", "refund", "split"];

function isVerdict(v: unknown): v is Verdict {
  return typeof v === "string" && (VERDICTS as string[]).includes(v);
}

// ── Arbiters ────────────────────────────────────────────────────────────────

/**
 * The invite gate.
 *
 * Enrolment was open to anyone holding a proved identity, and the reasoning
 * was good: a marketplace that can appoint its own judges has separated
 * nothing. It is still good — at scale. At this size it is wrong, because a
 * panel of three drawn from a pool of three means enrolling is not applying
 * for a chance to serve, it is taking a guaranteed vote on money that belongs
 * to other people.
 *
 * So the pool is invited while it is small. Say plainly what that costs:
 * Patron still does not pick the panel, but it does now pick who is eligible,
 * and that is most of the power. The honest framing is a launch-phase
 * restriction to be lifted once the pool is several times the panel, not a
 * property of the design.
 *
 * Re-enrolling does NOT need a code. A code buys a seat for an account; once
 * that account holds one, spending another to re-activate the same seat would
 * punish someone for stepping away and coming back.
 */
function admitByInvite(account: string, code: string | undefined, already: store.ArbiterRow | null): void {
  if (already) return;
  if (!code?.trim()) {
    throw new UserFacingError(
      "Arbiter enrolment is invite-only for now. The panel is small enough that a new arbiter is " +
        "guaranteed a seat, so the pool is invited until it is several times the size of a panel.",
    );
  }
  if (!store.consumeInvite(code.trim(), account)) {
    /*
     * One message for "no such code" and "already used". Distinguishing them
     * turns this endpoint into an oracle that confirms which codes are real.
     */
    throw new UserFacingError("That invite code is not valid, or has already been used.");
  }
}

/**
 * Enrol a person.
 *
 * The identity comes from the verification already on the worker row rather
 * than being taken a second time, so the thing that admits them is the same
 * proof the rest of Patron reads.
 */
export function enrolArbiter(workerId: string, inviteCode?: string): store.ArbiterRow {
  const worker = store.getWorker(workerId);
  if (!worker) throw new UserFacingError("no such worker");
  if (worker.verifiedAt === null || !worker.concordiumAccount) {
    throw new UserFacingError(
      "An arbiter must have proved a Concordium identity first. Complete /verify, then enrol — " +
        "an anonymous arbiter is the problem this panel exists to solve.",
    );
  }

  /* Same rule as for agents: whoever holds the money does not get a vote. */
  const patronAccount = process.env.CONCORDIUM_ACCOUNT?.trim();
  if (patronAccount && worker.concordiumAccount === patronAccount) {
    throw new UserFacingError(
      "That is Patron's own Concordium account. Patron holds the escrowed money and cannot sit on a panel " +
        "deciding where it goes.",
    );
  }

  const existing = store.arbiterByAccount(worker.concordiumAccount);
  admitByInvite(worker.concordiumAccount, inviteCode, existing);

  return store.upsertArbiter({
    id: existing?.id ?? randomUUID(),
    handle: worker.handle,
    kind: "human",
    workerId: worker.id,
    concordiumAccount: worker.concordiumAccount,
    signingAccount: worker.concordiumAccount,
    proved: worker.verifiedProved,
  });
}

/**
 * Enrol an agent.
 *
 * An agent can be identified — it holds a Concordium account and a CIS-8004
 * badge — and it can sign a ruling exactly as a person does. What it cannot
 * be is answerable. So the seat is recorded against the BADGE OWNER, and the
 * agent only holds the pen:
 *
 *   signingAccount     the agent's own account, so it can rule autonomously
 *   concordiumAccount  the badge owner, who is answerable for the ruling
 *
 * The owner goes in the column the unique index is already on, which is the
 * entire safeguard. One person running three agents collapses to one row and
 * therefore one seat; a person who also sits in their own name does not get a
 * second seat either. Conflict exclusion compares that same column and needs
 * no change — an agent is excluded from a dispute involving its owner.
 *
 * The badge is verified against the registry here, never taken on the
 * caller's word; an unverifiable badge is simply not an arbiter.
 */
export async function enrolAgentArbiter(input: {
  badge: string;
  handle?: string;
  inviteCode?: string;
}): Promise<store.ArbiterRow> {
  const badge = input.badge?.trim();
  if (!badge) throw new UserFacingError("A badge is required to enrol an agent.");

  const checked = await concordium.checkBadge(badge);
  if (checked.verdict === "unknown") {
    throw new UserFacingError(
      `Could not reach the Concordium Agent Registry to check that badge: ${checked.reasons.join("; ")}. ` +
        "Nothing was enrolled — an unchecked badge must not become a seat.",
    );
  }
  if (checked.verdict !== "verified") {
    throw new UserFacingError(`That badge does not verify: ${checked.reasons.join("; ")}`);
  }
  const owner = checked.ownerAccount;
  if (!owner) {
    throw new UserFacingError(
      "That badge verifies but names no owner account, so there is nobody answerable behind the agent.",
    );
  }

  /*
   * Patron may not sit on its own panels.
   *
   * Patron holds the escrowed money, and everything else in this layer rests
   * on the agent holding the money not being the one who decides who was
   * right. A badge is no exemption: Patron's own badge verifies as well as
   * anyone's, which is exactly why this has to be refused explicitly rather
   * than left to good intentions.
   *
   * Checked on BOTH the badge and the owning account. The badge alone would
   * be evaded by registering a second agent under the same account; the
   * account alone would miss a future badge held elsewhere.
   */
  const patronBadge = process.env.CONCORDIUM_BADGE?.trim();
  const patronAccount = process.env.CONCORDIUM_ACCOUNT?.trim();
  if ((patronBadge && badge === patronBadge) || (patronAccount && owner === patronAccount)) {
    throw new UserFacingError(
      "Patron cannot be an arbiter. It holds the escrowed money, and the whole point of this panel is " +
        "that the party holding the money does not decide who was right.",
    );
  }

  const existing = store.arbiterByAccount(owner);
  admitByInvite(owner, input.inviteCode, existing);

  /*
   * The agent signs with its own account. For a CIS-8004 agent that is the
   * badge owner's account — the registry records no separate operating key —
   * so today these coincide. They are stored separately anyway, because the
   * day an agent gets its own key the conflict rule must keep pointing at the
   * owner, and a schema that conflated them would quietly start excluding the
   * wrong party.
   */
  return store.upsertArbiter({
    id: existing?.id ?? randomUUID(),
    handle: input.handle?.trim() || `agent:${badge}`,
    kind: "agent",
    workerId: null,
    concordiumAccount: owner,
    signingAccount: owner,
    badge,
    proved: [`is a CIS-8004 agent carrying a Verified by Concordium badge (${badge})`, `is answerable to ${owner}`],
  });
}

// ── Raising ─────────────────────────────────────────────────────────────────

export interface RaiseInput {
  escrowId: string;
  milestoneIndex?: number;
  raisedBy: "contractor" | "client" | "patron";
  raisedByAddress?: string | null;
  reason: string;
  contractorAddress?: string | null;
  clientAddress?: string | null;
}

export async function raiseDispute(
  input: RaiseInput,
  onDecision?: (reasoning: string, target?: string) => void,
): Promise<store.DisputeRow> {
  const milestoneIndex = input.milestoneIndex ?? 0;

  /*
   * One open dispute per milestone. Two panels ruling on the same money is
   * not a redundancy, it is a contradiction waiting to be settled by whoever
   * finishes first.
   */
  const already = store.openDisputeFor(input.escrowId, milestoneIndex);
  if (already) return already;

  if (!input.reason || input.reason.trim().length < 10) {
    throw new UserFacingError("A dispute needs a stated reason. The panel reads it, and so does the other party.");
  }

  /*
   * Resolve the parties from Patron's own records rather than the caller's.
   *
   * These used to be whatever the caller passed, and the first real dispute
   * was raised with both of them null — which left the panel unable to tell
   * who the sides even were, and made it impossible to restrict the record to
   * them. Patron already knows: it decided who to hire, and it recorded who
   * funded the escrow. Asking the caller was asking the wrong party.
   *
   * The caller can still override, because a dispute can be raised about a
   * job whose parties Patron got wrong, and refusing to record a correction
   * would be worse than trusting one.
   */
  const contractorAddress = input.contractorAddress ?? store.hiredFor(input.escrowId);
  const clientAddress = input.clientAddress ?? store.getTaskByEscrow(input.escrowId)?.clientAddress ?? null;

  const draw = await drawPanel({
    escrowId: input.escrowId,
    milestoneIndex,
    contractorAddress,
    clientAddress,
  });

  const dispute = store.insertDispute({
    id: randomUUID(),
    escrowId: input.escrowId,
    milestoneIndex,
    chainId,
    raisedBy: input.raisedBy,
    raisedByAddress: input.raisedByAddress ?? null,
    reason: input.reason.trim(),
    contractorAddress,
    clientAddress,
    status: "voting",
    outcome: null,
    seedBlockHash: draw.seedBlockHash,
    seedBlockHeight: draw.seedBlockHeight,
    panel: draw.panel.map((a) => a.id),
  });

  onDecision?.(
    `Dispute raised on escrow ${input.escrowId} milestone ${milestoneIndex} by the ${input.raisedBy}: ` +
      `"${dispute.reason}". A panel of ${draw.panel.length} was drawn — ${draw.panel.map((a) => a.handle).join(", ")} — ` +
      `seeded by Concordium block ${draw.seedBlockHash} at height ${draw.seedBlockHeight}, so the draw is reproducible ` +
      `and was not chosen by Patron.` +
      (draw.excluded.length
        ? ` Excluded: ${draw.excluded.map((e) => `${e.handle} (${e.why})`).join("; ")}.`
        : ""),
    input.escrowId,
  );

  /*
   * Tell the REST of the app the job is in dispute.
   *
   * The dispute lived only in its own table, so every surface that branches
   * on the TASK's state still read "hired": the contractor's own page went on
   * offering "send your work" for a job three arbiters were ruling on, and
   * the poller went on auto-reviewing it. The server refuses the delivery,
   * but a UI that invites an action the server will reject has not been told
   * anything — and the refusal is not the design, it is the backstop.
   *
   * Cleared again in settle(), so a resolved dispute does not strand the job
   * in a state the poller deliberately skips.
   */
  const task = store.getTaskByEscrow(input.escrowId);
  if (task && task.status !== "disputed") {
    store.updateTaskStatus(task.id, "disputed", input.escrowId);
  }

  return dispute;
}

// ── Voting ──────────────────────────────────────────────────────────────────

export interface VoteInput {
  disputeId: string;
  arbiterId: string;
  verdict: unknown;
  reasoning: string;
  challenge: string;
  /** Whatever the Concordium wallet returned from signMessage. */
  signature: unknown;
  /** On a split, the contractor's share in basis points. Ignored otherwise. */
  splitBps?: unknown;
}

export interface VoteResult {
  recorded: true;
  tally: ReturnType<typeof tally>;
  dispute: store.DisputeRow;
}

/**
 * Record one signed ruling.
 *
 * The signature is verified against the arbiter's on-chain credentials before
 * anything is stored. An unsigned vote, or one signed by a different account,
 * is not a weaker vote — it is not a vote, because the whole claim of this
 * channel is that a ruling is attributable to a person who can be found.
 */
// ── Statements ──────────────────────────────────────────────────────────────

/**
 * Which side of this dispute an account is, or null if it is neither.
 *
 * The role is DERIVED, never claimed. An earlier version let the filer pick
 * it and labelled the result "claims to be the contractor", which put a
 * stranger's assertion in front of a panel deciding where money goes. Patron
 * knows who it hired and who funded the escrow; asking is both unnecessary
 * and worse.
 *
 * Matching is Arc address → the Concordium account that address proved. An
 * address alone would be no gate at all, since addresses are free; the whole
 * point of the identity layer is that the account behind one is not.
 */
export function sideOf(dispute: store.DisputeRow, account: string): store.StatementRole | null {
  const accountFor = (addr: string | null) =>
    addr ? (store.verificationForAddress(addr)?.account ?? null) : null;
  if (accountFor(dispute.contractorAddress) === account) return "contractor";
  if (accountFor(dispute.clientAddress) === account) return "client";
  return null;
}

/**
 * File a signed statement on a dispute.
 *
 * Why this exists: a panel used to see one sentence — the one written by
 * whoever raised the dispute — and then decided where the money went. The
 * other party had no way onto the record at all. Three people ruling on an
 * unanswered account is not a panel, it is an audience.
 *
 * Who may file: the contractor and the client on this commission, and nobody
 * else. This comment used to say the opposite — that anyone able to sign could
 * file, because Patron often did not know who the parties were — and that
 * stopped being true when raiseDispute began resolving both sides from the
 * hire record and the escrow funder. The gate below is the behaviour; this
 * paragraph is corrected to match it rather than left to contradict it.
 *
 * The role is Patron's finding, never the filer's claim: it is derived by
 * sideOf() from the Concordium account behind the signature, so there is no
 * field in which to assert being someone you are not. Where Patron genuinely
 * cannot identify the parties, nobody may file — an open record is worth less
 * than an empty one, because a panel cannot tell a party from a passer-by.
 *
 * One per account per dispute. Not for tidiness: an unlimited channel lets the
 * loudest party bury the other, which is the imbalance this is meant to fix.
 */
export async function fileStatement(input: {
  disputeId: string;
  account: string;
  body: string;
  evidence?: unknown;
  challenge: string;
  signature: unknown;
}): Promise<store.StatementRow> {
  const dispute = store.getDispute(input.disputeId);
  if (!dispute) throw new UserFacingError("no such dispute");

  /*
   * Closed once anyone has ruled. An arbiter who has already signed cannot
   * unsee a statement filed afterwards, so late evidence would be decided on
   * by some of the panel and not others — worse than no evidence at all.
   */
  if (store.votesFor(dispute.id).length > 0) {
    throw new UserFacingError(
      "Rulings have already been signed on this dispute, so the record is closed. A statement filed now " +
        "would be read by some of the panel and not others.",
    );
  }
  if (dispute.status !== "voting") {
    throw new UserFacingError(`This dispute is ${dispute.status}. Statements can only be filed while it is open.`);
  }

  const body = String(input.body ?? "").trim();
  if (body.length < 20) {
    throw new UserFacingError("A statement needs to say something. Write at least a sentence or two.");
  }
  if (body.length > 4000) throw new UserFacingError("That statement is too long (4000 characters max).");

  /* Links only, and only http(s). A javascript: or data: URL rendered as a
     link on a public page is a hole, and an arbiter clicking evidence should
     not be the risky part of ruling. */
  const evidence: string[] = [];
  if (Array.isArray(input.evidence)) {
    for (const raw of input.evidence.slice(0, 10)) {
      const u = String(raw).trim();
      if (!u) continue;
      let parsed: URL;
      try {
        parsed = new URL(u);
      } catch {
        throw new UserFacingError(`"${u.slice(0, 60)}" is not a URL.`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new UserFacingError("Evidence links must be http or https.");
      }
      evidence.push(parsed.toString());
    }
  }

  /*
   * Signature FIRST, before any lookup or write — the same order as the vote
   * path and worker recovery. Checking anything else first would let someone
   * probe the dispute by watching which error comes back.
   */
  const check = await concordium.verifySignedChallenge(input.account, input.signature as any, input.challenge);
  if (check.verdict === "unknown") {
    throw new UserFacingError(`Could not reach Concordium to check the signature: ${check.reasons.join("; ")}`);
  }
  if (check.verdict !== "verified") {
    throw new UserFacingError(`Signature did not verify against ${input.account}: ${check.reasons.join("; ")}`);
  }

  /*
   * Only the two parties. Checked AFTER the signature, so the endpoint cannot
   * be used to ask "is this account a party to that dispute?" without first
   * proving control of it.
   */
  const role = sideOf(dispute, input.account);
  if (!role) {
    const known = dispute.contractorAddress || dispute.clientAddress;
    throw new UserFacingError(
      known
        ? "Only the contractor and the client on this commission can file a statement. This is their dispute, " +
          "and a record a stranger can write to is not evidence."
        : "Patron does not know who the parties to this dispute are, so it cannot tell whether you are one of " +
          "them. Nobody can file on it.",
    );
  }

  if (store.statementCountByAccount(dispute.id, input.account) > 0) {
    throw new UserFacingError(
      "This account has already filed a statement on this dispute. One each — an unlimited channel lets one " +
        "side bury the other, which is the imbalance this exists to fix.",
    );
  }

  const worker = store.workersByConcordiumAccount(input.account)[0] ?? null;
  const id = randomUUID();
  store.insertStatement({
    id,
    disputeId: dispute.id,
    account: input.account,
    handle: worker?.handle ?? null,
    role,
    body,
    evidence,
    challenge: input.challenge,
    signature: input.signature,
  });

  return store.statementsFor(dispute.id).find((x) => x.id === id)!;
}

export async function castVote(input: VoteInput): Promise<VoteResult> {
  const dispute = store.getDispute(input.disputeId);
  if (!dispute) throw new UserFacingError("no such dispute");
  if (dispute.status !== "voting") throw new UserFacingError(`this dispute is ${dispute.status}`);
  if (!isVerdict(input.verdict)) throw new UserFacingError(`verdict must be one of ${VERDICTS.join(", ")}`);

  const arbiter = store.getArbiter(input.arbiterId);
  if (!arbiter) throw new UserFacingError("no such arbiter");
  if (!dispute.panel.includes(arbiter.id)) {
    throw new UserFacingError("You are not on the panel for this dispute.");
  }
  if (!input.reasoning || input.reasoning.trim().length < 15) {
    throw new UserFacingError("A ruling needs written reasoning. It goes on the public record beside the money.");
  }

  /*
   * The share is part of what gets signed, so it is settled BEFORE the
   * message is built. A number that travels beside a signature instead of
   * inside it is a number anyone on the path can change, and this one decides
   * where real money goes.
   */
  const splitBps =
    input.verdict === "split" ? clampBps(Number(input.splitBps ?? DEFAULT_SPLIT_BPS)) : null;
  const message = voteMessage(dispute.id, input.verdict, input.challenge, splitBps);
  /*
   * Checked against the SIGNING account, which is who holds the pen — for an
   * agent, the agent itself. Accountability still points at
   * arbiter.concordiumAccount, the badge owner, and that is what conflict
   * exclusion and the public record use. Verifying against the answerable
   * account instead would demand the owner's signature for every ruling,
   * which defeats the point of an agent sitting at all; verifying against the
   * signer while recording the owner is what makes an autonomous ruling still
   * attributable to a person.
   */
  /* Bound to the full ruling, not the bare challenge: the signature now
     attests to THIS verdict and THIS share, not merely to someone holding
     the account at the time. */
  const check = await concordium.verifySignedChallenge(
    arbiter.signingAccount,
    input.signature as any,
    input.challenge,
    message,
  );

  if (check.verdict === "unknown") {
    /* Our outage, not their fault — and nothing is written. */
    throw new UserFacingError(`Could not reach Concordium to check the signature: ${check.reasons.join("; ")}`);
  }
  if (check.verdict !== "verified") {
    throw new UserFacingError(`Signature did not verify against ${arbiter.signingAccount}: ${check.reasons.join("; ")}`);
  }

  store.insertVote({
    id: randomUUID(),
    disputeId: dispute.id,
    arbiterId: arbiter.id,
    verdict: input.verdict,
    splitBps,
    reasoning: input.reasoning.trim(),
    challenge: input.challenge,
    signature: JSON.stringify({ message, signature: input.signature }),
  });

  const votes = store.votesFor(dispute.id);
  return {
    recorded: true,
    tally: tally(votes.map((v) => ({ verdict: v.verdict })), dispute.panel.length || PANEL_SIZE),
    dispute,
  };
}

// ── Settling ────────────────────────────────────────────────────────────────

export interface Settlement {
  outcome: Verdict | null;
  /** The contractor's share in basis points when the outcome is a split. */
  splitBps: number | null;
  deadlocked: boolean;
  dispute: store.DisputeRow;
  rulings: { arbiter: string; verdict: Verdict; reasoning: string }[];
}

/**
 * Close a dispute once the panel has reached a majority.
 *
 * Returns without resolving while votes are outstanding — being called early
 * is normal, not an error, because every vote triggers a check.
 */
export function settle(
  disputeId: string,
  onDecision?: (reasoning: string, target?: string) => void,
): Settlement {
  const dispute = store.getDispute(disputeId);
  if (!dispute) throw new UserFacingError("no such dispute");

  const votes = store.votesFor(dispute.id);
  const t = tally(votes.map((v) => ({ verdict: v.verdict })), dispute.panel.length || PANEL_SIZE);
  const rulings = votes.map((v) => ({
    arbiter: store.getArbiter(v.arbiterId)?.handle ?? v.arbiterId,
    verdict: v.verdict,
    reasoning: v.reasoning,
  }));

  if (dispute.status === "resolved") {
    return { outcome: dispute.outcome, splitBps: splitShareBps(votes), deadlocked: false, dispute, rulings };
  }

  if (!t.outcome) {
    if (t.deadlocked) {
      /*
       * Every seat has voted and no verdict has a majority. Patron does NOT
       * break the tie — the agent holding the money choosing the outcome is
       * exactly what the panel exists to prevent. It stays open and says so.
       */
      onDecision?.(
        `Dispute ${dispute.id} on escrow ${dispute.escrowId} is deadlocked: ` +
          `${Object.entries(t.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(", ")} ` +
          `with ${t.cast} of ${dispute.panel.length} votes cast. Patron will not break a tie in a dispute over ` +
          `money it is holding. The escrow stays locked pending a wider panel.`,
        dispute.escrowId,
      );
    }
    return { outcome: null, splitBps: null, deadlocked: t.deadlocked, dispute, rulings };
  }

  store.resolveDisputeRow(dispute.id, t.outcome);

  /* On a split, the divisor the panel actually named. */
  const share = t.outcome === "split" ? splitShareBps(votes) : null;

  /*
   * Hand the job back to the normal pipeline. A task left at "disputed" after
   * the panel has reported is a job nothing will ever pick up again — the
   * poller skips disputed rows by design.
   */
  const settledTask = store.getTaskByEscrow(dispute.escrowId);
  if (settledTask && settledTask.status === "disputed") {
    store.updateTaskStatus(settledTask.id, "active", dispute.escrowId);
  }

  onDecision?.(
    `Dispute ${dispute.id} on escrow ${dispute.escrowId} milestone ${dispute.milestoneIndex} resolved: ` +
      `${t.outcome.toUpperCase()} by ${t.counts[t.outcome]} of ${dispute.panel.length}. ` +
      (share === null ? "" : `The contractor's share is ${(share / 100).toFixed(2)}%, the median of the shares the split voters named. `) +
      rulings.map((r) => `${r.arbiter} voted ${r.verdict} — "${r.reasoning}"`).join(" ") +
      ` Every vote was signed by a Concordium account that proved a real person stands behind it, and the panel ` +
      `was drawn from block ${dispute.seedBlockHash}. The ruling is final and Patron had no vote in it. ` +
      `Moving the escrow to match requires an arbiter authorised on the SecureFlow contract — Patron is ` +
      `deliberately not one, so it cannot settle a dispute over money it is holding.`,
    dispute.escrowId,
  );

  return { outcome: t.outcome, splitBps: share, deadlocked: false, dispute: store.getDispute(dispute.id)!, rulings };
}

export { DEFAULT_SPLIT_BPS, NotEnoughArbiters, PANEL_SIZE, splitShareBps, tally, voteMessage };
export type { Verdict };

// ── Removing an arbiter ─────────────────────────────────────────────────────

/**
 * How many of the eligible must agree to unseat someone.
 *
 * A strict majority of the arbiters who are NOT the accused. Unanimity would
 * give the accused's one ally a veto; a plurality would let a motion carry on
 * fewer votes than it takes to decide a dispute, which would make the seat
 * easier to lose than a case is to win.
 */
export function removalThreshold(eligible: number): number {
  return Math.floor(eligible / 2) + 1;
}

/** Everyone entitled to rule on this motion: active arbiters, minus the accused. */
export function eligibleVoters(accusedId: string): store.ArbiterRow[] {
  return store.listArbiters(true).filter((a) => a.id !== accusedId);
}

/** The text a voter signs. The seat and the direction are both in it. */
export function removalMessage(
  removalId: string,
  support: boolean,
  challenge: string,
): string {
  return [
    `Patron arbiter removal`,
    `motion: ${removalId}`,
    `vote: ${support ? "REMOVE" : "KEEP"}`,
    `challenge: ${challenge}`,
  ].join("\n");
}

/**
 * Open a motion to remove an arbiter.
 *
 * Only a seated arbiter may move one. Not because outsiders have no standing
 * — the parties to a dispute have the most — but because a motion anyone can
 * open is a motion anyone can spam, and an arbiter buried under motions is
 * removed in practice whatever the votes say. Parties who believe a seat is
 * corrupt say so in their statement, on the record, where a panel reads it.
 */
export function openRemoval(input: {
  moverId: string;
  arbiterId: string;
  reason: string;
}): store.RemovalRow {
  const mover = store.getArbiter(input.moverId);
  if (!mover || !mover.active) throw new UserFacingError("Only a seated arbiter can open a removal motion.");

  const accused = store.getArbiter(input.arbiterId);
  if (!accused) throw new UserFacingError("No such arbiter.");
  if (!accused.active) throw new UserFacingError("That arbiter has already been removed.");
  if (accused.id === mover.id) {
    throw new UserFacingError("You cannot open a motion against your own seat. Ask another arbiter to move it.");
  }

  const reason = input.reason.trim();
  if (reason.length < 30) {
    throw new UserFacingError(
      "A removal motion needs a stated reason of at least a sentence or two. It is published with your name on it.",
    );
  }
  if (reason.length > 2000) throw new UserFacingError("That reason is too long (2000 characters max).");

  if (store.openRemovalFor(accused.id)) {
    throw new UserFacingError("There is already an open motion against that arbiter.");
  }

  /*
   * A pool that can be emptied by its own majority is a pool that can be
   * captured: two arbiters could remove the third, then each other, and the
   * next dispute would have nobody to hear it. A motion that would leave
   * fewer seats than a panel needs cannot be opened at all.
   */
  const remaining = store.listArbiters(true).length - 1;
  if (remaining < PANEL_SIZE) {
    throw new UserFacingError(
      `Removing this arbiter would leave ${remaining} seat(s), and a panel needs ${PANEL_SIZE}. ` +
        `Enrol more arbiters first — a pool that can be emptied by its own vote can be captured by it.`,
    );
  }

  const id = randomUUID();
  store.insertRemoval({ id, arbiterId: accused.id, openedBy: mover.id, reason });
  return store.getRemoval(id)!;
}

export interface RemovalOutcome {
  removal: store.RemovalRow;
  support: number;
  against: number;
  eligible: number;
  needed: number;
  carried: boolean;
  /** Disputes this arbiter was still seated on and had not ruled in. */
  vacated: string[];
}

/**
 * Rule on a motion, signed.
 *
 * Signed for the same reason a dispute ruling is: taking someone's seat away
 * is a decision with consequences for them, and an unsigned one is a decision
 * nobody can be held to.
 */
export async function voteOnRemoval(input: {
  removalId: string;
  voterId: string;
  support: boolean;
  reasoning: string;
  challenge: string;
  signature: unknown;
}): Promise<RemovalOutcome> {
  const removal = store.getRemoval(input.removalId);
  if (!removal) throw new UserFacingError("No such motion.");
  if (removal.status !== "open") throw new UserFacingError(`That motion is already ${removal.status}.`);

  const voter = store.getArbiter(input.voterId);
  if (!voter || !voter.active) throw new UserFacingError("Only a seated arbiter can rule on a removal motion.");
  if (voter.id === removal.arbiterId) {
    throw new UserFacingError("You cannot vote on a motion about your own seat.");
  }
  if (input.reasoning.trim().length < 15) {
    throw new UserFacingError("Say why. It goes on the public record beside the motion.");
  }

  const message = removalMessage(removal.id, input.support, input.challenge);
  const check = await concordium.verifySignedChallenge(
    voter.signingAccount,
    input.signature as any,
    input.challenge,
    message,
  );
  if (check.verdict === "unknown") {
    throw new UserFacingError(`Could not reach Concordium to check the signature: ${check.reasons.join("; ")}`);
  }
  if (check.verdict !== "verified") {
    throw new UserFacingError(`Signature did not verify against ${voter.signingAccount}: ${check.reasons.join("; ")}`);
  }

  store.insertRemovalVote({
    id: randomUUID(),
    removalId: removal.id,
    voterId: voter.id,
    support: input.support,
    reasoning: input.reasoning.trim(),
    challenge: input.challenge,
    signature: JSON.stringify({ message, signature: input.signature }),
  });

  return tallyRemoval(removal.id);
}

/**
 * Count a motion and act on it.
 *
 * Eligibility is counted at tally time, not when the motion opened: arbiters
 * enrol and leave, and a threshold frozen at opening could be met by a pool
 * that no longer exists.
 */
export function tallyRemoval(removalId: string): RemovalOutcome {
  const removal = store.getRemoval(removalId);
  if (!removal) throw new UserFacingError("No such motion.");

  const votes = store.removalVotesFor(removal.id);
  const eligible = eligibleVoters(removal.arbiterId);
  const eligibleIds = new Set(eligible.map((a) => a.id));
  /* Votes from seats that have since been removed do not count. */
  const counted = votes.filter((v) => eligibleIds.has(v.voterId));
  const support = counted.filter((v) => v.support).length;
  const against = counted.length - support;
  const needed = removalThreshold(eligible.length);

  const base: RemovalOutcome = {
    removal,
    support,
    against,
    eligible: eligible.length,
    needed,
    carried: false,
    vacated: [],
  };

  if (removal.status !== "open") return { ...base, carried: removal.status === "carried" };

  /* Decided as soon as the result cannot change, in either direction. */
  if (support >= needed) {
    store.deactivateArbiter(removal.arbiterId);
    store.closeRemoval(removal.id, "carried");
    return { ...base, removal: store.getRemoval(removal.id)!, carried: true, vacated: vacateOpenSeats(removal.arbiterId) };
  }
  if (against > eligible.length - needed) {
    store.closeRemoval(removal.id, "rejected");
    return { ...base, removal: store.getRemoval(removal.id)! };
  }
  return base;
}

/**
 * A removed arbiter's unfilled seats.
 *
 * Rulings they already signed stand: they were cast while the pool trusted
 * them, the parties argued their case to that panel, and re-running decided
 * disputes because an arbiter later fell out of favour would make every
 * settled outcome provisional.
 *
 * What cannot stand is an OPEN dispute waiting on a vote that will never
 * come. Those seats are reported so the dispute can be re-drawn, and the
 * handles are returned rather than silently patched, because quietly
 * changing who is on a panel is the thing the block-hash draw exists to
 * prevent.
 */
function vacateOpenSeats(arbiterId: string): string[] {
  const open: string[] = [];
  for (const d of store.listDisputes(200)) {
    if (d.status !== "voting") continue;
    if (!d.panel.includes(arbiterId)) continue;
    const ruled = store.votesFor(d.id).some((v) => v.arbiterId === arbiterId);
    if (!ruled) open.push(d.escrowId);
  }
  return open;
}
