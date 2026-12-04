// YEkos vault app. Runs entirely in the browser: keys are generated and used here,
// the connected wallet only pays gas.
import {
  BrowserProvider, JsonRpcProvider, Contract, ContractFactory, Interface,
  formatUnits, parseUnits, isAddress, getAddress, ZeroAddress,
} from "../vendor/ethers.min.js";
import { VAULT_ABI, VAULT_BYTECODE } from "./contracts.js";
import {
  KIND, KIND_NAME, NATIVE, LEAVES, ROTATION_LEAF, encode, decode, messageHash, sign, verify, leafOf, checkLevels,
} from "./wots.js";

// ---------------------------------------------------------------- config
const params = new URLSearchParams(location.search);
const DEV_RPC = params.get("rpc"); // local testing: vault.html?rpc=http://127.0.0.1:8545
const CHAIN = {
  id: 99901, name: "Elysium", symbol: "HYPE",
  rpc: DEV_RPC || "https://rpc.elysium.kinetiq.xyz",
};
const ERC20_ABI = [
  "function symbol() view returns (string)", "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
];
const ERRORS = {
  BadKind: "Unknown action type.",
  BadLeaf: "This one-time key can't be used for this action.",
  LeafUsed: "This one-time key was already used on-chain.",
  BadSignature: "Signature rejected: the key file doesn't match this vault, or another action was queued at the same moment. Try again.",
  BadData: "Invalid parameters (check the address, or the time-lock is outside 1 hour – 30 days).",
  NotFound: "No such action.",
  AlreadyDone: "This action was already executed or cancelled.",
  TooEarly: "The time-lock hasn't expired yet.",
  NotGuardian: "Only the guardian wallet can do this.",
  TransferFailed: "Transfer failed. Check the vault balance.",
};
const iface = new Interface(VAULT_ABI);

// ---------------------------------------------------------------- state
const st = {
  rp: null,            // read provider
  wallet: null,        // BrowserProvider
  account: null,
  chainOk: false,
  file: null,          // key file object (contains the secret)
  dirty: false,        // file changed since last download
  vault: null,         // open vault address
  info: null,          // last loaded vault state
  tokens: {},          // token metadata cache
  busy: false,
};

// ---------------------------------------------------------------- dom helpers
const $ = (id) => document.getElementById(id);
const show = (el, on = true) => (typeof el === "string" ? $(el) : el).classList.toggle("hidden", !on);
const short = (a, n = 6) => (a ? `${a.slice(0, n)}…${a.slice(-4)}` : "");
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function fmt(v, dec = 18, max = 6) {
  const [i, f = ""] = formatUnits(v, dec).split(".");
  const ff = f.slice(0, max).replace(/0+$/, "");
  const ii = i.replace(/\B(?=(\d{3})+$)/g, ",");
  return ff ? `${ii}.${ff}` : ii;
}
function dur(sec) {
  sec = Math.max(0, Math.round(Number(sec)));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

function toast(msg, kind = "", ms = 6000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = msg;
  $("toasts").appendChild(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

function copy(text, what = "Copied") {
  navigator.clipboard?.writeText(text).then(() => toast(`${what}`, "ok", 1800), () => {});
}

/// Modal confirm. `body` is trusted HTML built by this file.
function ask(title, body, yes = "Confirm", { danger = false, noCancel = false } = {}) {
  return new Promise((res) => {
    const d = $("dlg");
    $("dlgTitle").textContent = title;
    $("dlgBody").innerHTML = body;
    $("dlgYes").textContent = yes;
    $("dlgYes").className = danger ? "btn danger" : "btn primary";
    show("dlgNo", !noCancel);
    const done = (v) => { d.close(); $("dlgYes").onclick = $("dlgNo").onclick = null; d.oncancel = null; res(v); };
    $("dlgYes").onclick = () => done(true);
    $("dlgNo").onclick = () => done(false);
    d.oncancel = (e) => { if (noCancel) e.preventDefault(); else done(false); };
    d.showModal();
  });
}

function errText(e) {
  if (!e) return "Unknown error";
  if (e.code === "ACTION_REJECTED" || e?.info?.error?.code === 4001 || e.code === 4001) return "Rejected in wallet.";
  const data = e.data || e?.info?.error?.data || e?.error?.data || e?.revert?.data;
  if (e.revert?.name && ERRORS[e.revert.name]) return ERRORS[e.revert.name];
  if (typeof data === "string" && data.length >= 10) {
    try { const p = iface.parseError(data); if (p && ERRORS[p.name]) return ERRORS[p.name]; } catch {}
  }
  if (e.code === "INSUFFICIENT_FUNDS") return `Not enough ${CHAIN.symbol} in your wallet for gas.`;
  return esc(e.shortMessage || e.reason || e.message || String(e)).slice(0, 300);
}

async function busy(btn, label, fn) {
  if (st.busy) { toast("Another operation is in progress.", "bad", 2500); return; }
  st.busy = true;
  const old = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spin"></span>${label}`; }
  try { return await fn(); }
  catch (e) { console.warn(e); toast(errText(e), "bad", 9000); }
  finally { st.busy = false; if (btn) { btn.disabled = false; btn.innerHTML = old; } }
}

// ---------------------------------------------------------------- storage (no secrets here)
const LS = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const chainKey = () => `yekos.${CHAIN.id}`;
const spentKey = (root) => `${chainKey()}.spent.${root}`;
function localSpent(root) {
  const s = new Set(LS.get(spentKey(root), []));
  (st.file?.spent?.[root] || []).forEach((l) => s.add(l));
  return s;
}
function recentVaults() { return LS.get(`${chainKey()}.vaults`, []); }
function rememberVault(addr) {
  const list = recentVaults().filter((a) => a.toLowerCase() !== addr.toLowerCase());
  list.unshift(addr);
  LS.set(`${chainKey()}.vaults`, list.slice(0, 8));
  renderRecent();
}

// ---------------------------------------------------------------- providers
async function initRead() {
  if (DEV_RPC) {
    const p = new JsonRpcProvider(CHAIN.rpc, undefined, { cacheTimeout: -1 });
    CHAIN.id = Number((await p.getNetwork()).chainId);
    CHAIN.name = `Dev ${CHAIN.id}`;
    st.rp = p;
  } else {
    st.rp = new JsonRpcProvider(CHAIN.rpc, CHAIN.id, { staticNetwork: true, cacheTimeout: -1 });
  }
}

async function tickNetwork() {
  try {
    const b = await st.rp.getBlockNumber();
    $("netTag").textContent = `${CHAIN.name} · #${b.toLocaleString("en-US")}`;
    $("netTag").className = st.account && !st.chainOk ? "tag bad" : "tag";
    if (st.account && !st.chainOk) $("netTag").textContent = "Wrong network";
  } catch { $("netTag").textContent = `${CHAIN.name} · offline`; $("netTag").className = "tag bad"; }
}

// ---------------------------------------------------------------- wallet
async function connect() {
  if (!window.ethereum) {
    await ask("No wallet found", `<p>Install a browser wallet such as MetaMask or Rabby, then reload this page.</p>
      <p class="hint">You can still open a vault and watch its state without a wallet.</p>`, "OK", { noCancel: true });
    return;
  }
  st.wallet = new BrowserProvider(window.ethereum, "any");
  const accs = await window.ethereum.request({ method: "eth_requestAccounts" });
  await onAccounts(accs);
}

async function onAccounts(accs) {
  st.account = accs && accs[0] ? getAddress(accs[0]) : null;
  if (st.account && !st.wallet) st.wallet = new BrowserProvider(window.ethereum, "any");
  await onChain();
}

async function onChain() {
  if (st.account) {
    const id = Number(await window.ethereum.request({ method: "eth_chainId" }));
    st.chainOk = id === CHAIN.id;
  } else st.chainOk = false;
  renderWallet();
  tickNetwork();
  if (st.vault) renderVault();
}

async function switchChain() {
  const hex = "0x" + CHAIN.id.toString(16);
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if (e.code === 4902 || e?.data?.originalError?.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hex, chainName: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [CHAIN.rpc] }],
      });
    } else throw e;
  }
  await onChain();
}

async function signer() {
  if (!st.account) { await connect(); if (!st.account) throw new Error("Connect a wallet first."); }
  if (!st.chainOk) { await switchChain(); if (!st.chainOk) throw new Error("Switch your wallet to Elysium."); }
  return st.wallet.getSigner();
}

async function renderWallet() {
  const on = !!st.account;
  ["connectBtn", "connectBtn2"].forEach((id) => { $(id).textContent = on ? short(st.account) : "Connect wallet"; });
  show("connectBtn2", !on);
  show("switchBtn", on && !st.chainOk);
  show("walletInfo", on);
  $("s1").classList.toggle("done", on && st.chainOk);
  $("walletSt").textContent = !on ? "Not connected" : st.chainOk ? "Connected" : "Wrong network";
  $("walletSt").className = `st mono ${!on ? "dim" : st.chainOk ? "ok" : "warn"}`;
  if (on) {
    $("wAddr").textContent = short(st.account, 8);
    $("wAddr").onclick = () => copy(st.account, "Address copied");
    try { $("wBal").textContent = `${fmt(await st.rp.getBalance(st.account), 18, 4)} ${CHAIN.symbol}`; } catch { $("wBal").textContent = "—"; }
  }
}

// ---------------------------------------------------------------- keys
let worker;
function genKeys(bar) {
  return new Promise((res, rej) => {
    worker?.terminate();
    worker = new Worker(new URL("./keygen-worker.js", import.meta.url), { type: "module" });
    show(bar, true); bar.firstElementChild.style.width = "0%";
    worker.onmessage = (e) => {
      if (e.data.progress !== undefined) bar.firstElementChild.style.width = `${Math.round(e.data.progress * 100)}%`;
      else if (e.data.keys) { show(bar, false); worker.terminate(); res(e.data.keys); }
      else if (e.data.error) { show(bar, false); worker.terminate(); rej(new Error(e.data.error)); }
    };
    worker.onerror = (e) => { show(bar, false); rej(new Error(e.message || "Key generation failed")); };
    worker.postMessage({});
  });
}

function newFile(k) {
  return { format: "yekos-keys", version: 1, created: new Date().toISOString(), secret: k.secret, seed: k.seed, root: k.root, spent: {}, vaults: [], levels: k.levels };
}

function downloadFile(f, name) {
  const blob = new Blob([JSON.stringify(f, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name || `yekos-keys-${f.root.slice(2, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function saveCurrent() {
  if (!st.file) return;
  downloadFile(st.file);
  st.dirty = false;
  renderKeys();
}

async function onGenerate() {
  await busy($("genBtn"), "Generating…", async () => {
    const k = await genKeys($("genBar"));
    st.file = newFile(k);
    st.dirty = true;
    renderKeys();
    await ask("Save your key file", `<p>Your new quantum key set is ready. <b>The key file is the only way to move funds out of your vault.</b></p>
      <ul class="list"><li>Store it offline (USB drive, encrypted backup). Make two copies.</li>
      <li>Never upload it, paste it into chats, or share it.</li>
      <li>Download a fresh copy after you sign actions, so it remembers which one-time keys were used.</li></ul>`, "Download key file", { noCancel: true });
    saveCurrent();
    toast("Key set generated and downloaded.", "ok");
  });
}

async function onLoadFile(file) {
  await busy(null, "", async () => {
    let f;
    try { f = JSON.parse(await file.text()); } catch { throw new Error("That file isn't valid JSON."); }
    const hex32 = (x) => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
    if (!hex32(f.secret) || !hex32(f.seed) || !hex32(f.root)) throw new Error("Not a YEkos key file (needs secret, seed and root).");
    f.spent ||= {}; f.vaults ||= [];
    const t = toast(`<span class="spin"></span> Checking key file…`, "", 0);
    try {
      if (f.levels && checkLevels(f.levels, f.root)) {
        // spot-check that the secret really produces this tree
        for (const leaf of [0, 137, 255]) if (leafOf(f.secret, f.seed, leaf) !== f.levels[0][leaf]) throw new Error("Key file is corrupted: secret doesn't match its root.");
      } else {
        // files made by the CLI carry no tree: rebuild it from the secret
        f.levels = null;
        const k = await new Promise((res, rej) => {
        const w = new Worker(new URL("./keygen-worker.js", import.meta.url), { type: "module" });
        w.onmessage = (e) => { if (e.data.keys) { w.terminate(); res(e.data.keys); } else if (e.data.error) { w.terminate(); rej(new Error(e.data.error)); } };
          w.postMessage({ secret: f.secret, seed: f.seed });
        });
        if (k.root !== f.root) throw new Error("Key file is corrupted: secret doesn't match its root.");
        f.levels = k.levels;
      }
    } finally { t.remove(); }
    st.file = f;
    st.dirty = false;
    // merge spent leaves recorded in this browser into the file, and vice versa
    const merged = localSpent(f.root);
    LS.set(spentKey(f.root), [...merged]);
    f.spent[f.root] = [...merged];
    renderKeys();
    toast("Key file loaded.", "ok", 2500);
    if (!st.vault && f.vaults.length) { try { await doOpen(f.vaults[f.vaults.length - 1]); } catch {} }
    else if (st.vault) renderVault();
  });
}

function keysLeft() {
  if (!st.file) return 0;
  const spent = localSpent(st.file.root);
  let used = st.info && st.info.root === st.file.root ? st.info.used : 0n;
  let n = 0;
  for (let l = 0; l < ROTATION_LEAF; l++) if (!spent.has(l) && ((used >> BigInt(l)) & 1n) === 0n) n++;
  return n;
}

function renderKeys() {
  const f = st.file;
  show("keyEmpty", !f); show("keyLoaded", !!f);
  $("s2").classList.toggle("done", !!f);
  $("keySt").textContent = f ? "Loaded" : "None loaded";
  $("keySt").className = `st mono ${f ? "ok" : "dim"}`;
  if (f) {
    $("kRoot").textContent = short(f.root, 10);
    $("kRoot").onclick = () => copy(f.root, "Root copied");
    const left = keysLeft();
    $("kLeft").innerHTML = `${left} / 255 <span class="dim">+ rotation</span>`;
    $("kSaved").innerHTML = st.dirty ? `<span class="warn">Unsaved changes</span>` : `<span class="ok">Saved</span>`;
    $("dlBtn").className = st.dirty ? "btn sm primary" : "btn sm";
  }
}

/// Picks a one-time key that is free locally and on-chain and records it as spent
/// BEFORE anything is signed or broadcast. A leaf is never used twice.
async function takeLeaf(forRotation) {
  const f = st.file;
  const v = new Contract(st.vault, VAULT_ABI, st.rp);
  const used = await v.usedLeaves();
  const spent = localSpent(f.root);
  const candidates = forRotation ? [ROTATION_LEAF] : [...Array(ROTATION_LEAF).keys()];
  const leaf = candidates.find((l) => !spent.has(l) && ((used >> BigInt(l)) & 1n) === 0n);
  if (leaf === undefined) throw new Error(forRotation ? "The rotation key was already used in this epoch." : "No free one-time keys left: rotate your key set.");
  spent.add(leaf);
  LS.set(spentKey(f.root), [...spent]);
  f.spent[f.root] = [...spent];
  st.dirty = true;
  renderKeys();
  return leaf;
}

// ---------------------------------------------------------------- vault
async function openVault(addr) {
  addr = (addr || "").trim();
  if (!isAddress(addr)) { toast("Enter a valid vault address.", "bad", 3000); return; }
  await busy($("openBtn"), "", () => doOpen(getAddress(addr)));
}

async function doOpen(addr) {
  {
    const code = await st.rp.getCode(addr);
    if (code === "0x") throw new Error("No contract at this address on Elysium.");
    st.vault = addr;
    try { await loadVault(); }
    catch (e) { st.vault = null; throw new Error("This address is not a YEkos vault."); }
    rememberVault(addr);
    history.replaceState(null, "", `#${addr}`);
    $("openAddr").value = "";
  }
}

let loadSeq = 0;
async function loadVault() {
  const seq = ++loadSeq, addr = st.vault;
  const v = new Contract(addr, VAULT_ABI, st.rp);
  const [root, seed, epoch, used, guardian, delay, nonce, bal, block] = await Promise.all([
    v.root(), v.seed(), v.epoch(), v.usedLeaves(), v.guardian(), v.delay(), v.nonce(), st.rp.getBalance(addr), st.rp.getBlock("latest"),
  ]);
  st.skew = block ? block.timestamp - Date.now() / 1000 : 0; // use chain time for time-locks
  const n = Number(nonce);
  const ids = [];
  for (let i = n - 1; i >= Math.max(0, n - 40); i--) ids.push(i);
  const items = (await Promise.all(ids.map((id) => v.pending(id).then((p) => ({ id, kind: Number(p.kind), done: p.done, unlockAt: Number(p.unlockAt), data: p.data }))))).filter((p) => p.unlockAt > 0);
  // outcome of closed actions from events (best effort)
  const outcome = {};
  if (items.some((p) => p.done)) {
    try {
      const [ex, ca] = await Promise.all([
        st.rp.getLogs({ address: st.vault, topics: [iface.getEvent("Executed").topicHash], fromBlock: 0, toBlock: "latest" }),
        st.rp.getLogs({ address: st.vault, topics: [iface.getEvent("Cancelled").topicHash], fromBlock: 0, toBlock: "latest" }),
      ]);
      ex.forEach((l) => { outcome[Number(l.topics[1])] = "executed"; });
      ca.forEach((l) => { outcome[Number(l.topics[1])] = "cancelled"; });
    } catch {}
  }
  for (const p of items) {
    p.outcome = p.done ? outcome[p.id] || "closed" : null;
    if (p.kind === KIND.TRANSFER) {
      p.d = decode[1](p.data);
      if (p.d.token !== NATIVE) await tokenMeta(p.d.token);
    } else if (decode[p.kind]) p.d = decode[p.kind](p.data);
  }
  if (seq !== loadSeq || addr !== st.vault) return; // a newer refresh superseded this one
  st.info = { root, seed, epoch: Number(epoch), used, guardian, delay: Number(delay), nonce: n, bal, items, at: Date.now() };

  // a queued rotation to a key set we generated has been executed: switch to it
  if (st.file?.next && st.file.next.root === root && st.file.root !== root) {
    const next = st.file.next;
    st.file = { ...newFile(next), vaults: st.file.vaults };
    st.dirty = true;
    toast("Key rotation executed. Your new key set is now active — download the updated key file.", "ok", 12000);
  }
  renderVault();
  renderKeys();
}

async function tokenMeta(addr) {
  const k = addr.toLowerCase();
  if (st.tokens[k]) return st.tokens[k];
  const t = new Contract(addr, ERC20_ABI, st.rp);
  let symbol = "TOKEN", decimals = 18;
  try { [symbol, decimals] = await Promise.all([t.symbol(), t.decimals().then(Number)]); } catch {}
  return (st.tokens[k] = { symbol, decimals });
}

function keyMatch() {
  if (!st.file || !st.info) return null;
  return st.file.root === st.info.root && st.file.seed === st.info.seed;
}

function renderVault() {
  const on = !!(st.vault && st.info);
  show("emptyState", !on); show("vaultView", on);
  $("s3").classList.toggle("done", on);
  $("vaultSt").textContent = on ? short(st.vault) : "None open";
  $("vaultSt").className = `st mono ${on ? "ok" : "dim"}`;
  if (!on) return;
  const i = st.info;
  $("vAddr").textContent = short(st.vault, 10);
  $("vAddr").onclick = () => copy(st.vault, "Vault address copied");
  $("vEpoch").textContent = i.epoch;
  $("vBal").innerHTML = `${fmt(i.bal, 18, 4)} <span class="dim" style="font-size:13px">${CHAIN.symbol}</span>`;
  $("vDelay").textContent = dur(i.delay);
  let usedN = 0;
  for (let l = 0; l < LEAVES; l++) if ((i.used >> BigInt(l)) & 1n) usedN++;
  $("vUsed").innerHTML = `${usedN}<span class="dim" style="font-size:13px"> / 256</span>`;
  const open = i.items.filter((p) => !p.done);
  $("vPend").textContent = open.length;
  $("vGuard").innerHTML = i.guardian === ZeroAddress ? `<span class="dim">none</span>` : `<span class="addr" data-copy="${i.guardian}">${short(i.guardian, 8)}</span>${st.account === i.guardian ? ' <span class="ok">(you)</span>' : ""}`;
  $("vRoot").innerHTML = `<span class="addr" data-copy="${i.root}">${short(i.root, 10)}</span>`;
  $("vNonce").textContent = i.nonce;

  const m = keyMatch();
  const tag = $("vKeyTag");
  if (m === null) { tag.textContent = "Watch only"; tag.className = "tag"; }
  else if (m) { tag.textContent = "Your keys control this vault"; tag.className = "tag ok"; }
  else { tag.textContent = "Loaded keys don't match"; tag.className = "tag bad"; }

  // key grid
  const spent = st.file && m ? localSpent(st.file.root) : new Set();
  const cells = [];
  for (let l = 0; l < LEAVES; l++) {
    const u = (i.used >> BigInt(l)) & 1n;
    const cls = u ? "used" : spent.has(l) ? "local" : l === ROTATION_LEAF ? "rot" : "";
    cells.push(`<i class="${cls}" title="Key #${l}${u ? " · used" : spent.has(l) ? " · signed locally" : l === ROTATION_LEAF ? " · reserved for rotation" : ""}"></i>`);
  }
  $("keyGrid").innerHTML = cells.join("");
  $("keysCount").textContent = m ? `${keysLeft()} free` : `${256 - usedN} unused`;

  renderActions();
  document.querySelectorAll("[data-copy]").forEach((el) => { el.onclick = () => copy(el.dataset.copy); });
}

function detail(p) {
  if (p.kind === KIND.TRANSFER && p.d) {
    const t = p.d.token === NATIVE ? { symbol: CHAIN.symbol, decimals: 18 } : st.tokens[p.d.token.toLowerCase()] || { symbol: "TOKEN", decimals: 18 };
    return `${fmt(p.d.amount, t.decimals)} ${esc(t.symbol)} → <span class="addr" data-copy="${p.d.to}">${short(p.d.to)}</span>`;
  }
  if (p.kind === KIND.ROTATE && p.d) return `New root <span class="addr" data-copy="${p.d.root}">${short(p.d.root, 8)}</span>`;
  if (p.kind === KIND.GUARDIAN && p.d) return p.d.guardian === ZeroAddress ? "Remove guardian" : `Guardian → <span class="addr" data-copy="${p.d.guardian}">${short(p.d.guardian)}</span>`;
  if (p.kind === KIND.DELAY && p.d) return `Time-lock → ${dur(p.d.delay)}`;
  return "";
}

function renderActions() {
  const i = st.info, now = chainNow();
  const isGuard = st.account && i.guardian !== ZeroAddress && st.account === i.guardian;
  const canSign = keyMatch();
  const rows = i.items.map((p) => {
    let status, acts = "";
    if (p.done) {
      status = p.outcome === "executed" ? `<span class="tag ok">Executed</span>` : p.outcome === "cancelled" ? `<span class="tag bad">Cancelled</span>` : `<span class="tag">Closed</span>`;
    } else if (now < p.unlockAt) {
      status = `<span class="tag warn" data-until="${p.unlockAt}">Locked · ${dur(p.unlockAt - now)}</span>`;
      if (canSign) acts += `<button class="btn sm danger" data-act="cancelSigned" data-id="${p.id}">Cancel</button> `;
      if (isGuard) acts += `<button class="btn sm danger" data-act="cancelGuard" data-id="${p.id}">Veto</button>`;
    } else {
      status = `<span class="tag ok">Ready</span>`;
      acts += `<button class="btn sm primary" data-act="execute" data-id="${p.id}">Execute</button> `;
      if (canSign) acts += `<button class="btn sm danger" data-act="cancelSigned" data-id="${p.id}">Cancel</button> `;
      if (isGuard) acts += `<button class="btn sm danger" data-act="cancelGuard" data-id="${p.id}">Veto</button>`;
    }
    return `<tr><td class="mono">${p.id}</td><td class="kind">${KIND_NAME[p.kind] || p.kind}<div class="dim" style="text-transform:none;font-family:'Inter Tight';font-size:12.5px;letter-spacing:0;margin-top:3px">${detail(p)}</div></td><td>${status}</td><td style="text-align:right;white-space:nowrap">${acts}</td></tr>`;
  });
  $("pendBody").innerHTML = rows.length ? rows.join("") : `<tr><td colspan="4" class="dim" style="padding:22px 10px">No actions yet. Deposit funds, then use Send to queue a withdrawal.</td></tr>`;
  $("pendNote").textContent = i.nonce > 40 ? "Last 40 actions" : "";
  $("pendBody").querySelectorAll("[data-act]").forEach((b) => { b.onclick = () => onAction(b.dataset.act, Number(b.dataset.id), b); });
}

const chainNow = () => Date.now() / 1000 + (st.skew || 0);

function tickCountdowns() {
  const now = chainNow();
  let expired = false;
  document.querySelectorAll("[data-until]").forEach((el) => {
    const left = Number(el.dataset.until) - now;
    if (left <= 0) expired = true;
    else el.textContent = `Locked · ${dur(left)}`;
  });
  if (expired && st.info) renderActions();
}

// ---------------------------------------------------------------- signed actions
function requireKeys() {
  if (!st.file) throw new Error("Load your key file first (step 2).");
  if (!st.vault || !st.info) throw new Error("Open a vault first (step 3).");
  if (!keyMatch()) throw new Error("The loaded key file doesn't control this vault.");
}

/// Signs (kind, data) with a fresh one-time key and sends it via `send(vault, leaf, sig)`.
async function signAndSend(kind, data, summary, send) {
  requireKeys();
  const s = await signer();
  const ok = await ask("Confirm action", `${summary}
    <p class="hint" style="margin-top:12px">This uses one of your one-time quantum keys. It is marked as used before anything is sent, even if you reject the transaction.</p>`, "Sign & send");
  if (!ok) return null;
  const v = new Contract(st.vault, VAULT_ABI, st.rp);
  const [epoch, id] = await Promise.all([v.epoch(), v.nonce()]);
  const leaf = await takeLeaf(kind === KIND.ROTATE);
  const m = messageHash({ chainId: CHAIN.id, vault: st.vault, epoch: Number(epoch), id: Number(id), kind, data });
  const sig = sign(st.file, leaf, m);
  if (!verify(st.file.root, st.file.seed, leaf, m, sig.sig, sig.path)) throw new Error("Local signature check failed. Nothing was sent.");
  const tx = await send(v.connect(s), leaf, sig, Number(id));
  const t = toast(`<span class="spin"></span> Sent · <span class="mono">${short(tx.hash, 10)}</span>`, "", 0);
  try { await tx.wait(); } finally { t.remove(); }
  toast(`Done with key #${leaf}. <b>Download your key file</b> to keep the record of used keys.`, "ok", 9000);
  await loadVault();
  return tx;
}

function parseAmount(str, dec) {
  str = (str || "").trim().replace(",", ".");
  if (!/^\d*\.?\d+$/.test(str) && !/^\d+\.?$/.test(str)) throw new Error("Enter a valid amount.");
  const v = parseUnits(str, dec);
  if (v <= 0n) throw new Error("Amount must be greater than zero.");
  return v;
}

async function onSend(e) {
  e.preventDefault();
  await busy($("sendBtn"), "Signing…", async () => {
    requireKeys();
    const native = $("sAsset").value === "native";
    const token = native ? NATIVE : $("sToken").value.trim();
    if (!native && !isAddress(token)) throw new Error("Enter a valid token address.");
    const to = $("sTo").value.trim();
    if (!isAddress(to) || getAddress(to) === ZeroAddress) throw new Error("Enter a valid recipient address.");
    const meta = native ? { symbol: CHAIN.symbol, decimals: 18 } : await tokenMeta(token);
    const amount = parseAmount($("sAmt").value, meta.decimals);
    const bal = native ? await st.rp.getBalance(st.vault) : await new Contract(token, ERC20_ABI, st.rp).balanceOf(st.vault);
    if (amount > bal) throw new Error(`The vault holds only ${fmt(bal, meta.decimals)} ${meta.symbol}.`);
    const data = encode.transfer(native ? NATIVE : getAddress(token), getAddress(to), amount);
    const tx = await signAndSend(KIND.TRANSFER, data,
      `<dl class="kv"><dt>Send</dt><dd>${fmt(amount, meta.decimals)} ${esc(meta.symbol)}</dd><dt>To</dt><dd>${getAddress(to)}</dd><dt>Unlocks</dt><dd>in ${dur(st.info.delay)}</dd></dl>`,
      (v, leaf, s) => v.queue(KIND.TRANSFER, data, leaf, s.sig, s.path));
    if (tx) { $("sAmt").value = ""; toast(`Transfer queued. It can be executed in ${dur(st.info.delay)}.`, "ok"); }
  });
}

async function onGuardian(e) {
  e.preventDefault();
  const btn = e.submitter || $("guardForm").querySelector("button");
  await busy(btn, "Signing…", async () => {
    requireKeys();
    const a = $("gAddr").value.trim();
    if (a && !isAddress(a)) throw new Error("Enter a valid address, or leave empty to remove the guardian.");
    const g = a ? getAddress(a) : ZeroAddress;
    const data = encode.guardian(g);
    await signAndSend(KIND.GUARDIAN, data, `<p>${g === ZeroAddress ? "Remove the guardian." : `Set guardian to <span class="mono">${g}</span>.`}</p><p class="hint">Takes effect after ${dur(st.info.delay)}.</p>`,
      (v, leaf, s) => v.queue(KIND.GUARDIAN, data, leaf, s.sig, s.path));
  });
}

async function onDelay(e) {
  e.preventDefault();
  const btn = e.submitter || $("delayForm").querySelector("button");
  await busy(btn, "Signing…", async () => {
    requireKeys();
    const h = Number(($("dHours").value || "").replace(",", "."));
    if (!(h >= 1 && h <= 720)) throw new Error("The time-lock must be between 1 and 720 hours.");
    const secs = BigInt(Math.round(h * 3600));
    const data = encode.delay(secs);
    await signAndSend(KIND.DELAY, data, `<p>Change the time-lock from ${dur(st.info.delay)} to <b>${dur(secs)}</b>.</p><p class="hint">Takes effect after the current ${dur(st.info.delay)} time-lock.</p>`,
      (v, leaf, s) => v.queue(KIND.DELAY, data, leaf, s.sig, s.path));
  });
}

async function onRotate() {
  await busy($("rotBtn"), "Working…", async () => {
    requireKeys();
    if (st.info.items.some((p) => !p.done && p.kind === KIND.ROTATE)) throw new Error("A rotation is already pending.");
    const go = await ask("Rotate key set", `<p>A new key set will be generated. After the time-lock, the vault switches to it and your current key file stops working for this vault.</p>`, "Generate new set");
    if (!go) return;
    const k = await genKeys($("rotBar"));
    const nf = { ...newFile(k), vaults: [st.vault] };
    await ask("Save the NEW key file", `<p>Download the new key file and store it offline <b>before</b> the rotation is signed. Without it, you would lose access to the vault after the rotation.</p>`, "Download new key file", { noCancel: true });
    downloadFile(nf, `yekos-keys-${k.root.slice(2, 10)}-NEW.json`);
    const saved = await ask("Did the download succeed?", `<p>Check that <span class="mono">yekos-keys-${k.root.slice(2, 10)}-NEW.json</span> is saved. Only continue if it is.</p>`, "Yes, it is saved");
    if (!saved) return;
    st.file.next = { secret: k.secret, seed: k.seed, root: k.root, levels: k.levels };
    st.dirty = true;
    const data = encode.rotate(k.root, k.seed);
    await signAndSend(KIND.ROTATE, data, `<p>Queue rotation to the new key root <span class="mono">${short(k.root, 10)}</span>, signed with the reserved key #255.</p>`,
      (v, leaf, s) => v.queue(KIND.ROTATE, data, leaf, s.sig, s.path));
  });
}

async function onAction(act, id, btn) {
  await busy(btn, "", async () => {
    if (act === "execute") {
      const s = await signer();
      const v = new Contract(st.vault, VAULT_ABI, s);
      const tx = await v.execute(id);
      const t = toast(`<span class="spin"></span> Executing #${id}…`, "", 0);
      try { await tx.wait(); } finally { t.remove(); }
      toast(`Action #${id} executed.`, "ok");
      await loadVault();
    } else if (act === "cancelGuard") {
      if (!(await ask("Veto action", `<p>Cancel action #${id} as the guardian?</p>`, "Veto", { danger: true }))) return;
      const s = await signer();
      const tx = await new Contract(st.vault, VAULT_ABI, s).cancel(id);
      await tx.wait();
      toast(`Action #${id} cancelled.`, "ok");
      await loadVault();
    } else if (act === "cancelSigned") {
      const data = encode.cancel(BigInt(id));
      await signAndSend(KIND.CANCEL, data, `<p>Cancel action <b>#${id}</b> immediately.</p>`,
        (v, leaf, s) => v.cancelSigned(id, leaf, s.sig, s.path));
    }
  });
}

async function onDeposit() {
  await busy($("depBtn"), "Sending…", async () => {
    const value = parseAmount($("depAmt").value, 18);
    const s = await signer();
    const tx = await s.sendTransaction({ to: st.vault, value });
    const t = toast(`<span class="spin"></span> Depositing…`, "", 0);
    try { await tx.wait(); } finally { t.remove(); }
    $("depAmt").value = "";
    toast(`Deposited ${fmt(value)} ${CHAIN.symbol}.`, "ok");
    await loadVault(); renderWallet();
  });
}

async function onCreate(e) {
  e.preventDefault();
  await busy($("createBtn"), "Deploying…", async () => {
    if (!st.file) throw new Error("Generate or load a key set first (step 2).");
    const g = $("cGuardian").value.trim();
    if (g && !isAddress(g)) throw new Error("Guardian must be a valid address (or empty).");
    const guardian = g ? getAddress(g) : ZeroAddress;
    const delay = BigInt(Number($("cDelay").value) * 3600);
    const s = await signer();
    const ok = await ask("Deploy vault", `<dl class="kv"><dt>Key root</dt><dd>${short(st.file.root, 10)}</dd><dt>Guardian</dt><dd>${guardian === ZeroAddress ? "none" : guardian}</dd><dt>Time-lock</dt><dd>${dur(delay)}</dd></dl>
      <p class="hint" style="margin-top:12px">Your wallet deploys the vault contract and pays the gas. The vault is controlled only by your quantum key file.</p>`, "Deploy");
    if (!ok) return;
    const c = await new ContractFactory(VAULT_ABI, VAULT_BYTECODE, s).deploy(st.file.root, st.file.seed, guardian, delay);
    const t = toast(`<span class="spin"></span> Deploying vault…`, "", 0);
    try { await c.waitForDeployment(); } finally { t.remove(); }
    const addr = await c.getAddress();
    st.file.vaults = [...new Set([...(st.file.vaults || []), addr])];
    st.dirty = true;
    toast(`Vault deployed at <span class="mono">${short(addr, 8)}</span>. Download your key file so it remembers this vault.`, "ok", 10000);
    show("createForm", false);
    await doOpen(addr);
  });
}

async function onMax() {
  try {
    if (!st.info) return;
    if ($("sAsset").value === "native") { $("sAmt").value = formatUnits(st.info.bal, 18); return; }
    const token = $("sToken").value.trim();
    if (!isAddress(token)) return;
    const meta = await tokenMeta(token);
    $("sAmt").value = formatUnits(await new Contract(token, ERC20_ABI, st.rp).balanceOf(st.vault), meta.decimals);
  } catch (e) { toast(errText(e), "bad"); }
}

async function onTokenInput() {
  const a = $("sToken").value.trim();
  if (!isAddress(a)) { $("sTokenInfo").textContent = ""; return; }
  $("sTokenInfo").textContent = "Loading…";
  try {
    const meta = await tokenMeta(a);
    const bal = st.vault ? await new Contract(a, ERC20_ABI, st.rp).balanceOf(st.vault) : 0n;
    $("sTokenInfo").textContent = `${meta.symbol} · vault holds ${fmt(bal, meta.decimals)}`;
  } catch { $("sTokenInfo").textContent = "Couldn't read this token."; }
}

function renderRecent() {
  const list = recentVaults();
  $("recent").innerHTML = list.map((a) => `<div class="row" style="justify-content:space-between;flex-wrap:nowrap"><button class="btn sm" style="flex:1;justify-content:flex-start" data-open="${a}">${short(a, 10)}</button><button class="btn sm" title="Forget" data-forget="${a}">×</button></div>`).join("");
  $("recent").querySelectorAll("[data-open]").forEach((b) => { b.onclick = () => openVault(b.dataset.open); });
  $("recent").querySelectorAll("[data-forget]").forEach((b) => {
    b.onclick = () => { LS.set(`${chainKey()}.vaults`, recentVaults().filter((x) => x !== b.dataset.forget)); renderRecent(); };
  });
}

// ---------------------------------------------------------------- wiring
function wire() {
  $("connectBtn").onclick = () => busy(null, "", connect);
  $("connectBtn2").onclick = () => busy($("connectBtn2"), "Connecting…", connect);
  $("switchBtn").onclick = () => busy($("switchBtn"), "Switching…", switchChain);
  $("genBtn").onclick = onGenerate;
  $("keyFile").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) onLoadFile(f); };
  $("dlBtn").onclick = saveCurrent;
  $("unloadBtn").onclick = async () => {
    if (st.dirty && !(await ask("Unsaved key file", "<p>The key file changed since you last downloaded it. Unload anyway?</p>", "Unload", { danger: true }))) return;
    st.file = null; st.dirty = false; renderKeys(); if (st.vault) renderVault();
  };
  $("openBtn").onclick = () => openVault($("openAddr").value);
  $("openAddr").onkeydown = (e) => { if (e.key === "Enter") openVault($("openAddr").value); };
  $("createToggle").onclick = () => { const f = $("createForm"); show(f, f.classList.contains("hidden")); };
  $("createForm").onsubmit = onCreate;
  $("refreshBtn").onclick = () => busy($("refreshBtn"), "", loadVault);
  $("closeBtn").onclick = () => { st.vault = null; st.info = null; history.replaceState(null, "", location.pathname + location.search); renderVault(); };
  $("depBtn").onclick = onDeposit;
  $("sendForm").onsubmit = onSend;
  $("guardForm").onsubmit = onGuardian;
  $("delayForm").onsubmit = onDelay;
  $("rotBtn").onclick = onRotate;
  $("sMax").onclick = onMax;
  $("sAsset").onchange = () => show("sTokenWrap", $("sAsset").value === "erc20");
  $("sToken").oninput = onTokenInput;
  document.querySelectorAll("#actTabs button").forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll("#actTabs button").forEach((x) => x.classList.toggle("on", x === b));
      document.querySelectorAll(".tabpane").forEach((p) => p.classList.toggle("on", p.dataset.p === b.dataset.t));
    };
  });
  window.addEventListener("beforeunload", (e) => { if (st.dirty) { e.preventDefault(); e.returnValue = ""; } });
  if (window.ethereum) {
    window.ethereum.on?.("accountsChanged", (a) => onAccounts(a));
    window.ethereum.on?.("chainChanged", () => onChain());
  }
}

async function main() {
  wire();
  await initRead();
  renderWallet(); renderKeys(); renderVault(); renderRecent();
  tickNetwork();
  setInterval(tickNetwork, 10000);
  setInterval(tickCountdowns, 1000);
  setInterval(() => { if (st.vault && !st.busy && document.visibilityState === "visible") loadVault().catch(() => {}); }, 20000);
  if (window.ethereum) {
    try { const a = await window.ethereum.request({ method: "eth_accounts" }); if (a?.length) await onAccounts(a); } catch {}
  }
  const h = location.hash.slice(1);
  if (isAddress(h)) openVault(h);
}
main();
