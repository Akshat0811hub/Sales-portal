const crypto = require("node:crypto");

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function encodeBase32(buffer) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function decodeBase32(input) {
  const clean = String(input || "")
    .toUpperCase()
    .replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("Invalid Base32 secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateSecret(bytes = 20) {
  return encodeBase32(crypto.randomBytes(bytes));
}

function totpAtStep(secretBase32, step) {
  const key = decodeBase32(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, "0");
}

function verifyTotp(secretBase32, code, lastUsedStep = -1, nowMs = Date.now()) {
  const clean = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return { ok: false };
  const currentStep = Math.floor(nowMs / 30000);
  const candidateBuf = Buffer.from(clean);
  for (const delta of [0, -1, 1]) {
    const step = currentStep + delta;
    if (step <= lastUsedStep || step < 0) continue;
    const expectedBuf = Buffer.from(totpAtStep(secretBase32, step));
    if (crypto.timingSafeEqual(candidateBuf, expectedBuf))
      return { ok: true, step };
  }
  return { ok: false };
}

function keyFromMaster(masterSecret) {
  return crypto
    .createHash("sha256")
    .update(String(masterSecret || "") + ":orbit-totp-aes")
    .digest();
}

function encryptSecret(plainSecret, masterSecret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    "aes-256-gcm",
    keyFromMaster(masterSecret),
    iv,
  );
  const encrypted = Buffer.concat([
    cipher.update(plainSecret, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString("hex"),
    tag.toString("hex"),
    encrypted.toString("hex"),
  ].join(":");
}

function decryptSecret(stored, masterSecret) {
  const [ivHex, tagHex, dataHex] = String(stored || "").split(":");
  if (!ivHex || !tagHex || !dataHex) throw new Error("Invalid encrypted TOTP");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    keyFromMaster(masterSecret),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

function hashBackupCode(code, salt = crypto.randomBytes(8).toString("hex")) {
  const normalized = String(code || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const digest = crypto
    .createHash("sha256")
    .update(salt + ":" + normalized)
    .digest("hex");
  return salt + ":" + digest;
}

function verifyBackupCode(code, stored) {
  const [salt, expected] = String(stored || "").split(":");
  if (!salt || !expected) return false;
  const candidate = hashBackupCode(code, salt).split(":")[1];
  const a = Buffer.from(candidate, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function generateBackupCodes(count = 8) {
  const plainCodes = [];
  const hashedCodes = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(4).toString("hex").toUpperCase();
    const formatted = raw.slice(0, 4) + "-" + raw.slice(4);
    plainCodes.push(formatted);
    hashedCodes.push(hashBackupCode(formatted));
  }
  return { plainCodes, hashedCodes };
}

function otpauthUri({ email, secret, issuer = "Orbit Sales" }) {
  return (
    "otpauth://totp/" +
    encodeURIComponent(issuer) +
    ":" +
    encodeURIComponent(email) +
    "?secret=" +
    encodeURIComponent(secret) +
    "&issuer=" +
    encodeURIComponent(issuer) +
    "&algorithm=SHA1&digits=6&period=30"
  );
}

module.exports = {
  generateSecret,
  totpAtStep,
  verifyTotp,
  encryptSecret,
  decryptSecret,
  generateBackupCodes,
  verifyBackupCode,
  otpauthUri,
};
