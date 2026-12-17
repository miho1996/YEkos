// Quantsium watchtower: a guardian bot that vetoes queued vault actions which break your rules.
//
// It holds the GUARDIAN wallet key, so it can only cancel pending actions (and start a
// recovery if you run that by hand). It can never move funds.
//
// Configuration (environment variables):
//   GUARDIAN_KEY            private key of the vault's guardian wallet (required unless DRY_RUN=1)
//   VAULTS                  comma-separated vault addresses to watch (required)
//   RPC_URL                 default https://rpc.mainnet.chain.robinhood.com
//   ALLOWED_RECIPIENTS      comma-separated addresses; transfers to anyone else are vetoed
//   MAX_NATIVE              largest ETH amount per transfer, e.g. "0.5"; larger ones are vetoed
//   ALLOWED_TOKENS          comma-separated ERC-20 addresses; transfers of other tokens are vetoed
//   VETO_DELAY_DECREASE     "1" (default) vetoes any change that shortens the time-lock
//   VETO_ROTATIONS          "1" vetoes key rotations (default "0")
//   POLL_SECONDS            default 15
//   DRY_RUN                 "1" only logs what it would veto
//   PORT                    if set, serves a small JSON status page (for hosting health checks)
const http = require("http");
const { ethers } = require("ethers");

const KIND = { TRANSFER: 1, ROTATE: 2, GUARDIAN: 3, DELAY: 4, RECOVER: 6 };
const NAMES = { 1: "transfer", 2: "rotate", 3: "guardian", 4: "delay", 6: "recovery" };
const ABI = [
  "function nonce() view returns (uint256)",
  "function delay() view returns (uint64)",
  "function guardian() view returns (address)",
  "function pending(uint256) view returns ((uint8 kind, bool done, uint64 unlockAt, bytes data))",
  "function cancel(uint256 id)",
];
const coder = ethers.AbiCoder.defaultAbiCoder();
const list = (v) => (v || "").split(",").map((x) => x.trim()).filter(Boolean).map((a) => ethers.getAddress(a));

function loadConfig(env = process.env) {
  const cfg = {
    rpc: env.RPC_URL || "https://rpc.mainnet.chain.robinhood.com",
    vaults: list(env.VAULTS),
    allowedRecipients: list(env.ALLOWED_RECIPIENTS),
    allowedTokens: list(env.ALLOWED_TOKENS),
    maxNative: env.MAX_NATIVE ? ethers.parseEther(env.MAX_NATIVE) : null,
    vetoDelayDecrease: env.VETO_DELAY_DECREASE !== "0",
    vetoRotations: env.VETO_ROTATIONS === "1",
    pollSeconds: Number(env.POLL_SECONDS || 15),
    dryRun: env.DRY_RUN === "1",
    port: env.PORT ? Number(env.PORT) : null,
  };
  if (!cfg.vaults.length) throw new Error("Set VAULTS to at least one vault address");
  return cfg;
}

/// Decides whether a pending action breaks the rules. Returns a reason string, or null to allow.
function evaluate(cfg, action, ctx) {
  const { kind, data } = action;
  if (kind === KIND.TRANSFER) {
    const [token, to, amount] = coder.decode(["address", "address", "uint256"], data);
    if (cfg.allowedRecipients.length && !cfg.allowedRecipients.includes(ethers.getAddress(to))) return `recipient ${to} is not on the allow-list`;
    if (token === ethers.ZeroAddress) {
      if (cfg.maxNative !== null && amount > cfg.maxNative) return `amount ${ethers.formatEther(amount)} ETH is above MAX_NATIVE`;
    } else if (cfg.allowedTokens.length && !cfg.allowedTokens.includes(ethers.getAddress(token))) {
      return `token ${token} is not on the allow-list`;
    }
    return null;
  }
  if (kind === KIND.DELAY) {
    const [d] = coder.decode(["uint64"], data);
    if (cfg.vetoDelayDecrease && d < ctx.currentDelay) return `time-lock would drop from ${ctx.currentDelay}s to ${d}s`;
    return null;
  }
  if (kind === KIND.ROTATE) return cfg.vetoRotations ? "key rotations are vetoed (VETO_ROTATIONS=1)" : null;
  return null; // guardian changes can't be vetoed; recoveries are started by the guardian itself
}

function createWatchtower(cfg, provider, wallet, log = console.log) {
  const state = { started: new Date().toISOString(), checks: 0, lastCheck: null, vetoed: [], allowed: 0, errors: 0, seen: {} };
  const allowedSeen = new Set();
  const reader = (addr) => new ethers.Contract(addr, ABI, provider);

  async function checkVault(addr) {
    const v = reader(addr);
    const [nonce, currentDelay, guardian, block] = await Promise.all([v.nonce(), v.delay(), v.guardian(), provider.getBlock("latest")]);
    if (wallet && guardian !== wallet.address) log(`[${addr}] warning: this bot (${wallet.address}) is not the guardian (${guardian})`);
    const now = BigInt(block.timestamp);
    const from = state.seen[addr] ?? 0;
    let lowestOpen = Number(nonce);
    for (let id = from; id < Number(nonce); id++) {
      const p = await v.pending(id);
      if (p.unlockAt === 0n) continue;              // id used by a signed cancel
      if (p.done) continue;
      if (now >= p.unlockAt) continue;              // too late to veto, already executable
      lowestOpen = Math.min(lowestOpen, id);
      const key = `${addr}:${id}`;
      if (state.vetoed.some((x) => x.key === key)) continue;
      const reason = evaluate(cfg, { kind: Number(p.kind), data: p.data }, { currentDelay });
      if (!reason) { if (!allowedSeen.has(key)) { allowedSeen.add(key); state.allowed++; log(`[${addr}] #${id} ${NAMES[Number(p.kind)] || p.kind}: allowed`); } continue; }
      log(`[${addr}] #${id} ${NAMES[Number(p.kind)] || p.kind}: VETO — ${reason}${cfg.dryRun ? " (dry run)" : ""}`);
      let tx = null;
      if (!cfg.dryRun) {
        const t = await new ethers.Contract(addr, ABI, wallet).cancel(id);
        await t.wait();
        tx = t.hash;
        log(`[${addr}] #${id} cancelled in ${tx}`);
      }
      state.vetoed.push({ key, vault: addr, id, reason, tx, at: new Date().toISOString() });
    }
    // remember where to start next time: the lowest action that can still matter
    state.seen[addr] = lowestOpen;
  }

  async function runOnce() {
    for (const addr of cfg.vaults) {
      try { await checkVault(addr); } catch (e) { state.errors++; log(`[${addr}] error: ${e.shortMessage || e.message}`); }
    }
    state.checks++;
    state.lastCheck = new Date().toISOString();
  }

  return { runOnce, state };
}

async function main() {
  const cfg = loadConfig();
  const provider = new ethers.JsonRpcProvider(cfg.rpc);
  let wallet = null;
  if (process.env.GUARDIAN_KEY) wallet = new ethers.Wallet(process.env.GUARDIAN_KEY, provider);
  else if (!cfg.dryRun) throw new Error("Set GUARDIAN_KEY, or DRY_RUN=1 to only log");
  const wt = createWatchtower(cfg, provider, wallet);
  console.log(`watchtower: ${cfg.vaults.length} vault(s), guardian ${wallet ? wallet.address : "none (dry run)"}, every ${cfg.pollSeconds}s`);
  console.log(`rules: recipients=${cfg.allowedRecipients.length || "any"} maxNative=${cfg.maxNative === null ? "none" : ethers.formatEther(cfg.maxNative)} tokens=${cfg.allowedTokens.length || "any"} vetoDelayDecrease=${cfg.vetoDelayDecrease} vetoRotations=${cfg.vetoRotations}`);
  if (cfg.port) {
    http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, guardian: wallet?.address || null, vaults: cfg.vaults, ...wt.state, seen: undefined }, null, 1));
    }).listen(cfg.port);
  }
  for (;;) {
    await wt.runOnce();
    await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { loadConfig, evaluate, createWatchtower, KIND };
