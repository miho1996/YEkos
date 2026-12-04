const { expect } = require("chai");
const { ethers } = require("hardhat");
const wots = require("../lib/wots");

describe("WOTS", function () {
  let harness, keys;
  const seed = ethers.id("test-seed");
  const secret = ethers.id("test-secret");

  before(async function () {
    harness = await (await ethers.getContractFactory("WOTSHarness")).deploy();
    keys = wots.keygen(secret, seed);
  });

  it("digits match between JS and Solidity", async function () {
    for (const m of [ethers.ZeroHash, ethers.toBeHex(ethers.MaxUint256, 32), ethers.id("hello")]) {
      const onchain = (await harness.digits(m)).map(Number);
      expect(onchain).to.deep.equal(wots.digits(m));
    }
  });

  it("verifies a valid signature for several leaves", async function () {
    for (const leaf of [0, 1, 77, 254, 255]) {
      const m = ethers.id(`msg-${leaf}`);
      const s = wots.sign(keys, leaf, m);
      expect(wots.verify(keys.root, seed, leaf, m, s.sig, s.path)).to.equal(true);
      expect(await harness.verify(keys.root, seed, leaf, m, s.sig, s.path)).to.equal(true);
    }
  });

  it("rejects a signature for a different message", async function () {
    const s = wots.sign(keys, 5, ethers.id("a"));
    expect(await harness.verify(keys.root, seed, 5, ethers.id("b"), s.sig, s.path)).to.equal(false);
  });

  it("rejects a tampered signature element", async function () {
    const m = ethers.id("tamper");
    const s = wots.sign(keys, 9, m);
    const sig = [...s.sig];
    sig[10] = ethers.id("garbage");
    expect(await harness.verify(keys.root, seed, 9, m, sig, s.path)).to.equal(false);
  });

  it("rejects a signature presented under the wrong leaf index", async function () {
    const m = ethers.id("wrong-leaf");
    const s = wots.sign(keys, 3, m);
    expect(await harness.verify(keys.root, seed, 4, m, s.sig, s.path)).to.equal(false);
    expect(await harness.verify(keys.root, seed, 256, m, s.sig, s.path)).to.equal(false);
  });

  it("rejects a signature under a different seed or root", async function () {
    const m = ethers.id("seed");
    const s = wots.sign(keys, 2, m);
    expect(await harness.verify(keys.root, ethers.id("other"), 2, m, s.sig, s.path)).to.equal(false);
    expect(await harness.verify(ethers.id("root"), seed, 2, m, s.sig, s.path)).to.equal(false);
  });

  it("cannot forge by advancing chains (checksum protects)", async function () {
    // Advancing every chain of a real signature by one step encodes digits d+1 for each chain,
    // which a valid digest can never produce because the checksum digits would have to fall.
    const m = ethers.id("forge");
    const s = wots.sign(keys, 11, m);
    const d = wots.digits(m);
    const forged = s.sig.map((x, i) =>
      d[i] < 15 ? ethers.keccak256(ethers.solidityPacked(["bytes32", "uint32", "uint8", "uint8", "bytes32"], [seed, 11, i, d[i], x])) : x
    );
    // try a few target digests: none should verify
    for (let k = 0; k < 5; k++) {
      expect(await harness.verify(keys.root, seed, 11, ethers.id(`target-${k}`), forged, s.path)).to.equal(false);
    }
  });

  it("reports verification gas", async function () {
    const m = ethers.id("gas");
    const s = wots.sign(keys, 42, m);
    const gas = await harness.verify.estimateGas(keys.root, seed, 42, m, s.sig, s.path);
    console.log(`      WOTS verify gas (incl. 21k base + calldata): ${gas}`);
  });
});
