/**
 * record — one video clip per narration line, against the real deployed app.
 *
 * Captions are drawn BY THE BROWSER, not by ffmpeg.
 *
 * The plan was ffmpeg's drawtext, but this build has no libfreetype, so the
 * filter does not exist. Injecting a caption element into the page turns out
 * to be the better answer regardless: real CSS, the site's own typeface, and
 * a fade that is a CSS animation rather than an alpha expression. It also
 * means the caption is inside the recording, so nothing can desynchronise it.
 *
 * Each scene gets its own browser context, so Playwright writes a separate
 * webm per line and the edit never has to stretch a clip to fit a sentence.
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const SITE = "https://patron-guild.vercel.app";
const OUT = "clips";
const W = 1440;
const H = 900;

const scenes = JSON.parse(fs.readFileSync("scenes.json", "utf8"));
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Smooth scroll over `ms`, easing out so it settles rather than stopping dead. */
async function glide(page, ms, toRatio = 0.55) {
  const steps = Math.max(12, Math.round(ms / 50));
  /*
   * Every evaluate is allowed to fail. /disputes streams over SSE and
   * re-renders under the scroll; one of those tore down the execution context
   * mid-glide and killed the whole run. A dropped frame of scrolling is
   * invisible; losing the clip is not.
   */
  /*
   * Re-measure as it travels, do not trust the height taken at the start.
   *
   * /disputes grows under the scroll: cards expand once the page learns
   * which disputes are yours, and the SSE feed adds rows. A target computed
   * from the opening height left a ratio of 1.0 stopping two thirds of the
   * way down — so a caption reading "the pool can remove its own" played
   * over the dispute record, describing something that was not on screen.
   *
   * The ratio is of the page as it IS at each step, which is the thing the
   * shot is actually aiming at.
   */
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 3);
    await page
      .evaluate(
        ({ ratio, frac }) => {
          const total = Math.max(0, document.body.scrollHeight - window.innerHeight);
          window.scrollTo(0, total * ratio * frac);
        },
        { ratio: toRatio, frac: eased },
      )
      .catch(() => {});
    await sleep(ms / steps);
  }
  /* Land exactly, in case the last step measured mid-reflow. */
  await page
    .evaluate((ratio) => {
      const total = Math.max(0, document.body.scrollHeight - window.innerHeight);
      window.scrollTo(0, total * ratio);
    }, toRatio)
    .catch(() => {});
}

/** The caption bar, fixed to the foot of the frame and fading at both ends. */
async function caption(page, text, seconds) {
  await page
    .evaluate(
      ({ text, seconds }) => {
        document.getElementById("__cap")?.remove();
        const el = document.createElement("div");
        el.id = "__cap";
        el.textContent = text;
        Object.assign(el.style, {
          position: "fixed",
          left: "0",
          right: "0",
          bottom: "0",
          zIndex: "2147483647",
          padding: "26px 48px 30px",
          background: "linear-gradient(to top, rgba(6,9,15,.94) 55%, rgba(6,9,15,0))",
          color: "#F4EEDF",
          font: '500 31px/1.35 ui-sans-serif,-apple-system,"Segoe UI",Helvetica,sans-serif',
          letterSpacing: "-0.01em",
          textAlign: "center",
          pointerEvents: "none",
          opacity: "0",
          transition: "opacity .35s ease",
        });
        document.body.appendChild(el);
        requestAnimationFrame(() => (el.style.opacity = "1"));
        /* Fade out just before the clip ends so cuts do not chop a word. */
        setTimeout(() => (el.style.opacity = "0"), Math.max(400, seconds * 1000 - 500));
      },
      { text, seconds },
    )
    .catch(() => {});
}

const CARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#0C1320;color:#F4EEDF;
    font-family:ui-sans-serif,-apple-system,"Segoe UI",Helvetica,sans-serif;}
  .wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:26px;text-align:center;padding:0 10%}
  h1{font-family:Georgia,"Times New Roman",serif;font-size:56px;line-height:1.18;margin:0;font-weight:700;
     opacity:0;animation:in .7s .2s forwards}
  p.sub{font-size:28px;color:#BFB49A;margin:0;max-width:30ch;line-height:1.45;opacity:0;animation:in .7s 1.0s forwards}
  p.url{font-size:24px;color:#E3B23C;margin:14px 0 0;opacity:0;animation:in .7s 2.0s forwards}
  p.ty{font-size:22px;color:#8A8172;margin:0;opacity:0;animation:in .7s 3.0s forwards}
  @keyframes in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
</style></head><body><div class="wrap">
  <h1>Agents can pay anyone.<br>Patron makes sure someone<br>is answerable on the other end.</h1>
  <p class="sub">Patron — the human-labor endpoint of the agent economy</p>
  <p class="url">patron-guild.vercel.app</p>
  <p class="ty">Thank you for watching.</p>
</div></body></html>`;

const browser = await chromium.launch();
const only = process.argv.slice(2);

for (const sc of scenes) {
  if (only.length && !only.includes(sc.id)) continue;
  const ms = Math.round(sc.dur * 1000);
  const dir = path.join(OUT, sc.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 2,
    recordVideo: { dir, size: { width: W, height: H } },
    colorScheme: "dark",
  });
  /*
   * Some scenes have to be shot signed in.
   *
   * A fresh browser context has empty localStorage, so /verify renders "join
   * before you prove" — the one screen that does NOT show what the narration
   * is describing. Seeding the worker id makes the capture show a real
   * verified contractor's own page, with their real Concordium account on it.
   */
  /* phil sits on both panels, so the dispute cards render EXPANDED for
     him. Anonymous, a resolved dispute folds itself — correct for a
     reader, wrong for a scene narrating the rulings inside it. */
  const WORKERS = {
    dad: "a3efe64b-f2cd-45e1-b462-8ae9d27e368e",
    phil: "9d1ea72f-077a-4283-87eb-aedf6e8c7f3d",
  };
  if (sc.worker && WORKERS[sc.worker]) {
    await ctx.addInitScript((id) => {
      try {
        window.localStorage.setItem("patron.worker.id", id);
      } catch {}
    }, WORKERS[sc.worker]);
  }

  const page = await ctx.newPage();

  if (sc.action === "card") {
    await page.setContent(CARD_HTML, { waitUntil: "load" });
    await sleep(ms);
  } else {
    /*
     * domcontentloaded, NOT networkidle.
     *
     * Patron's pages hold an SSE connection open for live updates, so the
     * network is never idle and networkidle sat out its full 60-second
     * timeout on every single dispute scene — six minutes of waiting to
     * record six clips. A fixed settle below is both faster and more
     * honest about what it is waiting for.
     */
    await page.goto(SITE + sc.path, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    /* Give the first data from the daemon time to paint before the clip
       starts counting; a shot of a skeleton loader is a wasted scene. */
    await page.waitForLoadState("load").catch(() => {});
    /* Let the SSE feed paint and animations settle before the clip counts —
       a first frame mid-fade reads as a rendering bug. */
    await sleep(1100);
    await caption(page, sc.caption, sc.dur);
    if (sc.action === "scroll") {
      /* How far down to travel, per scene. A caption saying "the pool can
         remove its own" over a shot of the dispute record is a caption
         describing something not on screen — the board it means lives at
         the bottom of the page, past a 50% glide. */
      await glide(page, ms - 400, typeof sc.ratio === "number" ? sc.ratio : 0.5);
      await sleep(400);
    } else {
      await sleep(ms);
    }
  }

  await ctx.close(); // flushes the webm
  const file = fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
  console.log(`  ${sc.id}  ${sc.dur.toFixed(2)}s  ${String(sc.path).padEnd(11)} ${file ?? "NO VIDEO"}`);
}

await browser.close();
console.log("\n  clips written to", OUT);
