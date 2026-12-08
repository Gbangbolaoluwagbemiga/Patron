import "dotenv/config";
/**
 * e2e-arbiter-removal — can the pool unseat one of its own, and only its own?
 *
 * The danger in a removal mechanism is not that it fails to remove anyone.
 * It is that it removes the wrong person, or that it can be used to capture
 * the pool. So every "it refused" is paired with a control showing it does
 * not refuse everything, and every "it carried" with one showing it does not
 * carry on fewer votes than it should.
 *
 * Writes rows. Run from a throwaway directory:
 *   cd "$(mktemp -d)" && DOTENV_CONFIG_PATH=<project>/daemon/.env \
 *     npx tsx <project>/daemon/scripts/e2e-arbiter-removal.ts
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

let bad = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
}
function refuses(name: string, fn: () => unknown, match: RegExp) {
  try {
    fn();
    check(name, false, "it was ALLOWED");
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    check(name, match.test(msg), msg.slice(0, 120));
  }
}

async function main() {
  if (fs.existsSync(path.join(process.cwd(), "package.json"))) {
    console.error('\nRefusing to run here: this writes rows. cd "$(mktemp -d)" first.\n');
    process.exit(1);
  }

  const store = await import("../src/store.js");
  const d = await import("../src/disputes/service.js");
  console.log(`\ne2e-arbiter-removal — scratch db at ${path.join(process.cwd(), "data")}\n`);

  const seat = (handle: string) => {
    const id = randomUUID();
    store.upsertArbiter({
      id,
      handle,
      workerId: null,
      concordiumAccount: `ccd-${handle}-${id.slice(0, 6)}`,
      proved: ["over 18"],
    });
    return store.arbiterByAccount(`ccd-${handle}-${id.slice(0, 6)}`)!;
  };

  // Four seats, so removing one still leaves a panel of three.
  const [a, b, c, dd] = [seat("ana"), seat("ben"), seat("cal"), seat("dee")];
  check("four seats enrolled", store.listArbiters(true).length === 4, `${store.listArbiters(true).length}`);

  // ── Who may move ───────────────────────────────────────────────────────
  refuses("a stranger cannot open a motion", () => d.openRemoval({ moverId: randomUUID(), arbiterId: a.id, reason: "x".repeat(40) }), /seated arbiter/i);
  refuses("you cannot move against your own seat", () => d.openRemoval({ moverId: a.id, arbiterId: a.id, reason: "x".repeat(40) }), /your own seat/i);
  refuses("a motion needs a stated reason", () => d.openRemoval({ moverId: b.id, arbiterId: a.id, reason: "bad" }), /reason/i);

  // THE CONTROL for all three: a proper motion from a seated arbiter works.
  const m = d.openRemoval({ moverId: b.id, arbiterId: a.id, reason: "Ruled for the same client three times without reading the record." });
  check("CONTROL: a seated arbiter CAN open a proper motion", !!m && m.status === "open");
  refuses("and only one open motion per seat", () => d.openRemoval({ moverId: c.id, arbiterId: a.id, reason: "y".repeat(40) }), /already an open motion/i);

  // ── Eligibility and threshold ──────────────────────────────────────────
  const t0 = d.tallyRemoval(m.id);
  check("the accused is not eligible to vote", t0.eligible === 3, `eligible ${t0.eligible}`);
  check("a majority of the eligible is needed", t0.needed === 2, `needed ${t0.needed}`);
  check("nothing carries on zero votes", t0.carried === false);

  // ── The signature gate ─────────────────────────────────────────────────
  let sigRefused = false;
  try {
    await d.voteOnRemoval({ removalId: m.id, voterId: b.id, support: true, reasoning: "as stated in the motion", challenge: "never-issued", signature: { 0: { 0: "00" } } });
  } catch (e: any) {
    sigRefused = /signature|challenge/i.test(String(e?.message ?? e));
  }
  check("an unsigned vote is refused", sigRefused);

  // The signature path is covered by the live endpoint drive; here we test
  // the counting rules, writing votes directly.
  const castDirect = (voter: any, support: boolean) =>
    store.insertRemovalVote({ id: randomUUID(), removalId: m.id, voterId: voter.id, support, reasoning: "recorded", challenge: "c", signature: "{}" });

  castDirect(c, true);
  const t1 = d.tallyRemoval(m.id);
  check("one vote to remove does not carry it", t1.carried === false && t1.support === 1, `support ${t1.support}`);
  check("and the arbiter is still seated", !!store.getArbiter(a.id)?.active);

  castDirect(dd, true);
  const t2 = d.tallyRemoval(m.id);
  check("a majority carries the motion", t2.carried === true, `support ${t2.support} of ${t2.eligible}, needed ${t2.needed}`);
  check("the seat is gone", store.getArbiter(a.id)?.active === false);
  check("the row survives, so past rulings keep their name", !!store.getArbiter(a.id));
  check("they drop out of the active pool", !store.listArbiters(true).some((x) => x.id === a.id));
  check("the motion is closed as carried", store.getRemoval(m.id)?.status === "carried");

  // ── Controls on the carry ──────────────────────────────────────────────
  refuses("a removed arbiter cannot be removed again", () => d.openRemoval({ moverId: b.id, arbiterId: a.id, reason: "z".repeat(40) }), /already been removed/i);
  refuses("a removed arbiter cannot open motions", () => d.openRemoval({ moverId: a.id, arbiterId: b.id, reason: "z".repeat(40) }), /seated arbiter/i);

  // ── The pool cannot be emptied ─────────────────────────────────────────
  check("three seats left", store.listArbiters(true).length === 3, `${store.listArbiters(true).length}`);
  refuses(
    "a motion that would leave fewer seats than a panel is refused",
    () => d.openRemoval({ moverId: b.id, arbiterId: c.id, reason: "This would drop the pool below a full panel." }),
    /needs 3|would leave/i,
  );
  // CONTROL: enrol another, and the same motion becomes possible — proving
  // the refusal is about pool size, not about c.
  seat("eve");
  const m2 = d.openRemoval({ moverId: b.id, arbiterId: c.id, reason: "Same motion, now that the pool can spare the seat." });
  check("CONTROL: with a spare seat the same motion opens", m2.status === "open");

  // ── Rejection path ─────────────────────────────────────────────────────
  const elig2 = d.eligibleVoters(c.id).length;
  const need2 = d.removalThreshold(elig2);
  const keepers = d.eligibleVoters(c.id).slice(0, elig2 - need2 + 1);
  for (const k of keepers) store.insertRemovalVote({ id: randomUUID(), removalId: m2.id, voterId: k.id, support: false, reasoning: "no case made", challenge: "c", signature: "{}" });
  const t3 = d.tallyRemoval(m2.id);
  check("enough KEEP votes reject the motion", t3.removal.status === "rejected", `support ${t3.support} against ${t3.against} of ${t3.eligible}`);
  check("and that arbiter keeps their seat", store.getArbiter(c.id)?.active === true);

  console.log(bad === 0 ? "\nAll checks passed, controls included.\n" : `\n${bad} check(s) FAILED.\n`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => { console.error("\ncrashed:", e); process.exit(1); });
