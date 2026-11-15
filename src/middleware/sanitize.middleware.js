/**
 * Deeply sanitizes an object, array, or primitive to prevent NoSQL operator injection
 * ($gt, $ne, $where, $regex, etc.) and prototype pollution attacks.
 */
const MAX_DEPTH = 20;

function sanitizeInput(target, depth = 0) {
  if (!target || typeof target !== "object") {
    return target;
  }
  if (depth > MAX_DEPTH) {
    const err = new Error("Request payload is nested too deeply");
    err.statusCode = 400;
    throw err;
  }

  if (Array.isArray(target)) {
    return target.map((item) => sanitizeInput(item, depth + 1));
  }

  const sanitized = {};
  for (const key of Object.keys(target)) {
    // Prohibit prototype pollution keys
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }

    // Strip any key starting with '$' or containing '.' that could be used for Mongo injection
    if (key.startsWith("$") || key.includes(".")) {
      continue;
    }

    sanitized[key] = sanitizeInput(target[key], depth + 1);
  }

  return sanitized;
}

/**
 * Express middleware that recursively cleans req.body, req.query, and req.params.
 */
function mongoSanitize(req, _res, next) {
  try {
    if (req.body && typeof req.body === "object") {
      req.body = sanitizeInput(req.body);
    }
    if (req.query && typeof req.query === "object") {
      const clean = sanitizeInput(req.query);
      // Query-string values are scalars in this API: collapse arrays (?a=1&a=2) to the last
      // value and drop nested objects (?a[b]=1) so handlers never receive non-strings.
      for (const k of Object.keys(clean)) {
        const v = clean[k];
        if (Array.isArray(v)) {
          const last = v[v.length - 1];
          if (typeof last === "string") clean[k] = last; else delete clean[k];
        } else if (v && typeof v === "object") {
          delete clean[k];
        }
      }
      req.query = clean;
    }
    if (req.params && typeof req.params === "object") {
      req.params = sanitizeInput(req.params);
    }
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = {
  mongoSanitize,
  sanitizeInput,
};
