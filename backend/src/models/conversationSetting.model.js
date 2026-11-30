import mongoose from "mongoose";

export const ALLOWED_DISAPPEAR_DURATIONS_MS = new Set([
  0,
  60 * 60 * 1000,       // 1 hour
  5 * 60 * 60 * 1000,   // 5 hours
  24 * 60 * 60 * 1000,  // 24 hours
]);

const conversationSettingSchema = new mongoose.Schema(
  {
    participantsKey: {
      type: String,
      required: true,
      unique: true,
    },
    participants: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },
    ],
    disappearAfterMs: {
      type: Number,
      default: 0,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

conversationSettingSchema.index({ participants: 1 });

const ConversationSetting = mongoose.model("ConversationSetting", conversationSettingSchema);
export default ConversationSetting;
