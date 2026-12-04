// Puts the slowly turning stone coin behind an inner page.
import { mountCoin } from "./coin.js";

const canvas = document.createElement("canvas");
canvas.className = "bgcoin";
canvas.setAttribute("aria-hidden", "true");
const shade = document.createElement("div");
shade.className = "bgshade";
document.body.prepend(canvas, shade);

// build the relief after the page has painted, then fade the coin in
const start = () => mountCoin(canvas, { background: true })
  .then(() => requestAnimationFrame(() => canvas.classList.add("on")))
  .catch((e) => { console.warn("coin background disabled:", e); canvas.remove(); });
if ("requestIdleCallback" in window) requestIdleCallback(start, { timeout: 600 }); else setTimeout(start, 120);
