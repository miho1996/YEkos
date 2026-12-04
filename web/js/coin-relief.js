// Procedural textures of the Quantsium stone coin. Used only to (re)bake web/tex/*.
// Run scripts/bake-coin.js after changing anything here; the site loads the baked images.
export async function bakeTextures(emblemUrl = new URL("../emblem.png", import.meta.url).href) {
// ---------------------------------------------------------------- deterministic RNG
let s = 0x9e3779b9;
const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
const rr = (a, b) => a + (b - a) * rnd();

// ---------------------------------------------------------------- relief heightmap
// White = raised, black = carved. Drawn once on a canvas and used as displacement + bump.
const SIZE = 2048, C = SIZE / 2;
const hm = document.createElement("canvas"); hm.width = hm.height = SIZE;
const g = hm.getContext("2d");

function stoneBase() {
  g.fillStyle = "#7a7a7a"; g.fillRect(0, 0, SIZE, SIZE);
  // broad uneven surface
  for (let i = 0; i < 260; i++) {
    const x = rr(0, SIZE), y = rr(0, SIZE), r = rr(40, 260);
    const grd = g.createRadialGradient(x, y, 0, x, y, r);
    const v = rnd() > .5 ? 255 : 0;
    grd.addColorStop(0, `rgba(${v},${v},${v},${rr(.03, .09)})`);
    grd.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grd; g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  // pitting
  for (let i = 0; i < 9000; i++) {
    const v = rnd() > .55 ? 30 : 200;
    g.fillStyle = `rgba(${v},${v},${v},${rr(.05, .25)})`;
    const r = rr(.6, 3.2);
    g.beginPath(); g.arc(rr(0, SIZE), rr(0, SIZE), r, 0, Math.PI * 2); g.fill();
  }
}

function ring(r, w, shade, blur = 0) {
  g.save(); g.filter = blur ? `blur(${blur}px)` : "none";
  g.strokeStyle = shade; g.lineWidth = w;
  g.beginPath(); g.arc(C, C, r, 0, Math.PI * 2); g.stroke(); g.restore();
}

// carved stroke: dark groove with a soft bevel
function carve(path, width) {
  g.save();
  g.lineCap = "round"; g.lineJoin = "round";
  g.filter = "blur(3px)"; g.strokeStyle = "rgba(20,20,20,.55)"; g.lineWidth = width * 2.2; path(); g.stroke();
  g.filter = "blur(.8px)"; g.strokeStyle = "rgba(10,10,10,.95)"; g.lineWidth = width; path(); g.stroke();
  g.restore();
}
// raised stroke
function raise(path, width) {
  g.save();
  g.lineCap = "round"; g.lineJoin = "round";
  g.filter = "blur(4px)"; g.strokeStyle = "rgba(255,255,255,.45)"; g.lineWidth = width * 2.4; path(); g.stroke();
  g.filter = "blur(1px)"; g.strokeStyle = "rgba(245,245,245,.9)"; g.lineWidth = width; path(); g.stroke();
  g.restore();
}

// glyphs built from hash-chain / tree strokes, so the coin "speaks" Quantsium
function glyph(ctx, kind, sz) {
  const h = sz / 2;
  ctx.beginPath();
  switch (kind % 8) {
    case 0: ctx.moveTo(-h, h); ctx.lineTo(0, -h); ctx.lineTo(h, h); ctx.moveTo(-h * .5, 0); ctx.lineTo(h * .5, 0); break;
    case 1: ctx.moveTo(-h, -h); ctx.lineTo(0, 0); ctx.lineTo(h, -h); ctx.moveTo(0, 0); ctx.lineTo(0, h); break; // Y / tree
    case 2: ctx.rect(-h * .7, -h * .7, h * 1.4, h * 1.4); ctx.moveTo(-h * .7, -h * .7); ctx.lineTo(h * .7, h * .7); break;
    case 3: ctx.moveTo(-h, 0); ctx.lineTo(h, 0); for (let k = -2; k <= 2; k++) { ctx.moveTo(k * h * .4, -h * .4); ctx.lineTo(k * h * .4, h * .4); } break; // chain
    case 4: ctx.arc(0, 0, h * .7, 0, Math.PI * 2); ctx.moveTo(0, -h); ctx.lineTo(0, h); break;
    case 5: ctx.moveTo(-h, h); ctx.lineTo(-h, -h); ctx.lineTo(h, h); ctx.lineTo(h, -h); break;
    case 6: ctx.moveTo(0, -h); ctx.lineTo(h, 0); ctx.lineTo(0, h); ctx.lineTo(-h, 0); ctx.closePath(); ctx.moveTo(-h * .3, 0); ctx.lineTo(h * .3, 0); break;
    default: ctx.moveTo(-h, -h * .3); ctx.lineTo(-h * .3, -h); ctx.lineTo(h * .3, h); ctx.lineTo(h, h * .3); break;
  }
}

const emblem = await new Promise((res) => {
  const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = emblemUrl;
});

function drawRelief() {
  stoneBase();

  // outer raised rim + inner bands
  ring(C - 30, 50, "rgba(235,235,235,.9)", 6);
  ring(C - 62, 6, "rgba(15,15,15,.9)", 1.5);
  ring(C - 210, 10, "rgba(15,15,15,.9)", 2);
  ring(C - 226, 18, "rgba(235,235,235,.6)", 5);
  ring(C - 382, 8, "rgba(15,15,15,.85)", 2);

  // glyph band: 24 cells separated by carved dividers
  const R1 = C - 70, R2 = C - 205, N = 24;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    carve(() => { g.beginPath(); g.moveTo(C + Math.cos(a) * R2, C + Math.sin(a) * R2); g.lineTo(C + Math.cos(a) * R1, C + Math.sin(a) * R1); }, 5);
    const am = a + Math.PI / N, rm = (R1 + R2) / 2;
    g.save(); g.translate(C + Math.cos(am) * rm, C + Math.sin(am) * rm); g.rotate(am + Math.PI / 2);
    const k = Math.floor(rnd() * 8);
    carve(() => glyph(g, k, 78), 7);
    g.restore();
  }

  // 67 fine ticks (one per hash chain) on the inner band
  for (let i = 0; i < 67; i++) {
    const a = (i / 67) * Math.PI * 2, r0 = C - 245, r1 = C - (i % 4 === 0 ? 300 : 275);
    carve(() => { g.beginPath(); g.moveTo(C + Math.cos(a) * r0, C + Math.sin(a) * r0); g.lineTo(C + Math.cos(a) * r1, C + Math.sin(a) * r1); }, 3);
  }

  // sundial-like radial incisions
  for (let i = 0; i < 40; i++) {
    const a = rr(0, Math.PI * 2), r0 = rr(645, 660), r1 = r0 + rr(15, 50);
    carve(() => { g.beginPath(); g.moveTo(C + Math.cos(a) * r0, C + Math.sin(a) * r0); g.lineTo(C + Math.cos(a) * r1, C + Math.sin(a) * r1); }, rr(1.5, 3.5));
  }

  // weathering cracks (random walks)
  for (let i = 0; i < 26; i++) {
    let a = rr(0, Math.PI * 2), r = rr(80, C - 60);
    let x = C + Math.cos(a) * r, y = C + Math.sin(a) * r, dir = rr(0, Math.PI * 2);
    const pts = [[x, y]];
    for (let k = 0; k < 60; k++) { dir += rr(-.5, .5); x += Math.cos(dir) * 9; y += Math.sin(dir) * 9; pts.push([x, y]); }
    carve(() => { g.beginPath(); pts.forEach(([px, py], k) => (k ? g.lineTo(px, py) : g.moveTo(px, py))); }, rr(.8, 2.2));
  }

  // emblem in the centre: Greek helmet under a hash-tree crest (relief layer from emblem.png),
  // drawn over the cracks so it reads as the freshest, sharpest part of the stone
  if (emblem) {
    const E = 1220;
    g.drawImage(emblem, C - E / 2, C - E / 2 + 14, E, E);
    for (let i = 0; i < 2600; i++) {                     // light pitting on top of the relief
      const a = rr(0, Math.PI * 2), r = Math.sqrt(rnd()) * 600, v = rnd() > .5 ? 40 : 230;
      g.fillStyle = `rgba(${v},${v},${v},${rr(.04, .16)})`;
      g.beginPath(); g.arc(C + Math.cos(a) * r, C + Math.sin(a) * r, rr(.6, 2.4), 0, Math.PI * 2); g.fill();
    }
  }

  // keep the outside of the disc flat-dark so the edge reads cleanly
  g.save(); g.globalCompositeOperation = "destination-in";
  g.beginPath(); g.arc(C, C, C - 4, 0, Math.PI * 2); g.fill(); g.restore();
  g.save(); g.globalCompositeOperation = "destination-over"; g.fillStyle = "#3a3a3a"; g.fillRect(0, 0, SIZE, SIZE); g.restore();
}
drawRelief();

// colour/albedo: stone with dirt collected in the grooves
const col = document.createElement("canvas"); col.width = col.height = 1024;
const cg = col.getContext("2d");
cg.drawImage(hm, 0, 0, 1024, 1024);
const img = cg.getImageData(0, 0, 1024, 1024), d = img.data;
for (let i = 0; i < d.length; i += 4) {
  const h = d[i] / 255, n = rnd() * .08;
  const v = 0.05 + Math.pow(h, 1.5) * 0.9 + n * .6;   // grooves near-black
  d[i] = 255 * v * 1.02; d[i + 1] = 255 * v * .98; d[i + 2] = 255 * v * .92;
}
cg.putImageData(img, 0, 0);

const rimCanvas = document.createElement("canvas"); rimCanvas.width = 2048; rimCanvas.height = 64;
const rg = rimCanvas.getContext("2d");
rg.fillStyle = "#808080"; rg.fillRect(0, 0, 2048, 64);
for (let i = 0; i < 2048; i += 8) { rg.fillStyle = `rgba(20,20,20,${rr(.3, .7)})`; rg.fillRect(i, 0, 3, 64); }
for (let i = 0; i < 600; i++) { rg.fillStyle = `rgba(${rnd() > .5 ? 255 : 0},0,0,.15)`; rg.fillRect(rr(0, 2048), rr(0, 64), rr(2, 30), rr(1, 6)); }
return { height: hm, color: col, rim: rimCanvas };
}
