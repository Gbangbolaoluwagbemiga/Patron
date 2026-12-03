/**
 * demo-tiebreak — the thesis, in one run.
 *
 * Two applicants send the SAME cover letter to the same brief. Identical input,
 * so the scorer should reach the same number for both. One of them has proved a
 * Concordium identity; the other has not. The tie is then settled by who is
 * answerable, and the ledger says so in words.
 *
 * NOTHING HERE IS FAKED. It uses a worker who genuinely completed the proof
 * against Concordium testnet — a real wallet, a real block-anchored challenge,
 * a real zero-knowledge presentation verified server-side. A script that wrote
 * `verified = true` into the database to make the demo work would be
 * demonstrating the database, not the system, and this project's whole claim is
 * that it does not do that.
 *
 * If no verified worker exists yet, it says so and stops rather than inventing
 * one.
 *
 * Run:  npx tsx scripts/demo-tiebreak.ts
 */
import { pickBestApplicant } from "../src/agent/ApplicationScorer.js";
import * as store from "../src/store.js";
import type { AcceptanceBrief, AgentDecision, Application } from "../src/web3/types.js";

const BRIEF: AcceptanceBrief = {
  title: "A 60-second explainer animation for an escrow product",
  budget: 40,
  durationDays: 4,
  criteria: [
    "60 seconds (+/- 5s), 1920x1080, MP4",
    "Explains milestone escrow to a non-crypto audience",
    "No stock footage; original motion work only",
    "Source project file delivered alongside the export",
  ],
  deliverableFormat: "MP4 + source project file",
  revisionRounds: 2,
  milestones: [
    { description: "Script and storyboards", amount: 10 },
    { description: "Animation pass", amount: 20 },
    { description: "Sound and final export", amount: 10 },
  ],
};

/**
 * One letter, sent by both. The point of the exercise is that the WORK is
 * indistinguishable — if the letters differed, any gap in the scores would be
 * the letters talking and the tie-break would never be reached.
 */
const LETTER = `I build explainer animation for fintech products, mostly in After Effects with
some Rive for interactive pieces. For this I'd open on the problem — money sent to a stranger
with nothing holding it — then show the escrow filling, the milestone clearing, the release.
Four days: one for script and boards, two for animation, one for sound and the export pass.
You'd get the MP4 at 1920x1080 and the project file with layers named and grouped. No stock.`;

function row(label: string, value: string) {
  console.log(`  ${label.padEnd(13)} ${value}`);
}

async function main() {
  console.log("\ndemo-tiebreak — identical work, one answerable applicant\n");

  const workers = store.listWorkers(100);
  const verified = workers.find((w) => w.verifiedAt !== null && w.concordiumAccount && w.walletAddress);
  const unverified = workers.find((w) => w.verifiedAt === null && w.walletAddress && w.id !== verified?.id);

  if (!verified) {
    console.log("No verified worker in this database.");
    console.log("Complete a real proof at /verify first — this script will not fabricate one.\n");
    process.exit(1);
  }
  if (!unverified) {
    console.log("Need a second worker who has NOT verified, to compare against.");
    console.log("Join again at /work under another name, then re-run.\n");
    process.exit(1);
  }

  console.log("Applicants");
  row("verified", `${verified.handle} — ${verified.walletAddress}`);
  for (const p of verified.verifiedProved) console.log(`                · ${p}`);
  row("unverified", `${unverified.handle} — ${unverified.walletAddress}`);
  console.log();

  const now = Date.now();
  const applications: Application[] = [
    {
      freelancerAddress: unverified.walletAddress as `0x${string}`,
      coverLetter: LETTER,
      proposedTimeline: 4,
      /* Earlier, deliberately: arrival order is the tie-break BELOW identity,
         so if the unverified applicant wins, identity was never consulted. */
      appliedAt: now - 60_000,
    } as Application,
    {
      freelancerAddress: verified.walletAddress as `0x${string}`,
      coverLetter: LETTER,
      proposedTimeline: 4,
      appliedAt: now,
    } as Application,
  ];

  const ledger: AgentDecision[] = [];
  const { winner, scores } = await pickBestApplicant(applications, BRIEF, (d) => ledger.push(d));

  console.log("Scores");
  for (const s of scores) {
    const who = s.application.freelancerAddress.toLowerCase() === verified.walletAddress?.toLowerCase()
      ? `${verified.handle} (verified)`
      : `${unverified.handle} (unverified)`;
    row(String(s.score).padStart(3) + "/100", who);
  }
  console.log();

  const tied = scores.length === 2 && scores[0]!.score === scores[1]!.score;
  console.log(tied ? "The two scored the SAME. The tie-break decides.\n" : "Not a tie this run — see the note below.\n");

  console.log("Ledger");
  for (const d of ledger) console.log(`  • ${d.reasoning}\n`);

  console.log("Hired");
  if (!winner) {
    console.log("  nobody cleared the bar.\n");
  } else {
    const isVerified = winner.freelancerAddress.toLowerCase() === verified.walletAddress?.toLowerCase();
    console.log(`  ${isVerified ? verified.handle + " — the verified applicant" : unverified.handle + " — the UNVERIFIED applicant"}\n`);
    if (!tied) {
      console.log("  Note: the model did not land on an identical number this run, so the");
      console.log("  winner was decided on score and identity never came into it. That is");
      console.log("  the correct behaviour — verification settles ties, it does not");
      console.log("  override better work. Re-run to try for a tie.\n");
    }
  }
}

main().catch((err) => {
  console.error("\ndemo-tiebreak failed:", err);
  process.exit(1);
});
