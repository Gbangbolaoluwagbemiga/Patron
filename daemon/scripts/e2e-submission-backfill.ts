/**
 * e2e-submission-backfill — does the reconstruction write the right row, once?
 *
 * The backfill writes into the decision log, which is the record the whole
 * project's credibility rests on, so each claim here is paired with a control:
 *
 *   - "it reconstructs a delivery" is meaningless if it reconstructs one for
 *     every task, so a task that was only ever HIRED must get nothing.
 *   - "it is idempotent" is meaningless if it never wrote anything, so the
 *     first write is asserted before the second boot is tested.
 *   - it must attach to the EARLIEST review, not whichever row SQLite hands
 *     back first — so two reviews are seeded, deliberately out of order.
 *
 * Writes rows. Run from a throwaway directory:
 *   cd "$(mktemp -d)" && DOTENV_CONFIG_PATH=<project>/daemon/.env \
 *     npx tsx <project>/daemon/scripts/e2e-submission-backfill.ts
 */
import "dotenv/config";
import * as fs from "node:fs";
import * as path from "node:path";

let bad = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
}

async function main() {
  if (fs.existsSync(path.join(process.cwd(), "package.json"))) {
    console.error('\nRefusing to run here: this writes rows. cd "$(mktemp -d)" first.\n');
    process.exit(1);
  }

  const store = await import("../src/store.js");
  const now = Date.now();

  // Two reviews on one task, newest inserted FIRST so "earliest" cannot pass
  // by accident of insertion order.
  store.recordDecision({ id: "r1", taskId: "77", type: "work_rejected", reasoning: "too short", target: "0xlater", timestamp: now });
  store.recordDecision({ id: "r0", taskId: "77", type: "work_rejected", reasoning: "first look", target: "0xfirst", timestamp: now - 50_000 });
  // CONTROL: hired, never reviewed. Nothing was delivered, so nothing may be invented.
  store.recordDecision({ id: "h1", taskId: "88", type: "applicant_accepted", reasoning: "hired", target: "0xccc", timestamp: now });

  // The backfill runs at import time, so a second import in THIS process is
  // cached and proves nothing. Re-run the function directly instead.
  (store as unknown as { backfillMissingSubmissions: () => void }).backfillMissingSubmissions();

  const subs = () => store.listDecisions(300).filter((d: any) => d.type === "work_submitted");
  const t77 = () => subs().filter((d: any) => d.task_id === "77");

  check("a delivery is reconstructed for the reviewed task", t77().length === 1, `got ${t77().length}`);
  check("CONTROL: nothing is invented for a task that was only hired",
    subs().filter((d: any) => d.task_id === "88").length === 0);

  const row = t77()[0];
  if (row) {
    check("the row says it is reconstructed", /reconstructed, not original/.test(row.reasoning));
    check("it invents no transaction hash", !/0x[0-9a-f]{64}/i.test(row.reasoning));
    check("it sits one second before the EARLIEST review", row.timestamp === now - 50_000 - 1000,
      `${row.timestamp} vs expected ${now - 50_000 - 1000}`);
    check("it carries the earliest review's contractor, not the later one", row.target === "0xfirst",
      `got ${row.target}`);
  }

  // Only now is idempotency a meaningful question.
  (store as unknown as { backfillMissingSubmissions: () => void }).backfillMissingSubmissions();
  check("a second boot adds nothing", t77().length === 1, `got ${t77().length}`);

  console.log(bad === 0 ? "\nAll checks passed, controls included.\n" : `\n${bad} check(s) FAILED.\n`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
