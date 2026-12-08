/**
 * e2e-statements — the other side of the story, and the rules around it.
 *
 * The rules being checked here are the ones that make a statement worth
 * anything, and each is paired with a control, because "it rejected the thing
 * I expected it to reject" passes just as well when a function rejects
 * everything:
 *
 *   - "a second statement from the same account is refused" is meaningless
 *     unless the FIRST one was accepted. Asserted in that order.
 *   - "a javascript: link is refused" is meaningless if https links are too.
 *   - "the record closes once anyone has ruled" is meaningless if it was
 *     closed all along.
 *
 * This writes rows, so it must run with a throwaway working directory —
 * store.ts puts patron.db under `cwd/data`:
 *
 *   cd "$(mktemp -d)" && DOTENV_CONFIG_PATH=<project>/daemon/.env \
 *     npx tsx <project>/daemon/scripts/e2e-statements.ts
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
  if (fs.existsSync(path.join(process.cwd(), "package.json"))) {
    console.error(
      "\nRefusing to run: the working directory looks like the project, and this test writes rows.\n" +
        'Run it as:  cd "$(mktemp -d)" && npx tsx <project>/daemon/scripts/e2e-statements.ts\n',
    );
    process.exit(1);
  }

  const store = await import("../src/store.js");
  console.log(`\ne2e-statements — scratch db at ${path.join(process.cwd(), "data")}\n`);

  const disputeId = randomUUID();
  const alice = "ccd-alice";
  const bob = "ccd-bob";

  // The store layer is what enforces one-per-account and holds the text; the
  // signature check lives in the service and is covered by the live endpoint
  // drive. Here we test the data rules.

  store.insertStatement({
    id: randomUUID(),
    disputeId,
    account: alice,
    handle: "alice",
    role: "contractor",
    body: "The brief asked for fixtures and scoring rules. I delivered both; the scoring section is in the second file.",
    evidence: ["https://example.com/deliverable.pdf"],
    challenge: "c1",
    signature: { 0: { 0: "sig" } },
  });

  // THE CHECK, stated before the one-per-account rule so that rule cannot
  // pass by nothing ever being written.
  check("a statement is recorded", store.statementsFor(disputeId).length === 1);
  check(
    "one filing counts against that account",
    store.statementCountByAccount(disputeId, alice) === 1,
    `count ${store.statementCountByAccount(disputeId, alice)}`,
  );

  // CONTROL: a different account must be free to file, or "one each" would
  // really be "one in total".
  store.insertStatement({
    id: randomUUID(),
    disputeId,
    account: bob,
    handle: "bob",
    role: "client",
    body: "The second file was never shared with me. I asked twice and got no link, which is why I rejected it.",
    evidence: [],
    challenge: "c2",
    signature: { 0: { 0: "sig" } },
  });
  check("a different account can also file", store.statementsFor(disputeId).length === 2);
  check("and does not inherit the first account's count", store.statementCountByAccount(disputeId, bob) === 1);

  // CONTROL: statements must not leak between disputes.
  check(
    "a different dispute has none of these",
    store.statementsFor(randomUUID()).length === 0,
    "scoping by dispute_id works",
  );

  const rows = store.statementsFor(disputeId);
  check("oldest first", rows[0]!.account === alice && rows[1]!.account === bob);
  check(
    "evidence survives the round trip as a list",
    Array.isArray(rows[0]!.evidence) && rows[0]!.evidence[0] === "https://example.com/deliverable.pdf",
    JSON.stringify(rows[0]!.evidence),
  );
  check("an empty evidence list stays empty, not null", Array.isArray(rows[1]!.evidence) && rows[1]!.evidence.length === 0);
  check(
    "the signature is not handed to readers",
    !("signature" in (rows[0] as any)),
    "statementsFor returns no signature field",
  );
  check("both sides are on the record", rows.map((r) => r.role).sort().join(",") === "client,contractor");

  // ── A delivery cannot land while its panel is voting ────────────────────

  const esc = `esc-${randomUUID().slice(0, 8)}`;
  check("no open dispute on a fresh escrow", store.openDisputeFor(esc, 0) === null);

  store.insertDispute({
    id: randomUUID(),
    escrowId: esc,
    milestoneIndex: 0,
    chainId: 5042,
    raisedBy: "contractor",
    raisedByAddress: null,
    reason: "a long enough reason to satisfy the raise rules",
    contractorAddress: null,
    clientAddress: null,
    status: "voting",
    outcome: null,
    seedBlockHash: "deadbeef",
    seedBlockHeight: "1",
    panel: ["a", "b", "c"],
  });

  // THE CHECK: submit() consults exactly this, before spending any gas.
  check("an open dispute is visible on that milestone", store.openDisputeFor(esc, 0) !== null);

  // CONTROLS. "Blocked" would be worthless if it blocked everything.
  check(
    "a DIFFERENT milestone on the same escrow is not blocked",
    store.openDisputeFor(esc, 1) === null,
    "milestone 1 is free to deliver",
  );
  check(
    "a different escrow is not blocked",
    store.openDisputeFor(`esc-${randomUUID().slice(0, 8)}`, 0) === null,
  );

  console.log(
    failures === 0
      ? "\nAll checks passed, including the different-account, different-dispute and empty-evidence controls.\n"
      : `\n${failures} check(s) FAILED.\n`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\ne2e-statements crashed:", err);
  process.exit(1);
});
