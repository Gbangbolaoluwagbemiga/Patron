/**
 * build — mux each clip with its narration, join them, speed to 1.1x.
 *
 * No text rendering here: the captions and the closing card are drawn by the
 * browser during capture, because this ffmpeg has no drawtext (built without
 * libfreetype) and because real CSS beats a filter expression anyway.
 *
 * Narration drives every duration. Swapping the placeholder voice for a real
 * recording is: drop new wavs into audio/, re-run, done — the picture retimes
 * to the words rather than the other way round.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const scenes = JSON.parse(fs.readFileSync("scenes2.json", "utf8"));
const W = 1440, H = 900, FPS = 30, SPEED = 1.1;
const OUT = "out2";
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const ff = (args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
const dur = (f) =>
  Number(
    execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", f], {
      encoding: "utf8",
    }).trim(),
  );

const parts = [];
for (const sc of scenes) {
  const dir = path.join("clips2", sc.id);
  const webm = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
  if (!webm) {
    console.error(`  ${sc.id}  NO CLIP — skipping`);
    continue;
  }
  const src = path.join(dir, webm);
  const outFile = path.join(OUT, `${sc.id}.mp4`);

  /*
   * Take the LAST `dur` seconds, not the first.
   *
   * Playwright starts recording when the CONTEXT is created, not when the
   * scene starts — so every clip opens with the page load, and on the pages
   * that stream over SSE that was a full 60-second networkidle timeout of
   * blank screen. Trimming from the front produced three minutes of loading
   * spinner that still added up to the right total length, which is exactly
   * the kind of wrong answer that looks right.
   *
   * The scene proper is always at the tail, so seek to (end - needed).
   */
  const vlen = dur(src);
  const need = sc.dur;
  const start = Math.max(0, vlen - need);
  const pad = Math.max(0, need - vlen + 0.1); // only if the clip is somehow short

  ff([
    "-ss", start.toFixed(3),
    "-i", src,
    "-i", sc.audio,
    "-filter_complex",
    `[0:v]scale=${W}:${H}:flags=lanczos,fps=${FPS},tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)},format=yuv420p[v]`,
    "-map", "[v]", "-map", "1:a",
    "-t", String(need),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
    outFile,
  ]);
  console.log(`  ${sc.id}  took last ${need.toFixed(2)}s of ${vlen.toFixed(1)}s (from ${start.toFixed(1)}s)`);
  parts.push(outFile);
}

/* Same codec, size and rate throughout, so the demuxer can join without
   re-encoding and without drift. */
fs.writeFileSync(path.join(OUT, "list.txt"), parts.map((p) => `file '${path.basename(p)}'`).join("\n"));
ff(["-f", "concat", "-safe", "0", "-i", path.join(OUT, "list.txt"), "-c", "copy", path.join(OUT, "joined.mp4")]);

/* 1.1x. setpts for the picture AND atempo for the sound — atempo alone would
   leave the video at its original length and the two would walk apart. */
ff([
  "-i", path.join(OUT, "joined.mp4"),
  "-filter_complex", `[0:v]setpts=PTS/${SPEED}[v];[0:a]atempo=${SPEED}[a]`,
  "-map", "[v]", "-map", "[a]",
  "-c:v", "libx264", "-preset", "slow", "-crf", "20",
  "-c:a", "aac", "-b:a", "192k",
  "-movflags", "+faststart",
  "patron-demo-v2.mp4",
]);

const final = dur("patron-demo-v2.mp4");
console.log(`\n  patron-demo-v2.mp4  ${final.toFixed(1)}s  (${(final / 60).toFixed(1)} min) at ${SPEED}x`);
