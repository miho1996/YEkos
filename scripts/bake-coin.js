// Bakes the coin textures (web/tex/*) from web/js/coin-relief.js in a headless browser.
// Needs Playwright with Chromium (`npm i -D playwright && npx playwright install chromium`).
//   node scripts/bake-coin.js
const { chromium } = require("playwright");
const http = require("http"), fs = require("fs"), path = require("path");

const ROOT = path.join(__dirname, "..", "web");
const types = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png" };
const srv = http.createServer((q, r) => {
  const f = path.join(ROOT, decodeURIComponent(q.url.split("?")[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(r);
});

(async () => {
  await new Promise((res) => srv.listen(0, res));
  const base = `http://localhost:${srv.address().port}`;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(base + "/emblem.png");
  const out = await page.evaluate(async (base) => {
    const { bakeTextures } = await import(base + "/js/coin-relief.js");
    const t = await bakeTextures(base + "/emblem.png");
    // WebP: ~4x smaller than JPEG/PNG at the same visual quality (relief stays sharp at q.95)
    return {
      "coin-height.webp": t.height.toDataURL("image/webp", 0.95),
      "coin-color.webp": t.color.toDataURL("image/webp", 0.85),
      "coin-rim.webp": t.rim.toDataURL("image/webp", 0.85),
    };
  }, base);
  fs.mkdirSync(path.join(ROOT, "tex"), { recursive: true });
  for (const [name, url] of Object.entries(out)) {
    const buf = Buffer.from(url.split(",")[1], "base64");
    fs.writeFileSync(path.join(ROOT, "tex", name), buf);
    console.log(`web/tex/${name}  ${(buf.length / 1024).toFixed(0)} KB`);
  }
  await browser.close(); srv.close();
})();
