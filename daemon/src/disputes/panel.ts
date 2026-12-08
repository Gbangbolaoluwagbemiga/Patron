import { createHash, randomUUID } from "node:crypto";
import * as concordium from "../concordium/index.js";
import * as store from "../store.js";

/**
 * Who judges a dispute, and why they cannot be chosen by Patron.
 *
 * THE PROBLEM WITH AN ARBITER
 *
 * An arbiter is someone deciding who gets other people's money. If they are
 * anonymous, nothing stops one person being all three members of a panel, and
 * nothing happens to them if they rule corruptly. That is the accountability
 * hole this entire layer exists to close, so the dispute channel is where
 * Concordium earns its place rather than decorating one.
 *
 * Three properties, each of which has to be true or the panel is theatre:
 *
 *   1. EVERY ARBITER IS ANSWERABLE. No proved Concordium identity, no seat.
 *      A corrupt ruling traces to a credential an anonymity revoker can unmask
 *      through due process.
 *
 *   2. CONFLICTS ARE CHECKED AT THE IDENTITY LAYER, NOT THE ADDRESS LAYER.
 *      Arc addresses are free — a contractor can make a hundred and seat
 *      themselves on their own panel. A Concordium identity is not free, and
 *      both parties already proved one to be here. So the exclusion compares
 *      ACCOUNTS, which survives someone showing up under a fresh address.
 *
 *   3. PATRON DOES NOT PICK. The draw is seeded by a Concordium block hash
 *      from after the dispute was raised. Patron cannot know it in advance and
 *      cannot change it afterwards, and anyone can recompute the draw from the
 *      block height recorded on the dispute. An agent that both runs the
 *      marketplace and hand-picks the judges is not running arbitration.
 */

/** How many arbiters hear a dispute. Odd, so a majority always exists. */
export const PANEL_SIZE = Number(process.env.DISPUTE_PANEL_SIZE ?? 3);

export type Verdict = "release" | "refund" | "split";

export interface PanelDraw {
  panel: store.ArbiterRow[];
  seedBlockHash: string;
  seedBlockHeight: string;
  /** Everyone excluded, and why — the record of who did NOT get to judge. */
  excluded: { handle: string; account: string; why: string }[];
}

export class NotEnoughArbiters extends Error {
  constructor(
    readonly eligible: number,
    readonly needed: number,
    readonly excluded: PanelDraw["excluded"],
  ) {
    super(
      `only ${eligible} eligible arbiter(s) for a panel of ${needed}` +
        (excluded.length ? ` — ${excluded.length} excluded` : ""),
    );
  }
}

/**
 * Deterministic shuffle from a seed.
 *
 * Fisher-Yates driven by SHA-256 of (seed ‖ counter), so the same seed always
 * yields the same order and anyone holding the block hash can reproduce it.
 * `Math.random()` here would make the draw unauditable, which defeats the
 * point of seeding it from a block at all.
 */
function seededShuffle<T>(items: T[], seed: string): T[] {
  const out = [...items];
  let counter = 0;
  const next = () => {
    const h = createHash("sha256").update(`${seed}:${counter++}`).digest();
    /* 48 bits is plenty and stays inside a safe integer. */
    return h.readUIntBE(0, 6) / 0x1000000000000;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** The Concordium account an Arc address proved, if it proved one. */
function accountFor(address: string | null | undefined): string | null {
  if (!address) return null;
  return store.verificationForAddress(address)?.account ?? null;
}

/**
 * Draw a panel for one dispute.
 *
 * Throws NotEnoughArbiters rather than quietly seating a smaller panel. A
 * two-person panel can deadlock and a one-person panel is just an opinion; in
 * both cases "the dispute could not be heard" is the honest outcome and the
 * matter stays open for a human, which is what the old escalation path did.
 */
export async function drawPanel(input: {
  escrowId: string;
  milestoneIndex: number;
  contractorAddress?: string | null;
  clientAddress?: string | null;
}): Promise<PanelDraw> {
  /*
   * The seed is taken NOW, when the dispute is raised — not at vote time, and
   * not from a block chosen later. Taking it afterwards would let whoever
   * triggers the draw keep re-triggering until they liked the panel.
   */
  const grpc = concordium.grpc();
  const status = await grpc.getConsensusStatus();
  const height = status.lastFinalizedBlockHeight;
  const hashes = await grpc.getBlocksAtHeight(height);
  const blockHash = hashes[0];
  if (!blockHash) throw new Error(`no finalized block at height ${height}`);
  const seedBlockHash = blockHash.toString();

  const contractorAccount = accountFor(input.contractorAddress);
  const clientAccount = accountFor(input.clientAddress);

  const excluded: PanelDraw["excluded"] = [];
  const eligible: store.ArbiterRow[] = [];

  for (const a of store.listArbiters(true)) {
    if (contractorAccount && a.concordiumAccount === contractorAccount) {
      excluded.push({ handle: a.handle, account: a.concordiumAccount, why: "is the contractor in this dispute" });
      continue;
    }
    if (clientAccount && a.concordiumAccount === clientAccount) {
      excluded.push({ handle: a.handle, account: a.concordiumAccount, why: "is the client in this dispute" });
      continue;
    }
    eligible.push(a);
  }

  if (eligible.length < PANEL_SIZE) {
    throw new NotEnoughArbiters(eligible.length, PANEL_SIZE, excluded);
  }

  /*
   * The escrow id is mixed into the seed so two disputes drawn from the same
   * block get different panels. Without it, every dispute raised in the same
   * two-second window would be heard by exactly the same three people.
   */
  const seed = `${seedBlockHash}:${input.escrowId}:${input.milestoneIndex}`;
  const panel = seededShuffle(eligible, seed).slice(0, PANEL_SIZE);

  return { panel, seedBlockHash, seedBlockHeight: height.toString(), excluded };
}

/** Re-run a recorded draw. A dispute whose panel cannot be reproduced is suspect. */
export function reproduceDraw(
  seedBlockHash: string,
  escrowId: string,
  milestoneIndex: number,
  eligible: store.ArbiterRow[],
): store.ArbiterRow[] {
  return seededShuffle(eligible, `${seedBlockHash}:${escrowId}:${milestoneIndex}`).slice(0, PANEL_SIZE);
}

export interface Tally {
  counts: Record<Verdict, number>;
  cast: number;
  needed: number;
  /** Set only when one verdict has an outright majority of the whole panel. */
  outcome: Verdict | null;
  /** True when every seat has voted and still no majority exists. */
  deadlocked: boolean;
}

/**
 * Count the votes.
 *
 * The threshold is a majority of the WHOLE PANEL — two of three — not a
 * majority of whatever has been cast so far. The distinction matters: counting
 * percentages of cast votes would let the first arbiter to rule decide alone,
 * because one vote out of one is 100%. Requiring two means a single arbiter
 * can never settle anything, while a third who never turns up cannot stall a
 * verdict the other two agree on.
 */
export function tally(votes: { verdict: Verdict }[], panelSize = PANEL_SIZE): Tally {
  const counts: Record<Verdict, number> = { release: 0, refund: 0, split: 0 };
  for (const v of votes) counts[v.verdict] = (counts[v.verdict] ?? 0) + 1;

  const needed = Math.floor(panelSize / 2) + 1;
  const winner = (Object.keys(counts) as Verdict[]).find((k) => counts[k] >= needed) ?? null;

  return {
    counts,
    cast: votes.length,
    needed,
    outcome: winner,
    deadlocked: winner === null && votes.length >= panelSize,
  };
}

/**
 * How a SPLIT is actually divided.
 *
 * "split" was a verdict the panel could reach and the system could not carry
 * out: the contract settles a dispute as two explicit amounts —
 * resolveDispute(escrow, milestone, freelancerAmount, clientAmount) — and
 * nothing anywhere decided what those amounts were. A third of the ballot
 * meant "divide it" with no divisor.
 *
 * So an arbiter voting split names the contractor's share, and the panel's
 * share is the MEDIAN of the ones who voted split. Median, not mean, because
 * one arbiter typing 0 or 100 should not drag the result: with three seats a
 * single outlier cannot move the median at all, which is the same reason the
 * verdict itself is decided by majority rather than by averaging opinions.
 *
 * Where nobody named a share, it is an even divide — stated here rather than
 * left as an accident of an empty list.
 */
export const DEFAULT_SPLIT_BPS = 5_000; // half, in basis points

export function splitShareBps(votes: { verdict: Verdict; splitBps?: number | null }[]): number {
  const named = votes
    .filter((v) => v.verdict === "split" && typeof v.splitBps === "number")
    .map((v) => clampBps(v.splitBps as number))
    .sort((a, b) => a - b);
  if (named.length === 0) return DEFAULT_SPLIT_BPS;
  const mid = Math.floor(named.length / 2);
  /* Even count: the lower of the two middles, so the result is always a share
     an arbiter actually named rather than one nobody voted for. */
  return named.length % 2 === 1 ? named[mid]! : named[mid - 1]!;
}

/** Shares outside 0–100% are not opinions, they are mistakes. */
export function clampBps(bps: number): number {
  if (!Number.isFinite(bps)) return DEFAULT_SPLIT_BPS;
  return Math.min(10_000, Math.max(0, Math.round(bps)));
}

/**
 * The message an arbiter signs. Readable, so a wallet popup is not a blind
 * approval.
 *
 * The split share is part of it. It has to be: the share decides where real
 * money goes, and a number that rides alongside an unsigned signature is a
 * number anyone between the wallet and the daemon can change.
 */
export function voteMessage(
  disputeId: string,
  verdict: Verdict,
  challenge: string,
  splitBps?: number | null,
): string {
  const lines = [`Patron dispute ruling`, `dispute: ${disputeId}`, `verdict: ${verdict}`];
  if (verdict === "split") {
    lines.push(`contractor share: ${(clampBps(splitBps ?? DEFAULT_SPLIT_BPS) / 100).toFixed(2)}%`);
  }
  lines.push(`challenge: ${challenge}`);
  return lines.join("\n");
}

export function newId(): string {
  return randomUUID();
}
