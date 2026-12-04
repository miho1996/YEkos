// Browser port of lib/wots.js + lib/vault.js. Must match contracts/WOTS.sol and YEkosVault.sol exactly.
import { keccak256, getBytes, hexlify, randomBytes, AbiCoder, toUtf8Bytes } from "../vendor/ethers.min.js";

export const W_MAX = 15, LEN = 67, HEIGHT = 8, LEAVES = 256, ROTATION_LEAF = 255;
export const KIND = { TRANSFER: 1, ROTATE: 2, GUARDIAN: 3, DELAY: 4, CANCEL: 5, RECOVER: 6 };
export const KIND_NAME = { 1: "Transfer", 2: "Rotate keys", 3: "Change guardian", 4: "Change delay", 5: "Cancel", 6: "Recovery" };
export const NATIVE = "0x0000000000000000000000000000000000000000";

const coder = AbiCoder.defaultAbiCoder();
const DOMAIN = keccak256(toUtf8Bytes("YEKOS_VAULT_V1"));
const kb = (u8) => getBytes(keccak256(u8));

// step(seed, leaf, i, s, x) = keccak256(seed || uint32 leaf || uint8 i || uint8 s || x)
const sbuf = new Uint8Array(70);
function chain(seedB, leaf, i, from, to, x) {
  sbuf.set(seedB, 0);
  sbuf[32] = leaf >>> 24; sbuf[33] = (leaf >>> 16) & 255; sbuf[34] = (leaf >>> 8) & 255; sbuf[35] = leaf & 255;
  sbuf[36] = i;
  for (let s = from; s < to; s++) { sbuf[37] = s; sbuf.set(x, 38); x = kb(sbuf); }
  return x;
}

// secretKey = keccak256(secret || uint32 leaf || uint8 i)
const kbuf = new Uint8Array(37);
function secretKey(secretB, leaf, i) {
  kbuf.set(secretB, 0);
  kbuf[32] = leaf >>> 24; kbuf[33] = (leaf >>> 16) & 255; kbuf[34] = (leaf >>> 8) & 255; kbuf[35] = leaf & 255;
  kbuf[36] = i;
  return kb(kbuf);
}

function leafHash(seedB, leaf, ends) {
  const b = new Uint8Array(1 + 32 + 4 + 32 * LEN);
  b[0] = 0; b.set(seedB, 1);
  b[33] = leaf >>> 24; b[34] = (leaf >>> 16) & 255; b[35] = (leaf >>> 8) & 255; b[36] = leaf & 255;
  ends.forEach((e, i) => b.set(e, 37 + 32 * i));
  return kb(b);
}

function nodeHash(l, r) {
  const b = new Uint8Array(65); b[0] = 1; b.set(l, 1); b.set(r, 33);
  return kb(b);
}

export function digits(m) {
  const v = BigInt(m); const d = []; let csum = 0;
  for (let i = 0; i < 64; i++) { const di = Number((v >> BigInt(252 - 4 * i)) & 0xfn); d.push(di); csum += W_MAX - di; }
  d.push((csum >> 8) & 0xf, (csum >> 4) & 0xf, csum & 0xf);
  return d;
}

export const randomSecret = () => hexlify(randomBytes(32));

/// Builds the whole key set. `onProgress(done, total)` is called once per leaf.
export function keygen(secret, seed, onProgress) {
  const sB = getBytes(secret), seedB = getBytes(seed);
  const leaves = [];
  for (let leaf = 0; leaf < LEAVES; leaf++) {
    const ends = [];
    for (let i = 0; i < LEN; i++) ends.push(chain(seedB, leaf, i, 0, W_MAX, secretKey(sB, leaf, i)));
    leaves.push(leafHash(seedB, leaf, ends));
    if (onProgress) onProgress(leaf + 1, LEAVES);
  }
  const levels = [leaves];
  for (let h = 0; h < HEIGHT; h++) {
    const prev = levels[h], next = [];
    for (let j = 0; j < prev.length; j += 2) next.push(nodeHash(prev[j], prev[j + 1]));
    levels.push(next);
  }
  return { secret, seed, root: hexlify(levels[HEIGHT][0]), levels: levels.map((l) => l.map((x) => hexlify(x))) };
}

/// Recomputes the public leaf of one-time key `leaf` from the secret (to check a key file).
export function leafOf(secret, seed, leaf) {
  const sB = getBytes(secret), seedB = getBytes(seed), ends = [];
  for (let i = 0; i < LEN; i++) ends.push(chain(seedB, leaf, i, 0, W_MAX, secretKey(sB, leaf, i)));
  return hexlify(leafHash(seedB, leaf, ends));
}

/// Rebuilds the tree from stored leaves and checks it against `root`.
export function checkLevels(levels, root) {
  if (!Array.isArray(levels) || levels.length !== HEIGHT + 1 || levels[0].length !== LEAVES) return false;
  let cur = levels[0].map(getBytes);
  for (let h = 0; h < HEIGHT; h++) {
    const next = [];
    for (let j = 0; j < cur.length; j += 2) next.push(nodeHash(cur[j], cur[j + 1]));
    for (let j = 0; j < next.length; j++) if (hexlify(next[j]) !== levels[h + 1][j]) return false;
    cur = next;
  }
  return hexlify(cur[0]) === root;
}

export function authPath(levels, leaf) {
  const path = []; let idx = leaf;
  for (let h = 0; h < HEIGHT; h++) { path.push(levels[h][idx ^ 1]); idx >>= 1; }
  return path;
}

/// Signs digest `m` with one-time key `leaf`. A leaf must NEVER sign two different messages.
export function sign(keys, leaf, m) {
  if (!(leaf >= 0 && leaf < LEAVES)) throw new Error("bad leaf");
  const sB = getBytes(keys.secret), seedB = getBytes(keys.seed);
  const sig = digits(m).map((di, i) => hexlify(chain(seedB, leaf, i, 0, di, secretKey(sB, leaf, i))));
  return { leaf, sig, path: authPath(keys.levels, leaf) };
}

export function verify(root, seed, leaf, m, sig, path) {
  const seedB = getBytes(seed), d = digits(m);
  let node = leafHash(seedB, leaf, sig.map((x, i) => chain(seedB, leaf, i, d[i], W_MAX, getBytes(x))));
  let idx = leaf;
  for (let h = 0; h < HEIGHT; h++) {
    const p = getBytes(path[h]);
    node = idx & 1 ? nodeHash(p, node) : nodeHash(node, p);
    idx >>= 1;
  }
  return hexlify(node) === root;
}

// ---------------------------------------------------------------- vault messages

export const encode = {
  transfer: (token, to, amount) => coder.encode(["address", "address", "uint256"], [token, to, amount]),
  rotate: (newRoot, newSeed) => coder.encode(["bytes32", "bytes32"], [newRoot, newSeed]),
  guardian: (addr) => coder.encode(["address"], [addr]),
  delay: (seconds) => coder.encode(["uint64"], [seconds]),
  cancel: (id) => coder.encode(["uint256"], [id]),
};

export const decode = {
  1: (d) => { const [token, to, amount] = coder.decode(["address", "address", "uint256"], d); return { token, to, amount }; },
  2: (d) => { const [root, seed] = coder.decode(["bytes32", "bytes32"], d); return { root, seed }; },
  3: (d) => ({ guardian: coder.decode(["address"], d)[0] }),
  4: (d) => ({ delay: coder.decode(["uint64"], d)[0] }),
  6: (d) => { const [root, seed] = coder.decode(["bytes32", "bytes32"], d); return { root, seed }; },
};

/// Mirror of YEkosVault.messageHash.
export function messageHash({ chainId, vault, epoch, id, kind, data }) {
  return keccak256(coder.encode(
    ["bytes32", "uint256", "address", "uint32", "uint256", "uint8", "bytes32"],
    [DOMAIN, chainId, vault, epoch, id, kind, keccak256(data)]
  ));
}
