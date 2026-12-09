/**
 * record6 — one take per page, not one take per sentence.
 *
 * The cut between a1/a2/a3/x1 was four separate recordings of the same page,
 * so the viewer saw it snap back to the top three times. Scenes that live on
 * the same page are now a single recording: the page scrolls from one beat to
 * the next the way a hand would move it, and the only cuts left are cuts to a
 * genuinely different place.
 */
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const SITE = "https://patron-guild.vercel.app";
const OUT = "clips6";
const W = 1440, H = 900;
const WORKER = "9d1ea72f-077a-4283-87eb-aedf6e8c7f3d";

const scenes = JSON.parse(fs.readFileSync("scenes5.json", "utf8"));
const shots = [];
for (const sc of scenes) {
  if (sc.src !== "page") { shots.push(null); continue; }
  const last = shots[shots.length - 1];
  if (last && last.key === sc.shot) last.members.push(sc);
  else shots.push({ key: sc.shot, members: [sc] });
}
const real = shots.filter(Boolean);
const only = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    const c = document.getElementById("__cur"); if (!c) return;
    c.style.transform = "translate(-50%,-50%) scale(.55)";
    setTimeout(() => (c.style.transform = "translate(-50%,-50%)"), 140);
  }).catch(() => {});
}

/** Scroll the way a reader does: continuously, over about a second. */
async function scrollTo(page, selector, ms = 1100, offset = 150) {
  const el = page.locator(selector).first();
  try {
    const target = await el.evaluate((n, o) => n.getBoundingClientRect().top + window.scrollY - o, offset);
    const from = await page.evaluate(() => window.scrollY);
    const steps = Math.max(18, Math.round(ms / 28));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      await page.evaluate((y) => window.scrollTo(0, y), from + (target - from) * e);
      await sleep(ms / steps);
    }
    const b = await el.boundingBox();
    if (b) await moveTo(page, b.x + Math.min(b.width - 30, 150), b.y + Math.min(b.height / 2, 34), 420);
  } catch {}
}
async function clickThrough(page, selector) {
  const el = page.locator(selector).first();
  try {
    /* scrollIntoViewIfNeeded teleports, and a teleport is what made the pool
       board arrive with dead page above it. Walk there instead, and only if
       the target is not already on screen. */
    const need = await el.evaluate((n) => {
      const b = n.getBoundingClientRect();
      return b.top < 80 || b.bottom > window.innerHeight - 80;
    }).catch(() => false);
    if (need) await scrollTo(page, selector, 760, 300);
    await el.scrollIntoViewIfNeeded({ timeout: 4000 });
    const b = await el.boundingBox();
    if (b) { await moveTo(page, b.x + b.width / 2, b.y + b.height / 2, 620); await pulse(page); }
    await el.click({ timeout: 4000 });
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await sleep(900);
    await page.evaluate(CURSOR).catch(() => {});
  } catch {}
}
async function drift(page, ms) {
  if (ms < 200) return;
  const steps = Math.max(6, Math.round(ms / 70));
  for (let i = 0; i < steps; i++) {
    await page.evaluate(() => window.scrollBy(0, 0.35)).catch(() => {});
    await sleep(ms / steps);
  }
}

const browser = await chromium.launch();
for (const shot of real) {
  if (only.length && !only.includes(shot.key)) continue;
  const total = shot.members.reduce((a, m) => a + m.dur, 0);
  const ms = Math.round(total * 1000);
  const dir = path.join(OUT, shot.key);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const first = shot.members[0];
  const ctx = await browser.newContext({
    viewport: { width: W, height: H }, deviceScaleFactor: 2,
    recordVideo: { dir, size: { width: W, height: H } }, colorScheme: "dark",
  });
  if (!first.loggedOut) {
    await ctx.addInitScript((id) => { try { window.localStorage.setItem("patron.worker.id", id); } catch {} }, WORKER);
  }
  const page = await ctx.newPage();
  await page.goto(SITE + first.start, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
  await page.waitForLoadState("load").catch(() => {});
  await sleep(1400);
  await page.evaluate(CURSOR).catch(() => {});

  const t0 = Date.now();
  const waitUntil = async (sec) => {
    const left = t0 + sec * 1000 - Date.now();
    if (left > 0) await drift(page, left);
  };

  let off = 0;
  for (const m of shot.members) {
    const D = m.dur;
    /* Look at what the line is still talking about BEFORE walking away from it:
       a scene that ends somewhere else should not arrive there on its first word. */
    if (m.scrollSel) { await waitUntil(off + D * (m.scrollAt ?? 0.12)); await scrollTo(page, m.scrollSel, 1100, m.scrollOffset ?? 150); }
    if (m.nav) { await waitUntil(off + D * (m.navAt ?? m.at ?? 0.3)); await clickThrough(page, `text=${m.nav}`); }
    if (m.pre) { await waitUntil(off + D * (m.preAt ?? 0.2)); await clickThrough(page, m.pre); }
    if (m.act === "click") { await waitUntil(off + D * (m.clickAt ?? 0.55)); await clickThrough(page, m.sel); }
    else if (m.act === "show") { await waitUntil(off + D * (m.at2 ?? m.at ?? 0.35)); await scrollTo(page, m.sel, 1100, m.scrollOffset ?? 150); }
    else if (m.act === "show2") {
      await waitUntil(off + D * (m.at ?? 0.25)); await scrollTo(page, m.sel);
      await waitUntil(off + D * (m.at2 ?? 0.65)); await scrollTo(page, m.sel2);
    }
    /* Expanding the board makes the page taller, which is the only way there is
       room to sit it under its own heading instead of against dead space. */
    if (m.scroll2Sel) { await waitUntil(off + D * (m.scroll2At ?? 0.55)); await scrollTo(page, m.scroll2Sel, 1100, m.scroll2Offset ?? 150); }
    off += D;
  }
  await drift(page, ms - (Date.now() - t0));
  await ctx.close();
  const file = fs.readdirSync(dir).find((f) => f.endsWith(".webm"));
  console.log(`  ${shot.key.padEnd(12)} ${total.toFixed(2)}s  ${shot.members.map(m=>m.id).join("+")}  ${file ? "ok" : "NO VIDEO"}`);
}
await browser.close();
console.log("\n  shots written to", OUT);
