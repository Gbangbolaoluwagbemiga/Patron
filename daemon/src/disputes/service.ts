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
import { drawPanel, NotEnoughArbiters, PANEL_SIZE, tally, voteMessage, type Verdict } from "./panel.js";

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
 * Enrol an arbiter.
 *
 * The only way in is a completed Concordium proof, and the enrolment reuses
 * the verification already on the worker row rather than taking a second one.
 * There is no admin flag, no allow-list and no way for Patron to appoint
 * someone — which matters, because a marketplace that can appoint its own
 * judges has not separated anything.
 */
export function enrolArbiter(workerId: string): store.ArbiterRow {
  const worker = store.getWorker(workerId);
  if (!worker) throw new UserFacingError("no such worker");
  if (worker.verifiedAt === null || !worker.concordiumAccount) {
    throw new UserFacingError(
      "An arbiter must have proved a Concordium identity first. Complete /verify, then enrol — " +
        "an anonymous arbiter is the problem this panel exists to solve.",
    );
  }

  const existing = store.arbiterByAccount(worker.concordiumAccount);
  return store.upsertArbiter({
    id: existing?.id ?? randomUUID(),
    handle: worker.handle,
    workerId: worker.id,
    concordiumAccount: worker.concordiumAccount,
    proved: worker.verifiedProved,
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

  const draw = await drawPanel({
    escrowId: input.escrowId,
    milestoneIndex,
    contractorAddress: input.contractorAddress,
    clientAddress: input.clientAddress,
  });

  const dispute = store.insertDispute({
    id: randomUUID(),
    escrowId: input.escrowId,
    milestoneIndex,
    chainId,
    raisedBy: input.raisedBy,
    raisedByAddress: input.raisedByAddress ?? null,
    reason: input.reason.trim(),
    contractorAddress: input.contractorAddress ?? null,
    clientAddress: input.clientAddress ?? null,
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

  const message = voteMessage(dispute.id, input.verdict, input.challenge);
  const check = await concordium.verifySignedChallenge(
    arbiter.concordiumAccount,
    input.signature as any,
    input.challenge,
  );

  if (check.verdict === "unknown") {
    /* Our outage, not their fault — and nothing is written. */
    throw new UserFacingError(`Could not reach Concordium to check the signature: ${check.reasons.join("; ")}`);
  }
  if (check.verdict !== "verified") {
    throw new UserFacingError(`Signature did not verify against ${arbiter.concordiumAccount}: ${check.reasons.join("; ")}`);
  }

  store.insertVote({
    id: randomUUID(),
    disputeId: dispute.id,
    arbiterId: arbiter.id,
    verdict: input.verdict,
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
    return { outcome: dispute.outcome, deadlocked: false, dispute, rulings };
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
    return { outcome: null, deadlocked: t.deadlocked, dispute, rulings };
  }

  store.resolveDisputeRow(dispute.id, t.outcome);

  onDecision?.(
    `Dispute ${dispute.id} on escrow ${dispute.escrowId} milestone ${dispute.milestoneIndex} resolved: ` +
      `${t.outcome.toUpperCase()} by ${t.counts[t.outcome]} of ${dispute.panel.length}. ` +
      rulings.map((r) => `${r.arbiter} voted ${r.verdict} — "${r.reasoning}"`).join(" ") +
      ` Every vote was signed by a Concordium account that proved a real person stands behind it, and the panel ` +
      `was drawn from block ${dispute.seedBlockHash}. Patron executes this ruling; it did not make it.`,
    dispute.escrowId,
  );

  return { outcome: t.outcome, deadlocked: false, dispute: store.getDispute(dispute.id)!, rulings };
}

export { NotEnoughArbiters, PANEL_SIZE, tally, voteMessage };
export type { Verdict };
