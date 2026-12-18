// Landing page: hero coin, rotating fact card and the live block ticker.
// Kept out of index.html so the site can run with a strict Content-Security-Policy.
import { mountCoin } from "/dist/coin.js";
const { colorImage: col } = await mountCoin(document.getElementById("scene"));

// ---------------------------------------------------------------- side card: rotating facts + mini coin
const facts = [
  ["Code", "Open source · MIT"],
  ["Signature", "Winternitz · keccak256"],
  ["Keys", "256 one-time keys per epoch"],
  ["Safety", "24h time-lock · guardian veto"],
];
let fi = 0;
const chip = document.getElementById("chip"), title = document.getElementById("cardTitle"), dots = [...document.querySelectorAll("#dots i")];
setInterval(() => {
  fi = (fi + 1) % facts.length;
  chip.textContent = facts[fi][0]; title.textContent = facts[fi][1];
  dots.forEach((d, i) => d.classList.toggle("on", i === fi));
}, 3500);

// live Robinhood Chain block number in the ticker
async function tickBlock() {
  try {
    const r = await fetch("https://rpc.mainnet.chain.robinhood.com", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) });
    const j = await r.json();
    document.getElementById("block").textContent = "#" + parseInt(j.result, 16).toLocaleString("en-US");
  } catch { document.getElementById("block").textContent = "offline"; }
}
tickBlock(); setInterval(tickBlock, 5000);

// mini coin: drawn once, then turned by CSS (no per-frame canvas work)
const thumb = document.getElementById("thumb"), th = thumb.getContext("2d");
th.fillStyle = "#0b0b0b"; th.fillRect(0, 0, 240, 240);
th.save(); th.translate(120, 120);
th.beginPath(); th.arc(0, 0, 105, 0, Math.PI * 2); th.clip();
th.filter = "grayscale(1) contrast(1.4) brightness(1.9)";
th.drawImage(col, -105, -105, 210, 210);
th.restore();
thumb.classList.add("spin");
