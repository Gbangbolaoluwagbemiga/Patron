/**
 * record2 — a demo of someone USING the app, not a slideshow about it.
 *
 * The first cut was 26 narrated scenes over slow page-percentage scrolls.
 * Nothing clicked, nothing changed, and the camera aimed at "55% down the
 * page" rather than at anything in particular — so a caption could describe
 * something that was not on screen, and watching it felt like being read an
 * essay. The honest summary was: I almost slept.
 *
 * Three changes:
 *   - a visible cursor that moves, clicks and types, so the page is being
 *     USED rather than displayed;
 *   - framing anchored to an ELEMENT, not a scroll ratio, so the shot is of
 *     the thing the sentence is about and cannot drift off it;
 *   - a slow drift through whatever time is left, so no shot is ever frozen.
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const SITE = "https://patron-guild.vercel.app";
const OUT = "clips2";
const W = 1440;
const H = 900;

const scenes = JSON.parse(fs.readFileSync("scenes2.json", "utf8"));
const only = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A cursor the viewer can follow. Without one, a click is an unexplained jump. */
const CURSOR = `
  (() => {
    if (document.getElementById("__cur")) return;
    const c = document.createElement("div");
    c.id = "__cur";
    Object.assign(c.style, {
      position: "fixed", left: "0px", top: "0px", width: "22px", height: "22px",
      borderRadius: "50%", background: "rgba(242,193,92,.28)",
      border: "2px solid rgba(242,193,92,.95)", boxShadow: "0 0 18px rgba(242,193,92,.55)",
      zIndex: "2147483647", pointerEvents: "none",
      transform: "translate(-50%,-50%) scale(1)",
      transition: "transform .12s ease",
    });
    document.body.appendChild(c);
    window.__cur = { x: 720, y: 500 };
  })();
`;

async function placeCursor(page, x, y) {
  await page.evaluate(
    ({ x, y }) => {
      const c = document.getElementById("__cur");
      if (!c) return;
      c.style.left = x + "px";
      c.style.top = y + "px";
      window.__cur = { x, y };
    },
    { x, y },
  ).catch(() => {});
}

/** Move like a hand: ease out, never teleport. */
async function moveTo(page, x, y, ms = 520) {
  const from = await page.evaluate(() => window.__cur ?? { x: 720, y: 500 }).catch(() => ({ x: 720, y: 500 }));
  const steps = Math.max(10, Math.round(ms / 28));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = 1 - Math.pow(1 - t, 3);
    await placeCursor(page, from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await sleep(ms / steps);
  }
}

async function pulse(page) {
  await page.evaluate(() => {
    const c = document.getElementById("__cur");
    if (!c) return;
    c.style.transform = "translate(-50%,-50%) scale(.6)";
    setTimeout(() => (c.style.transform = "translate(-50%,-50%) scale(1)"), 130);
  }).catch(() => {});
}

/**
 * Put an element in frame and keep it there.
 *
 * The old recorder scrolled to a percentage of the page, so a page that grew
 * while it travelled left the camera somewhere else entirely. Scrolling to
 * the element itself cannot miss, and `center` keeps it off the caption bar
 * at the foot of the frame.
 */
async function show(page, selector) {
  const el = page.locator(selector).first();
  try {
    await el.scrollIntoViewIfNeeded({ timeout: 4000 });
    await page.evaluate(() => window.scrollBy(0, -90));
    const box = await el.boundingBox();
    if (box) await moveTo(page, box.x + Math.min(box.width - 24, 160), box.y + Math.min(box.height / 2, 40), 420);
  } catch {
    /* A selector that no longer matches must not cost the clip — the scene
       still has its narration and whatever is on screen. */
  }
}

async function typeInto(page, selector, text) {
  const el = page.locator(selector).first();
  try {
    const box = await el.boundingBox();
    if (box) {
      await moveTo(page, box.x + 40, box.y + box.height / 2, 520);
      await pulse(page);
    }
    await el.click({ timeout: 3000 });
    for (const ch of text) {
      await el.type(ch, { delay: 0 });
      await sleep(55 + Math.random() * 45); // a hand, not a paste
    }
  } catch {}
}

/** Never freeze: drift slowly through whatever time the narration has left. */
async function drift(page, ms) {
  const steps = Math.max(8, Math.round(ms / 60));
  for (let i = 0; i < steps; i++) {
    /* Gentle. At 1.1px a step this travelled ~200px over a long scene and
       carried the shot off the thing the caption was naming. */
    await page.evaluate(() => window.scrollBy(0, 0.4)).catch(() => {});
    await sleep(ms / steps);
  }
}

const CARD_HTML = fs.existsSync("card.html") ? fs.readFileSync("card.html", "utf8") : null;

const browser = await chromium.launch();
const WORKERS = {
  dad: "a3efe64b-f2cd-45e1-b462-8ae9d27e368e",
  phil: "9d1ea72f-077a-4283-87eb-aedf6e8c7f3d",
};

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
  if (sc.worker && WORKERS[sc.worker]) {
    await ctx.addInitScript((id) => {
      try { window.localStorage.setItem("patron.worker.id", id); } catch {}
    }, WORKERS[sc.worker]);
  }
  const page = await ctx.newPage();
  const started = Date.now();

  if (sc.action === "card" && CARD_HTML) {
    await page.setContent(CARD_HTML, { waitUntil: "load" });
    await sleep(ms);
  } else if (sc.action === "card") {
    await page.setContent(
      `<html><body style="margin:0;background:#0b0e14;color:#f5f3ef;display:grid;place-items:center;height:100vh;
       font-family:Georgia,serif;text-align:center">
       <div><div style="font-size:40px;line-height:1.25;max-width:900px">Agents can pay anyone.<br>
       Patron makes sure someone is <em style="color:#f2c15c">answerable</em> on the other end.</div>
       <div style="margin-top:26px;font-size:17px;color:#a09daa;font-family:system-ui">patron-guild.vercel.app</div>
       </div></body></html>`,
      { waitUntil: "load" },
    );
    await sleep(ms);
  } else {
    await page.goto(SITE + sc.path, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    await page.waitForLoadState("load").catch(() => {});
    await sleep(1300); // let the SSE feed paint before the clip starts counting
    await page.evaluate(CURSOR).catch(() => {});
    await placeCursor(page, 760, 520);
    await caption(page, sc.caption, sc.dur);

    for (const step of sc.steps ?? []) {
      if (step.show) await show(page, step.show);
      else if (step.type) await typeInto(page, step.type[0], step.type[1]);
      else if (step.click) {
        const el = page.locator(step.click).first();
        const box = await el.boundingBox().catch(() => null);
        if (box) { await moveTo(page, box.x + box.width / 2, box.y + box.height / 2); await pulse(page); }
        await el.click({ timeout: 3000 }).catch(() => {});
      } else if (step.wait) await sleep(step.wait);
    }

    const left = ms - (Date.now() - started - 1300);
    if (left > 300) await drift(page, left);
  }

  await ctx.close();
  const file = fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
  console.log(`  ${sc.id.padEnd(3)} ${sc.dur.toFixed(2)}s  ${String(sc.path).padEnd(10)} ${file ? "ok" : "NO VIDEO"}`);
}

await browser.close();
console.log("\n  clips written to", OUT);

/** The caption bar, fixed to the foot of the frame, fading at both ends. */
async function caption(page, text, seconds) {
  if (!text || text === "CARD") return;
  await page.evaluate(
    ({ text, seconds }) => {
      document.getElementById("__cap")?.remove();
      const el = document.createElement("div");
      el.id = "__cap";
      el.textContent = text;
      Object.assign(el.style, {
        position: "fixed", left: "0", right: "0", bottom: "0",
        padding: "22px 40px 26px", textAlign: "center",
        font: "600 27px/1.3 system-ui, -apple-system, sans-serif",
        color: "#fff", textShadow: "0 2px 18px rgba(0,0,0,.95)",
        background: "linear-gradient(to top, rgba(0,0,0,.82), rgba(0,0,0,0))",
        zIndex: "2147483646", pointerEvents: "none",
        animation: `__capin .45s ease-out, __capout .5s ease-in ${Math.max(0.6, seconds - 0.55)}s forwards`,
      });
      const st = document.createElement("style");
      st.textContent =
        "@keyframes __capin{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}" +
        "@keyframes __capout{to{opacity:0}}";
      document.head.appendChild(st);
      document.body.appendChild(el);
    },
    { text, seconds },
  ).catch(() => {});
}
