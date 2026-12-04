// Password protection for Quantsium key files (format v2). Must match web/js/keyfile.js.
const crypto = require("crypto");

const KDF = { n: 131072, r: 8, p: 1 };
const aad = (root) => Buffer.from(`yekos-keys-v2:${root.toLowerCase()}`, "utf8");
const hex = (b) => "0x" + Buffer.from(b).toString("hex");
const unhex = (h) => Buffer.from(h.replace(/^0x/, ""), "hex");

function deriveKey(password, kdf = { ...KDF, salt: hex(crypto.randomBytes(16)) }) {
  const key = crypto.scryptSync(Buffer.from(password.normalize("NFKC"), "utf8"), unhex(kdf.salt), 32, {
    N: kdf.n, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024,
  });
  return { key, kdf };
}

function seal(file, { key, kdf }) {
  const priv = { secret: file.secret };
  if (file.next) priv.next = file.next;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad(file.root));
  const ct = Buffer.concat([c.update(JSON.stringify(priv), "utf8"), c.final(), c.getAuthTag()]);
  const out = { format: "yekos-keys", version: 2 };
  for (const k of ["created", "root", "seed", "spent", "vaults", "levels"]) if (file[k] !== undefined) out[k] = file[k];
  out.crypto = { kdf: "scrypt", n: kdf.n, r: kdf.r, p: kdf.p, salt: kdf.salt, cipher: "aes-256-gcm", iv: hex(iv), ciphertext: hex(ct) };
  return out;
}

const isEncrypted = (f) => !!(f && f.crypto && f.crypto.ciphertext);

function unseal(file, password) {
  const c = file.crypto;
  if (c.kdf !== "scrypt" || c.cipher !== "aes-256-gcm") throw new Error("Unsupported key file encryption");
  const dk = deriveKey(password, { n: c.n, r: c.r, p: c.p, salt: c.salt });
  const buf = unhex(c.ciphertext);
  let plain;
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", dk.key, unhex(c.iv));
    d.setAAD(aad(file.root));
    d.setAuthTag(buf.subarray(buf.length - 16));
    plain = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]).toString("utf8");
  } catch {
    throw new Error("Wrong password, or the key file is damaged");
  }
  const priv = JSON.parse(plain);
  const out = { ...file, secret: priv.secret };
  if (priv.next) out.next = priv.next;
  delete out.crypto;
  return { file: out, dk };
}

module.exports = { KDF, deriveKey, seal, unseal, isEncrypted };
