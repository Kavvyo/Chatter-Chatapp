import mongoose from "mongoose";

const clientLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    trigger: {
      type: String,
      enum: ["daily_workmanager", "call_failure", "js_error", "manual"],
      default: "daily_workmanager",
    },
    appVersion: {
      type: String,
      default: "",
      maxlength: 32,
    },
    platform: {
      type: String,
      default: "android",
      maxlength: 24,
    },
    osVersion: {
      type: String,
      default: "",
      maxlength: 48,
    },
    deviceModel: {
      type: String,
      default: "",
      maxlength: 96,
    },
    reason: {
      type: String,
      default: "",
      maxlength: 120,
    },
    entries: {
      type: [String],
      default: [],
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    versionKey: false,
  }
);

// Auto-delete diagnostic logs after 7 days so MongoDB storage stays bounded
clientLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });
clientLogSchema.index({ userId: 1, createdAt: -1 });

const ClientLog = mongoose.model("ClientLog", clientLogSchema);

export default ClientLog;
