import mongoose from "mongoose";
import { getConversationPairKey } from "./conversationClear.model.js";

const deletedTombstoneSchema = new mongoose.Schema(
  {
    messageId: { type: String, required: true },
    deletedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const conversationSchema = new mongoose.Schema(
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
    lastSeq: {
      type: Number,
      default: 0,
    },
    lastMessageAt: {
      type: Date,
      default: null,
    },
    // Bounded tombstone log of recent single-message deletions so delta sync
    // can remove deleted messages on reconnecting clients without keeping content.
    deletedTombstones: {
      type: [deletedTombstoneSchema],
      default: [],
    },
  },
  { timestamps: true }
);

conversationSchema.index({ participants: 1, lastMessageAt: -1 });

export { getConversationPairKey };

const Conversation = mongoose.model("Conversation", conversationSchema);
export default Conversation;
