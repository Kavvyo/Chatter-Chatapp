import mongoose from "mongoose";

export const VOICE_CLOUD_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days temporary cloud retention

const pendingVoiceSchema = new mongoose.Schema(
  {
    to: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    from: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    messageId: {
      type: String,
      required: true,
      unique: true,
    },
    durationMs: {
      type: Number,
      default: 0,
    },
    waveform: {
      type: [Number],
      default: [],
    },
    mimeType: {
      type: String,
      default: "audio/mp4",
    },
    audioBuffer: {
      type: Buffer,
      default: null,
    },
    sizeBytes: {
      type: Number,
      default: 0,
    },
    replyTo: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    status: {
      type: String,
      enum: ["pending", "expired"],
      default: "pending",
      index: true,
    },
    expiredNotified: {
      type: Boolean,
      default: false,
    },
    clientCreatedAt: {
      type: String,
      default: () => new Date().toISOString(),
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    cloudExpiresAt: {
      type: Date,
      default: () => new Date(Date.now() + VOICE_CLOUD_TTL_MS),
      index: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: 60 * 60 * 24 * 30, // Auto-clean uncollected expired stubs after 30 days
    },
  },
  { versionKey: false }
);

pendingVoiceSchema.index({ to: 1, status: 1, createdAt: 1 });
pendingVoiceSchema.index({ from: 1, status: 1, expiredNotified: 1 });
pendingVoiceSchema.index({ from: 1, to: 1 });
pendingVoiceSchema.index({ status: 1, cloudExpiresAt: 1 });
pendingVoiceSchema.index({ expiresAt: 1 }, { sparse: true });

const PendingVoice = mongoose.model("PendingVoice", pendingVoiceSchema);

export default PendingVoice;
