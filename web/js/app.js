// Merkleum vault app. Runs entirely in the browser: keys are generated and used here,
// the connected wallet only pays gas.
import {
  BrowserProvider, JsonRpcProvider, Contract, ContractFactory, Interface,
  formatUnits, parseUnits, isAddress, getAddress, ZeroAddress,
} from "../vendor/ethers.min.js";
import { VAULT_ABI, VAULT_BYTECODE } from "./contracts.js";
import { SPAN_ADDR, SPAN_TOPIC, getLogsChunked, findDeployBlock } from "./logs.js";
import { deriveKey, seal, unseal, isEncrypted, strength } from "./keyfile.js";
import {
  KIND, KIND_NAME, NATIVE, LEAVES, ROTATION_LEAF, encode, decode, messageHash, sign, verify, leafOf, checkLevels,
} from "./wots.js";

// ---------------------------------------------------------------- config
const params = new URLSearchParams(location.search);
// local testing only: vault.html?rpc=http://127.0.0.1:8545. Any other host is ignored, so a
// shared link can't point the app at an RPC that reports a fake vault state.
const DEV_RPC = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(params.get("rpc") || "") ? params.get("rpc") : null;
const CHAIN = {
  id: 4663, name: "Robinhood Chain", symbol: "ETH",
  rpc: DEV_RPC || "https://rpc.mainnet.chain.robinhood.com",
  explorer: DEV_RPC ? null : "https://robinhoodchain.blockscout.com", // Blockscout explorer
};
// WalletConnect project id from cloud.reown.com (public, not a secret). Empty hides WalletConnect.
const WC_PROJECT_ID = "";
const txLink = (h, label) => CHAIN.explorer ? `<a href="${CHAIN.explorer}/tx/${h}" target="_blank" rel="noopener" class="mono dim">${label}</a>` : `<span class="addr mono dim" data-copy="${h}" title="Copy transaction hash">${label}</span>`;
const ERC20_ABI = [
  "function symbol() view returns (string)", "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
];
const ERRORS = {
  BadKind: "Unknown action type.",
  GuardianCannotVeto: "The guardian can't veto a change of guardian.",
  BadLeaf: "This one-time key can't be used for this action.",
  LeafUsed: "This one-time key was already used on-chain.",
  BadSignature: "Signature rejected: the key file doesn't match this vault, or another action was queued at the same moment. Try again.",
  BadData: "Invalid parameters (check the address, or the time-lock is outside 1 hour to 30 days).",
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
  file: null,          // key file object (contains the secret, in memory only)
  dk: null,            // key derived from the file password, to re-encrypt downloads
  dirty: false,        // file changed since last download
  vault: null,         // open vault address
  info: null,          // last loaded vault state
  tokens: {},          // token metadata cache
  busy: false,
  price: null,         // ETH in USD
  assets: [],          // ERC-20 tokens the open vault has received
  history: [],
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
    const pw1 = $("pw1"), meter = $("pwMeter");
    if (pw1) { pw1.focus(); if (meter) pw1.oninput = () => { const v = strength(pw1.value); meter.style.width = `${(v + 1) * 20}%`; meter.style.background = v < 2 ? "var(--bad)" : v < 3 ? "var(--warn)" : "var(--ok)"; }; }
    d.querySelectorAll("input").forEach((inp) => { inp.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); done(true); } }; });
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

// ---------------------------------------------------------------- wallets
// Browser wallets announce themselves (EIP-6963), so with several extensions installed the
// user picks one instead of whichever grabbed window.ethereum. Old wallets: window.ethereum.
const wallets = new Map(); // rdns -> { info, provider }
addEventListener("eip6963:announceProvider", (e) => { const d = e.detail; if (d?.info?.rdns && d.provider) wallets.set(d.info.rdns, d); });
dispatchEvent(new Event("eip6963:requestProvider"));
let eth = null; // the chosen EIP-1193 provider

function useProvider(p) {
  if (!p || p === eth) return;
  if (eth?.removeListener) { eth.removeListener("accountsChanged", onAccountsEv); eth.removeListener("chainChanged", onChainEv); }
  eth = p;
  st.wallet = new BrowserProvider(eth, "any");
  eth.on?.("accountsChanged", onAccountsEv);
  eth.on?.("chainChanged", onChainEv);
}
const onAccountsEv = (a) => onAccounts(a);
const onChainEv = () => onChain();

const WC = { info: { name: "WalletConnect · any wallet, QR or phone", rdns: "walletconnect" }, wc: true };
async function wcProvider() {
  const { wcProvider: init } = await import("./wc.js");
  return init(WC_PROJECT_ID, CHAIN);
}

async function pickWallet() {
  const injected = [...wallets.values()];
  if (!injected.length && window.ethereum) injected.push({ info: { name: "Browser wallet", rdns: "" }, provider: window.ethereum });
  const list = WC_PROJECT_ID && !DEV_RPC ? [...injected, WC] : injected;
  if (list.length === 0) return null;
  if (list.length === 1) return list[0];
  let chosen = null;
  const p = ask("Choose a wallet", `<div class="stack" style="gap:8px;margin-top:6px">${list.map((w, i) =>
    `<button class="btn block wpick" data-i="${i}" style="display:flex;align-items:center;gap:12px;justify-content:flex-start">${w.info.icon ? `<img src="${esc(w.info.icon)}" width="20" height="20" alt="">` : ""}${esc(w.info.name)}</button>`).join("")}</div>`,
    "Cancel", { noCancel: true });
  $("dlgBody").querySelectorAll(".wpick").forEach((b) => { b.onclick = () => { chosen = list[+b.dataset.i]; $("dlgYes").click(); }; });
  await p;
  return chosen || "cancel";
}

async function connect() {
  const w = await pickWallet();
  if (w === "cancel") return;
  if (w?.wc) {
    const p = await wcProvider();
    if (!p.session) await p.connect();
    useProvider(p);
    LS.set("yekos.wallet", "walletconnect");
    await onAccounts(p.accounts);
    return;
  }
  const provider = w?.provider;
  if (!provider) {
    const here = location.host + location.pathname + location.hash;
    const body = MOBILE
      ? `<p>Phone browsers have no wallet built in. Open this page inside your wallet app's browser:</p>
        <p class="row" style="gap:8px;margin-top:10px">
          <a class="btn sm" href="https://metamask.app.link/dapp/${here}">Open in MetaMask</a>
          <a class="btn sm" href="https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent("https://" + here)}">Open in Trust Wallet</a>
          <a class="btn sm" href="https://go.cb-w.com/dapp?cb_url=${encodeURIComponent("https://" + here)}">Open in Coinbase Wallet</a></p>
        <p class="hint">Rabby, OKX and others: open their in-app browser and go to <span class="mono">${location.host}/vault</span>. You can still watch a vault without a wallet.</p>`
      : `<p>Install a browser wallet such as MetaMask or Rabby, then reload this page.</p>
        <p class="hint">You can still open a vault and watch its state without a wallet.</p>`;
    await ask("No wallet found", body, "OK", { noCancel: true });
    return;
  }
  useProvider(provider);
  LS.set("yekos.wallet", w?.info?.rdns || null);
  const accs = await eth.request({ method: "eth_requestAccounts" });
  await onAccounts(accs);
}

async function disconnect() {
  try { if (eth?.disconnect && LS.get("yekos.wallet", null) === "walletconnect") await eth.disconnect(); } catch {}
  if (eth?.removeListener) { eth.removeListener("accountsChanged", onAccountsEv); eth.removeListener("chainChanged", onChainEv); }
  eth = null; st.wallet = null; st.account = null; st.chainOk = false;
  LS.set("yekos.wallet", null);
  renderWallet();
}

async function onAccounts(accs) {
  st.account = accs && accs[0] ? getAddress(accs[0]) : null;
  if (st.account && !eth) useProvider(window.ethereum);
  await onChain();
}

async function onChain() {
  if (st.account) {
    const id = Number(await eth.request({ method: "eth_chainId" }));
    st.chainOk = id === CHAIN.id;
  } else st.chainOk = false;
  renderWallet();
  tickNetwork();
  if (st.vault) renderVault();
}

async function switchChain() {
  const hex = "0x" + CHAIN.id.toString(16);
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if (e.code === 4902 || e?.data?.originalError?.code === 4902) {
      await eth.request({
        method: "wallet_addEthereumChain",
        params: [{ chainId: hex, chainName: CHAIN.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [CHAIN.rpc], ...(CHAIN.explorer ? { blockExplorerUrls: [CHAIN.explorer] } : {}) }],
      });
    } else throw e;
  }
  await onChain();
}

async function signer() {
  if (!st.account) { await connect(); if (!st.account) throw new Error("Connect a wallet first."); }
  if (!st.chainOk) { await switchChain(); if (!st.chainOk) throw new Error("Switch your wallet to Robinhood Chain."); }
  return st.wallet.getSigner();
}

async function renderWallet() {
  const on = !!st.account;
  ["connectBtn", "connectBtn2"].forEach((id) => { $(id).textContent = on ? short(st.account) : "Connect wallet"; });
  show("connectBtn2", !on);
  show("switchBtn", on && !st.chainOk);
  show("walletInfo", on);
  show("disconnectBtn", on);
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

/// Asks for a password. With `confirm`, asks twice and requires a reasonable strength.
async function askPassword({ title, intro = "", confirm = false }) {
  for (;;) {
    const ok = await ask(title, `${intro}
      <label for="pw1">Password</label><input id="pw1" type="password" autocomplete="${confirm ? "new-password" : "current-password"}">
      ${confirm ? `<div class="bar" style="margin-top:6px"><i id="pwMeter"></i></div><div class="hint" id="pwHint">At least 10 characters. A few random words work well.</div>
      <label for="pw2">Repeat password</label><input id="pw2" type="password" autocomplete="new-password">` : ""}`, "Continue");
    if (!ok) return null;
    const p1 = $("pw1").value, p2 = confirm ? $("pw2").value : "";
    if (!confirm) { if (p1) return p1; continue; }
    if (p1.length < 10) { toast("Use at least 10 characters.", "bad", 3000); continue; }
    if (strength(p1) < 2) { toast("That password is too easy to guess. Add more words or characters.", "bad", 4000); continue; }
    if (p1 !== p2) { toast("The passwords don't match.", "bad", 3000); continue; }
    return p1;
  }
}

/// Asks for a new password and derives the encryption key (with progress).
async function newPassword(intro) {
  const pw = await askPassword({ title: "Protect your key file", confirm: true,
    intro: intro || `<p>Your key file will be encrypted with this password. Without the password the file is useless to a thief, and useless to you: <b>don't forget it</b>. Nobody can reset it.</p>` });
  if (!pw) return null;
  const t = toast(`<span class="spin"></span> Securing key file…`, "", 0);
  try { return await deriveKey(pw); } finally { t.remove(); }
}

function newFile(k) {
  return { format: "yekos-keys", version: 2, created: new Date().toISOString(), secret: k.secret, seed: k.seed, root: k.root, spent: {}, vaults: [], levels: k.levels };
}

const MOBILE = matchMedia("(pointer: coarse)").matches;
const keyFileName = (f) => `merkleum-keys-${f.root.slice(2, 10)}.json`;

/// Phones: some wallet in-app browsers ignore downloads, so offer the system share sheet as well.
async function shareCurrent() {
  if (!st.file) return;
  if (!st.dk) { st.dk = await newPassword(); if (!st.dk) return; }
  const text = JSON.stringify(await seal(st.file, st.dk), null, 1);
  const file = new File([text], keyFileName(st.file), { type: "application/json" });
  try { await navigator.share({ files: [file], title: "Merkleum key file" }); st.dirty = false; renderKeys(); }
  catch (e) { if (e.name !== "AbortError") throw e; }
}
const canShareFiles = () => { try { return MOBILE && !!navigator.canShare && navigator.canShare({ files: [new File(["x"], "x.json", { type: "application/json" })] }); } catch { return false; } };

function downloadFile(f, name) {
  const blob = new Blob([JSON.stringify(f, null, 1)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name || keyFileName(f);
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function saveCurrent() {
  if (!st.file) return;
  if (!st.dk) { st.dk = await newPassword(); if (!st.dk) return; }
  downloadFile(await seal(st.file, st.dk));
  st.dirty = false;
  renderKeys();
}

async function onGenerate() {
  await busy($("genBtn"), "Generating…", async () => {
    const dk = await newPassword();
    if (!dk) return;
    const k = await genKeys($("genBar"));
    st.file = newFile(k);
    st.dk = dk;
    st.dirty = true;
    renderKeys();
    await ask("Save your key file", `<p>Your new quantum key set is ready. <b>The key file is the only way to move funds out of your vault.</b></p>
      <ul class="list"><li>It is encrypted with your password. Store it offline anyway (USB drive, backup). Make two copies.</li>
      <li>Never upload it, paste it into chats, or share it.</li>
      <li>Download a fresh copy after you sign actions, so it remembers which one-time keys were used.</li></ul>`, "Download key file", { noCancel: true });
    await saveCurrent();
    toast("Key set generated and downloaded.", "ok");
  });
}

async function onLoadFile(file) {
  await busy(null, "", async () => {
    let f, dk = null, legacy = false;
    try { f = JSON.parse(await file.text()); } catch { throw new Error("That file isn't valid JSON."); }
    const hex32 = (x) => typeof x === "string" && /^0x[0-9a-fA-F]{64}$/.test(x);
    if (!hex32(f.seed) || !hex32(f.root)) throw new Error("Not a Merkleum key file.");
    if (isEncrypted(f)) {
      for (;;) {
        const pw = await askPassword({ title: "Unlock key file", intro: `<p class="hint" style="margin-top:0">Key set <span class="mono">${short(f.root, 10)}</span></p>` });
        if (!pw) return;
        const t = toast(`<span class="spin"></span> Unlocking…`, "", 0);
        try { const r = await unseal(f, pw); f = r.file; dk = r.dk; break; }
        catch (e) { toast(esc(e.message), "bad", 4000); }
        finally { t.remove(); }
      }
    } else if (hex32(f.secret)) {
      const go = await ask("This key file has no password", `<p>Anyone who gets this file can sign with your keys. Set a password now: the app will give you a protected copy to download.</p>
        <p class="hint">After saving the protected copy, delete the old unprotected file.</p>`, "Set a password");
      if (!go) return;
      dk = await newPassword();
      if (!dk) return;
      legacy = true;
    }
    if (!hex32(f.secret)) throw new Error("Not a Merkleum key file (no secret).");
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
    st.dk = dk;
    st.dirty = legacy; // an unprotected file must be saved again, encrypted
    // merge spent leaves recorded in this browser into the file, and vice versa
    const merged = localSpent(f.root);
    LS.set(spentKey(f.root), [...merged]);
    f.spent[f.root] = [...merged];
    renderKeys();
    renderRecent();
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
  show("shareBtn", !!f && canShareFiles());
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
    if (code === "0x") throw new Error("No contract at this address on Robinhood Chain.");
    st.vault = addr;
    try { await loadVault(); }
    catch (e) { st.vault = null; throw new Error("This address is not a Merkleum vault."); }
    rememberVault(addr);
    if (st.file && st.info.root === st.file.root && !st.file.vaults.some((x) => x.toLowerCase() === addr.toLowerCase())) { st.file.vaults.push(addr); st.dirty = true; renderKeys(); }
    history.replaceState(null, "", `#${addr}`);
    $("openAddr").value = "";
    // on a phone the vault sits below the setup panels: bring it into view
    if (innerWidth < 960) $("vaultView").scrollIntoView({ behavior: "smooth", block: "start" });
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
      const from = await deployBlock(addr, block.number);
      const [ex, ca] = await Promise.all([
        getLogsChunked(st.rp, { address: addr, topics: [iface.getEvent("Executed").topicHash] }, from, block.number, SPAN_ADDR),
        getLogsChunked(st.rp, { address: addr, topics: [iface.getEvent("Cancelled").topicHash] }, from, block.number, SPAN_ADDR),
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
    toast("Key rotation executed. Your new key set is now active. Download the updated key file.", "ok", 12000);
  }
  renderVault();
  renderKeys();
  loadExtras(addr, seq).catch((e) => console.warn("extras", e));
}

// ---------------------------------------------------------------- assets, history, price
async function fetchPrice() {
  if (DEV_RPC) return null;
  if (st.priceAt && Date.now() - st.priceAt < 60000) return st.price;
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd");
    const j = await r.json();
    st.price = Number(j?.ethereum?.usd) || null;
    st.priceAt = Date.now();
  } catch {}
  return st.price;
}

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const pad32 = (a) => "0x" + a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const blockTimes = {};

// block the vault was deployed in (cached): log queries start there
async function deployBlock(addr, latest) {
  const k = `${chainKey()}.deploy.${addr.toLowerCase()}`;
  let b = LS.get(k, null);
  if (b === null) { b = await findDeployBlock(st.rp, addr, iface.getEvent("Rotated").topicHash, latest); LS.set(k, b); }
  return b;
}

// Incoming ERC-20 transfers. Without an address filter the RPC allows only 30,000 blocks
// (about an hour) per query, so the scan is incremental: what was scanned is kept in
// localStorage, and each refresh continues from there (up to MAX_SCAN chunks at a time).
const MAX_SCAN = 60;
const scanning = {};
function incomingTransfers(addr, from, latest) {
  const k = `${chainKey()}.in.${addr.toLowerCase()}`;
  return (scanning[k] ??= (async () => {
    const c = LS.get(k, { to: from - 1, logs: [] });
    const start = c.to + 1, end = Math.min(latest, start + MAX_SCAN * SPAN_TOPIC - 1);
    if (start <= end) {
      const got = await getLogsChunked(st.rp, { topics: [TRANSFER_TOPIC, null, pad32(addr)] }, start, end, SPAN_TOPIC);
      c.logs.push(...got.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data, blockNumber: l.blockNumber, index: l.index, transactionHash: l.transactionHash })));
      c.to = end;
      LS.set(k, c);
    }
    return c.logs;
  })().finally(() => { delete scanning[k]; }));
}

async function loadExtras(addr, seq) {
  const latest = await st.rp.getBlockNumber();
  const from = await deployBlock(addr, latest);
  const [own, incoming] = await Promise.all([
    getLogsChunked(st.rp, { address: addr }, from, latest, SPAN_ADDR).catch(() => null),
    incomingTransfers(addr, from, latest).catch(() => null),
    fetchPrice(),
  ]);
  if (seq !== loadSeq || addr !== st.vault) return;

  // tokens ever received -> current balances
  const tokens = [...new Set((incoming || []).map((l) => getAddress(l.address)))];
  const assets = await Promise.all(tokens.map(async (t) => {
    const meta = await tokenMeta(t);
    let bal = 0n;
    try { bal = await new Contract(t, ERC20_ABI, st.rp).balanceOf(addr); } catch {}
    return { token: t, ...meta, bal };
  }));
  st.assets = assets.filter((a) => a.bal > 0n);

  // history: vault events + incoming token transfers, newest first
  const ev = [];
  for (const l of own || []) {
    let p; try { p = iface.parseLog(l); } catch { continue; }
    if (!p) continue;
    ev.push({ l, name: p.name, a: p.args });
  }
  for (const l of incoming || []) ev.push({ l, name: "TokenIn", a: { token: getAddress(l.address), from: getAddress("0x" + l.topics[1].slice(26)), amount: BigInt(l.data) } });
  ev.sort((x, y) => y.l.blockNumber - x.l.blockNumber || y.l.index - x.l.index);
  const shown = ev.filter((e) => e.name !== "RecoveryStarted").slice(0, 30);
  const need = [...new Set(shown.map((e) => e.l.blockNumber))].filter((b) => !blockTimes[b]);
  await Promise.all(need.map((b) => st.rp.getBlock(b).then((blk) => { if (blk) blockTimes[b] = blk.timestamp; }).catch(() => {})));
  for (const e of shown) if (e.name === "TokenIn") await tokenMeta(e.a.token);
  if (seq !== loadSeq || addr !== st.vault) return;
  st.history = shown;
  st.historyTotal = ev.length;
  renderVault();
}

function renderAssets() {
  const i = st.info;
  const rows = [`<tr><td class="kind">${CHAIN.symbol} <span class="dim">native</span></td><td class="mono">${fmt(i.bal, 18, 6)}</td><td class="mono">${st.price ? "$" + (Number(formatUnits(i.bal, 18)) * st.price).toLocaleString("en-US", { maximumFractionDigits: 2 }) : "—"}</td></tr>`];
  for (const a of st.assets) rows.push(`<tr><td class="kind">${esc(a.symbol)} <span class="addr dim" data-copy="${a.token}" style="text-transform:none">${short(a.token)}</span></td><td class="mono">${fmt(a.bal, a.decimals, 6)}</td><td class="dim">—</td></tr>`);
  $("assetBody").innerHTML = rows.join("");
  $("assetNote").textContent = st.price ? `${CHAIN.symbol} $${st.price.toLocaleString("en-US")}` : "";
  // offer held tokens in the Send form
  const sel = $("sAsset"), cur = sel.value;
  sel.innerHTML = `<option value="native">${CHAIN.symbol} (native)</option>` + st.assets.map((a) => `<option value="${a.token}">${esc(a.symbol)} · ${short(a.token)}</option>`).join("") + `<option value="erc20">Other ERC-20 token…</option>`;
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
  show("sTokenWrap", sel.value === "erc20");
}

function ago(ts) {
  if (!ts) return "";
  const d = chainNow() - ts;
  if (d < 90) return "just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  return new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function renderHistory() {
  const rows = (st.history || []).map((e) => {
    const a = e.a;
    let text;
    switch (e.name) {
      case "Received": text = `Deposit <b>${fmt(a.amount)} ${CHAIN.symbol}</b> from <span class="addr" data-copy="${a.from}">${short(a.from)}</span>`; break;
      case "TokenIn": { const t = st.tokens[a.token.toLowerCase()] || { symbol: "TOKEN", decimals: 18 }; text = `Deposit <b>${fmt(a.amount, t.decimals)} ${esc(t.symbol)}</b> from <span class="addr" data-copy="${a.from}">${short(a.from)}</span>`; break; }
      case "Queued": text = `Queued #${a.id}: ${KIND_NAME[Number(a.kind)] || a.kind}${Number(a.leaf) < 256 ? ` · key #${a.leaf}` : " · by guardian"}`; break;
      case "Executed": text = `Executed #${a.id}: ${KIND_NAME[Number(a.kind)] || a.kind}`; break;
      case "Cancelled": text = `Cancelled #${a.id}${st.info && a.by === st.info.guardian ? " by guardian" : ""}`; break;
      case "Rotated": text = `Key set ${Number(a.epoch) === 0 ? "created" : "changed"} · epoch ${a.epoch}`; break;
      case "GuardianChanged": text = a.guardian === ZeroAddress ? "No guardian" : `Guardian set to <span class="addr" data-copy="${a.guardian}">${short(a.guardian)}</span>`; break;
      case "DelayChanged": text = `Time-lock set to ${dur(a.delay)}`; break;
      default: text = esc(e.name);
    }
    return `<tr><td class="mono dim" style="white-space:nowrap">${ago(blockTimes[e.l.blockNumber])}</td><td style="font-size:13px">${text}</td><td>${txLink(e.l.transactionHash, short(e.l.transactionHash, 8))}</td></tr>`;
  });
  $("histBody").innerHTML = rows.join("") || `<tr><td colspan="3" class="dim" style="padding:18px 10px">${st.history ? "No events yet." : "Loading…"}</td></tr>`;
  $("histNote").textContent = st.historyTotal > 30 ? "Last 30 events" : "";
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
  const ex = $("explorerLink");
  if (CHAIN.explorer) { ex.href = `${CHAIN.explorer}/address/${st.vault}`; show(ex, true); } else show(ex, false);
  $("vEpoch").textContent = i.epoch;
  $("vBal").innerHTML = `${fmt(i.bal, 18, 4)} <span class="dim" style="font-size:13px">${CHAIN.symbol}</span>`;
  $("vUsd").textContent = st.price ? `≈ $${(Number(formatUnits(i.bal, 18)) * st.price).toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "";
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

  // a recovery is pending: make sure the owner sees it
  const rec = i.items.find((p) => !p.done && p.kind === KIND.RECOVER);
  const ra = $("recAlert");
  if (rec) {
    const mine = st.file && st.file.root === rec.d?.root;
    ra.innerHTML = mine
      ? `<b>Recovery in progress.</b> Your guardian is moving this vault to your new key set. It can be executed in ${dur(rec.unlockAt - chainNow())}.`
      : `<b>Your guardian started a recovery</b> to another key set (action #${rec.id}). If you did not ask for this, cancel it now with your key file.`;
    show(ra, true);
  } else show(ra, false);
  const isGuard = st.account && i.guardian !== ZeroAddress && st.account === i.guardian;
  show("recGuard", isGuard); show("recOther", !isGuard);

  renderActions();
  renderAssets();
  renderHistory();
  document.querySelectorAll("[data-copy]").forEach((el) => { el.onclick = () => copy(el.dataset.copy); });
}

function detail(p) {
  if (p.kind === KIND.TRANSFER && p.d) {
    const t = p.d.token === NATIVE ? { symbol: CHAIN.symbol, decimals: 18 } : st.tokens[p.d.token.toLowerCase()] || { symbol: "TOKEN", decimals: 18 };
    return `${fmt(p.d.amount, t.decimals)} ${esc(t.symbol)} → <span class="addr" data-copy="${p.d.to}">${short(p.d.to)}</span>`;
  }
  if (p.kind === KIND.RECOVER && p.d) return `Started by guardian · new root <span class="addr" data-copy="${p.d.root}">${short(p.d.root, 8)}</span>`;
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
      if (isGuard && p.kind !== KIND.GUARDIAN) acts += `<button class="btn sm danger" data-act="cancelGuard" data-id="${p.id}">Veto</button>`;
    } else {
      status = `<span class="tag ok">Ready</span>`;
      acts += `<button class="btn sm primary" data-act="execute" data-id="${p.id}">Execute</button> `;
      if (canSign) acts += `<button class="btn sm danger" data-act="cancelSigned" data-id="${p.id}">Cancel</button> `;
      if (isGuard && p.kind !== KIND.GUARDIAN) acts += `<button class="btn sm danger" data-act="cancelGuard" data-id="${p.id}">Veto</button>`;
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
  const t = toast(`<span class="spin"></span> Sent · ${txLink(tx.hash, short(tx.hash, 10))}`, "", 0);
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
    const token = native ? NATIVE : $("sAsset").value === "erc20" ? $("sToken").value.trim() : $("sAsset").value;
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
    await ask("Save the NEW key file", `<p>Download the new key file (protected with your current password) and store it offline <b>before</b> the rotation is signed. Without it, you would lose access to the vault after the rotation.</p>`, "Download new key file", { noCancel: true });
    downloadFile(await seal(nf, st.dk), `merkleum-keys-${k.root.slice(2, 10)}-NEW.json`);
    const saved = await ask("Did the download succeed?", `<p>Check that <span class="mono">merkleum-keys-${k.root.slice(2, 10)}-NEW.json</span> is saved. Only continue if it is.</p>`, "Yes, it is saved");
    if (!saved) return;
    st.file.next = { secret: k.secret, seed: k.seed, root: k.root, levels: k.levels };
    st.dirty = true;
    const data = encode.rotate(k.root, k.seed);
    await signAndSend(KIND.ROTATE, data, `<p>Queue rotation to the new key root <span class="mono">${short(k.root, 10)}</span>, signed with the reserved key #255.</p>`,
      (v, leaf, s) => v.queue(KIND.ROTATE, data, leaf, s.sig, s.path));
  });
}

/// Owner lost the key file: make a new protected key set and a code for the guardian.
async function onRecoveryKit() {
  const go = await ask("Lost your key file?", `<p>If your vault has a guardian, it can move the vault to a new key set. It takes 30 days.</p>
    <ol class="list"><li>Create a new key set now and save it (password-protected).</li>
    <li>Send the recovery code to your guardian. It holds only public data: sharing it is safe.</li>
    <li>Your guardian starts the recovery from this page. After 30 days, execute it and load the new file.</li></ol>
    <p class="hint">Without a guardian, a lost key file can't be recovered.</p>`, "Create new key set");
  if (!go) return;
  await busy($("recoverKitBtn"), "Generating…", async () => {
    const dk = await newPassword();
    if (!dk) return;
    const k = await genKeys($("genBar"));
    st.file = newFile(k);
    st.dk = dk;
    downloadFile(await seal(st.file, dk), `merkleum-keys-${k.root.slice(2, 10)}-RECOVERY.json`);
    st.dirty = false;
    renderKeys();
    const code = `yekos-recover:${k.root}:${k.seed}`;
    await ask("Send this code to your guardian", `<p>Your new key file was downloaded. Give your guardian this recovery code:</p>
      <pre style="white-space:pre-wrap;word-break:break-all;user-select:all" id="recCodeOut">${code}</pre>
      <p class="hint">Also tell them your vault address. Keep the new key file safe: it will control the vault after the recovery.</p>`, "Copy code", { noCancel: true });
    copy(code, "Recovery code copied");
  });
}

async function onStartRecovery() {
  await busy($("recStartBtn"), "Starting…", async () => {
    const m = /^yekos-recover:(0x[0-9a-fA-F]{64}):(0x[0-9a-fA-F]{64})$/.exec($("recCode").value.trim());
    if (!m) throw new Error("That isn't a valid recovery code.");
    const s = await signer();
    if (st.account !== st.info.guardian) throw new Error("Only the guardian wallet can start a recovery.");
    const ok = await ask("Start recovery", `<p>Move vault <span class="mono">${short(st.vault, 8)}</span> to the key set <span class="mono">${short(m[1], 10)}</span>.</p>
      <p class="hint">It can be executed in 30 days. The owner can cancel it with their old key file. Only do this if the owner asked you to and you have confirmed it is really them.</p>`, "Start recovery");
    if (!ok) return;
    const tx = await new Contract(st.vault, VAULT_ABI, s).startRecovery(m[1], m[2]);
    const t = toast(`<span class="spin"></span> Starting recovery…`, "", 0);
    try { await tx.wait(); } finally { t.remove(); }
    $("recCode").value = "";
    toast("Recovery started. It can be executed in 30 days.", "ok", 8000);
    await loadVault();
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
    const token = $("sAsset").value === "erc20" ? $("sToken").value.trim() : $("sAsset").value;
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

/// "Your vaults": recently opened ones plus those recorded in the key file, with balances.
let recentSeq = 0;
async function renderRecent() {
  const seq = ++recentSeq;
  const list = [...new Set([...(st.file?.vaults || []).map((a) => getAddress(a)), ...recentVaults().map((a) => getAddress(a))])];
  const row = (a, meta = "") => `<div class="row"><button class="btn sm" style="flex:1;justify-content:space-between;gap:10px" data-open="${a}"><span>${short(a, 8)}</span><span class="meta">${meta}</span></button><button class="btn sm" title="Remove from this list" data-forget="${a}">×</button></div>`;
  const paint = (metas) => {
    $("recent").innerHTML = list.length ? `<label style="margin:2px 0 0">Your vaults</label>` + list.map((a, i) => row(a, metas[i])).join("") : "";
    $("recent").querySelectorAll("[data-open]").forEach((b) => { b.onclick = () => openVault(b.dataset.open); });
    $("recent").querySelectorAll("[data-forget]").forEach((b) => {
      b.onclick = () => {
        LS.set(`${chainKey()}.vaults`, recentVaults().filter((x) => x.toLowerCase() !== b.dataset.forget.toLowerCase()));
        if (st.file?.vaults) { st.file.vaults = st.file.vaults.filter((x) => x.toLowerCase() !== b.dataset.forget.toLowerCase()); }
        renderRecent();
      };
    });
  };
  paint(list.map(() => ""));
  if (!list.length || !st.rp) return;
  const metas = await Promise.all(list.map(async (a) => {
    try {
      const v = new Contract(a, VAULT_ABI, st.rp);
      const [bal, root] = await Promise.all([st.rp.getBalance(a), v.root()]);
      const mine = st.file && st.file.root === root;
      return `${fmt(bal, 18, 3)} ${CHAIN.symbol}${mine ? " · <span class=\"ok\">keys</span>" : ""}${a === st.vault ? " · open" : ""}`;
    } catch { return "unavailable"; }
  }));
  if (seq === recentSeq) paint(metas);
}

// ---------------------------------------------------------------- wiring
function wire() {
  $("connectBtn").onclick = () => busy(null, "", connect);
  $("disconnectBtn").onclick = () => disconnect();
  $("connectBtn2").onclick = () => busy($("connectBtn2"), "Connecting…", connect);
  $("switchBtn").onclick = () => busy($("switchBtn"), "Switching…", switchChain);
  $("genBtn").onclick = onGenerate;
  $("keyFile").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) onLoadFile(f); };
  $("dlBtn").onclick = () => busy($("dlBtn"), "", saveCurrent);
  $("shareBtn").onclick = () => busy($("shareBtn"), "", shareCurrent);
  $("unloadBtn").onclick = async () => {
    if (st.dirty && !(await ask("Unsaved key file", "<p>The key file changed since you last downloaded it. Unload anyway?</p>", "Unload", { danger: true }))) return;
    st.file = null; st.dk = null; st.dirty = false; renderKeys(); renderRecent(); if (st.vault) renderVault();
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
  $("recoverKitBtn").onclick = onRecoveryKit;
  $("recStartBtn").onclick = onStartRecovery;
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
}

async function main() {
  wire();
  await initRead();
  renderWallet(); renderKeys(); renderVault(); renderRecent();
  tickNetwork();
  setInterval(tickNetwork, 10000);
  setInterval(tickCountdowns, 1000);
  setInterval(() => { if (st.vault && !st.busy && document.visibilityState === "visible") loadVault().catch(() => {}); }, 20000);
  // reconnect silently to the wallet used last time, if it is still authorised
  if (LS.get("yekos.wallet", null) === "walletconnect" && WC_PROJECT_ID) {
    try { const p = await wcProvider(); if (p.session && p.accounts?.length) { useProvider(p); await onAccounts(p.accounts); } } catch {}
  }
  const last = st.account ? null : wallets.get(LS.get("yekos.wallet", null))?.provider || (wallets.size <= 1 ? [...wallets.values()][0]?.provider || window.ethereum : null);
  if (last) {
    try { const a = await last.request({ method: "eth_accounts" }); if (a?.length) { useProvider(last); await onAccounts(a); } } catch {}
  }
  const h = location.hash.slice(1);
  if (isAddress(h)) openVault(h);
}
main();
