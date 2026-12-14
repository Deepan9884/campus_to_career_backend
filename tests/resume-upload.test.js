const mongoose = require("mongoose");
const { validationResult } = require("express-validator");
const Resume = require("../src/models/Resume.model");
const { uploadValidators } = require("../src/validators/resume.validators");

async function runValidators(body) {
  const req = { body };
  for (const middleware of uploadValidators) {
    await middleware.run(req);
  }
  return validationResult(req);
}

describe("Resume Upload Validation & Model", () => {
  test("Resume model allows empty extractedText when status is failed", () => {
    const failedResume = new Resume({
      user: new mongoose.Types.ObjectId(),
      filename: "scanned.pdf",
      extractedText: "",
      status: "failed",
      errorMessage: "Extracted text is too short",
    });

    const err = failedResume.validateSync();
    expect(err).toBeUndefined();
  });

  test("Resume model still requires extractedText when status is not failed", () => {
    const processingResume = new Resume({
      user: new mongoose.Types.ObjectId(),
      filename: "resume.pdf",
      extractedText: "",
      status: "processing",
    });

    const err = processingResume.validateSync();
    expect(err).toBeDefined();
    expect(err.errors.extractedText).toBeDefined();
  });

  test("uploadValidators accepts empty, standard, and custom tech targetRole values", async () => {
    for (const role of [undefined, "", "Full Stack Developer", "C++ Developer", "C# / .NET Engineer"]) {
      const result = await runValidators(role === undefined ? {} : { targetRole: role });
      expect(result.isEmpty()).toBe(true);
    }
  });
});
