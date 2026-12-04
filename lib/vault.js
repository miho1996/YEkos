// Helpers to build and sign YEkosVault actions off-chain.
const { AbiCoder, keccak256, toUtf8Bytes } = require("ethers");
const wots = require("./wots");

const coder = AbiCoder.defaultAbiCoder();
const DOMAIN = keccak256(toUtf8Bytes("YEKOS_VAULT_V1"));
const KIND = { TRANSFER: 1, ROTATE: 2, GUARDIAN: 3, DELAY: 4, CANCEL: 5, RECOVER: 6 };
const NATIVE = "0x0000000000000000000000000000000000000000";

const encode = {
  transfer: (token, to, amount) => coder.encode(["address", "address", "uint256"], [token, to, amount]),
  rotate: (newRoot, newSeed) => coder.encode(["bytes32", "bytes32"], [newRoot, newSeed]),
  guardian: (addr) => coder.encode(["address"], [addr]),
  delay: (seconds) => coder.encode(["uint64"], [seconds]),
  cancel: (id) => coder.encode(["uint256"], [id]),
};

/// Mirror of YEkosVault.messageHash — lets the owner sign fully offline.
function messageHash({ chainId, vault, epoch, id, kind, data }) {
  return keccak256(
    coder.encode(
      ["bytes32", "uint256", "address", "uint32", "uint256", "uint8", "bytes32"],
      [DOMAIN, chainId, vault, epoch, id, kind, keccak256(data)]
    )
  );
}

/// Signs an action with one-time key `leaf`. The caller must record `leaf` as spent
/// BEFORE broadcasting the transaction.
function signAction(keys, leaf, ctx) {
  return wots.sign(keys, leaf, messageHash(ctx));
}

module.exports = { DOMAIN, KIND, NATIVE, encode, messageHash, signAction };
