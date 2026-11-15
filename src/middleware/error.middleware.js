const env = require("../config/env");
const ApiError = require("../utils/ApiError");

// Stack traces / raw messages only when NODE_ENV is EXPLICITLY "development" (an unset variable must not leak them).
const isDevExplicit = process.env.NODE_ENV === "development";

const notFoundHandler = (req, res) => {
  res.status(404).json({
    success: false,
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
};

const errorHandler = (err, _req, res, _next) => {
  // ApiError instances or any error with statusCode
  if (err instanceof ApiError || (err && typeof err.statusCode === "number")) {
    const response = {
      success: false,
      message: err.message,
    };
    if (err.errors && err.errors.length > 0) {
      response.errors = err.errors;
    }
    if (isDevExplicit && err.stack) {
      response.stack = err.stack;
    }
    return res.status(err.statusCode).json(response);
  }

  // Mongoose ValidationError
  if (err.name === "ValidationError") {
    const errors = Object.values(err.errors || {}).map((e) => ({
      field: e.path,
      message: e.message,
    }));
    const response = {
      success: false,
      message: "Validation failed",
      errors,
    };
    if (isDevExplicit && err.stack) {
      response.stack = err.stack;
    }
    return res.status(400).json(response);
  }

  // Mongoose CastError (invalid ObjectId)
  if (err.name === "CastError") {
    const response = {
      success: false,
      message: "Invalid ID",
    };
    if (isDevExplicit && err.stack) {
      response.stack = err.stack;
    }
    return res.status(400).json(response);
  }

  // Mongoose duplicate key error (11000)
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0] || "field";
    const response = {
      success: false,
      message: `${field} already exists`,
    };
    if (isDevExplicit && err.stack) {
      response.stack = err.stack;
    }
    return res.status(409).json(response);
  }

  // JWT errors
  if (err.name === "JsonWebTokenError" || err.name === "TokenExpiredError") {
    const response = {
      success: false,
      message: "Invalid or expired token",
    };
    if (isDevExplicit && err.stack) {
      response.stack = err.stack;
    }
    return res.status(401).json(response);
  }

  // Mongoose connection / server selection errors → 503
  if (
    err.name === "MongooseServerSelectionError" ||
    err.name === "MongoServerSelectionError" ||
    err.name === "MongoNetworkError" ||
    err.name === "MongoNetworkTimeoutError" ||
    err.name === "MongoNotConnectedError" ||
    err.name === "MongoTopologyClosedError" ||
    err.name === "MongooseTimeoutError" ||
    (err.message && err.message.includes("buffering timed out"))
  ) {
    const response = {
      success: false,
      message: "Service temporarily unavailable, please try again shortly",
    };
    if (isDevExplicit && err.stack) {
      response.stack = err.stack;
    }
    return res.status(503).json(response);
  }

  // Wrong-typed input (e.g. an array where a string is expected) surfaces as TypeError/RangeError or a Mongo
  // BadValue deep inside handlers. When the request carried input, answer 400 instead of 500 (and log it).
  const carriedInput =
    (_req && _req.body && typeof _req.body === "object" && Object.keys(_req.body).length > 0) ||
    (_req && _req.query && Object.keys(_req.query).length > 0) ||
    (_req && _req.params && Object.keys(_req.params).length > 0);
  const isBadValue = err && err.name === "MongoServerError" && [2, 9, 14, 16, 28, 52].includes(err.code);
  if (carriedInput && (err instanceof TypeError || err instanceof RangeError || isBadValue)) {
    console.warn("[invalid-input]", _req.method, _req.originalUrl && _req.originalUrl.split("?")[0], "-", err.message);
    return res.status(400).json({ success: false, message: "Invalid request payload" });
  }

  // Unknown errors
  console.error("[error] Unhandled error:", err);
  const response = {
    success: false,
    message:
      env.NODE_ENV === "production"
        ? "Internal server error"
        : err.message || "Internal server error",
  };
  if (isDevExplicit && err.stack) {
    response.stack = err.stack;
  }
  return res.status(500).json(response);
};

module.exports = { errorHandler, notFoundHandler };
