// The Quantsium stone coin: Three.js scene shared by every page.
//   mountCoin(canvas)                          — landing hero
//   mountCoin(canvas, { background: true })    — quiet background on inner pages
// Textures are pre-baked images in web/tex (see js/coin-relief.js + scripts/bake-coin.js).
import * as THREE from "../vendor/three.module.min.js";

const TEX = (f) => new URL("../tex/" + f, import.meta.url).href;
const loadImg = (src) => new Promise((res, rej) => { const im = new Image(); im.decoding = "async"; im.onload = () => res(im); im.onerror = rej; im.src = src; });

export async function mountCoin(canvas, { background = false, shift = 0 } = {}) {
const bg = background, bgShift = shift;
const small = innerWidth < 820 || (navigator.hardwareConcurrency || 8) <= 4;

let heightImg, colorImg, rimImg;
try {
  [heightImg, colorImg, rimImg] = await Promise.all([TEX("coin-height.webp"), TEX("coin-color.webp"), TEX("coin-rim.webp")].map(loadImg));
} catch {
  const { bakeTextures } = await import("./coin-relief.js");   // fallback: draw them here
  const t = await bakeTextures(); heightImg = t.height; colorImg = t.color; rimImg = t.rim;
}
const tex = (im) => { const t = new THREE.Texture(im); t.needsUpdate = true; t.anisotropy = 8; return t; };
const heightTex = tex(heightImg);
const colorTex = tex(colorImg); colorTex.colorSpace = THREE.SRGBColorSpace;

// ---------------------------------------------------------------- scene
const renderer = new THREE.WebGLRenderer({ canvas, antialias: !bg, powerPreference: bg ? "low-power" : "default" });
renderer.setPixelRatio(Math.min(devicePixelRatio, bg ? (small ? 1 : 1.25) : (small ? 1.5 : 2)));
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
const faceGeo = new THREE.RingGeometry(0.0001, R, small ? 256 : 384, small ? 100 : 160);
const front = new THREE.Mesh(faceGeo, faceMat); front.position.z = T / 2;
const back = new THREE.Mesh(faceGeo, faceMat); back.position.z = -T / 2; back.rotation.y = Math.PI;
coin.add(front, back);

// rim: worn edge with vertical notches
const rimTex = tex(rimImg); rimTex.wrapS = THREE.RepeatWrapping;
const rim = new THREE.Mesh(
  new THREE.CylinderGeometry(R, R, T, small ? 192 : 384, 1, true),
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
// background coins draw at ~30 fps; nothing is drawn while the canvas is off-screen or the tab is hidden
const minDt = bg ? 1 / 31 : 0;
let last = -1, visible = true;
new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(canvas);
function frame() {
  requestAnimationFrame(frame);
  const t = clock.getElapsedTime();
  if (!visible || t - last < minDt) return;
  last = t;
  const intro = Math.min(1, t / 2.8);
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
}
frame();
return { colorImage: colorImg };
}
