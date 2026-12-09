/**
 * record4 — someone walking through the app, not a slideshow of URLs.
 *
 * Three things changed from the last pass, all of them things a viewer
 * noticed before I did:
 *
 *   - No captions. The narration says it; printing it underneath as well
 *     was belt and braces that made the screen look like a lecture slide.
 *   - No teleporting. A scene that needs a different page says so, then
 *     moves the cursor to the sidebar link, clicks it, and waits — because
 *     "and here is the arbiters page" over an instant cut reads as an edit,
 *     not as use.
 *   - Actions are placed on the narration's clock. Each step carries `at`,
 *     a fraction of the scene, so the click lands while the sentence is
 *     still describing it rather than whenever the code happened to reach it.
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const SITE = "https://patron-guild.vercel.app";
const OUT = "clips5";
const W = 1440, H = 900;

const scenes = JSON.parse(fs.readFileSync("scenes5.json", "utf8")).filter((s) => s.src === "page");
const only = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WORKER = "9d1ea72f-077a-4283-87eb-aedf6e8c7f3d"; // phil — seated on both panels

const CURSOR = `(() => {
  if (document.getElementById("__cur")) return;
  const c = document.createElement("div");
  c.id = "__cur";
  Object.assign(c.style, {
    position: "fixed", left: "720px", top: "520px", width: "20px", height: "20px",
    borderRadius: "50%", background: "rgba(242,193,92,.30)",
    border: "2px solid rgba(242,193,92,.95)", boxShadow: "0 0 16px rgba(242,193,92,.5)",
    zIndex: "2147483647", pointerEvents: "none",
    transform: "translate(-50%,-50%)", transition: "transform .12s ease",
  });
  document.body.appendChild(c);
  window.__cur = { x: 720, y: 520 };
})();`;

async function place(page, x, y) {
  await page.evaluate(({ x, y }) => {
    const c = document.getElementById("__cur");
    if (!c) return;
    c.style.left = x + "px"; c.style.top = y + "px";
    window.__cur = { x, y };
  }, { x, y }).catch(() => {});
}

/** Move like a hand: ease out, never jump. */
async function moveTo(page, x, y, ms = 560) {
  const from = await page.evaluate(() => window.__cur ?? { x: 720, y: 520 }).catch(() => ({ x: 720, y: 520 }));
  const steps = Math.max(12, Math.round(ms / 26));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps, e = 1 - Math.pow(1 - t, 3);
    await place(page, from.x + (x - from.x) * e, from.y + (y - from.y) * e);
    await sleep(ms / steps);
  }
}

async function pulse(page) {
  await page.evaluate(() => {
    const c = document.getElementById("__cur");
    if (!c) return;
    c.style.transform = "translate(-50%,-50%) scale(.55)";
    setTimeout(() => (c.style.transform = "translate(-50%,-50%)"), 140);
  }).catch(() => {});
}

/** Scroll an element into frame and put the cursor on it. */
async function show(page, selector) {
  const el = page.locator(selector).first();
  try {
    await el.scrollIntoViewIfNeeded({ timeout: 5000 });
    await page.evaluate(() => window.scrollBy(0, -110));
    await sleep(260);
    const b = await el.boundingBox();
    if (b) await moveTo(page, b.x + Math.min(b.width - 30, 150), b.y + Math.min(b.height / 2, 34), 480);
  } catch {}
}

/** Click something and wait for the page to settle, cursor first. */
async function clickThrough(page, selector) {
  const el = page.locator(selector).first();
  try {
    await el.scrollIntoViewIfNeeded({ timeout: 4000 });
    const b = await el.boundingBox();
    if (b) { await moveTo(page, b.x + b.width / 2, b.y + b.height / 2, 620); await pulse(page); }
    await el.click({ timeout: 4000 });
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await sleep(1500);
    await page.evaluate(CURSOR).catch(() => {});
  } catch {}
}

async function drift(page, ms) {
  if (ms < 200) return;
  const steps = Math.max(6, Math.round(ms / 70));
  for (let i = 0; i < steps; i++) {
    await page.evaluate(() => window.scrollBy(0, 0.3)).catch(() => {});
    await sleep(ms / steps);
  }
}

const browser = await chromium.launch();

for (const sc of scenes) {
  if (only.length && !only.includes(sc.id)) continue;
  const ms = Math.round(sc.dur * 1000);
  const dir = path.join(OUT, sc.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const ctx = await browser.newContext({
    viewport: { width: W, height: H }, deviceScaleFactor: 2,
    recordVideo: { dir, size: { width: W, height: H } }, colorScheme: "dark",
  });
  /*
     Signed in as an arbiter for the dispute pages, and signed OUT where the
     scene is about arriving as a newcomer. Seeding every scene made the Get
     Hired page say "Hello, phil" for a beat before cutting to a clip of
     somebody joining — the viewer sees an account that already exists, then
     watches one being created.
  */
  if (!sc.loggedOut) {
    await ctx.addInitScript((id) => { try { window.localStorage.setItem("patron.worker.id", id); } catch {} }, WORKER);
  }
  const page = await ctx.newPage();

  await page.goto(SITE + sc.start, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
  await page.waitForLoadState("load").catch(() => {});
  await sleep(1500);
  await page.evaluate(CURSOR).catch(() => {});

  const t0 = Date.now();
  const waitUntil = async (frac) => {
    const target = t0 + ms * frac;
    const left = target - Date.now();
    if (left > 0) await drift(page, left);
  };

  /* Walk to the page this scene is about, while the line is still saying so. */
  if (sc.nav) {
    await waitUntil(sc.at ?? 0.3);
    await clickThrough(page, `text=${sc.nav}`);
  }

  if (sc.act === "click") {
    await waitUntil(sc.clickAt ?? 0.55);
    await clickThrough(page, sc.sel);
  } else if (sc.act === "show") {
    await waitUntil(sc.at2 ?? sc.at ?? 0.35);
    await show(page, sc.sel);
  } else if (sc.act === "show2") {
    await waitUntil(sc.at ?? 0.25);
    await show(page, sc.sel);
    await waitUntil(sc.at2 ?? 0.65);
    await show(page, sc.sel2);
  }

  await drift(page, ms - (Date.now() - t0));
  await ctx.close();
  const file = fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
  console.log(`  ${sc.id.padEnd(4)} ${sc.dur.toFixed(2)}s  ${sc.nav ? "nav:" + sc.nav : sc.start}  ${file ? "ok" : "NO VIDEO"}`);
}

await browser.close();
console.log("\n  page clips written to", OUT);
