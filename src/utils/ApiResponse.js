/**
 * ApiResponse
 * -----
 * Uniform success envelope for every JSON response in the Campus to Career API.
 */

// Internal auth/lockout bookkeeping must never reach API clients, whichever controller serialises a user.
const INTERNAL_KEYS = new Set([
  "refreshTokenVersion",
  "failedLoginAttempts",
  "lockUntil",
  "previousRefreshToken",
  "previousRefreshExpires",
  "emailVerificationToken",
  "emailVerificationExpires",
  "twoFactorSecret",
  "refreshToken",
  "resetPasswordToken",
]);

function scrubInternal(data) {
  if (data === null || typeof data !== "object") return data;
  try {
    return JSON.parse(JSON.stringify(data, (k, v) => (INTERNAL_KEYS.has(k) ? undefined : v)));
  } catch {
    return data;
  }
}

class ApiResponse {
  constructor(statusCode, data, message = "Success") {
    this.statusCode = statusCode;
    this.data = scrubInternal(data);
    this.message = message;
    this.success = statusCode >= 200 && statusCode < 300;
  }

  static success(data, message = "Success") {
    return new ApiResponse(200, data, message);
  }

  static created(data, message = "Resource created") {
    return new ApiResponse(201, data, message);
  }

  static noContent(message = "No content") {
    return new ApiResponse(204, null, message);
  }

  send(res) {
    const { statusCode, ...body } = this;
    return res.status(statusCode).json(body);
  }
}

module.exports = ApiResponse;
