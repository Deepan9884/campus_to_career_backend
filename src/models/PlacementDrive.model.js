const mongoose = require("mongoose");

/**
 * Campus placement / recruitment drive (spec §3.13 "Events & Placement Drives Portal").
 * Created by mentors/admins (placement cell); students register with one click when
 * they meet the eligibility rules (minimum Career Readiness Score, department, batch).
 */
const placementDriveSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true, maxlength: 200 },
    company: { type: String, required: true, trim: true, maxlength: 200 },
    role: { type: String, trim: true, maxlength: 200, default: "" },
    description: { type: String, trim: true, maxlength: 5000, default: "" },
    location: { type: String, trim: true, maxlength: 200, default: "" },
    mode: { type: String, enum: ["on-campus", "virtual", "off-campus"], default: "on-campus" },
    ctc: { type: String, trim: true, maxlength: 100, default: "" },
    driveDate: { type: Date, required: true },
    registrationDeadline: { type: Date, required: true },
    minReadinessScore: { type: Number, min: 0, max: 100, default: 75 },
    eligibleDepartments: { type: [String], default: [] },
    eligibleBatches: { type: [String], default: [] },
    maxRegistrations: { type: Number, min: 1, default: null },
    status: { type: String, enum: ["open", "closed", "cancelled"], default: "open", index: true },
    registrationCount: { type: Number, default: 0, min: 0 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  },
  { timestamps: true },
);

placementDriveSchema.index({ status: 1, driveDate: 1 });

module.exports = mongoose.models.PlacementDrive || mongoose.model("PlacementDrive", placementDriveSchema);
