const mongoose = require("mongoose");

/**
 * Durable record of revoked (logged-out) JWTs.
 *
 * Only a SHA-256 digest of the token is stored. Documents expire automatically
 * (TTL index) when the underlying token would have expired anyway, so the
 * collection never grows beyond the set of still-valid revoked tokens.
 */
const revokedTokenSchema = new mongoose.Schema(
  {
    _id: { type: String }, // sha256(token) hex
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

revokedTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports =
  mongoose.models.RevokedToken || mongoose.model("RevokedToken", revokedTokenSchema);
