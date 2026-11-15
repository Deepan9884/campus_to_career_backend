const mongoose = require("mongoose");
const dns = require("dns");
const env = require("./env");

dns.setServers(["8.8.8.8", "1.1.1.1"]);

mongoose.set("strictQuery", true);
// Fail fast (503 via the error handler) instead of hanging ~10s when the database is unreachable.
mongoose.set("bufferTimeoutMS", 3000);

let dbStatus = {
  state: "disconnected",
  lastChangedAt: new Date(),
  lastError: null,
};

function getMongooseState(readyState) {
  switch (readyState) {
    case 0:
      return "disconnected";
    case 1:
      return "connected";
    case 2:
      return "connecting";
    case 3:
      return "disconnecting";
    default:
      return "unknown";
  }
}

mongoose.connection.on("connected", () => {
  dbStatus = { state: "connected", lastChangedAt: new Date(), lastError: null };
  console.log("[db] Event: connected");
});

mongoose.connection.on("error", (err) => {
  dbStatus = { state: "error", lastChangedAt: new Date(), lastError: err.message };
  console.error("[db] Event: error —", err.message);
});

mongoose.connection.on("disconnected", () => {
  dbStatus = { state: "disconnected", lastChangedAt: new Date(), lastError: null };
  console.warn("[db] Event: disconnected");
});

mongoose.connection.on("reconnected", () => {
  dbStatus = { state: "connected", lastChangedAt: new Date(), lastError: null };
  console.log("[db] Event: reconnected");
});

function getDbStatus() {
  const realState = getMongooseState(mongoose.connection.readyState);
  return {
    state: realState,
    lastChangedAt: dbStatus.lastChangedAt,
    lastError: realState === "error" ? dbStatus.lastError : null,
  };
}

let mongodInstance = null;

async function autoSeedIfEmpty() {
  try {
    const RoleSkill = require("../models/RoleSkill.model");
    const Question = require("../models/Question.model");
    const User = require("../models/User.model");
    const bcryptjs = require("bcryptjs");

    const roleCount = await RoleSkill.countDocuments();
    if (roleCount === 0) {
      console.log("[db] Auto-seeding initial role skills...");
      const { seed: seedRoleSkills } = require("../../scripts/seedRoleSkills");
      if (typeof seedRoleSkills === "function") {
        await seedRoleSkills();
      }
    }

    const questionCount = await Question.countDocuments();
    if (questionCount === 0) {
      console.log("[db] Auto-seeding initial questions...");
      const { seed: seedQuestions } = require("../../scripts/seedQuestions");
      if (typeof seedQuestions === "function") {
        await seedQuestions();
      }
    }

    // Optional one-time admin bootstrap. No credentials live in the code: both values must be
    // supplied through the environment, and an existing account is NEVER modified.
    const adminEmail = (process.env.ADMIN_BOOTSTRAP_EMAIL || "").toLowerCase().trim();
    const adminPassword = process.env.ADMIN_BOOTSTRAP_PASSWORD || "";
    if (adminEmail && adminPassword) {
      const adminExists = await User.exists({ role: "admin" });
      const emailTaken = await User.exists({ email: adminEmail });
      if (!adminExists && !emailTaken) {
        await new User({
          name: process.env.ADMIN_BOOTSTRAP_NAME || "Administrator",
          email: adminEmail,
          password: adminPassword, // hashed by the model pre-save hook
          role: "admin",
          authProvider: "local",
          isEmailVerified: true,
          welcomeEmailSent: true,
        }).save();
        console.log("[db] Bootstrap administrator created from environment configuration.");
      }
    }
  } catch (err) {
    console.warn("[db] Auto-seed non-fatal note:", err.message);
  }

  // Non-blocking data upkeep: lookup keys for encrypted GitHub usernames.
  require("../models/User.model")
    .backfillGithubUsernameKeys()
    .then((n) => n && console.log(`[db] Backfilled GitHub username lookup keys for ${n} users`))
    .catch((e) => console.warn("[db] GitHub username key backfill skipped:", e.message));
}

const connectDB = async () => {
  if (!env.MONGODB_URI && env.NODE_ENV !== "production") {
    try {
      console.log("[db] No MONGODB_URI set. Starting In-Memory MongoDB server for development...");
      const { MongoMemoryServer } = require("mongodb-memory-server");
      mongodInstance = await MongoMemoryServer.create();
      const uri = mongodInstance.getUri();
      const conn = await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 10000,
        connectTimeoutMS: 15000,
      });
      console.log(`[db] Connected to In-Memory MongoDB: ${conn.connection.host}/${conn.connection.name}`);
      await autoSeedIfEmpty();
      return;
    } catch (memErr) {
      console.error("[db] Failed to start In-Memory MongoDB:", memErr.message);
      return;
    }
  }

  if (!env.MONGODB_URI) {
    console.error("[db] MONGODB_URI is not set — server will start without database connectivity");
    return;
  }

  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[db] Connecting to MongoDB (attempt ${attempt}/${maxRetries})...`);
      const conn = await mongoose.connect(env.MONGODB_URI, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 20000,
        socketTimeoutMS: 45000,
        maxPoolSize: 50, // Maximum number of connections in the pool
        minPoolSize: 10, // Minimum number of connections
        maxIdleTimeMS: 30000, // Close idle connections after 30s
      });
      console.log(`[db] Connected to MongoDB: ${conn.connection.host}/${conn.connection.name}`);
      await autoSeedIfEmpty();
      return;
    } catch (err) {
      console.warn(`[db] Connection attempt ${attempt} failed:`, err.message);
      if (attempt < maxRetries) {
        console.log("[db] Retrying in 2 seconds...");
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } else {
        console.error("[db] Could not connect to MongoDB Atlas after retries. Will keep trying in background...");
      }
    }
  }
};

module.exports = connectDB;
module.exports.getDbStatus = getDbStatus;
