// The YEkos stone coin: procedural relief + Three.js scene, shared by every page.
//   mountCoin(canvas)                          — landing hero
//   mountCoin(canvas, { background: true })    — quiet background on inner pages
import * as THREE from "https://unpkg.com/three@0.170.0/build/three.module.js";

export async function mountCoin(canvas, { background = false, shift = 0 } = {}) {
const bg = background, bgShift = shift;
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

// glyphs built from hash-chain / tree strokes, so the coin "speaks" YEkos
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
  const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = new URL("../emblem.png", import.meta.url).href;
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

const heightTex = new THREE.CanvasTexture(hm);
const colorTex = new THREE.CanvasTexture(col); colorTex.colorSpace = THREE.SRGBColorSpace;
[heightTex, colorTex].forEach((t) => { t.anisotropy = 8; });

// ---------------------------------------------------------------- scene
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, bg ? 1.5 : 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x050505);
scene.fog = new THREE.Fog(0x050505, 6, 13);

const camera = new THREE.PerspectiveCamera(32, 1, .1, 50);

const coin = new THREE.Group();
scene.add(coin);

const R = 2.6, T = 0.2;
const faceMat = new THREE.MeshStandardMaterial({
  map: colorTex, displacementMap: heightTex, displacementScale: .16, displacementBias: -.08,
  bumpMap: heightTex, bumpScale: 14, roughness: .62, metalness: .28,
});
const faceGeo = new THREE.RingGeometry(0.0001, R, 384, 160);
const front = new THREE.Mesh(faceGeo, faceMat); front.position.z = T / 2;
const back = new THREE.Mesh(faceGeo, faceMat); back.position.z = -T / 2; back.rotation.y = Math.PI;
coin.add(front, back);

// rim: worn edge with vertical notches
const rimCanvas = document.createElement("canvas"); rimCanvas.width = 2048; rimCanvas.height = 64;
const rg = rimCanvas.getContext("2d");
rg.fillStyle = "#808080"; rg.fillRect(0, 0, 2048, 64);
for (let i = 0; i < 2048; i += 8) { rg.fillStyle = `rgba(20,20,20,${rr(.3, .7)})`; rg.fillRect(i, 0, 3, 64); }
for (let i = 0; i < 600; i++) { rg.fillStyle = `rgba(${rnd() > .5 ? 255 : 0},0,0,.15)`; rg.fillRect(rr(0, 2048), rr(0, 64), rr(2, 30), rr(1, 6)); }
const rimTex = new THREE.CanvasTexture(rimCanvas); rimTex.wrapS = THREE.RepeatWrapping;
const rim = new THREE.Mesh(
  new THREE.CylinderGeometry(R, R, T, 384, 1, true),
  new THREE.MeshStandardMaterial({ color: 0x3a3732, bumpMap: rimTex, bumpScale: 6, roughness: .9, metalness: .05 })
);
rim.rotation.x = Math.PI / 2;
coin.add(rim);

// lighting: one hard grazing key light carves the relief, soft rim light outlines the edge
scene.add(new THREE.AmbientLight(0xffffff, .02));
const key = new THREE.DirectionalLight(0xfff1dd, 7.5); key.position.set(-6, 5.5, 0.9); scene.add(key);
const fill = new THREE.DirectionalLight(0x9fb2d8, .12); fill.position.set(4, -2, 3); scene.add(fill);
const graze = new THREE.DirectionalLight(0xffffff, 0.7); graze.position.set(2, 6, -0.6); scene.add(graze);
const rimLight = new THREE.PointLight(0xffffff, 18, 12, 2); rimLight.position.set(3.5, 3, -2.5); scene.add(rimLight);


// ---------------------------------------------------------------- layout & motion
let narrow = false;
function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  narrow = w < 820;
  if (bg) {
    // background mode: coin sits low on the right, partly off-screen, behind the page
    camera.position.set(-0.4, 0.15, narrow ? 8.5 : 6.4);
    camera.lookAt(0.6, 0.35, 0);
  } else {
    camera.position.set(narrow ? 0 : -0.4, narrow ? 0.4 : 0.15, narrow ? 9.5 : 5.6);
    camera.lookAt(narrow ? 0 : 0.6, narrow ? 0.6 : 0.35, 0);
  }
  camera.updateProjectionMatrix();
}
addEventListener("resize", resize); resize();

const mouse = { x: 0, y: 0, tx: 0, ty: 0 };
addEventListener("pointermove", (e) => { mouse.tx = e.clientX / innerWidth - .5; mouse.ty = e.clientY / innerHeight - .5; });

const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const clock = new THREE.Clock();
let intro = 0;
function frame() {
  const t = clock.getElapsedTime();
  intro = Math.min(1, intro + .006);
  const e = 1 - Math.pow(1 - intro, 3);
  mouse.x += (mouse.tx - mouse.x) * .04; mouse.y += (mouse.ty - mouse.y) * .04;
  if (bg) {
    // same tilt and light as the hero (that's what makes the relief read), just moved aside
    coin.rotation.x = -0.82 + mouse.y * .1 + (reduce ? 0 : Math.sin(t * .25) * .03);
    coin.rotation.y = .28 + mouse.x * .12;
    coin.rotation.z = (reduce ? 0 : t * .025) + (1 - e) * .8;
    if (narrow) coin.position.set(0.8, -1.9 - (1 - e) * .6, 0);
    else coin.position.set(2.5 + bgShift, -0.35 - (1 - e) * .6, 0);
    key.intensity = 7.5 * e;
  } else {
    coin.rotation.x = -0.82 + mouse.y * .18 + (reduce ? 0 : Math.sin(t * .25) * .03);
    coin.rotation.y = .28 + mouse.x * .25;
    coin.rotation.z = (reduce ? 0 : t * .035) + (1 - e) * .8;
    coin.position.set(0.6, 0.35 - (1 - e) * .6, 0);
    key.intensity = 7.5 * e;
  }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}
frame();
return { colorCanvas: col };
}
