const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, signAction } = require("../lib/vault");

const HOUR = 3600, DAY = 24 * HOUR;

describe("YEkosVault recovery and guardian limits", function () {
  let keys, lost, owner, guardian, alice, mallory, chainId;

  before(async function () {
    [owner, guardian, alice, mallory] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;
    keys = wots.keygen(ethers.id("r-secret-1"), ethers.id("r-seed-1"));
    lost = wots.keygen(ethers.id("r-secret-2"), ethers.id("r-seed-2")); // the owner's new set after losing `keys`
  });

  async function newVault(g = guardian.address) {
    const v = await (await ethers.getContractFactory("YEkosVault")).deploy(keys.root, keys.seed, g, DAY);
    await owner.sendTransaction({ to: await v.getAddress(), value: ethers.parseEther("1") });
    return v;
  }
  async function signed(vault, k, leaf, kind, data) {
    const c = { chainId, vault: await vault.getAddress(), epoch: Number(await vault.epoch()), id: Number(await vault.nonce()), kind, data };
    return signAction(k, leaf, c);
  }
  async function queue(vault, k, leaf, kind, data) {
    const s = await signed(vault, k, leaf, kind, data);
    return vault.queue(kind, data, leaf, s.sig, s.path);
  }

  it("guardian recovers the vault to the owner's new keys after 30 days", async function () {
    const vault = await newVault();
    await expect(vault.connect(guardian).startRecovery(lost.root, lost.seed)).to.emit(vault, "RecoveryStarted");
    const p = await vault.pending(0);
    expect(p.kind).to.equal(6n);
    await time.increase(29 * DAY);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "TooEarly");
    await time.increase(1 * DAY);
    await vault.execute(0);
    expect(await vault.root()).to.equal(lost.root);
    expect(await vault.epoch()).to.equal(1n);
    // new keys work, old keys don't
    await expect(queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n))).to.be.revertedWithCustomError(vault, "BadSignature");
    await queue(vault, lost, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n));
  });

  it("only the guardian can start a recovery", async function () {
    const vault = await newVault();
    await expect(vault.connect(mallory).startRecovery(lost.root, lost.seed)).to.be.revertedWithCustomError(vault, "NotGuardian");
    const noGuard = await newVault(ethers.ZeroAddress);
    await expect(noGuard.connect(mallory).startRecovery(lost.root, lost.seed)).to.be.revertedWithCustomError(noGuard, "NotGuardian");
    await expect(vault.connect(guardian).startRecovery(ethers.ZeroHash, lost.seed)).to.be.revertedWithCustomError(vault, "BadData");
  });

  it("the owner can cancel a recovery they did not ask for", async function () {
    const vault = await newVault();
    await vault.connect(guardian).startRecovery(lost.root, lost.seed);
    const data = encode.cancel(0);
    const s = await signed(vault, keys, 0, KIND.CANCEL, data);
    await vault.cancelSigned(0, 0, s.sig, s.path);
    await time.increase(30 * DAY);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "AlreadyDone");
    expect(await vault.root()).to.equal(keys.root);
  });

  it("the guardian cannot veto its own replacement, but can veto other actions", async function () {
    const vault = await newVault();
    await queue(vault, keys, 0, KIND.GUARDIAN, encode.guardian(alice.address));
    await expect(vault.connect(guardian).cancel(0)).to.be.revertedWithCustomError(vault, "GuardianCannotVeto");
    await queue(vault, keys, 1, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n));
    await vault.connect(guardian).cancel(1);
    await time.increase(DAY);
    await vault.execute(0);
    expect(await vault.guardian()).to.equal(alice.address);
    // the old guardian has no power any more
    await expect(vault.connect(guardian).startRecovery(lost.root, lost.seed)).to.be.revertedWithCustomError(vault, "NotGuardian");
  });

  it("the guardian can withdraw its own recovery", async function () {
    const vault = await newVault();
    await vault.connect(guardian).startRecovery(lost.root, lost.seed);
    await vault.connect(guardian).cancel(0);
    await time.increase(30 * DAY);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "AlreadyDone");
  });

  it("a recovery shifts the action id so stale owner signatures fail", async function () {
    const vault = await newVault();
    const data = encode.transfer(NATIVE, alice.address, 1n);
    const s = await signed(vault, keys, 3, KIND.TRANSFER, data); // signed for id 0
    await vault.connect(guardian).startRecovery(lost.root, lost.seed); // takes id 0
    await expect(vault.queue(KIND.TRANSFER, data, 3, s.sig, s.path)).to.be.revertedWithCustomError(vault, "BadSignature");
  });
});
