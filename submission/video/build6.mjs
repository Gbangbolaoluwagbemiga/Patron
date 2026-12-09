/**
 * build6 — one part per shot, narration joined to match.
 *
 * A page shot carries several lines, so its audio is the lines concatenated in
 * order; the picture is the tail of the recording, which is where the scene is
 * (Playwright records from context creation).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const scenes = JSON.parse(fs.readFileSync("scenes5.json", "utf8"));
const W = 1440, H = 900, FPS = 30;
const OUT = "out6";
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const ff = (a) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...a], { stdio: "inherit" });
const dur = (f) => Number(execFileSync("ffprobe", ["-v","error","-show_entries","format=duration","-of","default=nw=1:nk=1", f], { encoding: "utf8" }).trim());

const shots = [];
for (const sc of scenes) {
  const key = sc.src === "page" ? sc.shot : `user:${sc.id}`;
  const last = shots[shots.length - 1];
  if (last && last.key === key) last.members.push(sc);
  else shots.push({ key, src: sc.src, members: [sc] });
}

const parts = [];
for (const shot of shots) {
  const need = shot.members.reduce((a, m) => a + m.dur, 0);
  const name = shot.key.replace(":", "_");
  const outFile = path.join(OUT, `${name}.mp4`);

  // narration for this shot, in order
  let audio = shot.members[0].audio;
  if (shot.members.length > 1) {
    audio = path.join(OUT, `${name}.wav`);
    const list = path.join(OUT, `${name}.txt`);
    fs.writeFileSync(list, shot.members.map((m) => `file '${path.resolve(m.audio)}'`).join("\n"));
    ff(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", audio]);
  }

  if (shot.src === "user") {
    const m = shot.members[0];
    const ids = m.files ?? [m.id];
    const srcs = ids.map((i) => path.join("seg5x", `${i}.mp4`));
    let src = srcs[0];
    if (srcs.length > 1) {
      src = path.join(OUT, `${name}-src.mp4`);
      const l = path.join(OUT, `${name}-src.txt`);
      fs.writeFileSync(l, srcs.map((p) => `file '${path.resolve(p)}'`).join("\n"));
      ff(["-f", "concat", "-safe", "0", "-i", l, "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-an", src]);
    }
    const have = dur(src);
    let vf = `scale=${W}:${H},fps=${FPS}`;
    if (need > have) vf = `scale=${W}:${H},setpts=PTS*${(need / have).toFixed(5)},fps=${FPS}`;
    ff(["-i", src, "-i", audio, "-filter_complex", `[0:v]${vf},format=yuv420p[v]`,
        "-map", "[v]", "-map", "1:a", "-t", need.toFixed(3),
        "-c:v", "libx264", "-preset", "medium", "-crf", "20",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", outFile]);
    console.log(`  ${name.padEnd(12)} your footage  ${need.toFixed(2)}s of ${have.toFixed(1)}s`);
  } else {
    const dir = path.join("clips6", shot.key);
    const webm = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
    if (!webm) { console.error(`  ${name}  NO CLIP`); continue; }
    const src = path.join(dir, webm);
    const vlen = dur(src);
    const start = Math.max(0, vlen - need);
    const pad = Math.max(0, need - vlen + 0.1);
    ff(["-ss", start.toFixed(3), "-i", src, "-i", audio,
        "-filter_complex", `[0:v]scale=${W}:${H}:flags=lanczos,fps=${FPS},tpad=stop_mode=clone:stop_duration=${pad.toFixed(3)},format=yuv420p[v]`,
        "-map", "[v]", "-map", "1:a", "-t", need.toFixed(3),
        "-c:v", "libx264", "-preset", "medium", "-crf", "20",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", outFile]);
    console.log(`  ${name.padEnd(12)} page          ${need.toFixed(2)}s of ${vlen.toFixed(1)}s  [${shot.members.map(m=>m.id).join("+")}]`);
  }
  parts.push(outFile);
}
fs.writeFileSync(path.join(OUT, "list.txt"), parts.map((p) => `file '${path.basename(p)}'`).join("\n"));
ff(["-f", "concat", "-safe", "0", "-i", path.join(OUT, "list.txt"), "-c", "copy", "patron-demo-v6.mp4"]);
const final = dur("patron-demo-v6.mp4");
console.log(`\n  patron-demo-v6.mp4  ${Math.floor(final/60)}:${String(Math.round(final%60)).padStart(2,"0")}  (${final.toFixed(1)}s)`);
console.log(final <= 180 ? `  within the 3:00 limit, ${(180-final).toFixed(0)}s spare` : `  OVER by ${(final-180).toFixed(1)}s`);
