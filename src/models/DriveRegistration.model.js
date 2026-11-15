const mongoose = require("mongoose");

/** A student's registration for a placement drive (one per student per drive). */
const driveRegistrationSchema = new mongoose.Schema(
  {
    drive: { type: mongoose.Schema.Types.ObjectId, ref: "PlacementDrive", required: true, index: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    status: { type: String, enum: ["registered", "withdrawn"], default: "registered" },
    readinessAtRegistration: { type: Number, min: 0, max: 100, default: null },
    registeredAt: { type: Date, default: Date.now },
    withdrawnAt: { type: Date, default: null },
  },
  { timestamps: true },
);

driveRegistrationSchema.index({ drive: 1, student: 1 }, { unique: true });

module.exports =
  mongoose.models.DriveRegistration || mongoose.model("DriveRegistration", driveRegistrationSchema);
