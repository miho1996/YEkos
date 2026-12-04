// Randomised checks of the signature scheme and the vault's key accounting.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, signAction } = require("../lib/vault");

const RUNS = Number(process.env.FUZZ_RUNS || 40);
const rand = (n) => Math.floor(Math.random() * n);

describe("Fuzz", function () {
  this.timeout(600000);
  let keys, harness, root, seed;

  before(async function () {
    keys = wots.keygen(wots.randomSecret(), wots.randomSecret());
    root = keys.root; seed = keys.seed;
    harness = await (await ethers.getContractFactory("WOTSHarness")).deploy();
  });

  it(`random messages and leaves verify on-chain and off-chain (${RUNS} runs)`, async function () {
    for (let r = 0; r < RUNS; r++) {
      const m = ethers.hexlify(ethers.randomBytes(32)), leaf = rand(256);
      const s = wots.sign(keys, leaf, m);
      expect(wots.verify(root, seed, leaf, m, s.sig, s.path)).to.equal(true);
      expect(await harness.verify(root, seed, leaf, m, s.sig, s.path)).to.equal(true);
    }
  });

  it(`random single-bit or single-element mutations are always rejected (${RUNS} runs)`, async function () {
    for (let r = 0; r < RUNS; r++) {
      const m = ethers.hexlify(ethers.randomBytes(32)), leaf = rand(256);
      const s = wots.sign(keys, leaf, m);
      const sig = [...s.sig], path = [...s.path];
      let m2 = m, leaf2 = leaf;
      switch (rand(4)) {
        case 0: { const i = rand(67), b = ethers.getBytes(sig[i]); b[rand(32)] ^= 1 << rand(8); sig[i] = ethers.hexlify(b); break; }
        case 1: { const i = rand(8), b = ethers.getBytes(path[i]); b[rand(32)] ^= 1 << rand(8); path[i] = ethers.hexlify(b); break; }
        case 2: { const b = ethers.getBytes(m); b[rand(32)] ^= 1 << rand(8); m2 = ethers.hexlify(b); break; }
        default: leaf2 = (leaf + 1 + rand(255)) % 256;
      }
      expect(await harness.verify(root, seed, leaf2, m2, sig, path)).to.equal(false);
    }
  });

  it("a key is never accepted twice, in any order of use", async function () {
    const [owner, , alice] = await ethers.getSigners();
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const vault = await (await ethers.getContractFactory("YEkosVault")).deploy(keys.root, keys.seed, ethers.ZeroAddress, 3600);
    const used = new Set();
    for (let r = 0; r < 30; r++) {
      const leaf = rand(12); // small range forces collisions
      const data = encode.transfer(NATIVE, alice.address, BigInt(r + 1));
      const c = { chainId, vault: await vault.getAddress(), epoch: 0, id: Number(await vault.nonce()), kind: KIND.TRANSFER, data };
      const s = signAction(keys, leaf, c);
      const tx = vault.queue(KIND.TRANSFER, data, leaf, s.sig, s.path);
      if (used.has(leaf)) await expect(tx).to.be.revertedWithCustomError(vault, "LeafUsed");
      else { await tx; used.add(leaf); }
      expect(await vault.isLeafUsed(leaf)).to.equal(true);
    }
    let bits = 0n; for (const l of used) bits |= 1n << BigInt(l);
    expect(await vault.usedLeaves()).to.equal(bits);
  });
});
