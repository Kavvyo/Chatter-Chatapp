import { Server } from 'socket.io';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { AccessToken } from 'livekit-server-sdk';
import User from '../models/user.model.js';
import { sendCallCancelledPush, sendIncomingCallPush, sendMissedCallPush, sendNewMessagePush } from './pushNotifications.js';
import { checkAreFriends } from './friendshipCache.js';
import {
    relayOrQueueSticker,
    flushPendingStickersForUser,
    acknowledgePendingSticker,
} from './stickerRelay.js';
import {
    cacheUserPrivacy,
    getUserPrivacy,
    filterVisibleOnlineUserIds,
} from './privacy.js';
import {
    buildMessagePayload,
    persistMessageInBackground,
    markConversationReadFast,
    markMessagesDelivered,
    getDisappearDurationMs,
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

export function broadcastOnlineUsers() {
    io.emit("getOnlineUsers", filterVisibleOnlineUserIds(userSocketsMap));
}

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
    } else {
        broadcastOnlineUsers();
    }

    socket.on("typing", ({ to }) => {
        if (to) {
            io.to(to.toString()).emit("typing", { from: socket.userId });
        }
    });
    
    socket.on("stopTyping", ({ to }) => {
        if (to) {
            io.to(to.toString()).emit("stopTyping", { from: socket.userId });
        }
    });

    // Fast WebSocket-first text message relay with silent background MongoDB persistence
    socket.on("sendMessage", async ({ to, text, localId } = {}, ack) => {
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
            const areFriends = await checkAreFriends(senderId, targetId);
            if (!areFriends) {
                if (typeof ack === "function") ack({ ok: false, message: "You must be friends to send a message." });
                return;
            }

            const isTargetOnline = Boolean(userSocketsMap.get(targetId)?.size);
            const disappearAfterMs = await getDisappearDurationMs(senderId, targetId);
            const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

            const { doc, wire } = buildMessagePayload({
                senderId,
                receiverId: targetId,
                text: cleanText,
                delivered: isTargetOnline,
                expiresAt,
            });

            // Deliver immediately over live WebSocket before database write settles
            if (isTargetOnline) {
                io.to(targetId).emit("newMessage", wire);
            }
            // Mirror across sender's other logged-in tabs/devices
            socket.to(senderId.toString()).emit("newMessage", wire);

            if (typeof ack === "function") {
                ack({ ok: true, message: wire, localId });
            }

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
                                messageId: wire._id,
                                text: cleanText,
                                hasImage: false,
                            });
                        }
                    })
                    .catch(() => {});
            }
        } catch (err) {
            if (typeof ack === "function") {
                ack({ ok: false, message: err?.message || "Failed to relay message" });
            }
        }
    });

    // Fast WebSocket read-receipt sync
    socket.on("markAsRead", async ({ to, messageIds } = {}) => {
        try {
            if (!socket.userId || !to) return;
            await markConversationReadFast(to.toString(), socket.userId, io, messageIds);
        } catch {
            // Safe fallback on next poll/open
        }
    });

    // Lightweight heartbeat probe so mobile clients recover immediately from OS-suspended sockets
    socket.on("heartbeat", (ack) => {
        if (typeof ack === "function") ack({ ok: true });
    });

    socket.on("requestOnlineUsers", async () => {
        if (socket.userId) {
            await getUserPrivacy(socket.userId).catch(() => {});
        }
        socket.emit("getOnlineUsers", filterVisibleOnlineUserIds(userSocketsMap));
    });

    socket.on("syncPendingStickers", () => {
        if (socket.userId) {
            flushPendingStickersForUser(socket.userId, io);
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
                    const priv = await getUserPrivacy(uid).catch(() => null);
                    io.emit("userLastSeen", {
                        userId: uid,
                        lastSeen: priv?.hideLastSeen ? null : lastSeen.toISOString(),
                    });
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

        const isOnline = userSocketsMap.has(targetId) && userSocketsMap.get(targetId).size > 0;
        let targetUserDoc = null;
        try {
            targetUserDoc = await User.findById(targetId)
                .select("expoPushToken screenshotPrivacy muteAllNotifications")
                .lean();
        } catch {
            targetUserDoc = null;
        }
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

        // Sign both caller & receiver LiveKit JWT tokens and fetch caller privacy in parallel
        const [callerAuth, receiverAuth, callerPrivacy] = await Promise.all([
            generateCallToken(callerId, name, roomName),
            generateCallToken(targetId, receiverName || "User", roomName),
            getUserPrivacy(callerId),
        ]);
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