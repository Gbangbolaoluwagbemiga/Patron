import "dotenv/config";
/**
 * e2e-split-share — a split verdict must have a divisor, and one arbiter
 * must not be able to choose it alone.
 *
 * Every claim is paired with a control, because "the median resisted an
 * outlier" proves nothing if the function ignores its input entirely.
 */
import { splitShareBps, DEFAULT_SPLIT_BPS, clampBps, voteMessage } from "../src/disputes/panel.js";

let bad = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) bad++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}`);
  if (detail) console.log(`        ${detail}`);
};
const v = (verdict: any, splitBps?: number | null) => ({ verdict, splitBps });

// It reads the input at all.
check("one split voter sets the share", splitShareBps([v("split", 3000)]) === 3000,
  String(splitShareBps([v("split", 3000)])));
check("CONTROL: a different figure gives a different answer", splitShareBps([v("split", 7000)]) === 7000);

// The median is the point.
const outlier = [v("split", 4000), v("split", 5000), v("split", 10000)];
check("an outlier at 100% cannot drag the result", splitShareBps(outlier) === 5000,
  `got ${splitShareBps(outlier) / 100}%`);
const outlierLow = [v("split", 0), v("split", 5000), v("split", 6000)];
check("nor one at 0%", splitShareBps(outlierLow) === 5000, `got ${splitShareBps(outlierLow) / 100}%`);
// CONTROL: a genuine shift of the middle DOES move it, or the median is just a constant.
check("CONTROL: a real shift of the middle moves it",
  splitShareBps([v("split", 7000), v("split", 8000), v("split", 9000)]) === 8000);

// Only split voters count.
check("release and refund voters do not set the share",
  splitShareBps([v("refund"), v("split", 2500), v("release")]) === 2500);
check("nobody named one: an even divide, stated not accidental",
  splitShareBps([v("split"), v("refund")]) === DEFAULT_SPLIT_BPS);
check("no votes at all is still an even divide", splitShareBps([]) === DEFAULT_SPLIT_BPS);

// Even counts must return a share somebody actually named.
const even = splitShareBps([v("split", 3000), v("split", 7000)]);
check("an even count returns a share an arbiter named", even === 3000 || even === 7000, `got ${even / 100}%`);

// Nonsense is not an opinion.
check("over 100% is clamped", clampBps(99999) === 10000);
check("negative is clamped", clampBps(-5) === 0);
check("NaN falls back to the even divide", clampBps(Number.NaN) === DEFAULT_SPLIT_BPS);

// The share must be inside what gets signed.
const msg = voteMessage("d1", "split", "chal", 2500);
check("the signed text carries the share", msg.includes("25.00%"), msg.replace(/\n/g, " | "));
check("and the challenge, so binding does not weaken replay protection", msg.includes("chal"));
check("CONTROL: a refund's text carries no share", !voteMessage("d1", "refund", "chal").includes("%"));
check("CONTROL: changing the share changes the signed text",
  voteMessage("d1", "split", "chal", 2500) !== voteMessage("d1", "split", "chal", 7500));

console.log(bad === 0 ? "\nAll checks passed, controls included.\n" : `\n${bad} FAILED\n`);
process.exit(bad === 0 ? 0 : 1);
