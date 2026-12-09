/**
 * build4 — mux narration onto each scene and join. No speed filter.
 *
 * The voice was breaking because atempo was stretching synthesized speech
 * after the fact. The rate belongs in the synthesis, not in a post filter,
 * so `say` now runs faster and nothing resamples it afterwards — which also
 * removes the per-part atempo that silently no-opped on a concat-copied file
 * and left the picture running ten percent ahead of the voice.
 *
 * No captions and no closing card: the narration carries the words, and the
 * last line is spoken over the page rather than over a slide.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const scenes = JSON.parse(fs.readFileSync("scenes5.json", "utf8"));
const W = 1440, H = 900, FPS = 30;
const OUT = "out5";
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const ff = (args) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
const dur = (f) => Number(execFileSync("ffprobe", ["-v","error","-show_entries","format=duration","-of","default=nw=1:nk=1", f], { encoding: "utf8" }).trim());

const parts = [];
for (const sc of scenes) {
  const outFile = path.join(OUT, `${sc.id}.mp4`);
  const need = sc.dur;

  if (sc.src === "user") {
    const src = path.join("seg5x", `${sc.id}.mp4`);
    if (!fs.existsSync(src)) { console.error(`  ${sc.id}  MISSING ${src}`); continue; }
    const have = dur(src);
    /* Hold the last frame if the take is a shade shorter than the line —
       better than speeding real footage up to fit. */
    const pad = Math.max(0, need - have + 0.08);
    ff([
      "-i", src, "-i", sc.audio,
      "-filter_complex", `[0:v]scale=${W}:${H},fps=${FPS},tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)},format=yuv420p[v]`,
      "-map", "[v]", "-map", "1:a", "-t", need.toFixed(3),
      "-c:v", "libx264", "-preset", "medium", "-crf", "20",
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", outFile,
    ]);
    console.log(`  ${sc.id.padEnd(4)} your footage  ${need.toFixed(2)}s`);
    parts.push(outFile);
    continue;
  }

  const dir = path.join("clips5", sc.id);
  const webm = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
  if (!webm) { console.error(`  ${sc.id}  NO CLIP — skipping`); continue; }
  const src = path.join(dir, webm);
  const vlen = dur(src);
  /* Playwright records from context creation, so the scene is at the TAIL.
     Trimming from the front once produced minutes of loading spinner whose
     durations all looked correct. */
  const start = Math.max(0, vlen - need);
  const pad = Math.max(0, need - vlen + 0.1);
  ff([
    "-ss", start.toFixed(3), "-i", src, "-i", sc.audio,
    "-filter_complex", `[0:v]scale=${W}:${H}:flags=lanczos,fps=${FPS},tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)},format=yuv420p[v]`,
    "-map", "[v]", "-map", "1:a", "-t", need.toFixed(3),
    "-c:v", "libx264", "-preset", "medium", "-crf", "20",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", outFile,
  ]);
  console.log(`  ${sc.id.padEnd(4)} page          ${need.toFixed(2)}s of ${vlen.toFixed(1)}s`);
  parts.push(outFile);
}

fs.writeFileSync(path.join(OUT, "list.txt"), parts.map((p) => `file '${path.basename(p)}'`).join("\n"));
ff(["-f", "concat", "-safe", "0", "-i", path.join(OUT, "list.txt"), "-c", "copy", "patron-demo-v5.mp4"]);

const final = dur("patron-demo-v5.mp4");
const m = Math.floor(final / 60), s = Math.round(final % 60);
console.log(`\n  patron-demo-v5.mp4  ${m}:${String(s).padStart(2, "0")}  (${final.toFixed(1)}s)`);
console.log(final <= 180 ? "  within the 3:00 limit" : `  OVER by ${(final - 180).toFixed(1)}s`);
