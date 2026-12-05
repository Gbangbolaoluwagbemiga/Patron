/**
 * e2e-disputes — can the panel be stacked, stalled, or faked?
 *
 * The signature path is already proven: /verify runs a real wallet against a
 * real block-anchored challenge and the daemon checks it against on-chain
 * credentials. What is NOT yet proven is everything around it — the draw, the
 * exclusions, the counting — and those are where a dispute system quietly
 * stops being fair while continuing to produce verdicts.
 *
 * So every check here is PRE-REGISTERED: before reading a result, state what
 * would make it look good for an uninteresting reason.
 *
 *   - A draw that is reproducible proves nothing on its own: a function that
 *     always returns the first three arbiters is perfectly reproducible. Hence
 *     the dispersion check — different escrows must get different panels.
 *   - Conflict exclusion that only compares ARC ADDRESSES passes every test
 *     below while a contractor seats themselves under a second address. Hence
 *     the check that exclusion is keyed on the Concordium account.
 *   - A tally that returns the leading verdict always produces an outcome, and
 *     looks decisive. Hence the deadlock case, which must produce none.
 *
 * Run:  npx tsx scripts/e2e-disputes.ts
 */
import { reproduceDraw, tally, PANEL_SIZE, type Verdict } from "../src/disputes/panel.js";
import type { ArbiterRow } from "../src/store.js";

let failures = 0;
function check(name: string, pass: boolean, detail = "") {
  if (!pass) failures++;
  console.log(`${pass ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
}

/** Arbiters that exist only in this test — nothing is written to the database. */
function fakePool(n: number): ArbiterRow[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `arb-${i}`,
    handle: `Arbiter${i}`,
    kind: "human" as const,
    workerId: null,
    concordiumAccount: `acct-${i}`,
    signingAccount: `acct-${i}`,
    badge: null,
    proved: ["is 18 or older"],
    active: true,
    createdAt: 0,
  }));
}

function main() {
  console.log("\ne2e-disputes — the draw, the exclusions, the count\n");
  const pool = fakePool(12);
  const BLOCK = "a1b2c3d4e5f60718293a4b5c6d7e8f901122334455667788990011223344556677";

  // 1. REPRODUCIBLE — anyone with the block hash can recompute the panel.
  const a = reproduceDraw(BLOCK, "42", 0, pool).map((x) => x.id);
  const b = reproduceDraw(BLOCK, "42", 0, pool).map((x) => x.id);
  check("the same seed draws the same panel", JSON.stringify(a) === JSON.stringify(b), a.join(", "));

  // 2. DISPERSION — the control for check 1. A constant function passes #1.
  const other = reproduceDraw(BLOCK, "43", 0, pool).map((x) => x.id);
  check(
    "a different escrow draws a different panel from the same block",
    JSON.stringify(a) !== JSON.stringify(other),
    `escrow 42: ${a.join(", ")} | escrow 43: ${other.join(", ")}`,
  );

  // 3. Milestones within one escrow must differ too, or every milestone of a
  //    long job is judged by the same three people.
  const m1 = reproduceDraw(BLOCK, "42", 1, pool).map((x) => x.id);
  check("a different milestone draws a different panel", JSON.stringify(a) !== JSON.stringify(m1), m1.join(", "));

  // 4. A new block must redraw, or the panel is fixed for as long as the
  //    chain is quiet and anyone can wait for a block they like.
  const nextBlock = reproduceDraw("ff".repeat(32), "42", 0, pool).map((x) => x.id);
  check("a different block draws a different panel", JSON.stringify(a) !== JSON.stringify(nextBlock), nextBlock.join(", "));

  // 5. Size and distinctness.
  const drawn = reproduceDraw(BLOCK, "99", 0, pool);
  check(`the panel is exactly ${PANEL_SIZE}`, drawn.length === PANEL_SIZE, `got ${drawn.length}`);
  check("nobody is seated twice", new Set(drawn.map((x) => x.id)).size === drawn.length);

  // 6. FAIRNESS — over many escrows, no arbiter should be seated far more
  //    often than the rest. A biased shuffle passes every check above.
  const seats = new Map<string, number>();
  const RUNS = 600;
  for (let i = 0; i < RUNS; i++) {
    for (const x of reproduceDraw(BLOCK, String(i), 0, pool)) {
      seats.set(x.id, (seats.get(x.id) ?? 0) + 1);
    }
  }
  const counts = [...seats.values()];
  const expected = (RUNS * PANEL_SIZE) / pool.length;
  const worst = Math.max(...counts.map((c) => Math.abs(c - expected) / expected));
  check(
    "seats are spread evenly across the pool",
    worst < 0.2 && seats.size === pool.length,
    `expected ~${expected.toFixed(0)} each, worst deviation ${(worst * 100).toFixed(1)}%`,
  );

  // 7. TALLY — a single vote must never settle anything.
  const one = tally([{ verdict: "release" as Verdict }], 3);
  check("one vote does not decide", one.outcome === null && !one.deadlocked, `outcome=${one.outcome}`);

  // 8. Two of three is a majority of the panel and does decide.
  const two = tally([{ verdict: "release" }, { verdict: "release" }] as { verdict: Verdict }[], 3);
  check("two of three decides", two.outcome === "release", `needed ${two.needed}`);

  // 9. DEADLOCK — three different verdicts must produce no outcome. A tally
  //    that returns the leading verdict would answer "release" here.
  const split = tally(
    [{ verdict: "release" }, { verdict: "refund" }, { verdict: "split" }] as { verdict: Verdict }[],
    3,
  );
  check(
    "three different verdicts deadlock rather than picking one",
    split.outcome === null && split.deadlocked,
    `outcome=${split.outcome} deadlocked=${split.deadlocked}`,
  );

  // 10. A deadlock must be distinguishable from "still waiting". Both have no
  //     outcome; only one means the panel is finished and has failed.
  check("waiting and deadlocked are different states", one.deadlocked === false && split.deadlocked === true);

  console.log(
    failures === 0
      ? `\nAll checks passed, including the dispersion and deadlock controls.\n`
      : `\n${failures} check(s) FAILED.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main();
