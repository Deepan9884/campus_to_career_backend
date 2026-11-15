const mongoose = require("mongoose");
const PlacementDrive = require("../models/PlacementDrive.model");
const DriveRegistration = require("../models/DriveRegistration.model");
const User = require("../models/User.model");
const asyncHandler = require("../utils/asyncHandler");
const ApiError = require("../utils/ApiError");
const ApiResponse = require("../utils/ApiResponse");
const { calculateStudentReadiness } = require("../services/careerReadiness.service");
const { decrypt, isEncrypted } = require("../services/encryption.service");

const STAFF = ["mentor", "admin"];
const MODES = ["on-campus", "virtual", "off-campus"];
const STATUSES = ["open", "closed", "cancelled"];

const isStaff = (user) => STAFF.includes(user?.role);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function assertObjectId(id, what = "Drive") {
  if (typeof id !== "string" || !mongoose.Types.ObjectId.isValid(id)) throw ApiError.notFound(`${what} not found`);
}

/* ---------- input validation (type-strict: anything unexpected is a 400, never a 500) ---------- */
function str(body, key, { required = false, max = 200 } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw ApiError.badRequest(`${key} is required`);
    return undefined;
  }
  if (typeof v !== "string") throw ApiError.badRequest(`${key} must be a string`);
  const t = v.trim();
  if (required && !t) throw ApiError.badRequest(`${key} is required`);
  if (t.length > max) throw ApiError.badRequest(`${key} must be at most ${max} characters`);
  return t;
}
function date(body, key, { required = false } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === "") {
    if (required) throw ApiError.badRequest(`${key} is required`);
    return undefined;
  }
  if (typeof v !== "string" && typeof v !== "number") throw ApiError.badRequest(`${key} must be a date`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest(`${key} must be a valid date`);
  return d;
}
function num(body, key, { min, max, integer = false } = {}) {
  const v = body[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw ApiError.badRequest(`${key} must be a number`);
  if ((min !== undefined && v < min) || (max !== undefined && v > max)) throw ApiError.badRequest(`${key} must be between ${min} and ${max}`);
  if (integer && !Number.isInteger(v)) throw ApiError.badRequest(`${key} must be a whole number`);
  return v;
}
function strList(body, key) {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== "string" || x.length > 100)) {
    throw ApiError.badRequest(`${key} must be a list of short strings`);
  }
  return [...new Set(v.map((x) => x.trim()).filter(Boolean))];
}
function oneOf(body, key, allowed) {
  const v = body[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !allowed.includes(v)) throw ApiError.badRequest(`${key} must be one of: ${allowed.join(", ")}`);
  return v;
}

function readDriveInput(body, { partial }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw ApiError.badRequest("Invalid request body");
  const out = {
    title: str(body, "title", { required: !partial }),
    company: str(body, "company", { required: !partial }),
    role: str(body, "role"),
    description: str(body, "description", { max: 5000 }),
    location: str(body, "location"),
    ctc: str(body, "ctc", { max: 100 }),
    mode: oneOf(body, "mode", MODES),
    status: partial ? oneOf(body, "status", STATUSES) : undefined,
    driveDate: date(body, "driveDate", { required: !partial }),
    registrationDeadline: date(body, "registrationDeadline", { required: !partial }),
    minReadinessScore: num(body, "minReadinessScore", { min: 0, max: 100 }),
    maxRegistrations: num(body, "maxRegistrations", { min: 1, max: 100000, integer: true }),
    eligibleDepartments: strList(body, "eligibleDepartments"),
    eligibleBatches: strList(body, "eligibleBatches"),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/* ---------- eligibility ---------- */
function eligibilityFor(drive, user, readiness) {
  const reasons = [];
  const now = Date.now();
  if (drive.status !== "open") reasons.push(`Registration is ${drive.status}`);
  if (new Date(drive.registrationDeadline).getTime() < now) reasons.push("The registration deadline has passed");
  if (typeof readiness === "number" && readiness < (drive.minReadinessScore ?? 0)) {
    reasons.push(`Requires a Career Readiness Score of ${drive.minReadinessScore}% (yours: ${readiness}%)`);
  }
  const dept = String(user?.profile?.department || "").trim().toLowerCase();
  if (drive.eligibleDepartments?.length && !drive.eligibleDepartments.some((d) => d.toLowerCase() === dept)) {
    reasons.push(`Open to departments: ${drive.eligibleDepartments.join(", ")}`);
  }
  const batch = String(user?.profile?.batch || "").trim().toLowerCase();
  if (drive.eligibleBatches?.length && !drive.eligibleBatches.some((b) => b.toLowerCase() === batch)) {
    reasons.push(`Open to batches: ${drive.eligibleBatches.join(", ")}`);
  }
  if (drive.maxRegistrations && drive.registrationCount >= drive.maxRegistrations) reasons.push("All seats are taken");
  return { eligible: reasons.length === 0, reasons, readinessScore: readiness };
}

// Department/batch are read fresh: the auth middleware caches req.user for up to 30 s.
async function eligibilityProfile(userId) {
  return (await User.findById(userId).select("profile.department profile.batch").lean()) || {};
}

async function readinessOf(userId) {
  try {
    const r = await calculateStudentReadiness(userId);
    return typeof r?.overall === "number" ? r.overall : 0;
  } catch {
    return 0;
  }
}

async function loadDrive(id) {
  assertObjectId(id);
  const drive = await PlacementDrive.findById(id);
  if (!drive) throw ApiError.notFound("Drive not found");
  return drive;
}

function assertCanManage(drive, user) {
  if (user.role === "admin") return;
  if (user.role === "mentor" && String(drive.createdBy) === String(user._id)) return;
  throw ApiError.forbidden("Only the drive's creator or an admin can change it");
}

/* ---------- handlers ---------- */

// GET /drives?status=open|closed|cancelled|all&q=&page=&limit=
const listDrives = asyncHandler(async (req, res) => {
  const { status, q } = req.query;
  const page = Math.max(1, Math.min(1000, parseInt(typeof req.query.page === "string" ? req.query.page : "1", 10) || 1));
  const limit = Math.max(1, Math.min(100, parseInt(typeof req.query.limit === "string" ? req.query.limit : "20", 10) || 20));
  const filter = {};
  if (typeof status === "string" && STATUSES.includes(status)) filter.status = status;
  else if (status !== "all" || !isStaff(req.user)) filter.status = { $ne: "cancelled" };
  if (typeof q === "string" && q.trim()) {
    const rx = new RegExp(escapeRegex(q.trim().slice(0, 100)), "i");
    filter.$or = [{ title: rx }, { company: rx }, { role: rx }];
  }

  // Students see drives that have not happened yet, soonest registration deadline first;
  // staff see everything by drive date.
  const student = !isStaff(req.user);
  if (student) filter.driveDate = { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) };
  const sort = student ? { registrationDeadline: 1, _id: 1 } : { driveDate: 1, _id: 1 };

  const [items, total] = await Promise.all([
    PlacementDrive.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
    PlacementDrive.countDocuments(filter),
  ]);

  let data = items;
  if (req.user.role === "student") {
    const [readiness, me] = await Promise.all([readinessOf(req.user._id), eligibilityProfile(req.user._id)]);
    const regs = await DriveRegistration.find({ student: req.user._id, drive: { $in: items.map((d) => d._id) } }).lean();
    const byDrive = new Map(regs.map((r) => [String(r.drive), r]));
    data = items.map((d) => {
      const reg = byDrive.get(String(d._id));
      return { ...d, myRegistration: reg ? { status: reg.status, registeredAt: reg.registeredAt } : null, eligibility: eligibilityFor(d, me, readiness) };
    });
  }
  return ApiResponse.success({ items: data, page, limit, total }).send(res);
});

// GET /drives/:id
const getDrive = asyncHandler(async (req, res) => {
  const drive = await loadDrive(req.params.id);
  if (drive.status === "cancelled" && !isStaff(req.user)) throw ApiError.notFound("Drive not found");
  const out = drive.toObject();
  if (req.user.role === "student") {
    const reg = await DriveRegistration.findOne({ drive: drive._id, student: req.user._id }).lean();
    out.myRegistration = reg ? { status: reg.status, registeredAt: reg.registeredAt } : null;
    const [readiness, me] = await Promise.all([readinessOf(req.user._id), eligibilityProfile(req.user._id)]);
    out.eligibility = eligibilityFor(drive, me, readiness);
  }
  return ApiResponse.success(out).send(res);
});

// POST /drives  (mentor/admin)
const createDrive = asyncHandler(async (req, res) => {
  const input = readDriveInput(req.body, { partial: false });
  if (input.registrationDeadline > input.driveDate) throw ApiError.badRequest("registrationDeadline must be on or before driveDate");
  const drive = await PlacementDrive.create({ ...input, createdBy: req.user._id });
  return ApiResponse.created(drive, "Placement drive created").send(res);
});

// PATCH /drives/:id  (creator mentor or admin)
const updateDrive = asyncHandler(async (req, res) => {
  const drive = await loadDrive(req.params.id);
  assertCanManage(drive, req.user);
  const input = readDriveInput(req.body, { partial: true });
  Object.assign(drive, input);
  if (drive.registrationDeadline > drive.driveDate) throw ApiError.badRequest("registrationDeadline must be on or before driveDate");
  await drive.save();
  return ApiResponse.success(drive, "Placement drive updated").send(res);
});

// DELETE /drives/:id  (creator mentor or admin) — removes the drive and its registrations
const deleteDrive = asyncHandler(async (req, res) => {
  const drive = await loadDrive(req.params.id);
  assertCanManage(drive, req.user);
  await Promise.all([DriveRegistration.deleteMany({ drive: drive._id }), PlacementDrive.deleteOne({ _id: drive._id })]);
  return ApiResponse.success(null, "Placement drive deleted").send(res);
});

// POST /drives/:id/register  (student, one click)
const registerForDrive = asyncHandler(async (req, res) => {
  const drive = await loadDrive(req.params.id);
  if (drive.status === "cancelled") throw ApiError.notFound("Drive not found");
  const existing = await DriveRegistration.findOne({ drive: drive._id, student: req.user._id });
  if (existing && existing.status === "registered") throw ApiError.conflict("You are already registered for this drive");

  const [readiness, me] = await Promise.all([readinessOf(req.user._id), eligibilityProfile(req.user._id)]);
  const elig = eligibilityFor(drive, me, readiness);
  if (!elig.eligible) {
    const err = ApiError.forbidden(`Not eligible: ${elig.reasons.join("; ")}`);
    err.errors = elig.reasons;
    throw err;
  }

  // Seat-limited drives: reserve the seat atomically before writing the registration.
  const seatFilter = { _id: drive._id, status: "open" };
  if (drive.maxRegistrations) seatFilter.registrationCount = { $lt: drive.maxRegistrations };
  const reserved = await PlacementDrive.updateOne(seatFilter, { $inc: { registrationCount: 1 } });
  if (!reserved.modifiedCount) throw ApiError.conflict("Registration just closed or all seats are taken");

  try {
    const reg = existing
      ? Object.assign(existing, { status: "registered", registeredAt: new Date(), withdrawnAt: null, readinessAtRegistration: readiness })
      : new DriveRegistration({ drive: drive._id, student: req.user._id, readinessAtRegistration: readiness });
    await reg.save();
    return ApiResponse.created({ driveId: drive._id, status: reg.status, registeredAt: reg.registeredAt, readinessAtRegistration: readiness }, "Registered for the drive").send(res);
  } catch (err) {
    await PlacementDrive.updateOne({ _id: drive._id }, { $inc: { registrationCount: -1 } });
    if (err && err.code === 11000) throw ApiError.conflict("You are already registered for this drive");
    throw err;
  }
});

// DELETE /drives/:id/register  (student withdraws before the deadline)
const withdrawRegistration = asyncHandler(async (req, res) => {
  const drive = await loadDrive(req.params.id);
  if (new Date(drive.registrationDeadline).getTime() < Date.now()) throw ApiError.badRequest("The registration deadline has passed");
  const reg = await DriveRegistration.findOneAndUpdate(
    { drive: drive._id, student: req.user._id, status: "registered" },
    { $set: { status: "withdrawn", withdrawnAt: new Date() } },
    { new: true },
  );
  if (!reg) throw ApiError.notFound("You are not registered for this drive");
  await PlacementDrive.updateOne({ _id: drive._id, registrationCount: { $gt: 0 } }, { $inc: { registrationCount: -1 } });
  return ApiResponse.success({ driveId: drive._id, status: reg.status }, "Registration withdrawn").send(res);
});

// GET /drives/me/registrations  (student)
const myRegistrations = asyncHandler(async (req, res) => {
  const regs = await DriveRegistration.find({ student: req.user._id }).sort({ registeredAt: -1 }).populate("drive").lean();
  return ApiResponse.success(regs.filter((r) => r.drive)).send(res);
});

// GET /drives/:id/registrations  (admin: all; drive creator: all; other mentors: their mentees only)
const listRegistrations = asyncHandler(async (req, res) => {
  const drive = await loadDrive(req.params.id);
  const filter = { drive: drive._id };
  const fullView = req.user.role === "admin" || String(drive.createdBy) === String(req.user._id);
  if (!fullView) {
    const mentees = await User.find({ assignedMentor: req.user._id }).select("_id").lean();
    filter.student = { $in: mentees.map((m) => m._id) };
  }
  const regs = await DriveRegistration.find(filter)
    .sort({ registeredAt: 1 })
    .populate("student", "name email profile.department profile.batch")
    .lean();
  // Names are encrypted at rest; lean populate bypasses the model's decrypt hooks.
  for (const r of regs) {
    if (r.student && typeof r.student.name === "string" && isEncrypted(r.student.name)) {
      try {
        const dec = decrypt(r.student.name);
        r.student.name = isEncrypted(dec) ? "Student" : dec;
      } catch {
        r.student.name = "Student";
      }
    }
  }
  return ApiResponse.success({ drive: { _id: drive._id, title: drive.title, company: drive.company }, scope: fullView ? "all" : "mentees", registrations: regs }).send(res);
});

module.exports = {
  listDrives,
  getDrive,
  createDrive,
  updateDrive,
  deleteDrive,
  registerForDrive,
  withdrawRegistration,
  myRegistrations,
  listRegistrations,
  eligibilityFor,
};
