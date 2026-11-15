/**
 * Automatic 24-hour coding-profile synchronisation.
 *
 * - With Redis: a BullMQ job scheduler ("profile-sync", every 24 h) enqueues a sync
 *   job that any worker instance picks up (one run per interval cluster-wide).
 * - Without Redis: an in-process hourly timer syncs profiles that are > 24 h old
 *   (single-instance deployments).
 * Each profile is fetched in isolation: one platform failing never stops the run.
 */
const mongoose = require("mongoose");
const { Queue, Worker } = require("bullmq");
const CodingProfile = require("../models/CodingProfile.model");
const { PLATFORM_TO_FETCHER } = require("./coding/fetchers");

const DAY_MS = 24 * 60 * 60 * 1000;
const QUEUE = "profile-sync";
const SCHEDULER_ID = "daily-coding-profile-sync";

let queue = null;
let worker = null;
let timer = null;
let running = false;

/** Re-fetch stats for profiles last synced more than `olderThanMs` ago. */
async function syncStaleCodingProfiles({ olderThanMs = DAY_MS, limit = 500, concurrency = 4 } = {}) {
  if (mongoose.connection.readyState !== 1) return { skipped: "db-not-connected" };
  if (running) return { skipped: "already-running" };
  running = true;
  const summary = { checked: 0, updated: 0, failed: 0 };
  try {
    const cutoff = new Date(Date.now() - olderThanMs);
    const stale = await CodingProfile.find({
      platform: { $in: Object.keys(PLATFORM_TO_FETCHER) },
      username: { $nin: [null, ""] },
      $or: [{ lastFetchedAt: null }, { lastFetchedAt: { $lt: cutoff } }],
    })
      .sort({ lastFetchedAt: 1 })
      .limit(limit)
      .select("_id platform username")
      .lean();

    let i = 0;
    const next = async () => {
      while (i < stale.length) {
        const p = stale[i++];
        summary.checked++;
        try {
          const stats = await PLATFORM_TO_FETCHER[p.platform](p.username);
          await CodingProfile.updateOne({ _id: p._id }, { $set: { cachedStats: stats, lastFetchedAt: new Date() } });
          summary.updated++;
        } catch (err) {
          summary.failed++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, next));
    if (summary.checked) console.log(`[ProfileSync] checked=${summary.checked} updated=${summary.updated} failed=${summary.failed}`);
    return summary;
  } finally {
    running = false;
  }
}

function startInProcessTimer() {
  if (timer) return;
  timer = setInterval(() => syncStaleCodingProfiles().catch(() => {}), 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  console.log("[ProfileSync] Redis unavailable — using in-process hourly check for profiles older than 24h");
}

/**
 * Register the scheduler. Uses the shared BullMQ connection when Redis is reachable,
 * otherwise falls back to the in-process timer. Never throws.
 */
async function startProfileSyncScheduler() {
  if (process.env.NODE_ENV === "test" || process.env.PROFILE_SYNC_DISABLED === "1") return { mode: "disabled" };
  const { connection } = require("./queue.service");
  try {
    if (connection.status !== "ready") {
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("redis not ready")), 3000);
        connection.once("ready", () => { clearTimeout(t); resolve(); });
      });
    }
    queue = new Queue(QUEUE, { connection });
    await queue.upsertJobScheduler(SCHEDULER_ID, { every: DAY_MS }, { name: "sync-stale-profiles", data: {} });
    worker = new Worker(QUEUE, async (job) => syncStaleCodingProfiles(job.data || {}), { connection, concurrency: 1 });
    worker.on("error", () => {});
    console.log("[ProfileSync] BullMQ job scheduler registered (every 24h)");
    return { mode: "bullmq" };
  } catch {
    startInProcessTimer();
    return { mode: "in-process" };
  }
}

async function stopProfileSyncScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  await Promise.allSettled([worker?.close(), queue?.close()]);
  worker = null;
  queue = null;
}

module.exports = {
  syncStaleCodingProfiles,
  startProfileSyncScheduler,
  stopProfileSyncScheduler,
  PROFILE_SYNC_QUEUE: QUEUE,
  PROFILE_SYNC_SCHEDULER_ID: SCHEDULER_ID,
};
