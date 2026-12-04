#!/usr/bin/env node
// YEkos command-line tool.
//
//   node scripts/cli.js keygen <name>
//   node scripts/cli.js deploy-factory
//   node scripts/cli.js create-vault <name> --factory <addr> [--guardian <addr>] [--delay-hours 24]
//   node scripts/cli.js status <vault>
//   node scripts/cli.js transfer <name> <vault> <token|native> <to> <amount-in-wei>
//   node scripts/cli.js execute <vault> <id>
//   node scripts/cli.js cancel <name> <vault> <id>
//
// Env: DEPLOYER_KEY (pays gas, never controls funds), ELYSIUM_RPC (optional).
// Secrets live in keys/<name>.secret.json, which is git-ignored. Back it up offline.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, signAction } = require("../lib/vault");

const RPC = process.env.ELYSIUM_RPC || "https://rpc.elysium.kinetiq.xyz";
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

function loadKeys(name) {
  const f = JSON.parse(fs.readFileSync(keyFile(name), "utf8"));
  const k = wots.keygen(f.secret, f.seed);
  if (k.root !== f.root) throw new Error("Key file is corrupted: root mismatch");
  return { file: f, keys: k };
}

function saveKeys(name, f) {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  fs.writeFileSync(keyFile(name), JSON.stringify(f, null, 2), { mode: 0o600 });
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
  const { file, keys } = loadKeys(name);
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
      const secret = wots.randomSecret();
      const seed = wots.randomSecret();
      const k = wots.keygen(secret, seed);
      saveKeys(name, { secret, seed, root: k.root, spent: {} });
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
      const { file } = loadKeys(a[0]);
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
    case "execute": {
      const v = new ethers.Contract(a[0], artifact("YEkosVault").abi, signer());
      const tx = await v.execute(BigInt(a[1]));
      console.log(`tx ${tx.hash}`);
      await tx.wait();
      break;
    }
    default:
      console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 14).join("\n"));
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
