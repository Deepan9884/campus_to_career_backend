// Size libuv's threadpool to the machine (scrypt/pbkdf2/fs run there); must be set before first use.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || String(Math.min(16, Math.max(4, require("os").cpus().length)));

const connectDB = require("./src/config/db");
const { connectRedis } = require("./src/config/redis");
const env = require("./src/config/env");
const app = require("./src/app");

// Initialize workers
const resumeWorker = require("./src/workers/resume.worker");
const githubWorker = require("./src/workers/github.worker");

process.on("uncaughtException", (err) => {
  console.error("[fatal] Uncaught Exception:", err);
  process.exit(1);
});

process.on("unhandledRejection", (reason, promise) => {
  // Log and keep serving: one stray rejection must not take down every user's session.
  console.error("[error] Unhandled Rejection (process kept alive):", reason);
});

const start = async () => {
  // Fire the DB connection — intentionally non-blocking and non-fatal.
  connectDB().catch((err) => {
    console.error("[server] DB connection failed (non-fatal) —", err.message);
  });

  // Connect to Redis for caching and token blacklist (graceful degradation if unavailable)
  connectRedis();

  // Automatic 24h coding-profile sync (BullMQ scheduler with Redis, in-process timer without).
  require("./src/services/profileSync.service").startProfileSyncScheduler().catch(() => {});
  // Wait a moment for connection status
  setTimeout(() => {
    const { isRedisAvailable } = require("./src/config/redis");
    if (!isRedisAvailable()) {
      console.log("[server] ℹ Using in-memory caching (Redis not available)");
    }
  }, 500);

  const server = app.listen(env.PORT, () => {
    console.log(`[server] Campus to Career AI API running — http://localhost:${env.PORT}`);
    console.log(`[server] Environment — ${env.NODE_ENV}`);
    console.log(`[server] Client origin — ${env.CLIENT_URL}`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] Received ${signal}. Shutting down gracefully...`);

    // Hard stop if draining takes too long (never keeps the process alive by itself).
    setTimeout(() => {
      console.error("[server] Forced shutdown after timeout");
      if (server.closeAllConnections) server.closeAllConnections();
      process.exit(1);
    }, 10_000).unref();

    // Stop accepting connections; in-flight requests are allowed to finish.
    server.close(async () => {
      console.log("[server] HTTP server closed (in-flight requests drained)");
      await Promise.allSettled([
        resumeWorker.close?.(),
        githubWorker.close?.(),
        require("./src/services/profileSync.service").stopProfileSyncScheduler(),
      ]);
      await require("./src/services/queue.service").closeQueues();
      try {
        require("./src/config/redis").getRedis()?.disconnect();
      } catch {}
      try {
        await require("mongoose").connection.close(false);
        console.log("[server] MongoDB connection closed");
      } catch {}
      process.exit(0);
    });
    // Idle keep-alive sockets would otherwise hold server.close() open until the timeout.
    if (server.closeIdleConnections) server.closeIdleConnections();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
};

start().catch((err) => {
  console.error("[server] Fatal startup error:", err);
  process.exit(1);
});
