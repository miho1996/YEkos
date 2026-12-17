#!/usr/bin/env node
// Quantsium command-line tool.
//
//   node scripts/cli.js keygen <name>
//   node scripts/cli.js deploy-factory
//   node scripts/cli.js create-vault <name> --factory <addr> [--guardian <addr>] [--delay-hours 24]
//   node scripts/cli.js status <vault>
//   node scripts/cli.js transfer <name> <vault> <token|native> <to> <amount-in-wei>
//   node scripts/cli.js execute <vault> <id>
//   node scripts/cli.js cancel <name> <vault> <id>
//   node scripts/cli.js start-recovery <vault> <newRoot> <newSeed>   (run by the guardian)
//
// Env: DEPLOYER_KEY (pays gas, never controls funds), ROBINHOOD_RPC (optional),
//      YEKOS_PASSWORD (optional; otherwise you are asked for the key file password).
// Key files live in keys/<name>.secret.json (git-ignored), encrypted with your password.
// They are the same format as the web app's key files. Back them up offline.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, signAction } = require("../lib/vault");
const keyfile = require("../lib/keyfile");
const readline = require("readline");

const RPC = process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com";
const KEYS_DIR = path.join(__dirname, "..", "keys");

function artifact(name) {
  const p = path.join(__dirname, "..", "artifacts", "contracts", `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(p)) throw new Error("Run `npx hardhat compile` first");
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function signer() {
  if (!process.env.DEPLOYER_KEY) throw new Error("Set DEPLOYER_KEY (a gas-paying key)");
  return new ethers.Wallet(process.env.DEPLOYER_KEY, new ethers.JsonRpcProvider(RPC));
}

function keyFile(name) {
  return path.join(KEYS_DIR, `${name}.secret.json`);
}

/// Reads a password without echoing it (or from YEKOS_PASSWORD).
function askPassword(prompt) {
  if (process.env.YEKOS_PASSWORD) return Promise.resolve(process.env.YEKOS_PASSWORD);
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (str) => { if (str.includes(prompt)) process.stdout.write(str); };
    rl.question(prompt, (a) => { rl.close(); process.stdout.write("\n"); res(a); });
  });
}

let sessionKey = null; // derived key, kept in memory to re-encrypt after marking keys as spent

async function loadKeys(name) {
  let f = JSON.parse(fs.readFileSync(keyFile(name), "utf8"));
  if (keyfile.isEncrypted(f)) {
    const r = keyfile.unseal(f, await askPassword("Key file password: "));
    f = r.file;
    sessionKey = r.dk;
  } else {
    console.warn("Warning: this key file is not password-protected. It will be encrypted when saved.");
    const pw = await askPassword("Choose a password for this key file: ");
    if (pw.length < 10) throw new Error("Use at least 10 characters");
    sessionKey = keyfile.deriveKey(pw);
  }
  f.spent ||= {};
  const k = wots.keygen(f.secret, f.seed);
  if (k.root !== f.root) throw new Error("Key file is corrupted: root mismatch");
  return { file: f, keys: k };
}

function saveKeys(name, f) {
  if (!sessionKey) throw new Error("No password set");
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  fs.writeFileSync(keyFile(name), JSON.stringify(keyfile.seal(f, sessionKey), null, 1), { mode: 0o600 });
}

function arg(flag, def) {
  const i = process.argv.indexOf(flag);
  return i > 0 ? process.argv[i + 1] : def;
}

/// Picks a leaf that is unused both locally and on-chain, and records it as spent
/// BEFORE anything is broadcast. A leaf that has been signed is never used again.
async function takeLeaf(name, f, vault, forRotation) {
  const used = await vault.usedLeaves();
  const spent = new Set(f.spent[f.root] || []);
  const candidates = forRotation ? [255] : [...Array(255).keys()];
  const leaf = candidates.find((l) => !spent.has(l) && ((used >> BigInt(l)) & 1n) === 0n);
  if (leaf === undefined) throw new Error("No free one-time keys left: rotate the key set");
  f.spent[f.root] = [...spent, leaf];
  saveKeys(name, f);
  if (!forRotation && f.spent[f.root].length > 240) console.warn("Warning: fewer than 15 keys left, plan a rotation");
  return leaf;
}

async function signAndSend(name, vaultAddr, kind, data, send) {
  const { file, keys } = await loadKeys(name);
  const s = signer();
  const vault = new ethers.Contract(vaultAddr, artifact("YEkosVault").abi, s);
  const leaf = await takeLeaf(name, file, vault, kind === KIND.ROTATE);
  const ctx = {
    chainId: (await s.provider.getNetwork()).chainId,
    vault: vaultAddr,
    epoch: Number(await vault.epoch()),
    id: Number(await vault.nonce()),
    kind,
    data,
  };
  const sig = signAction(keys, leaf, ctx);
  const tx = await send(vault, leaf, sig);
  console.log(`tx ${tx.hash} (leaf ${leaf}, action id ${ctx.id})`);
  await tx.wait();
}

async function main() {
  const [cmd, ...a] = process.argv.slice(2);
  switch (cmd) {
    case "keygen": {
      const name = a[0];
      if (!name) throw new Error("keygen <name>");
      if (fs.existsSync(keyFile(name))) throw new Error("Key file exists; refusing to overwrite");
      const pw = await askPassword("Choose a key file password (10+ characters): ");
      if (pw.length < 10) throw new Error("Use at least 10 characters");
      if (!process.env.YEKOS_PASSWORD && (await askPassword("Repeat the password: ")) !== pw) throw new Error("Passwords don't match");
      sessionKey = keyfile.deriveKey(pw);
      const secret = wots.randomSecret();
      const seed = wots.randomSecret();
      const k = wots.keygen(secret, seed);
      saveKeys(name, { created: new Date().toISOString(), secret, seed, root: k.root, spent: {}, vaults: [] });
      console.log(`root ${k.root}\nseed ${seed}\nsaved ${keyFile(name)} — back it up offline`);
      break;
    }
    case "deploy-factory": {
      const art = artifact("YEkosFactory");
      const c = await new ethers.ContractFactory(art.abi, art.bytecode, signer()).deploy();
      await c.waitForDeployment();
      console.log(`factory ${await c.getAddress()}`);
      break;
    }
    case "create-vault": {
      const { file } = await loadKeys(a[0]);
      const factory = new ethers.Contract(arg("--factory"), artifact("YEkosFactory").abi, signer());
      const guardian = arg("--guardian", ethers.ZeroAddress);
      const delay = BigInt(Math.round(Number(arg("--delay-hours", "24")) * 3600));
      const salt = ethers.id(arg("--salt", "default"));
      const addr = await factory.predict(file.root, file.seed, guardian, delay, salt);
      const tx = await factory.create(file.root, file.seed, guardian, delay, salt);
      await tx.wait();
      console.log(`vault ${addr}`);
      break;
    }
    case "status": {
      const p = new ethers.JsonRpcProvider(RPC);
      const v = new ethers.Contract(a[0], artifact("YEkosVault").abi, p);
      const used = await v.usedLeaves();
      let n = 0;
      for (let i = 0; i < 256; i++) if ((used >> BigInt(i)) & 1n) n++;
      console.log({
        balance: ethers.formatEther(await p.getBalance(a[0])),
        root: await v.root(),
        epoch: Number(await v.epoch()),
        keysUsed: n,
        guardian: await v.guardian(),
        delayHours: Number(await v.delay()) / 3600,
        nextActionId: Number(await v.nonce()),
      });
      break;
    }
    case "transfer": {
      const [name, vault, token, to, amount] = a;
      const data = encode.transfer(token === "native" ? NATIVE : token, to, BigInt(amount));
      await signAndSend(name, vault, KIND.TRANSFER, data, (v, leaf, s) => v.queue(KIND.TRANSFER, data, leaf, s.sig, s.path));
      break;
    }
    case "cancel": {
      const [name, vault, id] = a;
      const data = encode.cancel(BigInt(id));
      await signAndSend(name, vault, KIND.CANCEL, data, (v, leaf, s) => v.cancelSigned(BigInt(id), leaf, s.sig, s.path));
      break;
    }
    case "start-recovery": {
      const [vault, newRoot, newSeed] = a;
      const v = new ethers.Contract(vault, artifact("YEkosVault").abi, signer());
      const tx = await v.startRecovery(newRoot, newSeed);
      console.log(`tx ${tx.hash} — recovery can be executed in 30 days unless the owner cancels it`);
      await tx.wait();
      break;
    }
    case "execute": {
      const v = new ethers.Contract(a[0], artifact("YEkosVault").abi, signer());
      const tx = await v.execute(BigInt(a[1]));
      console.log(`tx ${tx.hash}`);
      await tx.wait();
      break;
    }
    default:
      console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 15).join("\n"));
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
