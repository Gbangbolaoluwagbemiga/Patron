/**
 * e2e-arbiter-gate — the invite gate, and the rule that an agent's seat
 * belongs to the human behind it.
 *
 * Both of these are the kind of thing that looks right from the outside while
 * being wrong, so every check is paired with a control:
 *
 *   - "Enrolment without a code is refused" passes trivially if enrolment is
 *     broken and refuses everything. Hence the control that a valid code
 *     works.
 *   - "A code cannot be used twice" passes if the code never worked at all.
 *     Hence asserting the FIRST use succeeded.
 *   - "Two agents with one owner collapse to one seat" passes if upsert is
 *     broken and never inserts anything. Hence the control that two agents
 *     with DIFFERENT owners produce two seats.
 *
 * It writes to a database, so it must be run with a throwaway working
 * directory — store.ts puts patron.db under `cwd/data`:
 *
 *   cd "$(mktemp -d)" && npx tsx <abs path>/scripts/e2e-arbiter-gate.ts
 *
 * The runner below refuses to proceed if cwd looks like the project, rather
 * than quietly scribbling on the dev database.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

let failures = 0;
function check(name: string, pass: boolean, detail = "") {
  if (!pass) failures++;
  console.log(`${pass ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
}

async function main() {
  /*
   * Guard first, BEFORE importing the store — importing it is what creates
   * and opens the database, so checking afterwards would be too late.
   */
  if (fs.existsSync(path.join(process.cwd(), "package.json"))) {
    console.error(
      "\nRefusing to run: the working directory looks like the project, and this test writes rows.\n" +
        'Run it as:  cd "$(mktemp -d)" && npx tsx <project>/daemon/scripts/e2e-arbiter-gate.ts\n',
    );
    process.exit(1);
  }

  const store = await import("../src/store.js");
  console.log(`\ne2e-arbiter-gate — scratch db at ${path.join(process.cwd(), "data")}\n`);

  // ── The invite gate ───────────────────────────────────────────────────────

  const code = `code-${randomUUID()}`;
  store.mintInvite(code, "test");

  check("a minted code exists and is unused", store.getInvite(code)?.usedAt === null);

  // THE CHECK: first redemption works. Stated before the single-use one, so
  // "cannot be used twice" cannot pass by the code never working.
  const first = store.consumeInvite(code, "acct-alice");
  check("a valid code is accepted once", first === true);

  const second = store.consumeInvite(code, "acct-mallory");
  check("the same code cannot be redeemed again", second === false);

  const burned = store.getInvite(code);
  check(
    "the code is burned against the account that used it, not the one that tried",
    burned?.usedByAccount === "acct-alice",
    `used_by_account = ${burned?.usedByAccount}`,
  );

  // CONTROL: a code that was never minted must be refused, so acceptance is
  // about the row existing rather than about the string's shape.
  check("a code that was never minted is refused", store.consumeInvite(`code-${randomUUID()}`, "acct-bob") === false);

  // ── An agent's seat belongs to its owner ──────────────────────────────────

  const owner = "ccd-owner-1";
  store.upsertArbiter({
    id: randomUUID(),
    handle: "agent:one",
    kind: "agent",
    concordiumAccount: owner,
    signingAccount: "ccd-agent-a",
    badge: "BADGE-A",
    proved: ["is a CIS-8004 agent"],
  });
  store.upsertArbiter({
    id: randomUUID(),
    handle: "agent:two",
    kind: "agent",
    concordiumAccount: owner,
    signingAccount: "ccd-agent-b",
    badge: "BADGE-B",
    proved: ["is a CIS-8004 agent"],
  });

  const forOwner = store.listArbiters(true).filter((a) => a.concordiumAccount === owner);
  check(
    "two agents owned by the same account hold ONE seat, not two",
    forOwner.length === 1,
    `${forOwner.length} seat(s) for ${owner}`,
  );

  // CONTROL: the collapse must be caused by the shared owner, not by upsert
  // failing to insert anything.
  store.upsertArbiter({
    id: randomUUID(),
    handle: "agent:three",
    kind: "agent",
    concordiumAccount: "ccd-owner-2",
    signingAccount: "ccd-agent-c",
    badge: "BADGE-C",
    proved: ["is a CIS-8004 agent"],
  });
  check(
    "an agent with a DIFFERENT owner does get its own seat",
    store.listArbiters(true).filter((a) => a.kind === "agent").length === 2,
  );

  // A human who also runs an agent must not end up with two votes.
  store.upsertArbiter({
    id: randomUUID(),
    handle: "the owner, in person",
    kind: "human",
    concordiumAccount: owner,
    signingAccount: owner,
    proved: ["is 18 or older"],
  });
  check(
    "sitting in person as well as through an agent is still one seat",
    store.listArbiters(true).filter((a) => a.concordiumAccount === owner).length === 1,
  );

  // ── Signing and answerable are kept apart ────────────────────────────────

  const row = store.listArbiters(true).find((a) => a.concordiumAccount === "ccd-owner-2");
  check(
    "the signing account and the answerable account are stored separately",
    row?.signingAccount === "ccd-agent-c" && row?.concordiumAccount === "ccd-owner-2",
    `signs as ${row?.signingAccount}, answerable ${row?.concordiumAccount}`,
  );
  check("the badge is recorded on the seat", row?.badge === "BADGE-C", `badge ${row?.badge}`);

  console.log(
    failures === 0
      ? "\nAll checks passed, including the never-minted, different-owner and first-use controls.\n"
      : `\n${failures} check(s) FAILED.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\ne2e-arbiter-gate crashed:", err);
  process.exit(1);
});
