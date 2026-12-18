import mongoose from 'mongoose';

const callLogSchema = new mongoose.Schema(
    {
        callType: { type: String, enum: ["voice", "video"] },
        status: { type: String, enum: ["completed", "missed", "declined", "no_answer", "busy"] },
        durationSec: { type: Number, default: 0 },
        roomName: { type: String, default: null },
    },
    { _id: false }
);

const replyToSchema = new mongoose.Schema(
    {
        messageId: { type: String, default: null },
        senderId: { type: String, default: null },
        senderName: { type: String, default: null },
        text: { type: String, default: null },
        hasImage: { type: Boolean, default: false },
        isSticker: { type: Boolean, default: false },
        isVoice: { type: Boolean, default: false },
        voiceDurationMs: { type: Number, default: 0 },
    },
    { _id: false }
);

const messageSchema = new mongoose.Schema(
    {
        senderId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },
        receiverId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },
        participantsKey: {
            type: String,
            default: null,
        },
        seq: {
            type: Number,
            default: 0,
        },
        localId: {
            type: String,
            default: null,
        },
        text: {
            type: String
        },
        image: {
            type: String
        },
        delivered: {
            type: Boolean,
            default: false,
        },
        deliveredAt: {
            type: Date,
            default: null,
        },
        read: { 
            type: Boolean, 
            default: false 
        },
        isEdited: {
            type: Boolean,
            default: false,
        },
        editedAt: {
            type: Date,
            default: null,
        },
        isDeleted: {
            type: Boolean,
            default: false,
        },
        deletedAt: {
            type: Date,
            default: null,
        },
        replyTo: {
            type: replyToSchema,
            default: undefined,
        },
        callLog: {
            type: callLogSchema,
            default: undefined,
        },
        expiresAt: {
            type: Date,
            default: null,
        },
    },
    {timestamps: true}
);

messageSchema.index({ senderId: 1, receiverId: 1, createdAt: 1 });
messageSchema.index({ receiverId: 1, senderId: 1, createdAt: 1 });
messageSchema.index({ participantsKey: 1, seq: 1 });
messageSchema.index({ participantsKey: 1, createdAt: -1 });
messageSchema.index({ participantsKey: 1, updatedAt: 1 });
messageSchema.index(
    { senderId: 1, localId: 1 },
    { unique: true, partialFilterExpression: { localId: { $type: "string" } } }
);
messageSchema.index({ senderId: 1, receiverId: 1, read: 1 });
messageSchema.index({ receiverId: 1, senderId: 1, delivered: 1 });
messageSchema.index({ receiverId: 1, read: 1 });
messageSchema.index({ receiverId: 1, delivered: 1 });
messageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Message = mongoose.model("Message", messageSchema);
export default Message;
