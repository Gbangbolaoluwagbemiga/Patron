import { chromium } from "playwright";
import path from "node:path";
const W=Number(process.argv[2]||1280), H=Number(process.argv[3]||720), PRINT=process.argv[4]==="print";
const b = await chromium.launch();
const p = await (await b.newContext({ viewport:{width:W,height:H}, deviceScaleFactor:1 })).newPage();
if (PRINT) await p.emulateMedia({ media: "print" });
await p.goto("file://" + path.resolve("slides.html"), { waitUntil: "load" });
await p.waitForFunction(() => [...document.images].every(i=>i.complete && i.naturalWidth>0));
const r = await p.evaluate(() => {
  const out=[];
  document.querySelectorAll("section").forEach((sec,i)=>{
    const sb=sec.getBoundingClientRect();
    const figs=[...sec.querySelectorAll("figure, img")];
    const texts=[...sec.querySelectorAll("p,li,h1,h2,h3,h4,dt,dd,td,strong,code")]
      .filter(e=>e.textContent.trim() && !e.querySelector("img,figure"));
    const hits=[];
    for (const f of figs){
      const a=f.getBoundingClientRect();
      if(a.width<4) continue;
      for (const t of texts){
        const c=t.getBoundingClientRect();
        if(c.width<4||c.height<4) continue;
        if(f.contains(t)) continue;
        const ox=Math.min(a.right,c.right)-Math.max(a.left,c.left);
        const oy=Math.min(a.bottom,c.bottom)-Math.max(a.top,c.top);
        if(ox>2&&oy>2) hits.push(`${t.tagName.toLowerCase()} "${t.textContent.trim().slice(0,30)}" overlap ${ox.toFixed(0)}x${oy.toFixed(0)}`);
      }
    }
    const spill=[...sec.querySelectorAll("*")].filter(e=>{
      const c=e.getBoundingClientRect();
      return c.width>4 && c.height>4 && (c.right>sb.right+1.5||c.bottom>sb.bottom+1.5||c.left<sb.left-1.5);
    }).map(e=>e.tagName.toLowerCase()+"."+(e.className||"").toString().split(" ")[0]);
    out.push({n:i+1,imgs:sec.querySelectorAll("img").length,hits:[...new Set(hits)],spill:[...new Set(spill)]});
  });
  return out;
});
let bad=0;
for(const s of r){
  const p2=s.hits.length||s.spill.length;
  if(p2) bad++;
  if(p2){
    console.log(`slide ${String(s.n).padStart(2)} (imgs ${s.imgs})  PROBLEM`);
    for(const x of s.spill.slice(0,3)) console.log(`     spills past slide: ${x}`);
    for(const x of s.hits.slice(0,4))  console.log(`     text under image: ${x}`);
  }
}
console.log(`\n${W}x${H}${PRINT?" print":""}: ${bad} of ${r.length} slides have a problem`);
await b.close();
