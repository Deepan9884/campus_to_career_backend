// Express application bootstrap. Every cross-cutting concern belongs here:
// security headers, CORS, body parsing, rate limiting, request logging,
// and the error-handling boundary at the end of the middleware chain.
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rateLimit = require("express-rate-limit");

const env = require("./config/env");
const routes = require("./routes");
const { errorHandler, notFoundHandler } = require("./middleware/error.middleware");
const { mongoSanitize } = require("./middleware/sanitize.middleware");
const { getDbStatus } = require("./config/db");
const verifyJWT = require("./middleware/auth.middleware");
const verifyRole = require("./middleware/role.middleware");

const app = express();

// --- Disable Express signature to prevent fingerprinting
app.disable("x-powered-by");

// --- Security headers, HSTS, Frameguard & CSP
app.use(
  helmet({
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://accounts.google.com"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
        connectSrc: [
          "'self'",
          "https://api.github.com",
          "https://generativelanguage.googleapis.com",
          "https://accounts.google.com",
          "https://www.googleapis.com",
          "https://oauth2.googleapis.com",
          "https://openidconnect.googleapis.com",
        ],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: env.NODE_ENV === "production" ? [] : null,
      },
    },
    hsts:
      env.NODE_ENV === "production"
        ? { maxAge: 31536000, includeSubDomains: true, preload: true }
        : false,
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    xContentTypeOptions: true,
    dnsPrefetchControl: { allow: false },
    frameguard: { action: "deny" },
    crossOriginEmbedderPolicy: false,
    permissionsPolicy: {
      camera: ["self"],
      microphone: ["self"],
      geolocation: ["none"],
      payment: ["none"],
      usb: ["none"]
    }
  }),
);

// --- CORS
const getAllowedOrigins = () => {
  // Localhost origins are for local development only; production allows exactly the configured client URLs.
  const allowed = new Set(
    env.NODE_ENV === "production"
      ? []
      : ["http://localhost:5173", "http://localhost:8080", "http://localhost:8081", "http://localhost:3000"],
  );

  if (env.CLIENT_URL) {
    env.CLIENT_URL.split(",").forEach((url) => {
      const trimmed = url.trim().replace(/\/$/, "");
      if (trimmed) allowed.add(trimmed);
    });
  }

  if (env.ADMIN_CLIENT_URL) {
    env.ADMIN_CLIENT_URL.split(",").forEach((url) => {
      const trimmed = url.trim().replace(/\/$/, "");
      if (trimmed) allowed.add(trimmed);
    });
  }

  return Array.from(allowed);
};

const allowedOriginsList = getAllowedOrigins();


app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/$/, "");
      if (allowedOriginsList.includes(normalizedOrigin)) {
        return callback(null, true);
      }
      
      // In development, only allow localhost patterns
      if (env.NODE_ENV !== "production") {
        if (/^http:\/\/localhost:\d+$/.test(normalizedOrigin) || 
            /^http:\/\/127\.0\.0\.1:\d+$/.test(normalizedOrigin)) {
          return callback(null, true);
        }
      }
      
      // Not allowed: omit CORS headers (browser blocks it) instead of raising a 500.
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);

// --- Trust proxy for rate limiting: configured hop count / trusted list (TRUST_PROXY,
// default 1). Login limiting is additionally keyed per account, so a spoofed
// X-Forwarded-For cannot be used to brute-force a single account.
app.set("trust proxy", env.NODE_ENV === "test" ? true : env.TRUST_PROXY);

// --- Request logging (skip in test)
if (env.NODE_ENV !== "test") {
  // Never write query-string tokens (SSE) to the access log.
  morgan.token("safe-url", (req) => String(req.originalUrl || req.url).replace(/([?&](?:token|ticket|access_token)=)[^&]*/gi, "$1[redacted]"));
  app.use(
    morgan(
      env.NODE_ENV === "production"
        ? ':remote-addr - :remote-user [:date[clf]] ":method :safe-url HTTP/:http-version" :status :res[content-length] ":referrer" ":user-agent"'
        : ":method :safe-url :status :response-time ms - :res[content-length]",
    ),
  );
}

// --- Body parsing
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// --- NoSQL Injection & Prototype Pollution Sanitization
app.use(mongoSanitize);

// --- Global rate limit (generous limits for classroom/campus concurrency)
if (env.NODE_ENV !== "test") {
  app.use(
    rateLimit({
      windowMs: 15 * 60 * 1000,
      max: env.NODE_ENV === "production" ? 25000 : 50000,
      standardHeaders: true,
      legacyHeaders: false,
      message: { success: false, message: "Too many requests, please try again later" },
      skip: (req) => req.path === "/api/health",
    }),
  );
}

// --- Health check (public for basic status, detailed for admins only)
app.get(["/api/health", "/health"], (_req, res) => {
  // Public health check - minimal information
  return res.status(200).json({
    success: true,
    status: "ok",
    timestamp: new Date().toISOString(),
  });
});

// --- Detailed health check (admin only)
app.get(["/api/health/detailed", "/health/detailed"], verifyJWT, verifyRole(["admin"]), (_req, res) => {
  const db = getDbStatus();
  const { isRedisAvailable } = require("./config/redis");
  
  return res.status(db.state === "connected" ? 200 : 503).json({
    success: db.state === "connected",
    status: db.state === "connected" ? "healthy" : "degraded",
    components: {
      database: {
        status: db.state,
        type: "MongoDB"
      },
      cache: {
        status: isRedisAvailable() ? "connected" : "degraded",
        type: "Redis",
        fallback: !isRedisAvailable() ? "in-memory" : null
      },
      api: {
        status: "operational"
      }
    },
    timestamp: new Date().toISOString(),
  });
});

// --- API routes (mounted at /api and root fallback for cross-client resilience)
app.use("/api", routes);
app.use("/", routes);

// --- 404 & error boundary (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
