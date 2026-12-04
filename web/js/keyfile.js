// Password protection for Quantsium key files (format v2). Must match lib/keyfile.js.
//
// Public parts (root, seed, spent keys, vaults, Merkle tree) stay readable; the private
// part ({ secret, next }) is encrypted with AES-256-GCM under a key derived by scrypt.
import { scrypt, getBytes, hexlify, randomBytes, toUtf8Bytes } from "../vendor/ethers.min.js";

export const KDF = { n: 131072, r: 8, p: 1 }; // scrypt N = 2^17: ~1–3 s in a browser

const aad = (root) => toUtf8Bytes(`yekos-keys-v2:${root.toLowerCase()}`);

/// Derives an AES key from a password. Returns a non-extractable CryptoKey plus the KDF record.
export async function deriveKey(password, kdf = { ...KDF, salt: hexlify(randomBytes(16)) }, onProgress) {
  const pw = toUtf8Bytes(password.normalize("NFKC"));
  const raw = getBytes(await scrypt(pw, getBytes(kdf.salt), kdf.n, kdf.r, kdf.p, 32, onProgress));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  raw.fill(0);
  return { key, kdf };
}

/// Returns a v2 file: public fields + `crypto` holding the encrypted private part.
export async function seal(file, { key, kdf }) {
  const priv = { secret: file.secret };
  if (file.next) priv.next = file.next;
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(file.root) }, key, toUtf8Bytes(JSON.stringify(priv))));
  const out = { format: "yekos-keys", version: 2 };
  for (const k of ["created", "root", "seed", "spent", "vaults", "levels"]) if (file[k] !== undefined) out[k] = file[k];
  out.crypto = { kdf: "scrypt", n: kdf.n, r: kdf.r, p: kdf.p, salt: kdf.salt, cipher: "aes-256-gcm", iv: hexlify(iv), ciphertext: hexlify(ct) };
  return out;
}

export const isEncrypted = (f) => !!(f && f.crypto && f.crypto.ciphertext);

/// Decrypts a v2 file. Throws "Wrong password" if the password or file is wrong.
export async function unseal(file, password, onProgress) {
  const c = file.crypto;
  if (c.kdf !== "scrypt" || c.cipher !== "aes-256-gcm") throw new Error("Unsupported key file encryption.");
  const dk = await deriveKey(password, { n: c.n, r: c.r, p: c.p, salt: c.salt }, onProgress);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: getBytes(c.iv), additionalData: aad(file.root) }, dk.key, getBytes(c.ciphertext));
  } catch { throw new Error("Wrong password, or the key file is damaged."); }
  const priv = JSON.parse(new TextDecoder().decode(plain));
  const out = { ...file, secret: priv.secret };
  if (priv.next) out.next = priv.next;
  delete out.crypto;
  return { file: out, dk };
}

/// Rough strength estimate for UI hints: 0 (weak) .. 4 (strong).
export function strength(pw) {
  if (!pw) return 0;
  let pool = 0;
  if (/[a-z]/.test(pw)) pool += 26;
  if (/[A-Z]/.test(pw)) pool += 26;
  if (/[0-9]/.test(pw)) pool += 10;
  if (/[^a-zA-Z0-9]/.test(pw)) pool += 30;
  const bits = pw.length * Math.log2(Math.max(pool, 2));
  return bits < 40 ? 0 : bits < 55 ? 1 : bits < 70 ? 2 : bits < 90 ? 3 : 4;
}
