const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, signAction } = require("../lib/vault");
const { loadConfig, createWatchtower } = require("../watchtower/watchtower");

describe("Watchtower", function () {
  let keys, owner, guardian, alice, mallory, chainId;
  before(async function () {
    [owner, guardian, alice, mallory] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;
    keys = wots.keygen(ethers.id("wt-secret"), ethers.id("wt-seed"));
  });
  async function queue(vault, leaf, kind, data) {
    const c = { chainId, vault: await vault.getAddress(), epoch: Number(await vault.epoch()), id: Number(await vault.nonce()), kind, data };
    const s = signAction(keys, leaf, c);
    await (await vault.queue(kind, data, leaf, s.sig, s.path)).wait();
  }

  it("vetoes actions that break the rules and leaves the rest", async function () {
    const vault = await (await ethers.getContractFactory("YEkosVault")).deploy(keys.root, keys.seed, guardian.address, 24 * 3600);
    const addr = await vault.getAddress();
    await owner.sendTransaction({ to: addr, value: ethers.parseEther("10") });
    const cfg = loadConfig({ VAULTS: addr, ALLOWED_RECIPIENTS: alice.address, MAX_NATIVE: "2" });
    const logs = [];
    const wt = createWatchtower(cfg, ethers.provider, guardian, (m) => logs.push(m));

    await queue(vault, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, ethers.parseEther("1")));   // ok
    await queue(vault, 1, KIND.TRANSFER, encode.transfer(NATIVE, mallory.address, ethers.parseEther("1"))); // bad recipient
    await queue(vault, 2, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, ethers.parseEther("3")));   // too much
    await queue(vault, 3, KIND.DELAY, encode.delay(3600));                                                  // shorter lock
    await queue(vault, 4, KIND.GUARDIAN, encode.guardian(mallory.address));                                 // can't be vetoed
    await wt.runOnce();

    const done = async (id) => (await vault.pending(id)).done;
    expect(await done(0)).to.equal(false);
    expect(await done(1)).to.equal(true);
    expect(await done(2)).to.equal(true);
    expect(await done(3)).to.equal(true);
    expect(await done(4)).to.equal(false);
    expect(wt.state.vetoed.map((v) => v.id)).to.deep.equal([1, 2, 3]);

    // idempotent: a second pass changes nothing
    await wt.runOnce();
    expect(wt.state.vetoed.length).to.equal(3);

    // the allowed transfer still goes through
    await time.increase(24 * 3600);
    await expect(vault.execute(0)).to.changeEtherBalance(alice, ethers.parseEther("1"));
  });

  it("dry run only logs", async function () {
    const vault = await (await ethers.getContractFactory("YEkosVault")).deploy(keys.root, keys.seed, guardian.address, 3600);
    const addr = await vault.getAddress();
    const wt = createWatchtower(loadConfig({ VAULTS: addr, ALLOWED_RECIPIENTS: alice.address, DRY_RUN: "1" }), ethers.provider, null, () => {});
    await queue(vault, 0, KIND.TRANSFER, encode.transfer(NATIVE, mallory.address, 1n));
    await wt.runOnce();
    expect((await vault.pending(0)).done).to.equal(false);
    expect(wt.state.vetoed.length).to.equal(1);
  });
});
