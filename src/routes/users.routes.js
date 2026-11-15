const { Router } = require("express");
const verifyJWT = require("../middleware/auth.middleware");
const usersController = require("../controllers/users.controller");

const { stripHtmlBody } = require("../middleware/stripHtml.middleware");
const router = Router();

// --- Protected routes ---
router.patch("/me/profile", verifyJWT, stripHtmlBody(["name","bio","location","targetRole","department","batch","registerNumber","facultyMentor","githubUsername","linkedinUrl"]), usersController.updateProfile);

module.exports = router;
