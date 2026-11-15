const { Router } = require("express");
const rateLimit = require("express-rate-limit");

const verifyJWT = require("../middleware/auth.middleware");
const { stripHtmlBody } = require("../middleware/stripHtml.middleware");
const validateZod = require("../middleware/validateZod.middleware");
const { validatePasswordMiddleware } = require("../utils/passwordValidator");
const authController = require("../controllers/auth.controller");
const {
  registerSchema,
  loginSchema,
  updateProfileSchema,
  updatePreferencesSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} = require("../validators/auth.zod");

const router = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30, // Brute-force protection for login attempts
  skipSuccessfulRequests: true, // only failed attempts count: a class of students on one campus IP must not lock each other out
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many login attempts, please try again later" },
});

// Per-ACCOUNT failed-login limiter. The IP limiter above can be evaded by an
// attacker who rotates source addresses (botnets, or X-Forwarded-For when the
// app is reachable without the trusted proxy in front). Keying on the target
// email bounds guessing against any single account regardless of source IP.
const normalizeLoginEmail = (req) =>
  typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
const accountLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !normalizeLoginEmail(req),
  keyGenerator: (req) => `acct:${normalizeLoginEmail(req)}`,
  message: { success: false, message: "Too many login attempts, please try again later" },
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30, // Anti-spam protection for user registration
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many registration attempts, please try again later" },
});

const refreshLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150, // Token refresh limit
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many refresh attempts, please try again later" },
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 3, // 3 attempts per IP per 15 minutes (prevents email bombing)
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many password reset requests, please try again later" },
});

const verifyResetTokenLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many token verification attempts, please try again later",
  },
});

// --- Public routes ---

router.post("/register", registerLimiter, validatePasswordMiddleware('password'), validateZod(registerSchema), authController.register);

router.post("/login", loginLimiter, validateZod(loginSchema), accountLoginLimiter, authController.login);

router.post("/2fa/login", loginLimiter, authController.login2FA);

router.post("/google", loginLimiter, authController.googleLogin);

router.post("/github", loginLimiter, authController.githubLogin);

router.post("/refresh", refreshLimiter, authController.refreshToken);

router.post(
  "/forgot-password",
  forgotPasswordLimiter,
  validateZod(forgotPasswordSchema),
  authController.forgotPassword,
);

router.post("/reset-password", validatePasswordMiddleware('newPassword'), validateZod(resetPasswordSchema), authController.resetPassword);

router.get("/verify-reset-token", verifyResetTokenLimiter, authController.verifyResetTokenHandler);

// Email verification routes (public for the verify endpoint, protected for send/resend)
router.get("/verify-email/:token", authController.verifyEmail);

// --- Protected routes ---

router.post("/logout", verifyJWT, authController.logout);

router.get("/me", verifyJWT, authController.getMe);

router.patch("/me", verifyJWT, stripHtmlBody(["name","bio","location","targetRole","department","batch","registerNumber","facultyMentor","githubUsername","linkedinUrl"]), validateZod(updateProfileSchema), authController.updateProfile);

router.patch(
  "/me/preferences",
  verifyJWT,
  validateZod(updatePreferencesSchema),
  authController.updatePreferences,
);

router.post("/logout-all", verifyJWT, authController.logoutAll);
router.get("/export", verifyJWT, authController.exportUserData);
router.delete("/delete-account", verifyJWT, authController.deleteAccount);
router.post("/2fa/generate", verifyJWT, authController.generate2FA);
router.post("/2fa/verify", verifyJWT, authController.verify2FA);
router.post("/2fa/disable", verifyJWT, authController.disable2FA);

// Email verification (protected - requires login)
router.post("/send-verification", verifyJWT, authController.sendVerificationEmail);
router.post("/resend-verification", verifyJWT, authController.resendVerificationEmail);

module.exports = router;
