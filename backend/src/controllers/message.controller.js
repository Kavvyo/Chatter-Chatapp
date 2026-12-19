import User from "../models/user.model.js";
import Message from '../models/message.model.js'
import cloudinary, {
    isTrustedCloudinaryUrl,
    uploadChatImageBuffer,
    uploadChatImageDataUri,
} from "../lib/cloudinary.js";
import { getReciverSocketId, hasForegroundMobileSocket, io } from "../lib/socket.js";
import Friendship from "../models/friendships.model.js";
import mongoose from "mongoose";
import { checkAreFriends } from "../lib/friendshipCache.js";
import { resolveLinkPreview } from "../lib/linkPreview.js";
import {
    acknowledgeMessagesDelivered,
    createDurableMessage,
    markConversationReadFast,
    markMessagesDelivered,
    purgeExpiredMessagesNow,
    getDisappearDurationMs,
    setDisappearCache,
    cancelPendingForConversation,
    cancelPendingForUser,
    cancelPendingMessageById,
    updatePendingMessageText,
    getPendingMessagesForUser,
    deleteSingleMessageBySender,
    recordDeletedTombstone,
    runWithMessageIdempotency,
    primePairSeq,
} from "../lib/messageService.js";
import Conversation from "../models/conversation.model.js";
import ConversationClear, { getConversationPairKey } from "../models/conversationClear.model.js";
import ConversationSetting, { ALLOWED_DISAPPEAR_DURATIONS_MS } from "../models/conversationSetting.model.js";
import {
    cleanupPendingStickersForPair,
    cleanupPendingStickersForUser,
    getLatestPendingStickersForUser,
    relayOrQueueSticker,
} from "../lib/stickerRelay.js";
import PendingSticker from "../models/pendingSticker.model.js";
import {
    acknowledgePendingVoice,
    cleanupPendingVoicesForPair,
    cleanupPendingVoicesForUser,
    deleteVoiceMessageEverywhere,
    extractBinaryBuffer,
    getLatestPendingVoicesForUser,
    relayOrQueueVoice,
} from "../lib/voiceRelay.js";
import PendingVoice from "../models/pendingVoice.model.js";
import { sendNewMessagePush, sendVoiceMessagePush } from "../lib/pushNotifications.js";
import { getUserPrivacy, sanitizeUserForPeer } from "../lib/privacy.js";
import { getBlockedPeerIdsForUser, isBlockedBetween, toObjectIdList } from "../lib/block.helper.js";
import { BoundedTtlCache } from "../lib/lruCache.js";

export const getUserForSidebar = async (req, res) => {
    try {
        const loggedInUserId = req.user._id;
        const blockedSet = await getBlockedPeerIdsForUser(loggedInUserId);
        const excludedIds = [loggedInUserId, ...toObjectIdList(blockedSet)];
        const filterdUsers = await User.find({
            _id: { $nin: excludedIds },
            isPublic: { $ne: false },
        }).select("-password");
        res.status(200).json(filterdUsers.map(sanitizeUserForPeer));
    } catch (error) {
        console.log('Error in getUserForSidebar: ', error.message);
        res.status(500).json({message: 'Internal Server Error'});
    }
}

export const getMessages = async (req, res) => {
    try {
        const { id: userToChatId } = req.params;
        const { after, afterSeq, updatedAfter, before, limit } = req.query;
        const myId = req.user._id;
        // Capture snapshot watermark BEFORE running any DB queries so concurrent writes are never skipped
        const now = new Date();
        const serverNowIso = now.toISOString();

        if (!mongoose.Types.ObjectId.isValid(userToChatId)) {
            return res.status(400).json({ message: "Invalid peer id" });
        }

        if (await isBlockedBetween(myId, userToChatId)) {
            return res.status(403).json({ message: "This user is unavailable.", blocked: true });
        }

        // Background delivery confirmation + throttled expired purge
        markMessagesDelivered(myId, io, userToChatId);
        purgeExpiredMessagesNow();

        const pairKey = getConversationPairKey(myId, userToChatId);
        const baseFilter = {
            $or: [
                { senderId: myId, receiverId: userToChatId },
                { senderId: userToChatId, receiverId: myId },
            ],
            $and: [
                {
                    $or: [
                        { expiresAt: null },
                        { expiresAt: { $exists: false } },
                        { expiresAt: { $gt: now } },
                    ],
                },
            ],
        };

        const parsedUpdatedAfter =
            typeof updatedAfter === "string" && updatedAfter.trim()
                ? new Date(updatedAfter)
                : null;
        const hasValidUpdatedAfter = Boolean(
            parsedUpdatedAfter && !Number.isNaN(parsedUpdatedAfter.getTime())
        );

        // Helper: extract single-message delete tombstones from Conversation doc in memory (0ms)
        const extractDeletedIds = (convDoc) => {
            if (!hasValidUpdatedAfter || !Array.isArray(convDoc?.deletedTombstones)) return [];
            return convDoc.deletedTombstones
                .filter(
                    (t) =>
                        t?.messageId &&
                        t?.deletedAt &&
                        new Date(t.deletedAt).getTime() > parsedUpdatedAfter.getTime()
                )
                .map((t) => t.messageId.toString());
        };

        const queryUpdatedMessages = () =>
            hasValidUpdatedAfter
                ? Message.find({
                      participantsKey: pairKey,
                      updatedAt: { $gte: parsedUpdatedAfter },
                      $or: [
                          { expiresAt: null },
                          { expiresAt: { $exists: false } },
                          { expiresAt: { $gt: now } },
                      ],
                  })
                      .sort({ updatedAt: 1, _id: 1 })
                      .limit(200)
                      .lean()
                : Promise.resolve([]);

        // Strip any empty/default callLog stub left by earlier Mongoose schema defaults and
        // clear stale fields on soft-deleted messages.
        const sanitizeLeanMessages = (list) => {
            if (!Array.isArray(list)) return [];
            for (const doc of list) {
                if (!doc) continue;
                if (doc.isDeleted) {
                    delete doc.text;
                    delete doc.image;
                    delete doc.replyTo;
                    delete doc.callLog;
                    delete doc.isEdited;
                    delete doc.editedAt;
                    continue;
                }
                if (doc.callLog && (!doc.callLog.callType || !doc.callLog.status)) {
                    delete doc.callLog;
                }
            }
            return list;
        };

        // Preferred gap-free delta sync via monotonic per-conversation `afterSeq`
        const parsedAfterSeq =
            typeof afterSeq === "string" && afterSeq.trim() !== ""
                ? Number.parseInt(afterSeq, 10)
                : NaN;
        if (!Number.isNaN(parsedAfterSeq) && parsedAfterSeq >= 0) {
            const [deltaMessages, updatedMessages, clearDoc, convDoc, disappearAfterMs, peerPrivacy] =
                await Promise.all([
                    Message.find({
                        participantsKey: pairKey,
                        seq: { $gt: parsedAfterSeq },
                        $or: [
                            { expiresAt: null },
                            { expiresAt: { $exists: false } },
                            { expiresAt: { $gt: now } },
                        ],
                    })
                        .sort({ seq: 1, createdAt: 1, _id: 1 })
                        .limit(250)
                        .lean(),
                    queryUpdatedMessages(),
                    ConversationClear.findOne({ participantsKey: pairKey })
                        .select("clearedAt")
                        .lean(),
                    Conversation.findOne({ participantsKey: pairKey })
                        .select("lastSeq deletedTombstones")
                        .lean(),
                    getDisappearDurationMs(myId, userToChatId),
                    getUserPrivacy(userToChatId),
                ]);

            primePairSeq(pairKey, convDoc?.lastSeq);
            const deletedIds = extractDeletedIds(convDoc);
            const cleanDelta = sanitizeLeanMessages(deltaMessages);
            const hasMore = cleanDelta.length === 250;
            const lastDeltaSeq = cleanDelta.length > 0 ? Number(cleanDelta[cleanDelta.length - 1]?.seq) || parsedAfterSeq : parsedAfterSeq;

            return res.status(200).json({
                messages: cleanDelta,
                updatedMessages: sanitizeLeanMessages(updatedMessages),
                deletedIds,
                lastSeq: Number(convDoc?.lastSeq) || 0,
                hasMore,
                nextAfterSeq: lastDeltaSeq,
                clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                disappearAfterMs,
                peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                serverNow: serverNowIso,
            });
        }

        // Backward-compatible incremental delta sync via `after=<ISO>` (with >= 1ms overlap safety handled by client dedupe)
        if (typeof after === "string" && after.trim()) {
            const afterDate = new Date(after);
            if (!Number.isNaN(afterDate.getTime())) {
                // Subtract 1ms so same-millisecond sibling messages are NEVER skipped across cursors
                const safeAfterDate = new Date(afterDate.getTime() - 1);
                if (req.query.syncMeta === "1") {
                    const [
                        deltaMessages,
                        updatedMessages,
                        clearDoc,
                        convDoc,
                        serverCount,
                        disappearAfterMs,
                        peerPrivacy,
                    ] = await Promise.all([
                        Message.find({
                            ...baseFilter,
                            createdAt: { $gt: safeAfterDate },
                        })
                            .sort({ createdAt: 1, _id: 1 })
                            .limit(250)
                            .lean(),
                        queryUpdatedMessages(),
                        ConversationClear.findOne({ participantsKey: pairKey })
                            .select("clearedAt")
                            .lean(),
                        Conversation.findOne({ participantsKey: pairKey })
                            .select("lastSeq deletedTombstones")
                            .lean(),
                        Message.countDocuments(baseFilter),
                        getDisappearDurationMs(myId, userToChatId),
                        getUserPrivacy(userToChatId),
                    ]);

                    primePairSeq(pairKey, convDoc?.lastSeq);
                    const deletedIds = extractDeletedIds(convDoc);

                    return res.status(200).json({
                        messages: sanitizeLeanMessages(deltaMessages),
                        updatedMessages: sanitizeLeanMessages(updatedMessages),
                        deletedIds,
                        lastSeq: Number(convDoc?.lastSeq) || 0,
                        clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                        serverCount,
                        disappearAfterMs,
                        peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                        serverNow: serverNowIso,
                    });
                }

                const deltaMessages = await Message.find({
                    ...baseFilter,
                    createdAt: { $gt: safeAfterDate },
                })
                    .sort({ createdAt: 1, _id: 1 })
                    .limit(250)
                    .lean();
                return res.status(200).json(sanitizeLeanMessages(deltaMessages));
            }
        }

        // Paginated older slice or initial recent page
        const parsedLimit = Number.parseInt(limit, 10);
        if (!Number.isNaN(parsedLimit) && parsedLimit > 0) {
            const safeLimit = Math.min(parsedLimit, 200);
            const queryFilter = { ...baseFilter };

            if (typeof before === "string" && before.trim()) {
                const beforeDate = new Date(before);
                if (!Number.isNaN(beforeDate.getTime())) {
                    queryFilter.createdAt = { $lt: beforeDate };
                }
            }

            if (req.query.syncMeta === "1" && !before) {
                const [recentDesc, clearDoc, convDoc, disappearAfterMs, peerPrivacy] = await Promise.all([
                    Message.find(queryFilter).sort({ createdAt: -1, _id: -1 }).limit(safeLimit).lean(),
                    ConversationClear.findOne({ participantsKey: pairKey })
                        .select("clearedAt")
                        .lean(),
                    Conversation.findOne({ participantsKey: pairKey })
                        .select("lastSeq")
                        .lean(),
                    getDisappearDurationMs(myId, userToChatId),
                    getUserPrivacy(userToChatId),
                ]);

                primePairSeq(pairKey, convDoc?.lastSeq);

                return res.status(200).json({
                    messages: sanitizeLeanMessages(recentDesc.reverse()),
                    lastSeq: Number(convDoc?.lastSeq) || 0,
                    clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                    disappearAfterMs,
                    peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                    serverNow: serverNowIso,
                });
            }

            const recentDesc = await Message.find(queryFilter)
                .sort({ createdAt: -1, _id: -1 })
                .limit(safeLimit)
                .lean();

            return res.status(200).json(sanitizeLeanMessages(recentDesc.reverse()));
        }

        if (req.query.syncMeta === "1") {
            const [recentDesc, clearDoc, convDoc, disappearAfterMs, peerPrivacy] = await Promise.all([
                Message.find(baseFilter).sort({ createdAt: -1, _id: -1 }).limit(300).lean(),
                ConversationClear.findOne({ participantsKey: pairKey })
                    .select("clearedAt")
                    .lean(),
                Conversation.findOne({ participantsKey: pairKey })
                    .select("lastSeq")
                    .lean(),
                getDisappearDurationMs(myId, userToChatId),
                getUserPrivacy(userToChatId),
            ]);
            return res.status(200).json({
                messages: sanitizeLeanMessages(recentDesc.reverse()),
                lastSeq: Number(convDoc?.lastSeq) || 0,
                clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                disappearAfterMs,
                peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                serverNow: serverNowIso,
            });
        }

        // Default response (capped safely to prevent OOM on huge histories)
        const recentDesc = await Message.find(baseFilter)
            .sort({ createdAt: -1, _id: -1 })
            .limit(300)
            .lean();
        res.status(200).json(sanitizeLeanMessages(recentDesc.reverse()));
    } catch (error) {
        console.log('Error in Getmessages: ', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
}

export const uploadChatImageHttp = async (req, res) => {
    try {
        const contentType = req.headers["content-type"] || "image/jpeg";
        const body = req.body;

        if (Buffer.isBuffer(body) && body.length > 0) {
            const uploaded = await uploadChatImageBuffer(body, contentType);
            return res.status(200).json({ ok: true, ...uploaded });
        }

        // Optional JSON data-URI fallback for environments that cannot send raw binary
        if (body && typeof body.image === "string" && body.image.startsWith("data:image/")) {
            const imageUrl = await uploadChatImageDataUri(body.image);
            return res.status(200).json({ ok: true, imageUrl });
        }

        return res.status(400).json({ ok: false, message: "Missing image payload" });
    } catch (error) {
        console.log("Error in uploadChatImageHttp:", error?.message || error);
        return res.status(500).json({ ok: false, message: "Image upload failed" });
    }
};

export const sendMessages = async (req, res) => {
    try {
        const { text, image, imageUrl: preUploadedUrl, localId, replyTo } = req.body || {};
        const { id: receiverId } = req.params;
        const senderId = req.user._id;

        if (!mongoose.Types.ObjectId.isValid(receiverId)) {
            return res.status(400).json({ message: "Invalid recipient" });
        }

        const cleanText = typeof text === "string" ? text.trim() : "";
        const trustedPreUrl = isTrustedCloudinaryUrl(preUploadedUrl)
            ? preUploadedUrl.trim()
            : isTrustedCloudinaryUrl(image)
            ? image.trim()
            : null;
        const hasRawImage = !trustedPreUrl && typeof image === "string" && image.trim().length > 0;
        if (!cleanText && !trustedPreUrl && !hasRawImage) {
            return res.status(400).json({ message: "Message text or image is required" });
        }
        if (cleanText.length > 4000) {
            return res.status(400).json({ message: "Message text is too long" });
        }

        const { wire } = await runWithMessageIdempotency(senderId, localId, async () => {
            const [blocked, areFriends, disappearAfterMs] = await Promise.all([
                isBlockedBetween(senderId, receiverId),
                checkAreFriends(senderId, receiverId),
                getDisappearDurationMs(senderId, receiverId),
            ]);

            if (blocked) {
                const err = new Error("This user is unavailable.");
                err.status = 403;
                err.blocked = true;
                throw err;
            }

            if (!areFriends) {
                const err = new Error("You must be friends to send a message.");
                err.status = 403;
                throw err;
            }

            let imageUrl = trustedPreUrl || undefined;
            if (!imageUrl && hasRawImage) {
                imageUrl = await uploadChatImageDataUri(image);
            }

            const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

            const reciverSocketId = getReciverSocketId(receiverId);
            const isTargetOnline = Boolean(reciverSocketId);
            const targetHasForegroundMobile = hasForegroundMobileSocket(receiverId);

            const { wire: builtWire, deduplicated: dbDeduplicated, broadcasted } = await createDurableMessage({
                senderId,
                receiverId,
                text: cleanText || undefined,
                imageUrl,
                replyTo,
                localId,
                expiresAt,
                onReadyToBroadcast: (liveWire) => {
                    if (isTargetOnline) {
                        io.to(reciverSocketId).emit("newMessage", liveWire);
                    }
                    io.to(senderId.toString()).emit("newMessage", liveWire);
                },
            });

            if (!dbDeduplicated) {
                if (!broadcasted) {
                    if (isTargetOnline) {
                        io.to(reciverSocketId).emit("newMessage", builtWire);
                    }
                    io.to(senderId.toString()).emit("newMessage", builtWire);
                }

                if (!targetHasForegroundMobile && req.user) {
                    User.findById(receiverId)
                        .select("expoPushToken fcmToken")
                        .lean()
                        .then((target) => {
                            if (target?.fcmToken || target?.expoPushToken) {
                                sendNewMessagePush({
                                    expoPushToken: target.expoPushToken || "",
                                    fcmToken: target.fcmToken || "",
                                    senderId,
                                    senderName: req.user.fullName || "New message",
                                    senderAvatar: req.user.profilePic || "",
                                    messageId: builtWire._id,
                                    text: cleanText || "",
                                    image: imageUrl || "",
                                    hasImage: Boolean(imageUrl),
                                    seq: builtWire.seq,
                                    createdAt: builtWire.createdAt,
                                    expiresAt: builtWire.expiresAt || "",
                                    replyTo: builtWire.replyTo || null,
                                });
                            }
                        })
                        .catch(() => {});
                }
            }

            return builtWire;
        });

        res.status(200).json(wire);
    } catch (error) {
        if (error?.status) {
            return res.status(error.status).json({
                message: error.message,
                ...(error.blocked ? { blocked: true } : {}),
            });
        }
        console.log('Error in sendMessages ', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
}

export const sendStickerHttp = async (req, res) => {
    try {
        const senderId = req.user._id;
        const { id: targetId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ ok: false, message: "Invalid recipient" });
        }
        const {
            messageId,
            stickerHash,
            isAnimated,
            width,
            height,
            dataBase64,
            replyTo,
            createdAt,
        } = req.body || {};

        const isTargetOnline = Boolean(getReciverSocketId(targetId));
        const targetHasForegroundMobile = hasForegroundMobileSocket(targetId);
        const disappearAfterMs = await getDisappearDurationMs(senderId, targetId);
        const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

        const result = await relayOrQueueSticker({
            senderId,
            targetId,
            messageId,
            stickerHash,
            isAnimated,
            width,
            height,
            dataBase64,
            replyTo,
            createdAt,
            expiresAt,
            io,
            isTargetOnline,
        });

        if (result?.ok && !result.deduplicated && !targetHasForegroundMobile && req.user) {
            User.findById(targetId)
                .select("expoPushToken fcmToken")
                .lean()
                .then((target) => {
                    if (target?.fcmToken || target?.expoPushToken) {
                        sendNewMessagePush({
                            expoPushToken: target.expoPushToken || "",
                            fcmToken: target.fcmToken || "",
                            senderId,
                            senderName: req.user.fullName || "New sticker",
                            senderAvatar: req.user.profilePic || "",
                            messageId: result.messageId,
                            isSticker: true,
                            createdAt,
                            expiresAt: result.expiresAt || "",
                        });
                    }
                })
                .catch(() => {});
        }

        return res.status(result.status || 200).json(result);
    } catch (error) {
        console.log("Error in sendStickerHttp:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const sendVoiceHttp = async (req, res) => {
    try {
        const senderId = req.user._id;
        const { id: targetId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ ok: false, message: "Invalid recipient" });
        }
        const {
            messageId,
            durationMs,
            waveform,
            mimeType,
            dataBase64,
            replyTo,
            createdAt,
        } = req.body || {};

        const isTargetOnline = Boolean(getReciverSocketId(targetId));
        const targetHasForegroundMobile = hasForegroundMobileSocket(targetId);
        const disappearAfterMs = await getDisappearDurationMs(senderId, targetId);
        const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

        const result = await relayOrQueueVoice({
            senderId,
            targetId,
            messageId,
            durationMs,
            waveform,
            mimeType,
            dataBase64,
            replyTo,
            createdAt,
            expiresAt,
            io,
            isTargetOnline,
        });

        if (result?.ok && !result.deduplicated && !targetHasForegroundMobile && req.user) {
            User.findById(targetId)
                .select("expoPushToken fcmToken")
                .lean()
                .then((target) => {
                    if (target?.fcmToken || target?.expoPushToken) {
                        sendVoiceMessagePush({
                            expoPushToken: target.expoPushToken || "",
                            fcmToken: target.fcmToken || "",
                            senderId,
                            senderName: req.user.fullName || "New voice message",
                            senderAvatar: req.user.profilePic || "",
                            messageId: result.messageId,
                            durationMs,
                            waveform,
                            mimeType,
                            createdAt,
                            expiresAt: result.expiresAt || "",
                        });
                    }
                })
                .catch(() => {});
        }

        return res.status(result.status || 200).json(result);
    } catch (error) {
        console.log("Error in sendVoiceHttp:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const downloadPendingVoice = async (req, res) => {
    try {
        const userId = req.user._id;
        const { messageId } = req.params;
        if (!messageId) {
            return res.status(400).json({ message: "Missing voice messageId" });
        }

        const doc = await PendingVoice.findOne({
            messageId: messageId.toString(),
            status: "pending",
            $or: [{ to: userId }, { from: userId }],
        }).lean();

        if (!doc || !doc.audioBuffer) {
            return res.status(404).json({ message: "Voice message expired or already collected" });
        }

        const nowMs = Date.now();
        if (
            (doc.expiresAt && new Date(doc.expiresAt).getTime() <= nowMs) ||
            (doc.cloudExpiresAt && new Date(doc.cloudExpiresAt).getTime() <= nowMs)
        ) {
            return res.status(410).json({ message: "Voice message expired" });
        }

        const rawBuf = extractBinaryBuffer(doc.audioBuffer);
        if (!rawBuf || rawBuf.length === 0) {
            return res.status(404).json({ message: "Voice message payload unavailable" });
        }

        res.setHeader("Content-Type", doc.mimeType || "audio/mp4");
        res.setHeader("Content-Length", String(rawBuf.length));
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).send(rawBuf);
    } catch (error) {
        console.log("Error in downloadPendingVoice:", error.message);
        return res.status(500).json({ message: "Internal Server Error" });
    }
};

export const ackMessagesDeliveredHttp = async (req, res) => {
    try {
        const userId = req.user._id;
        const { messageIds, senderId } = req.body || {};
        if (!Array.isArray(messageIds) || messageIds.length === 0) {
            return res.status(400).json({ ok: false, message: "messageIds array is required" });
        }
        await acknowledgeMessagesDelivered(userId, messageIds, io, senderId || null);
        return res.status(200).json({ ok: true });
    } catch (error) {
        console.log("Error in ackMessagesDeliveredHttp:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const ackPendingVoiceHttp = async (req, res) => {
    try {
        const userId = req.user._id;
        const { messageId } = req.params;
        if (!messageId) {
            return res.status(400).json({ ok: false, message: "Missing messageId" });
        }
        await acknowledgePendingVoice(messageId, userId, io);
        return res.status(200).json({ ok: true });
    } catch (error) {
        console.log("Error in ackPendingVoiceHttp:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const deleteVoiceMessageHttp = async (req, res) => {
    try {
        const userId = req.user._id;
        const { messageId } = req.params;
        const peerId = req.query?.peerId || req.body?.peerId || null;
        if (!messageId) {
            return res.status(400).json({ ok: false, message: "Missing messageId" });
        }
        const result = await deleteVoiceMessageEverywhere({
            messageId,
            actorId: userId,
            peerId,
            io,
        });
        return res.status(result.status || (result.ok ? 200 : 500)).json(result);
    } catch (error) {
        console.log("Error in deleteVoiceMessageHttp:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const editMessage = async (req, res) => {
    try {
        const myId = req.user._id;
        const myIdStr = myId.toString();
        const { messageId } = req.params;
        const rawText = req.body?.text;
        const cleanText = typeof rawText === "string" ? rawText.trim() : "";

        if (!messageId || !cleanText) {
            return res.status(400).json({ ok: false, message: "Message text cannot be empty" });
        }
        if (cleanText.length > 4000) {
            return res.status(400).json({ ok: false, message: "Message text is too long" });
        }

        const editedAt = new Date();
        const editedAtIso = editedAt.toISOString();

        // Update write-behind pending doc if still in memory
        const pendingUpdated = updatePendingMessageText(messageId, myId, cleanText, editedAt);

        let updatedDoc = null;
        if (mongoose.Types.ObjectId.isValid(messageId)) {
            updatedDoc = await Message.findOneAndUpdate(
                {
                    _id: messageId,
                    senderId: myId,
                    isDeleted: { $ne: true },
                    callLog: { $exists: false },
                },
                { $set: { text: cleanText, isEdited: true, editedAt } },
                { new: true }
            ).lean();
        }

        if (!updatedDoc && !pendingUpdated) {
            return res.status(404).json({ ok: false, message: "Message not found or cannot be edited" });
        }

        const receiverId = (updatedDoc?.receiverId || pendingUpdated?.receiverId)?.toString();
        if (receiverId && (await isBlockedBetween(myId, receiverId))) {
            return res.status(403).json({ ok: false, blocked: true, message: "This user is unavailable." });
        }
        const payload = {
            messageId: messageId.toString(),
            text: cleanText,
            isEdited: true,
            editedAt: editedAtIso,
        };

        if (receiverId) {
            io.to(receiverId).emit("messageEdited", { ...payload, peerId: myIdStr });
            io.to(myIdStr).emit("messageEdited", { ...payload, peerId: receiverId });
        }

        return res.status(200).json({ ok: true, ...payload });
    } catch (error) {
        console.log("Error in editMessage:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const deleteSingleMessage = async (req, res) => {
    try {
        const myId = req.user._id;
        const { messageId } = req.params;
        const requestedPeerId = req.query?.peerId || req.body?.peerId || null;

        const result = await deleteSingleMessageBySender({
            messageId,
            actorId: myId,
            peerId: requestedPeerId,
            io,
        });

        if (!result.ok) {
            return res.status(result.status || 400).json(result);
        }

        return res.status(200).json(result);
    } catch (error) {
        console.log("Error in deleteSingleMessage:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const deleteAllMessages = async (req, res) => {
    try {
        const {id: receiverId} = req.params;
        const myId = req.user._id;
        if (!mongoose.Types.ObjectId.isValid(receiverId)) {
            return res.status(400).json({ message: "Invalid peer id" });
        }
        if (await isBlockedBetween(myId, receiverId)) {
            return res.status(403).json({ message: "This user is unavailable.", blocked: true });
        }
        const clearedAt = new Date();
        const clearedAtIso = clearedAt.toISOString();
        const pairKey = getConversationPairKey(myId, receiverId);

        const inFlightIds = cancelPendingForConversation(myId, receiverId);

        const [deleted] = await Promise.all([
            Message.deleteMany({
                $or:[
                    {senderId: myId, receiverId: receiverId},
                    {senderId: receiverId, receiverId: myId}
                ]
            }),
            cleanupPendingStickersForPair(myId, receiverId),
            cleanupPendingVoicesForPair(myId, receiverId),
            Conversation.updateOne(
                { participantsKey: pairKey },
                { $set: { deletedTombstones: [] } }
            ).catch(() => {}),
            ConversationClear.findOneAndUpdate(
                { participantsKey: pairKey },
                {
                    $set: {
                        participants: [myId, receiverId],
                        clearedAt,
                        clearedBy: myId,
                    },
                },
                { upsert: true, new: true }
            ),
        ]);

        if (!deleted) {
            return res.status(404).json({ message: "Masseges alredy deleted" });
        }

        // Sweep any in-flight write-behind creates that had already reached MongoDB
        if (inFlightIds.length > 0) {
            setTimeout(() => {
                Message.deleteMany({ _id: { $in: inFlightIds } }).catch(() => {});
            }, 500);
        }

        // Immediately sync clear across both users' connected mobile and web clients
        io.to(receiverId.toString()).emit("conversationCleared", {
            peerId: myId.toString(),
            clearedBy: myId.toString(),
            clearedAt: clearedAtIso,
        });
        io.to(myId.toString()).emit("conversationCleared", {
            peerId: receiverId.toString(),
            clearedBy: myId.toString(),
            clearedAt: clearedAtIso,
        });

        res.status(200).json({ message: "conversation Deleted", clearedAt: clearedAtIso });
    } catch (error) {
        console.log("Error conversation deletation:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
}

export const deleteAllUserConversations = async (req, res) => {
    try {
        const myId = req.user._id;
        const myIdStr = myId.toString();
        const rawBefore = req.query?.before || req.body?.before;
        const parsedBefore = rawBefore ? new Date(rawBefore) : null;
        const beforeDate =
            parsedBefore && !Number.isNaN(parsedBefore.getTime()) ? parsedBefore : null;

        const now = new Date();
        const clearedAt =
            beforeDate && beforeDate.getTime() < now.getTime() ? beforeDate : now;
        const clearedAtIso = clearedAt.toISOString();

        const msgFilter = {
            $or: [{ senderId: myId }, { receiverId: myId }],
            ...(beforeDate ? { createdAt: { $lte: beforeDate } } : {}),
        };

        const inFlightIds = cancelPendingForUser(myId);

        const [convDocs, friendships, stickerPeers, voicePeers] = await Promise.all([
            Conversation.find({ participants: myId }).select("participants").lean(),
            Friendship.find({
                $or: [{ requester: myId }, { recipient: myId }],
                status: "accepted",
            })
                .select("requester recipient")
                .lean(),
            cleanupPendingStickersForUser(myId, beforeDate),
            cleanupPendingVoicesForUser(myId, beforeDate),
        ]);

        const peerIdSet = new Set();
        for (const c of convDocs) {
            for (const p of c.participants || []) {
                const pid = p?.toString();
                if (pid && pid !== myIdStr) peerIdSet.add(pid);
            }
        }
        for (const f of friendships) {
            const reqId = f.requester?.toString();
            const recId = f.recipient?.toString();
            if (reqId && reqId !== myIdStr) peerIdSet.add(reqId);
            if (recId && recId !== myIdStr) peerIdSet.add(recId);
        }
        for (const sp of stickerPeers) {
            if (sp && sp !== myIdStr) peerIdSet.add(sp);
        }
        for (const vp of voicePeers) {
            if (vp && vp !== myIdStr) peerIdSet.add(vp);
        }

        const peerIds = Array.from(peerIdSet).filter((id) => mongoose.Types.ObjectId.isValid(id));

        const clearOps = peerIds.map((peerId) => {
            const pairKey = getConversationPairKey(myId, peerId);
            return {
                updateOne: {
                    filter: { participantsKey: pairKey },
                    update: {
                        $set: {
                            participants: [myId, new mongoose.Types.ObjectId(peerId)],
                            clearedBy: myId,
                        },
                        $max: { clearedAt },
                    },
                    upsert: true,
                },
            };
        });

        await Promise.all([
            Message.deleteMany(msgFilter),
            Conversation.updateMany(
                { participants: myId },
                { $set: { deletedTombstones: [] } }
            ).catch(() => {}),
            clearOps.length > 0 ? ConversationClear.bulkWrite(clearOps, { ordered: false }) : Promise.resolve(),
        ]);

        if (inFlightIds.length > 0) {
            setTimeout(() => {
                Message.deleteMany({ _id: { $in: inFlightIds } }).catch(() => {});
            }, 500);
        }

        for (const peerId of peerIds) {
            io.to(peerId).emit("conversationCleared", {
                peerId: myIdStr,
                clearedBy: myIdStr,
                clearedAt: clearedAtIso,
            });
        }
        io.to(myIdStr).emit("allConversationsCleared", {
            clearedAt: clearedAtIso,
            peerIds,
        });

        res.status(200).json({ ok: true, clearedAt: clearedAtIso, clearedPeers: peerIds.length });
    } catch (error) {
        console.log("Error clearing all user conversations:", error.message);
        res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

function toSummaryMessage(doc) {
    if (!doc) return null;
    const senderId = doc.senderId?.toString();
    const receiverId = doc.receiverId?.toString();
    if (!senderId || !receiverId) return null;
    if (doc.isDeleted) {
        return {
            _id: doc._id?.toString(),
            senderId,
            receiverId,
            ...(typeof doc.seq === "number" && doc.seq > 0 ? { seq: doc.seq } : {}),
            isDeleted: true,
            deletedAt: doc.deletedAt ? new Date(doc.deletedAt).toISOString() : null,
            delivered: Boolean(doc.delivered),
            read: Boolean(doc.read),
            expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
            createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
        };
    }
    return {
        _id: doc._id?.toString(),
        senderId,
        receiverId,
        ...(typeof doc.seq === "number" && doc.seq > 0 ? { seq: doc.seq } : {}),
        ...(doc.text !== undefined ? { text: doc.text } : {}),
        ...(doc.image !== undefined ? { image: doc.image } : {}),
        ...(doc.isSticker ? { isSticker: true } : {}),
        ...(doc.stickerHash ? { stickerHash: doc.stickerHash } : {}),
        ...(doc.isAnimated !== undefined ? { isAnimated: Boolean(doc.isAnimated) } : {}),
        ...(doc.isVoice ? { isVoice: true } : {}),
        ...(doc.voiceDurationMs !== undefined ? { voiceDurationMs: Number(doc.voiceDurationMs) || 0 } : {}),
        ...(Array.isArray(doc.voiceWaveform) ? { voiceWaveform: doc.voiceWaveform } : {}),
        ...(doc.callLog?.callType && doc.callLog?.status
            ? {
                  callLog: {
                      callType: doc.callLog.callType === "voice" ? "voice" : "video",
                      status: doc.callLog.status,
                      durationSec: Math.max(0, Math.round(Number(doc.callLog.durationSec) || 0)),
                      ...(doc.callLog.roomName ? { roomName: String(doc.callLog.roomName) } : {}),
                  },
              }
            : {}),
        delivered: Boolean(doc.delivered),
        read: Boolean(doc.read),
        ...(doc.isEdited ? { isEdited: true } : {}),
        ...(doc.editedAt ? { editedAt: new Date(doc.editedAt).toISOString() } : {}),
        expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
        createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
    };
}

const peerSummaryCache = new BoundedTtlCache({ maxSize: 5000, ttlMs: 60 * 1000 });

async function loadSanitizedPeersCached(validPeerIds) {
    const peers = {};
    if (!validPeerIds || validPeerIds.length === 0) return peers;

    const missingIds = [];
    for (const id of validPeerIds) {
        const cached = peerSummaryCache.get(id);
        if (cached) {
            peers[id] = cached;
        } else {
            missingIds.push(id);
        }
    }

    if (missingIds.length > 0) {
        const peerDocs = await User.find({ _id: { $in: missingIds } }).select("-password").lean();
        for (const doc of peerDocs) {
            const sanitized = sanitizeUserForPeer(doc);
            if (sanitized?._id) {
                const pid = sanitized._id.toString();
                peers[pid] = sanitized;
                peerSummaryCache.set(pid, sanitized);
            }
        }
    }
    return peers;
}

function queryLatestDbMessagesPerPeer(userId, now) {
    const notExpiredFilter = {
        $or: [
            { expiresAt: null },
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: now } },
        ],
    };
    return Message.aggregate([
        {
            $match: {
                $and: [
                    { $or: [{ senderId: userId }, { receiverId: userId }] },
                    notExpiredFilter,
                ],
            },
        },
        { $sort: { createdAt: -1, _id: -1 } },
        {
            $group: {
                _id: {
                    $cond: [{ $eq: ["$senderId", userId] }, "$receiverId", "$senderId"],
                },
                lastMessage: { $first: "$$ROOT" },
            },
        },
    ]).allowDiskUse(true);
}

async function buildConversationSummaries(
    userId,
    clearDocs,
    now = new Date(),
    blockedSet = null,
    prefetched = null
) {
    const myIdStr = userId.toString();
    const resolvedBlocked = blockedSet || (await getBlockedPeerIdsForUser(userId));
    const clearCutoffByPeer = {};
    for (const doc of clearDocs || []) {
        const peer = doc.participants?.find((p) => p.toString() !== myIdStr);
        if (peer && doc.clearedAt) {
            clearCutoffByPeer[peer.toString()] = new Date(doc.clearedAt).getTime() || 0;
        }
    }

    const [latestDbPerPeer, pendingStickersByPeer, pendingVoicesByPeer] = prefetched
        ? prefetched
        : await Promise.all([
              queryLatestDbMessagesPerPeer(userId, now),
              getLatestPendingStickersForUser(userId, now),
              getLatestPendingVoicesForUser(userId, now),
          ]);

    const lastMessages = {};
    const considerCandidate = (peerId, rawMsg) => {
        if (!peerId || peerId === myIdStr || resolvedBlocked.has(peerId)) return;
        const formatted = toSummaryMessage(rawMsg);
        if (!formatted) return;

        const msgTs = new Date(formatted.createdAt).getTime() || 0;
        const clearCutoff = clearCutoffByPeer[peerId] || 0;
        if (clearCutoff > 0 && msgTs <= clearCutoff) return;

        const prev = lastMessages[peerId];
        const prevTs = prev ? new Date(prev.createdAt).getTime() || 0 : -1;
        if (msgTs >= prevTs) {
            lastMessages[peerId] = formatted;
        }
    };

    for (const entry of latestDbPerPeer) {
        const peerId = entry._id?.toString();
        if (peerId && entry.lastMessage?.seq) {
            primePairSeq(getConversationPairKey(userId, peerId), entry.lastMessage.seq);
        }
        considerCandidate(peerId, entry.lastMessage);
    }

    for (const [peerId, stickerMsg] of Object.entries(pendingStickersByPeer || {})) {
        considerCandidate(peerId, stickerMsg);
    }

    for (const [peerId, voiceMsg] of Object.entries(pendingVoicesByPeer || {})) {
        considerCandidate(peerId, voiceMsg);
    }

    for (const pendingMsg of getPendingMessagesForUser(userId, now)) {
        const peerId = pendingMsg.senderId === myIdStr ? pendingMsg.receiverId : pendingMsg.senderId;
        considerCandidate(peerId, pendingMsg);
    }

    const validPeerIds = Object.keys(lastMessages).filter((id) => mongoose.Types.ObjectId.isValid(id));
    const peers = await loadSanitizedPeersCached(validPeerIds);

    for (const pid of Object.keys(lastMessages)) {
        if (!peers[pid]) {
            delete lastMessages[pid];
        }
    }

    return { lastMessages, peers };
}

export const getConversations = async (req, res) => {
    const userId = new mongoose.Types.ObjectId(req.user.id);
    const now = new Date();
    const serverNowIso = now.toISOString();

    try {
        purgeExpiredMessagesNow();

        const [clearDocs, blockedSet, latestDbPerPeer, pendingStickers, pendingVoices] = await Promise.all([
            ConversationClear.find({ participants: userId })
                .select("participants clearedAt")
                .lean(),
            getBlockedPeerIdsForUser(userId),
            queryLatestDbMessagesPerPeer(userId, now),
            getLatestPendingStickersForUser(userId, now),
            getLatestPendingVoicesForUser(userId, now),
        ]);
        const { lastMessages, peers } = await buildConversationSummaries(
            userId,
            clearDocs,
            now,
            blockedSet,
            [latestDbPerPeer, pendingStickers, pendingVoices]
        );

        res.status(200).json({
            lastMessages,
            peers,
            blockedPeerIds: Array.from(blockedSet),
            serverNow: serverNowIso,
        });
    } catch (error) {
        console.log("Error in getConversations:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const unreadCounts = async (req, res) => {

    const userId = new mongoose.Types.ObjectId(req.user.id);
    const now = new Date();
    const serverNowIso = now.toISOString();

    try {
        purgeExpiredMessagesNow();

        const baseUnreadFilter = {
            receiverId: userId,
            read: false,
            $or: [
                { expiresAt: null },
                { expiresAt: { $exists: false } },
                { expiresAt: { $gt: now } },
            ],
        };

        if (req.query.includeClears === "1") {
            const myIdStr = req.user.id.toString();
            const includeLastMessages = req.query.includeLastMessages === "1";

            // Execute ALL independent MongoDB queries in ONE single parallel batch (1 Atlas RTT instead of 4!)
            const [
                blockedSet,
                rawCounts,
                clearDocs,
                settingDocs,
                latestDbPerPeer,
                pendingStickers,
                pendingVoices,
            ] = await Promise.all([
                getBlockedPeerIdsForUser(userId),
                Message.aggregate([
                    { $match: baseUnreadFilter },
                    { $group: { _id: "$senderId", count: { $sum: 1 } } }
                ]),
                ConversationClear.find({ participants: userId })
                    .select("participants clearedAt")
                    .lean(),
                ConversationSetting.find({ participants: userId })
                    .select("participants disappearAfterMs")
                    .lean(),
                includeLastMessages ? queryLatestDbMessagesPerPeer(userId, now) : Promise.resolve(null),
                includeLastMessages ? getLatestPendingStickersForUser(userId, now) : Promise.resolve(null),
                includeLastMessages ? getLatestPendingVoicesForUser(userId, now) : Promise.resolve(null),
            ]);

            const counts = rawCounts.filter((c) => c?._id && !blockedSet.has(c._id.toString()));

            const clears = {};
            for (const doc of clearDocs) {
                const peer = doc.participants.find((p) => p.toString() !== myIdStr);
                if (peer && doc.clearedAt && !blockedSet.has(peer.toString())) {
                    clears[peer.toString()] = doc.clearedAt.toISOString();
                }
            }

            const disappears = {};
            for (const doc of settingDocs) {
                const peer = doc.participants.find((p) => p.toString() !== myIdStr);
                if (peer && !blockedSet.has(peer.toString())) {
                    const ms = Number(doc.disappearAfterMs) || 0;
                    disappears[peer.toString()] = ms;
                    setDisappearCache(userId, peer, ms);
                }
            }

            let summaryPayload = {};
            if (includeLastMessages) {
                summaryPayload = await buildConversationSummaries(
                    userId,
                    clearDocs,
                    now,
                    blockedSet,
                    [latestDbPerPeer, pendingStickers, pendingVoices]
                );
                // Warm disappear cache with 0 for active peers without a custom timer so sendMessage avoids DB hit
                for (const pid of Object.keys(summaryPayload.lastMessages || {})) {
                    if (!(pid in disappears)) {
                        setDisappearCache(userId, pid, 0);
                    }
                }
            }

            return res.json({
                counts,
                clears,
                disappears,
                blockedPeerIds: Array.from(blockedSet),
                ...summaryPayload,
                serverNow: serverNowIso,
            });
        }

        const [blockedSet, rawUnread] = await Promise.all([
            getBlockedPeerIdsForUser(userId),
            Message.aggregate([
                { $match: baseUnreadFilter },
                { $group: { _id: "$senderId", count: { $sum: 1 } } }
            ]),
        ]);
        const filteredUnread = rawUnread.filter((c) => c?._id && !blockedSet.has(c._id.toString()));

        res.json(filteredUnread);

    } catch (error) {
        console.log("Error in Unreads counts:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }

}

export const getDisappearingSetting = async (req, res) => {
    try {
        const myId = req.user._id;
        const { id: peerId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(peerId)) {
            return res.status(400).json({ message: "Invalid peer id" });
        }
        if (await isBlockedBetween(myId, peerId)) {
            return res.status(403).json({ message: "This user is unavailable.", blocked: true });
        }
        const disappearAfterMs = await getDisappearDurationMs(myId, peerId);
        res.status(200).json({ disappearAfterMs });
    } catch (error) {
        console.error("Error getting disappearing setting:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const setDisappearingSetting = async (req, res) => {
    try {
        const myId = req.user._id;
        const { id: peerId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(peerId)) {
            return res.status(400).json({ message: "Invalid peer id" });
        }
        const { durationMs, durationHours } = req.body || {};

        const resolvedMs =
            typeof durationMs === "number"
                ? durationMs
                : typeof durationHours === "number"
                ? durationHours * 60 * 60 * 1000
                : NaN;

        if (!ALLOWED_DISAPPEAR_DURATIONS_MS.has(resolvedMs)) {
            return res.status(400).json({ message: "Invalid disappearing duration (use Off, 1hr, 5hrs, or 24hrs)" });
        }

        if (await isBlockedBetween(myId, peerId)) {
            return res.status(403).json({ message: "This user is unavailable.", blocked: true });
        }

        const areFriends = await checkAreFriends(myId, peerId);
        if (!areFriends) {
            return res.status(403).json({ message: "You must be friends to update disappearing messages" });
        }

        const pairKey = getConversationPairKey(myId, peerId);
        await ConversationSetting.findOneAndUpdate(
            { participantsKey: pairKey },
            {
                $set: {
                    participants: [myId, peerId],
                    disappearAfterMs: resolvedMs,
                    updatedBy: myId,
                },
            },
            { upsert: true, new: true }
        );

        setDisappearCache(myId, peerId, resolvedMs);

        const updatedAt = new Date().toISOString();
        io.to(peerId.toString()).emit("disappearingUpdated", {
            peerId: myId.toString(),
            disappearAfterMs: resolvedMs,
            updatedBy: myId.toString(),
            updatedAt,
        });
        io.to(myId.toString()).emit("disappearingUpdated", {
            peerId: peerId.toString(),
            disappearAfterMs: resolvedMs,
            updatedBy: myId.toString(),
            updatedAt,
        });

        res.status(200).json({ disappearAfterMs: resolvedMs, updatedAt });
    } catch (error) {
        console.error("Error setting disappearing messages:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const markMessagesAsRead = async (req, res) => {
    try {
        const receiverId = req.user._id;
        const senderId = req.params.id;
        if (!mongoose.Types.ObjectId.isValid(senderId)) {
            return res.status(400).json({ message: "Invalid peer id" });
        }

        if (await isBlockedBetween(receiverId, senderId)) {
            return res.status(403).json({ message: "This user is unavailable.", blocked: true });
        }

        await markConversationReadFast(senderId, receiverId, io);

        res.status(200).json({ message: "Messages marked as read" });
    } catch (error) {
        console.error("Error marking messages as read:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const getLinkPreview = async (req, res) => {
    try {
        const rawUrl = typeof req.query?.url === "string" ? req.query.url : "";
        if (!rawUrl.trim()) {
            return res.status(400).json({ message: "URL is required" });
        }
        const preview = await resolveLinkPreview(rawUrl);
        return res.status(200).json({ preview });
    } catch (error) {
        console.error("Error resolving link preview:", error.message);
        return res.status(200).json({ preview: null });
    }
};

