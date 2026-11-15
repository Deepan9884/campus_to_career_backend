const { Router } = require("express");
const rateLimit = require("express-rate-limit");
const verifyJWT = require("../middleware/auth.middleware");
const verifyRole = require("../middleware/role.middleware");
const { stripHtmlBody } = require("../middleware/stripHtml.middleware");
const drive = require("../controllers/drive.controller");

const router = Router();

const registerLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?._id?.toString() || req.ip,
  message: { success: false, message: "Too many registration attempts, please slow down" },
});

const TEXT_FIELDS = ["title", "company", "role", "description", "location", "ctc"];

router.use(verifyJWT);

// Students, mentors and admins can browse drives (students also get their eligibility).
router.get("/", drive.listDrives);
router.get("/me/registrations", verifyRole(["student"]), drive.myRegistrations);
router.get("/:id", drive.getDrive);

// Placement cell (mentors / admins) manage drives.
router.post("/", verifyRole(["mentor", "admin"]), stripHtmlBody(TEXT_FIELDS), drive.createDrive);
router.patch("/:id", verifyRole(["mentor", "admin"]), stripHtmlBody(TEXT_FIELDS), drive.updateDrive);
router.delete("/:id", verifyRole(["mentor", "admin"]), drive.deleteDrive);
router.get("/:id/registrations", verifyRole(["mentor", "admin"]), drive.listRegistrations);

// One-click registration (students only).
router.post("/:id/register", verifyRole(["student"]), registerLimiter, drive.registerForDrive);
router.delete("/:id/register", verifyRole(["student"]), registerLimiter, drive.withdrawRegistration);

module.exports = router;
