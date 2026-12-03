import { Server } from 'socket.io';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { AccessToken } from 'livekit-server-sdk';
import User from '../models/user.model.js';
import Message from '../models/message.model.js';
import PendingSticker from '../models/pendingSticker.model.js';
import PendingVoice from '../models/pendingVoice.model.js';
import {
    sendCallCancelledPush,
    sendIncomingCallPush,
    sendMissedCallPush,
    sendNewMessagePush,
    sendVoiceMessagePush,
} from './pushNotifications.js';
import { checkAreFriends } from './friendshipCache.js';
import {
    relayOrQueueSticker,
    flushPendingStickersForUser,
    acknowledgePendingSticker,
} from './stickerRelay.js';
import {
    relayOrQueueVoice,
    flushPendingVoicesForUser,
    acknowledgePendingVoice,
    deleteVoiceMessageEverywhere,
    sweepExpiredPendingVoices,
} from './voiceRelay.js';
import {
    cacheUserPrivacy,
    getUserPrivacy,
    filterVisibleOnlineUserIds,
} from './privacy.js';
import { getBlockedPeerIdsForUser, isBlockedBetween } from './block.helper.js';
import {
    buildMessagePayload,
    persistMessageInBackground,
    markConversationReadFast,
    markMessagesDelivered,
    getDisappearDurationMs,
    cancelPendingMessageById,
    updatePendingMessageText,
    runWithMessageIdempotency,
} from './messageService.js';

async function generateCallToken(identity, name, roomName) {
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    const url = process.env.LIVEKIT_URL;
    if (!apiKey || !apiSecret || !url) return null;

    const at = new AccessToken(apiKey, apiSecret, {
        identity: identity.toString(),
        name: name || "User",
        ttl: "2h",
    });

    at.addGrant({
        roomJoin: true,
        room: roomName,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
    });

    const token = await at.toJwt();
    return { token, url };
}

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            if (!origin) return callback(null, true);
            if (
                origin.startsWith('http://localhost:') ||
                origin.startsWith('http://127.0.0.1:') ||
                origin.startsWith('http://192.168.') ||
                origin.includes('railway.app') ||
                origin === process.env.CLIENT_URL
            ) {
                return callback(null, true);
            }
            return callback(new Error('CORS origin not allowed: ' + origin), false);
        },
        credentials: true
    },
    transports: ["websocket", "polling"],
    maxHttpBufferSize: 5 * 1024 * 1024,
    pingTimeout: 20000,
    pingInterval: 20000,
    perMessageDeflate: false,
});

// Store connected sockets per user: userId -> Set<socket.id>
const userSocketsMap = new Map();
// Track active offline pushed calls so hangup converts notification to "Missed call"
const pendingPushedCalls = new Map();

function createCallSignalToken(callerId, calleeId, roomName) {
    try {
        const secret = process.env.JWT_SECRET;
        if (!secret) return "";
        return jwt.sign(
            {
                type: "call_signal",
                callerId: callerId.toString(),
                calleeId: calleeId.toString(),
                roomName: roomName.toString(),
            },
            secret,
            { expiresIn: "5m" }
        );
    } catch {
        return "";
    }
}

export function dismissPendingCallPush(callerUid, calleeUid) {
    if (!callerUid || !calleeUid) return null;
    const pushKey = `${callerUid.toString()}:${calleeUid.toString()}`;
    const pushedCall = pendingPushedCalls.get(pushKey);
    if (!pushedCall) return null;
    pendingPushedCalls.delete(pushKey);
    sendCallCancelledPush(pushedCall);
    return pushedCall;
}

export function handleCallSignalAction({ callerId, calleeId, roomName, action }) {
    if (!callerId || !calleeId || !action) return false;
    const cId = callerId.toString();
    const tId = calleeId.toString();

    dismissPendingCallPush(cId, tId);

    if (action === "accept") {
        io.to(cId).emit("callAccepted", { roomName: roomName || "" });
        io.to(tId).emit("callHandledElsewhere");
        return true;
    }
    if (action === "decline") {
        io.to(cId).emit("callRejected");
        io.to(tId).emit("callHandledElsewhere");
        return true;
    }
    if (action === "busy") {
        io.to(cId).emit("userBusy");
        return true;
    }
    return false;
}

export function getReciverSocketId(userId) {
    if (!userId) return null;
    const uid = userId.toString();
    const sockets = userSocketsMap.get(uid);
    if (sockets && sockets.size > 0) {
        return uid; // Room name for the user
    }
    return null;
}

export async function broadcastOnlineUsers() {
    const visibleAll = filterVisibleOnlineUserIds(userSocketsMap);
    const connectedUserIds = Array.from(userSocketsMap.keys());
    await Promise.all(
        connectedUserIds.map(async (uid) => {
            try {
                const blockedSet = await getBlockedPeerIdsForUser(uid);
                const filtered =
                    blockedSet.size > 0
                        ? visibleAll.filter((id) => !blockedSet.has(id))
                        : visibleAll;
                io.to(uid).emit("getOnlineUsers", filtered);
            } catch {
                io.to(uid).emit("getOnlineUsers", visibleAll);
            }
        })
    );
}

function isUserSocketOnline(userId) {
    if (!userId) return false;
    const sockets = userSocketsMap.get(userId.toString());
    return Boolean(sockets && sockets.size > 0);
}

// Periodically purge offline voice messages older than 3 days from cloud and notify online senders
setInterval(() => {
    sweepExpiredPendingVoices(io, isUserSocketOnline).catch(() => {});
}, 15 * 60 * 1000).unref();

io.on("connection", (socket) => {
    console.log("A user connected", socket.id);

    const userId = socket.handshake.query.userId;
    if (userId) {
        const uid = userId.toString();
        socket.userId = uid;
        socket.join(uid);

        if (!userSocketsMap.has(uid)) {
            userSocketsMap.set(uid, new Set());
        }
        userSocketsMap.get(uid).add(socket.id);

        getUserPrivacy(uid)
            .then(() => {
                broadcastOnlineUsers();
            })
            .catch(() => {
                broadcastOnlineUsers();
            });
        markMessagesDelivered(uid, io);
        flushPendingVoicesForUser(uid, io, isUserSocketOnline);
    } else {
        broadcastOnlineUsers();
    }

    socket.on("typing", async ({ to }) => {
        if (!to || !socket.userId) return;
        if (await isBlockedBetween(socket.userId, to)) return;
        io.to(to.toString()).emit("typing", { from: socket.userId });
    });
    
    socket.on("stopTyping", async ({ to }) => {
        if (!to || !socket.userId) return;
        if (await isBlockedBetween(socket.userId, to)) return;
        io.to(to.toString()).emit("stopTyping", { from: socket.userId });
    });

    // Fast WebSocket-first text message relay with silent background MongoDB persistence
    socket.on("sendMessage", async ({ to, text, localId, replyTo } = {}, ack) => {
        try {
            const senderId = socket.userId;
            if (!senderId || !to) {
                if (typeof ack === "function") ack({ ok: false, message: "Invalid sender or recipient" });
                return;
            }

            const cleanText = typeof text === "string" ? text.trim() : "";
            if (!cleanText) {
                if (typeof ack === "function") ack({ ok: false, message: "Message text is required" });
                return;
            }

            const targetId = to.toString();

            const { wire } = await runWithMessageIdempotency(senderId, localId, async () => {
                // Parallelize block, friendship, and disappearing lookups for lowest possible latency
                const [blocked, areFriends, disappearAfterMs] = await Promise.all([
                    isBlockedBetween(senderId, targetId),
                    checkAreFriends(senderId, targetId),
                    getDisappearDurationMs(senderId, targetId),
                ]);

                if (blocked) {
                    const err = new Error("This user is unavailable.");
                    err.blocked = true;
                    throw err;
                }
                if (!areFriends) {
                    throw new Error("You must be friends to send a message.");
                }

                const isTargetOnline = Boolean(userSocketsMap.get(targetId)?.size);
                const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

                const { doc, wire: builtWire } = buildMessagePayload({
                    senderId,
                    receiverId: targetId,
                    text: cleanText,
                    replyTo,
                    delivered: isTargetOnline,
                    expiresAt,
                });

                const wireWithLocalId = localId ? { ...builtWire, localId } : builtWire;

                // Deliver immediately over live WebSocket before database write settles
                if (isTargetOnline) {
                    io.to(targetId).emit("newMessage", builtWire);
                }
                // Mirror across sender's other logged-in tabs/devices
                socket.to(senderId.toString()).emit("newMessage", wireWithLocalId);

                // Persist silently in background
                persistMessageInBackground(doc);

                if (!isTargetOnline) {
                    Promise.all([
                        User.findById(senderId).select("fullName profilePic").lean(),
                        User.findById(targetId).select("expoPushToken muteAllNotifications").lean(),
                    ])
                        .then(([sender, target]) => {
                            if (target?.expoPushToken && !target?.muteAllNotifications) {
                                sendNewMessagePush({
                                    expoPushToken: target.expoPushToken,
                                    senderId,
                                    senderName: sender?.fullName || "New message",
                                    senderAvatar: sender?.profilePic || "",
                                    messageId: builtWire._id,
                                    text: cleanText,
                                    hasImage: false,
                                });
                            }
                        })
                        .catch(() => {});
                }

                return builtWire;
            });

            if (typeof ack === "function") {
                ack({ ok: true, message: wire, localId });
            }
        } catch (err) {
            if (typeof ack === "function") {
                ack({
                    ok: false,
                    ...(err?.blocked ? { blocked: true } : {}),
                    message: err?.message || "Failed to relay message",
                });
            }
        }
    });

    // Fast WebSocket read-receipt sync
    socket.on("markAsRead", async ({ to, messageIds } = {}) => {
        try {
            if (!socket.userId || !to) return;
            if (await isBlockedBetween(socket.userId, to)) return;
            await markConversationReadFast(to.toString(), socket.userId, io, messageIds);
        } catch {
            // Safe fallback on next poll/open
        }
    });

    // Fast WebSocket message edit (sender only)
    socket.on("editMessage", async ({ messageId, text, to } = {}, ack) => {
        try {
            const senderId = socket.userId;
            const cleanText = typeof text === "string" ? text.trim() : "";
            if (!senderId || !messageId || !cleanText || cleanText.length > 2000) {
                if (typeof ack === "function") ack({ ok: false, message: "Invalid edit request" });
                return;
            }
            if (to && (await isBlockedBetween(senderId, to))) {
                if (typeof ack === "function") ack({ ok: false, blocked: true, message: "This user is unavailable." });
                return;
            }
            const cleanId = messageId.toString();
            const editedAt = new Date();
            const editedAtIso = editedAt.toISOString();

            const pendingUpdated = updatePendingMessageText(cleanId, senderId, cleanText, editedAt);
            let updatedDoc = null;
            if (mongoose.Types.ObjectId.isValid(cleanId)) {
                updatedDoc = await Message.findOneAndUpdate(
                    { _id: cleanId, senderId },
                    { $set: { text: cleanText, isEdited: true, editedAt } },
                    { new: true }
                ).lean();
            }

            if (!updatedDoc && !pendingUpdated) {
                if (typeof ack === "function") ack({ ok: false, message: "Message not found" });
                return;
            }

            const targetId = (updatedDoc?.receiverId || pendingUpdated?.receiverId || to)?.toString();
            const payload = {
                messageId: cleanId,
                text: cleanText,
                isEdited: true,
                editedAt: editedAtIso,
            };

            if (targetId) {
                io.to(targetId).emit("messageEdited", { ...payload, peerId: senderId });
                io.to(senderId).emit("messageEdited", { ...payload, peerId: targetId });
            }
            if (typeof ack === "function") ack({ ok: true, ...payload });
        } catch (err) {
            if (typeof ack === "function") {
                ack({ ok: false, message: err?.message || "Failed to edit message" });
            }
        }
    });

    // Fast WebSocket single message delete (cloud + peer device sync)
    socket.on("deleteMessage", async ({ messageId, to } = {}, ack) => {
        try {
            const actorId = socket.userId;
            if (!actorId || !messageId) {
                if (typeof ack === "function") ack({ ok: false });
                return;
            }
            const cleanId = messageId.toString();
            const cancelledDoc = cancelPendingMessageById(cleanId);
            let peerId = to ? to.toString() : null;

            if (cancelledDoc) {
                const s = cancelledDoc.senderId?.toString();
                const r = cancelledDoc.receiverId?.toString();
                peerId = s === actorId ? r : s;
            }

            if (mongoose.Types.ObjectId.isValid(cleanId)) {
                const deleted = await Message.findOneAndDelete({
                    _id: cleanId,
                    $or: [{ senderId: actorId }, { receiverId: actorId }],
                })
                    .select("senderId receiverId")
                    .lean();
                if (deleted) {
                    const s = deleted.senderId?.toString();
                    const r = deleted.receiverId?.toString();
                    peerId = s === actorId ? r : s;
                }
                if (cancelledDoc) {
                    setTimeout(() => {
                        Message.deleteOne({ _id: cleanId }).catch(() => {});
                    }, 500);
                }
            } else {
                const [deletedSticker, deletedVoice] = await Promise.all([
                    PendingSticker.findOneAndDelete({
                        messageId: cleanId,
                        $or: [{ from: actorId }, { to: actorId }],
                    })
                        .select("from to")
                        .lean()
                        .catch(() => null),
                    PendingVoice.findOneAndDelete({
                        messageId: cleanId,
                        $or: [{ from: actorId }, { to: actorId }],
                    })
                        .select("from to")
                        .lean()
                        .catch(() => null),
                ]);
                const found = deletedSticker || deletedVoice;
                if (!peerId && found) {
                    const f = found.from?.toString();
                    const t = found.to?.toString();
                    peerId = f === actorId ? t : f;
                }
            }

            if (peerId) {
                io.to(peerId).emit("messageDeleted", {
                    messageId: cleanId,
                    peerId: actorId,
                    deletedBy: actorId,
                });
                io.to(actorId).emit("messageDeleted", {
                    messageId: cleanId,
                    peerId,
                    deletedBy: actorId,
                });
            }
            if (typeof ack === "function") ack({ ok: true, messageId: cleanId, peerId });
        } catch {
            if (typeof ack === "function") ack({ ok: false });
        }
    });

    // Lightweight heartbeat probe so mobile clients recover immediately from OS-suspended sockets
    socket.on("heartbeat", (ack) => {
        if (typeof ack === "function") ack({ ok: true });
    });

    socket.on("requestOnlineUsers", async () => {
        const visibleAll = filterVisibleOnlineUserIds(userSocketsMap);
        if (socket.userId) {
            await getUserPrivacy(socket.userId).catch(() => {});
            const blockedSet = await getBlockedPeerIdsForUser(socket.userId);
            const filtered =
                blockedSet.size > 0
                    ? visibleAll.filter((id) => !blockedSet.has(id))
                    : visibleAll;
            socket.emit("getOnlineUsers", filtered);
            return;
        }
        socket.emit("getOnlineUsers", visibleAll);
    });

    socket.on("syncPendingStickers", () => {
        if (socket.userId) {
            flushPendingStickersForUser(socket.userId, io);
        }
    });

    socket.on("syncPendingVoices", () => {
        if (socket.userId) {
            flushPendingVoicesForUser(socket.userId, io, isUserSocketOnline);
        }
    });

    // Reliable P2P voice relay with 3-day temporary cloud mailbox + background FCM download when offline
    socket.on("sendVoice", async (payload = {}, ack) => {
        try {
            const senderId = socket.userId;
            const {
                to,
                messageId,
                durationMs,
                waveform,
                mimeType,
                dataBase64,
                createdAt,
            } = payload;
            const targetId = to ? to.toString() : "";
            const isTargetOnline = isUserSocketOnline(targetId);
            const disappearAfterMs = senderId && targetId
                ? await getDisappearDurationMs(senderId, targetId)
                : 0;
            const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

            const result = await relayOrQueueVoice({
                senderId,
                targetId,
                messageId,
                durationMs,
                waveform,
                mimeType,
                dataBase64,
                createdAt,
                expiresAt,
                io,
                isTargetOnline,
                excludeSenderSocket: socket,
            });

            if (typeof ack === "function") {
                ack(result);
            }

            if (result?.ok && !isTargetOnline && targetId && senderId) {
                Promise.all([
                    User.findById(senderId).select("fullName profilePic").lean(),
                    User.findById(targetId).select("expoPushToken muteAllNotifications").lean(),
                ])
                    .then(([sender, target]) => {
                        if (target?.expoPushToken) {
                            sendVoiceMessagePush({
                                expoPushToken: target.expoPushToken,
                                senderId,
                                senderName: sender?.fullName || "New voice message",
                                senderAvatar: sender?.profilePic || "",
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
        } catch (err) {
            if (typeof ack === "function") {
                ack({ ok: false, message: err?.message || "Failed to relay voice message" });
            }
        }
    });

    socket.on("voiceDelivered", ({ to, messageId } = {}) => {
        if (!socket.userId || !messageId) return;
        acknowledgePendingVoice(messageId, socket.userId, io);
        if (to) {
            io.to(to.toString()).emit("voiceDelivered", {
                peerId: socket.userId.toString(),
                messageId: messageId.toString(),
            });
        }
    });

    socket.on("voiceRead", ({ to, messageIds } = {}) => {
        if (!socket.userId || !to || !Array.isArray(messageIds) || messageIds.length === 0) return;
        const cleanIds = messageIds.map((id) => id?.toString()).filter(Boolean);
        if (cleanIds.length === 0) return;
        cleanIds.forEach((id) => acknowledgePendingVoice(id, socket.userId, io));
        io.to(to.toString()).emit("messageRead", {
            readerId: socket.userId.toString(),
            messages: cleanIds.map((_id) => ({ _id })),
            messageIds: cleanIds,
        });
    });

    socket.on("deleteVoiceMessage", async ({ messageId, to } = {}, ack) => {
        try {
            if (!socket.userId || !messageId) {
                if (typeof ack === "function") ack({ ok: false });
                return;
            }
            const res = await deleteVoiceMessageEverywhere({
                messageId,
                actorId: socket.userId,
                peerId: to,
                io,
            });
            if (typeof ack === "function") ack(res);
        } catch {
            if (typeof ack === "function") ack({ ok: false });
        }
    });

    // Reliable P2P sticker relay with temporary Cloudinary store-and-forward when recipient is offline
    socket.on("sendSticker", async (payload = {}, ack) => {
        try {
            const senderId = socket.userId;
            const { to, messageId, stickerHash, isAnimated, width, height, dataBase64, createdAt } = payload;
            const targetId = to ? to.toString() : "";
            const targetSockets = targetId ? userSocketsMap.get(targetId) : null;
            const isTargetOnline = Boolean(targetSockets && targetSockets.size > 0);
            const disappearAfterMs = senderId && targetId
                ? await getDisappearDurationMs(senderId, targetId)
                : 0;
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
                createdAt,
                expiresAt,
                io,
                isTargetOnline,
                excludeSenderSocket: socket,
            });

            if (typeof ack === "function") {
                ack(result);
            }

            if (result?.ok && !isTargetOnline && targetId && senderId) {
                Promise.all([
                    User.findById(senderId).select("fullName profilePic").lean(),
                    User.findById(targetId).select("expoPushToken muteAllNotifications").lean(),
                ])
                    .then(([sender, target]) => {
                        if (target?.expoPushToken && !target?.muteAllNotifications) {
                            sendNewMessagePush({
                                expoPushToken: target.expoPushToken,
                                senderId,
                                senderName: sender?.fullName || "New sticker",
                                senderAvatar: sender?.profilePic || "",
                                messageId: result.messageId,
                                isSticker: true,
                            });
                        }
                    })
                    .catch(() => {});
            }
        } catch (err) {
            if (typeof ack === "function") {
                ack({ ok: false, message: err?.message || "Failed to relay sticker" });
            }
        }
    });

    socket.on("stickerDelivered", ({ to, messageId, stickerHash } = {}) => {
        if (!socket.userId || !to || !messageId) return;
        acknowledgePendingSticker(messageId);
        io.to(to.toString()).emit("stickerDelivered", {
            peerId: socket.userId.toString(),
            messageId,
            stickerHash,
        });
    });

    socket.on("stickerRead", ({ to, messageIds } = {}) => {
        if (!socket.userId || !to || !Array.isArray(messageIds) || messageIds.length === 0) return;
        const cleanIds = messageIds.map((id) => id?.toString()).filter(Boolean);
        if (cleanIds.length === 0) return;
        cleanIds.forEach((id) => acknowledgePendingSticker(id));
        io.to(to.toString()).emit("messageRead", {
            readerId: socket.userId.toString(),
            messages: cleanIds.map((_id) => ({ _id })),
            messageIds: cleanIds,
        });
    });

    socket.on("requestSticker", ({ to, messageId, stickerHash } = {}) => {
        if (!socket.userId || !to || !stickerHash) return;
        io.to(to.toString()).emit("stickerRequested", {
            from: socket.userId.toString(),
            messageId,
            stickerHash,
        });
    });

    socket.on("disconnect", async () => {
        console.log("A user disconnected", socket.id);
        if (socket.userId) {
            const uid = socket.userId;
            const sockets = userSocketsMap.get(uid);
            if (sockets) {
                sockets.delete(socket.id);
                if (sockets.size === 0) {
                    userSocketsMap.delete(uid);
                    const lastSeen = new Date();
                    User.findByIdAndUpdate(uid, { lastSeen }).catch(() => {});
                    const [priv, blockedSet] = await Promise.all([
                        getUserPrivacy(uid).catch(() => null),
                        getBlockedPeerIdsForUser(uid).catch(() => new Set()),
                    ]);
                    const lastSeenPayload = {
                        userId: uid,
                        lastSeen: priv?.hideLastSeen ? null : lastSeen.toISOString(),
                    };
                    if (blockedSet.size === 0) {
                        io.emit("userLastSeen", lastSeenPayload);
                    } else {
                        for (const otherUid of userSocketsMap.keys()) {
                            if (!blockedSet.has(otherUid)) {
                                io.to(otherUid).emit("userLastSeen", lastSeenPayload);
                            }
                        }
                    }
                }
            }
        }
        broadcastOnlineUsers();
    });

    // LiveKit Call Signalling Events
    socket.on("callUser", async ({ userToCall, roomName, from, name, avatar, callType, receiverName }, ack) => {
        if (!userToCall || !roomName) return;
        const targetId = userToCall.toString();
        const callerId = (from || socket.userId || "").toString();

        // Prevent self-calling loop
        if (targetId === socket.userId) {
            socket.emit("callFailed", { reason: "self", message: "You cannot call yourself" });
            if (typeof ack === "function") ack({ ok: false, reason: "self" });
            return;
        }

        if (await isBlockedBetween(callerId, targetId)) {
            socket.emit("callFailed", { reason: "offline", message: "User is unavailable" });
            if (typeof ack === "function") ack({ ok: false, reason: "blocked" });
            return;
        }

        const isOnline = userSocketsMap.has(targetId) && userSocketsMap.get(targetId).size > 0;
        const [targetUserDoc, callerAuth, receiverAuth, callerPrivacy] = await Promise.all([
            User.findById(targetId)
                .select("expoPushToken screenshotPrivacy muteAllNotifications")
                .lean()
                .catch(() => null),
            generateCallToken(callerId, name, roomName),
            generateCallToken(targetId, receiverName || "User", roomName),
            getUserPrivacy(callerId),
        ]);

        const targetMuted = Boolean(targetUserDoc?.muteAllNotifications);
        const targetPushToken = targetMuted ? "" : (targetUserDoc?.expoPushToken || "");
        const targetScreenshotPrivacy = targetUserDoc
            ? targetUserDoc.screenshotPrivacy !== false
            : (await getUserPrivacy(targetId)).screenshotPrivacy !== false;

        if (!isOnline && !targetPushToken) {
            socket.emit("callFailed", { reason: "offline", message: "User is currently offline" });
            if (typeof ack === "function") ack({ ok: false, reason: "offline" });
            return;
        }

        const callerScreenshotPrivacy = callerPrivacy?.screenshotPrivacy !== false;
        const signalToken = createCallSignalToken(callerId, targetId, roomName);

        // Notify any online devices/tabs immediately via Socket.IO (unless receiver muted all notifications while not in app)
        if (isOnline) {
            socket.to(targetId).emit("incomingCall", {
                roomName,
                from: callerId,
                name,
                avatar,
                callType: callType || "video",
                callerScreenshotPrivacy,
                ...(signalToken ? { signalToken } : {}),
                token: receiverAuth?.token || null,
                url: receiverAuth?.url || null,
            });
        }

        // Dispatch high-priority data-only FCM push when token exists and notifications are enabled
        if (targetPushToken) {
            const pushKey = `${callerId}:${targetId}`;
            pendingPushedCalls.set(pushKey, {
                expoPushToken: targetPushToken,
                callerId,
                callerName: name || "Incoming Caller",
                callType: callType || "video",
                roomName,
                wasOnline: isOnline,
            });
            setTimeout(() => pendingPushedCalls.delete(pushKey), 50000);

            sendIncomingCallPush({
                expoPushToken: targetPushToken,
                roomName,
                callerId,
                callerName: name,
                callerAvatar: avatar,
                callType: callType || "video",
                receiverToken: receiverAuth?.token || null,
                livekitUrl: receiverAuth?.url || null,
                callerScreenshotPrivacy,
                signalToken,
            });
        }

        // Immediately return caller's token & peer privacy via ack callback
        if (typeof ack === "function") {
            ack({
                ok: true,
                token: callerAuth?.token || null,
                url: callerAuth?.url || null,
                peerScreenshotPrivacy: targetScreenshotPrivacy,
            });
        }
    });

    socket.on("answerCall", ({ to, roomName }) => {
        dismissPendingCallPush(to, socket.userId);
        if (to) {
            socket.to(to.toString()).emit("callAccepted", { roomName });
        }
        // Dismiss ringing modal on any other open tabs of the receiver
        if (socket.userId) {
            socket.to(socket.userId).emit("callHandledElsewhere");
        }
    });

    socket.on("rejectCall", ({ to }) => {
        dismissPendingCallPush(to, socket.userId);
        if (to) {
            socket.to(to.toString()).emit("callRejected");
        }
        // Dismiss ringing modal on any other open tabs of the receiver
        if (socket.userId) {
            socket.to(socket.userId).emit("callHandledElsewhere");
        }
    });

    socket.on("userBusy", ({ to }) => {
        if (to) {
            socket.to(to.toString()).emit("userBusy");
        }
    });

    socket.on("endCall", ({ to }) => {
        if (to) {
            const targetId = to.toString();
            const callerId = socket.userId?.toString() || "";
            const pushedCall = dismissPendingCallPush(callerId, targetId);
            if (pushedCall && !pushedCall.wasOnline) {
                sendMissedCallPush(pushedCall);
            }
            socket.to(targetId).emit("callEnded");
        }
    });
});


export {io, app, server};