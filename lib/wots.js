// Winternitz one-time signatures (w = 16) over keccak256 with a Merkle tree of 256 keys.
// Must match contracts/WOTS.sol exactly.
const { keccak256, solidityPacked, concat, getBytes, hexlify, randomBytes, toBeHex } = require("ethers");

const W_MAX = 15;
const LEN = 67;
const HEIGHT = 8;
const LEAVES = 256;

function step(seed, leaf, i, s, x) {
  return keccak256(solidityPacked(["bytes32", "uint32", "uint8", "uint8", "bytes32"], [seed, leaf, i, s, x]));
}

function chain(seed, leaf, i, from, to, x) {
  let out = x;
  for (let s = from; s < to; s++) out = step(seed, leaf, i, s, out);
  return out;
}

function digits(m) {
  const v = BigInt(m);
  const d = [];
  let csum = 0;
  for (let i = 0; i < 64; i++) {
    const di = Number((v >> BigInt(252 - 4 * i)) & 0xfn);
    d.push(di);
    csum += W_MAX - di;
  }
  d.push((csum >> 8) & 0xf, (csum >> 4) & 0xf, csum & 0xf);
  return d;
}

function secretKey(secret, leaf, i) {
  return keccak256(solidityPacked(["bytes32", "uint32", "uint8"], [secret, leaf, i]));
}

function leafHash(seed, leaf, ends) {
  return keccak256(concat(["0x00", seed, solidityPacked(["uint32"], [leaf]), ...ends]));
}

function nodeHash(left, right) {
  return keccak256(concat(["0x01", left, right]));
}

/// Builds the full key set. Keep `secret` offline; `seed` and `root` are public.
function keygen(secret, seed) {
  const leaves = [];
  for (let leaf = 0; leaf < LEAVES; leaf++) {
    const ends = [];
    for (let i = 0; i < LEN; i++) ends.push(chain(seed, leaf, i, 0, W_MAX, secretKey(secret, leaf, i)));
    leaves.push(leafHash(seed, leaf, ends));
  }
  const levels = [leaves];
  for (let h = 0; h < HEIGHT; h++) {
    const prev = levels[h];
    const next = [];
    for (let j = 0; j < prev.length; j += 2) next.push(nodeHash(prev[j], prev[j + 1]));
    levels.push(next);
  }
  return { secret, seed, root: levels[HEIGHT][0], levels };
}

function authPath(keys, leaf) {
  const path = [];
  let idx = leaf;
  for (let h = 0; h < HEIGHT; h++) {
    path.push(keys.levels[h][idx ^ 1]);
    idx >>= 1;
  }
  return path;
}

/// Signs digest `m` with one-time key `leaf`. NEVER sign twice with the same leaf.
function sign(keys, leaf, m) {
  if (leaf < 0 || leaf >= LEAVES) throw new Error("bad leaf");
  const d = digits(m);
  const sig = d.map((di, i) => chain(keys.seed, leaf, i, 0, di, secretKey(keys.secret, leaf, i)));
  return { leaf, sig, path: authPath(keys, leaf) };
}

/// Off-chain verification (mirror of WOTS.verify).
function verify(root, seed, leaf, m, sig, path) {
  const d = digits(m);
  const ends = sig.map((x, i) => chain(seed, leaf, i, d[i], W_MAX, x));
  let node = leafHash(seed, leaf, ends);
  let idx = leaf;
  for (let h = 0; h < HEIGHT; h++) {
    node = idx & 1 ? nodeHash(path[h], node) : nodeHash(node, path[h]);
    idx >>= 1;
  }
  return node === root;
}

function randomSecret() {
  return hexlify(randomBytes(32));
}

module.exports = { W_MAX, LEN, HEIGHT, LEAVES, digits, keygen, authPath, sign, verify, randomSecret, toBeHex, getBytes };
