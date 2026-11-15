const crypto = require("crypto");
const bcryptjs = require("bcryptjs");

// Password hashing on libuv's threadpool (crypto.scrypt) so concurrent logins do not block the event loop
// the way the pure-JS bcryptjs implementation does. Legacy bcrypt hashes are still verified and are
// transparently upgraded on the next successful login.
const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 64;

const scrypt = (pw, salt, n, r, p, keylen) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(pw, salt, keylen, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))),
  );

const BCRYPT_RE = /^\$2[aby]\$\d{2}\$[./0-9A-Za-z]{53}$/;
const isBcryptHash = (h) => typeof h === "string" && BCRYPT_RE.test(h);
const isScryptHash = (h) => typeof h === "string" && h.startsWith("scrypt$");
const isPasswordHash = (h) => isBcryptHash(h) || isScryptHash(h);

async function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(plain), salt, N, R, P, KEYLEN);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

async function verifyPassword(plain, stored) {
  if (typeof stored !== "string" || typeof plain !== "string") return false;
  if (isBcryptHash(stored)) return bcryptjs.compare(plain, stored);
  if (!isScryptHash(stored)) return false;
  const [, n, r, p, saltB64, keyB64] = stored.split("$");
  const expected = Buffer.from(keyB64, "base64");
  const actual = await scrypt(plain, Buffer.from(saltB64, "base64"), Number(n), Number(r), Number(p), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = { hashPassword, verifyPassword, isBcryptHash, isScryptHash, isPasswordHash };
