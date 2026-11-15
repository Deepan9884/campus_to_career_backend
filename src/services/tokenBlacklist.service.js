const crypto = require("crypto");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { getRedis, isRedisAvailable } = require("../config/redis");

/*
 * Token revocation (logout).
 *
 * Every revocation is written durably to MongoDB (sha256 digest + expiry, TTL
 * index) so it survives a process restart. Redis, when available, is the fast
 * shared lookup; without Redis an in-process map is used, hydrated from MongoDB
 * on first use after (re)start.
 */

// digest -> expiry (ms since epoch)
const inMemoryBlacklist = new Map();
let hydration = null; // Promise once hydration from MongoDB started

const digest = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

function getModel() {
  return require("../models/RevokedToken.model");
}

function rememberLocally(hash, expiresAtMs) {
  inMemoryBlacklist.set(hash, expiresAtMs);
}

function isLocallyRevoked(hash) {
  const exp = inMemoryBlacklist.get(hash);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    inMemoryBlacklist.delete(hash);
    return false;
  }
  return true;
}

/** Load still-valid revocations from MongoDB into memory (once per process). */
function hydrateFromDb() {
  if (hydration) return hydration;
  if (mongoose.connection.readyState !== 1) return Promise.resolve(false);
  hydration = getModel()
    .find({ expiresAt: { $gt: new Date() } })
    .lean()
    .then((docs) => {
      for (const d of docs) rememberLocally(d._id, new Date(d.expiresAt).getTime());
      return true;
    })
    .catch((err) => {
      console.error("[TokenBlacklist] Could not load revoked tokens from MongoDB:", err.message);
      hydration = null; // retry on next check
      return false;
    });
  return hydration;
}

// Periodically drop expired in-memory entries (cheap; never keeps the process alive).
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [h, exp] of inMemoryBlacklist) if (exp <= now) inMemoryBlacklist.delete(h);
}, 10 * 60 * 1000);
if (sweeper.unref) sweeper.unref();

/**
 * Add a token to the blacklist
 * @param {string} token - JWT token to blacklist
 * @param {number} expirySeconds - How long to keep it blacklisted (should match token TTL)
 */
async function blacklistToken(token, expirySeconds = 3600) {
  const hash = digest(token);
  const expiresAtMs = Date.now() + expirySeconds * 1000;

  // Durable record first: survives restarts and is shared by all instances.
  if (mongoose.connection.readyState === 1) {
    try {
      await getModel().updateOne(
        { _id: hash },
        { $set: { expiresAt: new Date(expiresAtMs) } },
        { upsert: true },
      );
    } catch (err) {
      console.error("[TokenBlacklist] MongoDB write error:", err.message);
    }
  }

  if (isRedisAvailable()) {
    try {
      await getRedis().setex(`blacklist:${hash}`, expirySeconds, "1");
      return true;
    } catch (err) {
      console.error("[TokenBlacklist] Redis error:", err.message);
    }
  }

  rememberLocally(hash, expiresAtMs);
  return true;
}

/**
 * Check if a token is blacklisted
 * @param {string} token - JWT token to check
 * @returns {Promise<boolean>}
 */
async function isTokenBlacklisted(token) {
  const hash = digest(token);

  if (isRedisAvailable()) {
    try {
      const result = await getRedis().exists(`blacklist:${hash}`);
      if (result === 1) return true;
    } catch (err) {
      console.error("[TokenBlacklist] Redis check error:", err.message);
    }
  }

  if (!hydration) await hydrateFromDb();
  return isLocallyRevoked(hash);
}

/**
 * Blacklist a user's refresh token (usually on logout)
 * @param {string} refreshToken
 * @param {number} expirySeconds
 */
async function blacklistRefreshToken(refreshToken, expirySeconds = 604800) {
  // 7 days default
  return blacklistToken(refreshToken, expirySeconds);
}

/**
 * Get time remaining until token expiry
 * @param {string} token
 * @returns {number} Seconds until expiry (0 if already expired or invalid)
 */
function getTokenTTL(token) {
  try {
    const decoded = jwt.decode(token);
    if (!decoded || !decoded.exp) return 0;

    const now = Math.floor(Date.now() / 1000);
    const remaining = decoded.exp - now;

    return remaining > 0 ? remaining : 0;
  } catch (err) {
    return 0;
  }
}

/**
 * Blacklist token with auto-calculated TTL
 * @param {string} token
 * @param {string} secret - JWT secret (kept for API compatibility)
 */
async function blacklistTokenWithTTL(token, secret) {
  const ttl = getTokenTTL(token, secret);
  if (ttl > 0) {
    return blacklistToken(token, ttl);
  }
  return false;
}

module.exports = {
  blacklistToken,
  isTokenBlacklisted,
  blacklistRefreshToken,
  blacklistTokenWithTTL,
  getTokenTTL,
  hydrateFromDb,
};
