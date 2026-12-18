// Builds the site's JavaScript into web/dist: tree-shaken, minified, with shared chunks.
//   npm run bundle        (after changing anything in web/js)
//
// The sources in web/js import the vendored files in web/vendor so they also run unbundled.
// Here those imports are pointed at the npm sources of the same versions (three 0.170.0,
// ethers 6.17.0), which esbuild can tree-shake much better.
const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const WEB = path.join(__dirname, "..", "web");
const DIST = path.join(WEB, "dist");

const npmSources = {
  name: "npm-sources",
  setup(b) {
    const nm = path.join(__dirname, "..", "node_modules");
    b.onResolve({ filter: /vendor\/three\.module\.min\.js$/ }, () => ({ path: path.join(nm, "three", "build", "three.module.js") }));
    b.onResolve({ filter: /vendor\/ethers\.min\.js$/ }, () => ({ path: path.join(nm, "ethers", "lib.esm", "index.js") }));
  },
};

// which entry each page loads
const PAGES = {
  "index.html": ["coin.js"],
  "vault.html": ["app.js", "bg.js"],
  "how.html": ["bg.js"], "security.html": ["bg.js"], "docs.html": ["bg.js"], "legal.html": ["bg.js"],
};

(async () => {
  fs.rmSync(DIST, { recursive: true, force: true });
  const r = await esbuild.build({
    entryPoints: ["app.js", "bg.js", "coin.js", "keygen-worker.js"].map((f) => path.join(WEB, "js", f)),
    bundle: true, splitting: true, format: "esm", minify: true, target: "es2020",
    outdir: DIST, entryNames: "[name]", chunkNames: "c-[hash]",
    external: ["./coin-relief.js"], plugins: [npmSources], metafile: true, legalComments: "none",
    define: { global: "globalThis", "process.env.NODE_ENV": "\"production\"" },
  });
  // fallback texture generator, loaded only if the baked textures fail to load
  fs.copyFileSync(path.join(WEB, "js", "coin-relief.js"), path.join(DIST, "coin-relief.js"));

  // static imports of each entry (transitively), for <link rel=modulepreload>
  const outs = r.metafile.outputs;
  const rel = (abs) => "/" + path.relative(WEB, path.resolve(abs)).split(path.sep).join("/");
  const deps = (file, acc = new Set()) => {
    for (const im of outs[file].imports) if (im.kind === "import-statement" && !acc.has(im.path)) { acc.add(im.path); deps(im.path, acc); }
    return acc;
  };
  const byEntry = {};
  for (const [file, o] of Object.entries(outs)) if (o.entryPoint) byEntry[path.basename(file)] = file;

  for (const [page, entries] of Object.entries(PAGES)) {
    const p = path.join(WEB, page);
    let html = fs.readFileSync(p, "utf8");
    const files = new Set();
    for (const e of entries) { files.add(byEntry[e]); deps(byEntry[e], files); }
    const links = [...files].map((f) => `<link rel="modulepreload" href="${rel(f)}">`).join("\n");
    const block = `<!-- modules:start -->\n${links}\n<!-- modules:end -->`;
    html = html.includes("<!-- modules:start -->")
      ? html.replace(/<!-- modules:start -->[\s\S]*?<!-- modules:end -->/, block)
      : html.replace("</head>", `${block}\n</head>`);
    fs.writeFileSync(p, html);
  }

  let total = 0;
  for (const [f, o] of Object.entries(outs)) { total += o.bytes; console.log(`${rel(f).padEnd(28)} ${(o.bytes / 1024).toFixed(0).padStart(4)} KB`); }
  console.log(`total ${(total / 1024).toFixed(0)} KB`);
})().catch((e) => { console.error(e); process.exit(1); });
