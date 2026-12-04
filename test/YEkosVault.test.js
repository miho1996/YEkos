const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const wots = require("../lib/wots");
const { KIND, NATIVE, encode, messageHash, signAction } = require("../lib/vault");

const HOUR = 3600;

describe("YEkosVault", function () {
  let keys, keys2, factory, owner, guardian, alice, chainId;

  before(async function () {
    [owner, guardian, alice] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;
    keys = wots.keygen(ethers.id("secret-1"), ethers.id("seed-1"));
    keys2 = wots.keygen(ethers.id("secret-2"), ethers.id("seed-2"));
    factory = await (await ethers.getContractFactory("YEkosFactory")).deploy();
  });

  async function newVault(k = keys, salt = ethers.id(Math.random().toString())) {
    const predicted = await factory.predict(k.root, k.seed, guardian.address, 24 * HOUR, salt);
    await factory.create(k.root, k.seed, guardian.address, 24 * HOUR, salt);
    const vault = await ethers.getContractAt("YEkosVault", predicted);
    expect(await vault.root()).to.equal(k.root);
    return vault;
  }

  async function ctx(vault, kind, data, id) {
    return {
      chainId,
      vault: await vault.getAddress(),
      epoch: Number(await vault.epoch()),
      id: id ?? Number(await vault.nonce()),
      kind,
      data,
    };
  }

  async function queue(vault, k, leaf, kind, data) {
    const c = await ctx(vault, kind, data);
    const s = signAction(k, leaf, c);
    return vault.queue(kind, data, leaf, s.sig, s.path);
  }

  it("JS messageHash matches the contract", async function () {
    const vault = await newVault();
    const data = encode.transfer(NATIVE, alice.address, 1n);
    const c = await ctx(vault, KIND.TRANSFER, data);
    expect(messageHash(c)).to.equal(await vault.messageHash(KIND.TRANSFER, data, c.id));
  });

  it("holds native coin and pays out only after the delay", async function () {
    const vault = await newVault();
    await owner.sendTransaction({ to: await vault.getAddress(), value: ethers.parseEther("5") });

    const data = encode.transfer(NATIVE, alice.address, ethers.parseEther("2"));
    const tx = await queue(vault, keys, 0, KIND.TRANSFER, data);
    const rc = await tx.wait();
    console.log(`      queue(transfer) gas: ${rc.gasUsed}`);

    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "TooEarly");
    await time.increase(24 * HOUR);
    await expect(vault.execute(0)).to.changeEtherBalances([vault, alice], [ethers.parseEther("-2"), ethers.parseEther("2")]);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "AlreadyDone");
  });

  it("pays out ERC20 tokens", async function () {
    const vault = await newVault();
    const token = await (await ethers.getContractFactory("MockERC20")).deploy();
    await token.mint(await vault.getAddress(), 1000n);
    await queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(await token.getAddress(), alice.address, 400n));
    await time.increase(24 * HOUR);
    await vault.execute(0);
    expect(await token.balanceOf(alice.address)).to.equal(400n);
  });

  it("rejects reuse of a one-time key", async function () {
    const vault = await newVault();
    await queue(vault, keys, 7, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n));
    expect(await vault.isLeafUsed(7)).to.equal(true);
    await expect(queue(vault, keys, 7, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 2n)))
      .to.be.revertedWithCustomError(vault, "LeafUsed");
  });

  it("rejects a signature over different parameters (amount changed)", async function () {
    const vault = await newVault();
    const signed = encode.transfer(NATIVE, alice.address, 1n);
    const s = signAction(keys, 1, await ctx(vault, KIND.TRANSFER, signed));
    const changed = encode.transfer(NATIVE, alice.address, 1000n);
    await expect(vault.queue(KIND.TRANSFER, changed, 1, s.sig, s.path))
      .to.be.revertedWithCustomError(vault, "BadSignature");
  });

  it("rejects replay on another vault with the same keys", async function () {
    const a = await newVault();
    const b = await newVault();
    const data = encode.transfer(NATIVE, alice.address, 1n);
    const s = signAction(keys, 3, await ctx(a, KIND.TRANSFER, data));
    await a.queue(KIND.TRANSFER, data, 3, s.sig, s.path);
    await expect(b.queue(KIND.TRANSFER, data, 3, s.sig, s.path)).to.be.revertedWithCustomError(b, "BadSignature");
  });

  it("guardian can cancel, others cannot", async function () {
    const vault = await newVault();
    await queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n));
    await expect(vault.connect(alice).cancel(0)).to.be.revertedWithCustomError(vault, "NotGuardian");
    await vault.connect(guardian).cancel(0);
    await time.increase(24 * HOUR);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "AlreadyDone");
  });

  it("owner can cancel with a one-time signature", async function () {
    const vault = await newVault();
    await queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n));
    const data = encode.cancel(0);
    const s = signAction(keys, 1, await ctx(vault, KIND.CANCEL, data));
    await vault.cancelSigned(0, 1, s.sig, s.path);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "AlreadyDone");
    expect(await vault.nonce()).to.equal(2n);
  });

  it("leaf 255 is reserved for rotation", async function () {
    const vault = await newVault();
    await expect(queue(vault, keys, 255, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n)))
      .to.be.revertedWithCustomError(vault, "BadLeaf");
  });

  it("rotates to a new key set; old keys stop working", async function () {
    const vault = await newVault();
    await queue(vault, keys, 255, KIND.ROTATE, encode.rotate(keys2.root, keys2.seed));
    await time.increase(24 * HOUR);
    await vault.execute(0);
    expect(await vault.root()).to.equal(keys2.root);
    expect(await vault.epoch()).to.equal(1n);
    expect(await vault.usedLeaves()).to.equal(0n);

    await owner.sendTransaction({ to: await vault.getAddress(), value: 10n });
    await expect(queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n)))
      .to.be.revertedWithCustomError(vault, "BadSignature");
    await queue(vault, keys2, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 1n));
  });

  it("changes guardian and delay through queued actions", async function () {
    const vault = await newVault();
    await queue(vault, keys, 0, KIND.GUARDIAN, encode.guardian(alice.address));
    await queue(vault, keys, 1, KIND.DELAY, encode.delay(48 * HOUR));
    await time.increase(24 * HOUR);
    await vault.execute(0);
    await vault.execute(1);
    expect(await vault.guardian()).to.equal(alice.address);
    expect(await vault.delay()).to.equal(BigInt(48 * HOUR));
  });

  it("rejects out-of-range delay and zero recipient", async function () {
    const vault = await newVault();
    await expect(queue(vault, keys, 0, KIND.DELAY, encode.delay(60))).to.be.revertedWithCustomError(vault, "BadData");
    await expect(queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(NATIVE, NATIVE, 1n)))
      .to.be.revertedWithCustomError(vault, "BadData");
  });

  it("a failed payout can be retried once funded", async function () {
    const vault = await newVault();
    await queue(vault, keys, 0, KIND.TRANSFER, encode.transfer(NATIVE, alice.address, 100n));
    await time.increase(24 * HOUR);
    await expect(vault.execute(0)).to.be.revertedWithCustomError(vault, "TransferFailed");
    await owner.sendTransaction({ to: await vault.getAddress(), value: 100n });
    await vault.execute(0);
  });
});
