import { Server } from 'socket.io';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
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
import { isTrustedCloudinaryUrl } from './cloudinary.js';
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
    createDurableMessage,
    createCallLogMessage,
    markConversationReadFast,
    markMessagesDelivered,
    acknowledgeMessagesDelivered,
    getDisappearDurationMs,
    cancelPendingMessageById,
    deleteSingleMessageBySender,
    updatePendingMessageText,
    recordDeletedTombstone,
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

/**
 * Generates a short-lived, read-only probe JWT for LiveKit Cloud `/settings/regions` discovery.
 * Cannot publish or subscribe to any real call room — purely lets clients pre-cache the nearest
 * LiveKit regional edge URL at login & after Wi-Fi <-> cellular switches (saving ~200-350ms per call).
 */
export async function generateRegionPrewarmToken(identity) {
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    const url = process.env.LIVEKIT_URL;
    if (!apiKey || !apiSecret || !url) return null;

    const at = new AccessToken(apiKey, apiSecret, {
        identity: `probe_${identity.toString()}`,
        ttl: "15m",
    });

    at.addGrant({
        roomJoin: true,
        room: "__chatter_region_probe__",
        canPublish: false,
        canSubscribe: false,
        canPublishData: false,
    });

    const token = await at.toJwt();
    return { token, url };
}

const app = express();
const server = http.createServer(app);
// Disable Nagle's algorithm so small real-time WebSocket frames (typing, receipts, messages)
// flush immediately with 0ms kernel buffering delay instead of up to 40ms.
server.on("connection", (tcpSocket) => {
    tcpSocket.setNoDelay(true);
    tcpSocket.setKeepAlive(true, 15000);
});

// Matches single- or multi-label Railway subdomains (e.g. https://chatter-chatapp-production.up.railway.app)
const RAILWAY_ORIGIN_RE = /^https:\/\/(?:[a-z0-9-]+\.)+railway\.app$/i;

const STATIC_ALLOWED_ORIGINS = new Set([
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8081",
    "http://127.0.0.1:8081",
    "http://localhost:5001",
    "https://chatter-chatapp-production.up.railway.app",
]);

export function isAllowedOrigin(origin) {
    // Allow non-browser requests (native mobile apps, curl, server-to-server)
    if (!origin) return true;
    const normalized = String(origin).trim().replace(/\/+$/, "");
    if (STATIC_ALLOWED_ORIGINS.has(normalized)) return true;
    if (
        normalized.startsWith("http://localhost:") ||
        normalized.startsWith("http://127.0.0.1:") ||
        normalized.startsWith("http://192.168.") ||
        RAILWAY_ORIGIN_RE.test(normalized)
    ) {
        return true;
    }
    const envClientUrls = (process.env.CLIENT_URL || "")
        .split(",")
        .map((u) => u.trim().replace(/\/+$/, ""))
        .filter(Boolean);
    if (envClientUrls.includes(normalized)) return true;
    return false;
}

const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            if (isAllowedOrigin(origin)) {
                return callback(null, true);
            }
            return callback(new Error('CORS origin not allowed: ' + origin), false);
        },
        credentials: true
    },
    transports: ["websocket", "polling"],
    maxHttpBufferSize: 8 * 1024 * 1024, // Supports 4 MiB binary voice (~5.33 MiB base64 JSON) safely
    pingInterval: 20000,
    pingTimeout: 25000, // Tolerant of 2G/EDGE RTT jitter while foreground tracking handles instant pushes
    perMessageDeflate: false,
    connectionStateRecovery: {
        maxDisconnectionDuration: 2 * 60 * 1000,
        skipMiddlewares: false,
    },
});

// Store connected sockets per user: userId -> Map<socket.id, { platform: string }>
const userSocketsMap = new Map();
// Track active offline pushed calls so hangup converts notification to "Missed call"
const pendingPushedCalls = new Map();
let cachedRoomServiceClient = null;
let cachedRoomServiceHost = "";

function getLiveKitRoomService() {
    const rawUrl = (process.env.LIVEKIT_URL || "").trim();
    const apiKey = (process.env.LIVEKIT_API_KEY || "").trim();
    const apiSecret = (process.env.LIVEKIT_API_SECRET || "").trim();
    if (!rawUrl || !apiKey || !apiSecret) return null;
    const host = rawUrl.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://").replace(/\/+$/, "");
    if (!cachedRoomServiceClient || cachedRoomServiceHost !== host) {
        cachedRoomServiceClient = new RoomServiceClient(host, apiKey, apiSecret);
        cachedRoomServiceHost = host;
    }
    return cachedRoomServiceClient;
}

/**
 * Checks whether a LiveKit room currently has active participants.
 * Returns `true` if occupied, `false` if definitely empty/non-existent, or `null` if unknown/timeout.
 */
async function isLiveKitRoomOccupied(roomName, timeoutMs = 1800) {
    if (!roomName) return false;
    const client = getLiveKitRoomService();
    if (!client) return null;
    try {
        const result = await Promise.race([
            client.listParticipants(roomName.toString()),
            new Promise((resolve) => setTimeout(() => resolve("__TIMEOUT__"), timeoutMs)),
        ]);
        if (result === "__TIMEOUT__") return null;
        return Array.isArray(result) && result.length > 0;
    } catch (err) {
        const msg = String(err?.message || err || "").toLowerCase();
        // LiveKit Twirp returns 404 / "not found" when the room no longer exists
        if (msg.includes("not found") || msg.includes("404") || err?.status === 404) {
            return false;
        }
        return null;
    }
}

function clearDeadFcmToken(userId, deadFcmToken) {
    if (!userId) return;
    const uid = userId.toString();
    invalidateCallTargetCache(uid);
    if (!deadFcmToken) return;
    User.updateOne({ _id: uid, fcmToken: deadFcmToken }, { $set: { fcmToken: "" } }).catch(() => {});
}

// Track active/ringing call sessions for instant orphan cleanup, busy detection, and missed-call pushes
const activeCallSessions = new Map(); // roomName -> { callerId, calleeId, callType, answered, callerName, targetPushToken, targetFcmToken, createdAt, ringTimeoutId, holdBy }
const userActiveCallRoom = new Map(); // userId -> roomName
// In-flight initiation lock prevents socket + 350ms HTTP hedge from double-creating timers & FCM pushes
const pendingCallInitiations = new Map(); // roomName -> Promise<object>
const MAX_ANSWERED_CALL_DURATION_MS = 4 * 60 * 60 * 1000; // 4h hard ceiling against leaked busy sessions
// Fast 10-min in-memory cache of call push target metadata (0ms hot-path callUser without MongoDB stall;
// explicitly invalidated whenever user saves push token or updates privacy)
const callTargetCache = new Map(); // userId -> { expoPushToken, fcmToken, muteAllNotifications, screenshotPrivacy, cachedAt }
const CALL_TARGET_CACHE_TTL_MS = 10 * 60_000;

export function invalidateCallTargetCache(userId) {
    if (!userId) return;
    callTargetCache.delete(userId.toString());
}

async function getCallTargetMeta(userId) {
    const uid = userId.toString();
    const cached = callTargetCache.get(uid);
    if (cached && Date.now() - cached.cachedAt < CALL_TARGET_CACHE_TTL_MS) {
        return cached;
    }
    const doc = await User.findById(uid)
        .select("expoPushToken fcmToken screenshotPrivacy muteAllNotifications")
        .lean()
        .catch(() => null);
    if (!doc) return null;
    const entry = {
        expoPushToken: doc.expoPushToken || "",
        fcmToken: doc.fcmToken || "",
        muteAllNotifications: Boolean(doc.muteAllNotifications),
        screenshotPrivacy: doc.screenshotPrivacy !== false,
        cachedAt: Date.now(),
    };
    callTargetCache.set(uid, entry);
    return entry;
}

function clearCallSession(roomName) {
    if (!roomName) return null;
    const session = activeCallSessions.get(roomName);
    if (!session) return null;
    if (session.ringTimeoutId) clearTimeout(session.ringTimeoutId);
    if (session.reapTimerId) clearTimeout(session.reapTimerId);
    activeCallSessions.delete(roomName);
    if (userActiveCallRoom.get(session.callerId) === roomName) {
        userActiveCallRoom.delete(session.callerId);
    }
    if (userActiveCallRoom.get(session.calleeId) === roomName) {
        userActiveCallRoom.delete(session.calleeId);
    }
    return session;
}

export function canUserAccessCallRoom(roomName, userId) {
    if (!roomName || !userId) return false;
    const rName = roomName.toString();
    const uid = userId.toString();
    const session = activeCallSessions.get(rName);
    if (session) {
        return session.callerId === uid || session.calleeId === uid;
    }
    // Fallback for valid call room format (`call_<callerId>_<calleeId>_<ts>`) after server restart
    const match = /^call_([a-f0-9]{24})_([a-f0-9]{24})_\d+$/i.exec(rName);
    if (match) {
        return match[1] === uid || match[2] === uid;
    }
    return false;
}

// Periodically reap orphaned answered sessions (>4h or emptied in LiveKit with no online sockets)
const staleCallSweeper = setInterval(async () => {
    const now = Date.now();
    for (const [rName, session] of Array.from(activeCallSessions.entries())) {
        if (!session.answered) {
            if (now - (session.createdAt || now) > 90_000) {
                clearCallSession(rName);
            }
            continue;
        }
        const ageMs = now - (session.answeredAt || session.createdAt || now);
        if (ageMs > MAX_ANSWERED_CALL_DURATION_MS) {
            clearCallSession(rName);
            continue;
        }
        if (ageMs > 90_000 && !isUserSocketOnline(session.callerId) && !isUserSocketOnline(session.calleeId)) {
            const occupied = await isLiveKitRoomOccupied(rName, 1800);
            if (occupied === false) {
                const live = activeCallSessions.get(rName);
                if (live && live.answered) {
                    clearCallSession(rName);
                    const dur = live.answeredAt ? Math.max(1, Math.round((Date.now() - live.answeredAt) / 1000)) : 1;
                    recordCallLogOnce({
                        callerId: live.callerId,
                        calleeId: live.calleeId,
                        callType: live.callType,
                        status: "completed",
                        durationSec: dur,
                        roomName: rName,
                        session: live,
                    });
                }
            }
        }
    }
}, 5 * 60_000);
if (typeof staleCallSweeper.unref === "function") staleCallSweeper.unref();

function findSessionBetween(userA, userB) {
    if (!userA || !userB) return null;
    const a = userA.toString();
    const b = userB.toString();
    const roomA = userActiveCallRoom.get(a);
    if (roomA) {
        const s = activeCallSessions.get(roomA);
        if (s && ((s.callerId === a && s.calleeId === b) || (s.callerId === b && s.calleeId === a))) {
            return { roomName: roomA, session: s };
        }
    }
    for (const [rName, s] of activeCallSessions.entries()) {
        if ((s.callerId === a && s.calleeId === b) || (s.callerId === b && s.calleeId === a)) {
            return { roomName: rName, session: s };
        }
    }
    return null;
}

function extractCookieValue(cookieHeader, name) {
    if (!cookieHeader || typeof cookieHeader !== "string") return null;
    const parts = cookieHeader.split(";");
    for (const part of parts) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        if (k === name) {
            return decodeURIComponent(part.slice(idx + 1).trim());
        }
    }
    return null;
}

// Authenticate Socket.IO handshakes via JWT (auth.token, Bearer header, or jwt cookie)
io.use((socket, next) => {
    try {
        const authToken =
            (typeof socket.handshake.auth?.token === "string" && socket.handshake.auth.token.trim()) ||
            (typeof socket.handshake.headers?.authorization === "string" &&
                socket.handshake.headers.authorization.startsWith("Bearer ") &&
                socket.handshake.headers.authorization.slice(7).trim()) ||
            extractCookieValue(socket.handshake.headers?.cookie, "jwt");

        const platform = String(
            socket.handshake.auth?.platform || socket.handshake.query?.platform || "unknown"
        ).toLowerCase();
        socket.clientPlatform = platform;
        const rawFg = socket.handshake.auth?.foreground ?? socket.handshake.query?.foreground;
        socket.clientForeground = rawFg === undefined ? true : !(rawFg === false || rawFg === "false" || rawFg === "0");

        if (authToken && process.env.JWT_SECRET) {
            try {
                const decoded = jwt.verify(authToken, process.env.JWT_SECRET);
                if (decoded?.userId) {
                    socket.userId = decoded.userId.toString();
                    socket.isJwtAuthenticated = true;
                    return next();
                }
            } catch {
                return next(new Error("Unauthorized: invalid socket token"));
            }
        }

        // Strict mode opt-in via env; otherwise allow valid ObjectId query.userId for older mobile APKs
        if (process.env.REQUIRE_SOCKET_JWT === "true") {
            return next(new Error("Unauthorized: token required"));
        }

        const rawQueryUid = socket.handshake.query?.userId;
        const queryUid = rawQueryUid ? rawQueryUid.toString().trim() : "";
        if (!queryUid || !mongoose.Types.ObjectId.isValid(queryUid)) {
            return next(new Error("Unauthorized: missing valid identity"));
        }
        socket.userId = queryUid;
        socket.isJwtAuthenticated = false;
        return next();
    } catch {
        return next(new Error("Unauthorized"));
    }
});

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

export function dismissPendingCallPush(callerUid, calleeUid, { notifyCancel = true } = {}) {
    if (!callerUid || !calleeUid) return null;
    const pushKey = `${callerUid.toString()}:${calleeUid.toString()}`;
    const pushedCall = pendingPushedCalls.get(pushKey);
    if (!pushedCall) return null;
    pendingPushedCalls.delete(pushKey);
    // Only dispatch `call_cancelled` FCM when caller cancelled/timed out — NEVER when callee
    // accepted/declined, otherwise the callee's own phone receives `call_cancelled` ~300ms later
    // and kills the call they just answered!
    if (notifyCancel) {
        sendCallCancelledPush(pushedCall);
    }
    return pushedCall;
}

function recordCallLogOnce({ callerId, calleeId, callType = "voice", status = "missed", durationSec = 0, roomName = null, session = null }) {
    if (!callerId || !calleeId) return;
    if (session) {
        if (session.logged) return;
        session.logged = true;
    }
    const cId = callerId.toString();
    const tId = calleeId.toString();
    createCallLogMessage({
        callerId: cId,
        calleeId: tId,
        callType,
        status,
        durationSec,
        roomName,
        onReadyToBroadcast: (wire) => {
            io.to(cId).emit("newMessage", wire);
            io.to(tId).emit("newMessage", wire);
        },
    }).catch((err) => {
        console.warn("Failed to record call log:", err?.message || err);
    });
}

export function handleCallSignalAction({ callerId, calleeId, roomName, action }) {
    if (!callerId || !calleeId || !action) return { ok: false, ended: false };
    const cId = callerId.toString();
    const tId = calleeId.toString();

    const matched = roomName
        ? { roomName, session: activeCallSessions.get(roomName) }
        : findSessionBetween(cId, tId);

    if (action === "ringing") {
        // If the call session no longer exists, caller already hung up or timed out before callee woke up!
        // Tell callee immediately so they stop ringing instead of showing a ghost incoming call.
        if (!matched?.session) {
            io.to(tId).emit("callEnded", { roomName: roomName || "", reason: "ended" });
            return { ok: false, ended: true };
        }
        // Callee's device confirmed receipt (via Socket.IO or native FCM wakeup):
        // Do NOT dismiss the pending push — let the device keep ringing and notify caller once.
        if (matched.session.answered || matched.session.ringing) {
            return { ok: true, ended: false };
        }
        matched.session.ringing = true;
        io.to(cId).emit("callRinging", {
            roomName: roomName || matched?.roomName || "",
            from: tId,
        });
        return { ok: true, ended: false };
    }

    if (action === "accept") {
        dismissPendingCallPush(cId, tId, { notifyCancel: false });
        // Reject stale accept on an already-ended call so callee NEVER gets stuck on "Connecting..."!
        if (!matched?.session) {
            io.to(tId).emit("callEnded", { roomName: roomName || "", reason: "ended" });
            return { ok: false, ended: true };
        }
        matched.session.answered = true;
        if (!matched.session.answeredAt) {
            matched.session.answeredAt = Date.now();
        }
        if (matched.session.ringTimeoutId) {
            clearTimeout(matched.session.ringTimeoutId);
            matched.session.ringTimeoutId = null;
        }
        io.to(cId).emit("callAccepted", { roomName: roomName || matched?.roomName || "" });
        io.to(tId).emit("callHandledElsewhere", { roomName: roomName || matched?.roomName || "" });
        return { ok: true, ended: false };
    }
    if (action === "decline") {
        dismissPendingCallPush(cId, tId, { notifyCancel: false });
        const session = matched?.session || null;
        const resolvedRoom = matched?.roomName || roomName || null;
        if (resolvedRoom) clearCallSession(resolvedRoom);
        if (session) {
            recordCallLogOnce({
                callerId: session.callerId,
                calleeId: session.calleeId,
                callType: session.callType,
                status: "declined",
                durationSec: 0,
                roomName: resolvedRoom,
                session,
            });
        }
        io.to(cId).emit("callRejected", { roomName: resolvedRoom || "" });
        io.to(tId).emit("callHandledElsewhere", { roomName: resolvedRoom || "" });
        return { ok: true, ended: false };
    }
    if (action === "hold" || action === "unhold") {
        const isHold = action === "hold";
        const session = matched?.session || null;
        const resolvedRoom = matched?.roomName || roomName || "";
        if (session) {
            if (!session.holdBy) session.holdBy = new Set();
            if (isHold) {
                session.holdBy.add(tId);
            } else {
                session.holdBy.delete(tId);
            }
            const peerId = session.callerId === tId ? session.calleeId : session.callerId;
            if (peerId) {
                io.to(peerId).emit("callHold", {
                    from: tId,
                    roomName: resolvedRoom,
                    onHold: isHold,
                });
            }
            return { ok: true, ended: false };
        }
        if (cId && cId !== tId) {
            io.to(cId).emit("callHold", {
                from: tId,
                roomName: resolvedRoom,
                onHold: isHold,
            });
        }
        return { ok: true, ended: false };
    }
    if (action === "busy") {
        dismissPendingCallPush(cId, tId, { notifyCancel: false });
        const session = matched?.session || null;
        const resolvedRoom = matched?.roomName || roomName || null;
        if (resolvedRoom) clearCallSession(resolvedRoom);
        if (session && !session.answered) {
            recordCallLogOnce({
                callerId: session.callerId,
                calleeId: session.calleeId,
                callType: session.callType,
                status: "busy",
                durationSec: 0,
                roomName: resolvedRoom,
                session,
            });
        }
        io.to(cId).emit("userBusy", { roomName: resolvedRoom || "" });
        return { ok: true, ended: false };
    }
    if (action === "end") {
        const session = matched?.session || null;
        const resolvedRoom = matched?.roomName || roomName || null;
        const wasUnansweredCallerCancel = Boolean(
            session && !session.answered && session.callerId === tId
        );
        if (resolvedRoom) clearCallSession(resolvedRoom);
        if (session) {
            const durSec = session.answered && session.answeredAt
                ? Math.max(0, Math.round((Date.now() - session.answeredAt) / 1000))
                : 0;
            recordCallLogOnce({
                callerId: session.callerId,
                calleeId: session.calleeId,
                callType: session.callType,
                status: session.answered ? "completed" : "missed",
                durationSec: durSec,
                roomName: resolvedRoom,
                session,
            });
            // Notify both peers (supports both caller-initiated and killed-app callee-initiated native hangup)
            io.to(session.callerId).emit("callEnded", { roomName: resolvedRoom || "", reason: "ended" });
            io.to(session.calleeId).emit("callEnded", { roomName: resolvedRoom || "", reason: "ended" });
            if (!session.answered) {
                const pushed = dismissPendingCallPush(session.callerId, session.calleeId, { notifyCancel: true });
                if (wasUnansweredCallerCancel) {
                    if (pushed) {
                        sendMissedCallPush(pushed);
                    } else if (session.targetPushToken || session.targetFcmToken) {
                        sendCallCancelledPush({
                            expoPushToken: session.targetPushToken,
                            fcmToken: session.targetFcmToken,
                            callerId: session.callerId,
                            roomName: resolvedRoom || "",
                        });
                        sendMissedCallPush({
                            expoPushToken: session.targetPushToken,
                            fcmToken: session.targetFcmToken,
                            callerId: session.callerId,
                            callerName: session.callerName || "Incoming Caller",
                            callType: session.callType || "video",
                            roomName: resolvedRoom || "",
                        });
                    }
                } else if (!pushed && (session.targetPushToken || session.targetFcmToken)) {
                    sendCallCancelledPush({
                        expoPushToken: session.targetPushToken,
                        fcmToken: session.targetFcmToken,
                        callerId: session.callerId,
                        roomName: resolvedRoom || "",
                    });
                }
            } else {
                // Answered call ended via native HTTP signal: if peer has no active socket,
                // wake/notify their native engine with explicit `call_ended` so they never stall.
                const peerId = session.callerId === tId ? session.calleeId : session.callerId;
                if (peerId && !isUserSocketOnline(peerId)) {
                    getCallTargetMeta(peerId)
                        .then((meta) => {
                            if (meta && (meta.fcmToken || meta.expoPushToken)) {
                                sendCallCancelledPush({
                                    expoPushToken: meta.expoPushToken || "",
                                    fcmToken: meta.fcmToken || "",
                                    callerId: tId,
                                    roomName: resolvedRoom || "",
                                    type: "call_ended",
                                    onInvalidToken: () => clearDeadFcmToken(peerId, meta.fcmToken || ""),
                                });
                            }
                        })
                        .catch(() => {});
                }
            }
        } else {
            // Even if session was already cleared, dismiss any pending push in either peer direction
            dismissPendingCallPush(cId, tId, { notifyCancel: true }) ||
                dismissPendingCallPush(tId, cId, { notifyCancel: true });
            io.to(cId).emit("callEnded", { roomName: resolvedRoom || "", reason: "ended" });
            io.to(tId).emit("callEnded", { roomName: resolvedRoom || "", reason: "ended" });
        }
        return { ok: true, ended: true };
    }
    return { ok: false, ended: false };
}

export function getCallSessionState({ roomName, userId }) {
    if (!roomName || !userId) {
        return { exists: false, active: false, answered: false, ringing: false };
    }
    const session = activeCallSessions.get(roomName.toString());
    const uid = userId.toString();
    if (!session || (session.callerId !== uid && session.calleeId !== uid)) {
        return { exists: false, active: false, answered: false, ringing: false };
    }
    const peerId = session.callerId === uid ? session.calleeId : session.callerId;
    return {
        exists: true,
        active: true,
        answered: Boolean(session.answered),
        ringing: Boolean(session.ringing),
        peerOnHold: Boolean(session.holdBy && session.holdBy.has(peerId)),
    };
}

/**
 * Dual-path, idempotent call initiation shared by Socket.IO (`callUser`) and HTTP (`POST /api/livekit/call`).
 * Calling twice with the same roomName (e.g. socket + HTTP fallback race) returns tokens cleanly without double-ringing.
 */
export async function initiateCallSession({
    callerId,
    targetId,
    roomName,
    name = "User",
    avatar = "",
    callType = "video",
    receiverName = "User",
    callerSocket = null,
}) {
    if (!callerId || !targetId || !roomName) {
        return { ok: false, reason: "invalid", message: "Missing call parameters" };
    }
    const cId = callerId.toString();
    const tId = targetId.toString();
    const rName = roomName.toString();
    const resolvedType = callType === "voice" || callType === "audio" ? "voice" : "video";

    if (tId === cId) {
        if (callerSocket) {
            callerSocket.emit("callFailed", { roomName: rName, reason: "self", message: "You cannot call yourself" });
        }
        return { ok: false, reason: "self", message: "You cannot call yourself" };
    }

    // Atomic idempotency: coalesce concurrent socket + 350ms HTTP hedge initiations for the same roomName
    const inFlightInit = pendingCallInitiations.get(rName);
    if (inFlightInit) {
        return await inFlightInit;
    }

    // Idempotent fast-path: if this exact roomName was already initiated by this caller (e.g. socket + HTTP race),
    // mint/return caller credentials without resetting the session or sending a duplicate push.
    const existingSameRoom = activeCallSessions.get(rName);
    if (existingSameRoom && existingSameRoom.callerId === cId && existingSameRoom.calleeId === tId) {
        const [callerAuth, targetMeta] = await Promise.all([
            generateCallToken(cId, name, rName),
            getCallTargetMeta(tId),
        ]);
        const targetScreenshotPrivacy = targetMeta
            ? targetMeta.screenshotPrivacy !== false
            : (await getUserPrivacy(tId)).screenshotPrivacy !== false;
        return {
            ok: true,
            roomName: rName,
            token: callerAuth?.token || null,
            url: callerAuth?.url || null,
            peerScreenshotPrivacy: targetScreenshotPrivacy,
        };
    }

    const initPromise = (async () => {
    // Busy check if target is already in an active answered call with someone else.
    // Verify against LiveKit when the session is >15s old so a crashed client can NEVER leave a permanent busy lock!
    const targetExistingRoom = userActiveCallRoom.get(tId);
    if (targetExistingRoom && targetExistingRoom !== rName) {
        const targetSession = activeCallSessions.get(targetExistingRoom);
        if (
            targetSession &&
            targetSession.answered &&
            targetSession.callerId !== cId &&
            targetSession.calleeId !== cId
        ) {
            const sessionAgeMs = Date.now() - (targetSession.answeredAt || targetSession.createdAt || Date.now());
            let stillBusy = true;
            if (sessionAgeMs > MAX_ANSWERED_CALL_DURATION_MS) {
                clearCallSession(targetExistingRoom);
                stillBusy = false;
            } else if (sessionAgeMs > 15_000) {
                const occupied = await isLiveKitRoomOccupied(targetExistingRoom, 1500);
                if (occupied === false) {
                    clearCallSession(targetExistingRoom);
                    stillBusy = false;
                }
            }
            if (stillBusy) {
                if (callerSocket) {
                    callerSocket.emit("userBusy", { roomName: rName });
                }
                return { ok: false, reason: "busy", message: "User is busy on another call" };
            }
        }
    }

    // Run block check, cached push metadata lookup, privacy lookup, and both LiveKit JWTs in parallel (~1-3ms warm!)
    const [blocked, targetMeta, callerAuth, receiverAuth, callerPrivacy] = await Promise.all([
        isBlockedBetween(cId, tId),
        getCallTargetMeta(tId),
        generateCallToken(cId, name, rName),
        generateCallToken(tId, receiverName || "User", rName),
        getUserPrivacy(cId),
    ]);

    if (blocked) {
        if (callerSocket) {
            callerSocket.emit("callFailed", { roomName: rName, reason: "offline", message: "User is unavailable" });
        }
        return { ok: false, reason: "blocked", message: "User is unavailable" };
    }

    const isOnline = userSocketsMap.has(tId) && userSocketsMap.get(tId).size > 0;
    const targetMuted = Boolean(targetMeta?.muteAllNotifications);
    const targetPushToken = targetMuted ? "" : (targetMeta?.expoPushToken || "");
    const targetFcmToken = targetMuted ? "" : (targetMeta?.fcmToken || "");
    const targetScreenshotPrivacy = targetMeta
        ? targetMeta.screenshotPrivacy !== false
        : (await getUserPrivacy(tId)).screenshotPrivacy !== false;

    if (!isOnline && !targetPushToken && !targetFcmToken) {
        if (callerSocket) {
            callerSocket.emit("callFailed", { roomName: rName, reason: "offline", message: "User is currently offline" });
        }
        return { ok: false, reason: "offline", message: "User is currently offline" };
    }

    const callerScreenshotPrivacy = callerPrivacy?.screenshotPrivacy !== false;
    const signalToken = createCallSignalToken(cId, tId, rName);

    const prevCallerRoom = userActiveCallRoom.get(cId);
    if (prevCallerRoom && prevCallerRoom !== rName) {
        const prevSession = activeCallSessions.get(prevCallerRoom);
        if (prevSession && !prevSession.answered && prevSession.calleeId === cId && prevSession.callerId !== tId) {
            io.to(prevSession.callerId).emit("userBusy", { roomName: prevCallerRoom });
            dismissPendingCallPush(prevSession.callerId, cId, { notifyCancel: false });
        }
        clearCallSession(prevCallerRoom);
    }

    const ringTimeoutId = setTimeout(() => {
        const live = activeCallSessions.get(rName);
        if (!live || live.answered) return;
        clearCallSession(rName);
        const pushed = dismissPendingCallPush(cId, tId);
        if (pushed) {
            sendMissedCallPush(pushed);
        } else if (targetPushToken || targetFcmToken) {
            sendCallCancelledPush({
                expoPushToken: targetPushToken,
                fcmToken: targetFcmToken,
                callerId: cId,
                roomName: rName,
            });
            sendMissedCallPush({
                expoPushToken: targetPushToken,
                fcmToken: targetFcmToken,
                callerId: cId,
                callerName: name || "Incoming Caller",
                callType: resolvedType,
                roomName: rName,
            });
        }
        io.to(tId).emit("callEnded", { roomName: rName });
        recordCallLogOnce({
            callerId: cId,
            calleeId: tId,
            callType: resolvedType,
            status: "missed",
            durationSec: 0,
            roomName: rName,
            session: live,
        });
    }, 48_000);
    if (typeof ringTimeoutId.unref === "function") ringTimeoutId.unref();

    activeCallSessions.set(rName, {
        callerId: cId,
        calleeId: tId,
        callType: resolvedType,
        answered: false,
        answeredAt: null,
        ringing: false,
        logged: false,
        callerName: name || "Incoming Caller",
        targetPushToken,
        targetFcmToken,
        createdAt: Date.now(),
        ringTimeoutId,
        reapTimerId: null,
        holdBy: new Set(),
    });
    userActiveCallRoom.set(cId, rName);
    if (!userActiveCallRoom.has(tId)) {
        userActiveCallRoom.set(tId, rName);
    }

    // Notify any online devices/tabs immediately via Socket.IO
    if (isOnline) {
        const emitter = callerSocket ? callerSocket.to(tId) : io.to(tId);
        emitter.emit("incomingCall", {
            roomName: rName,
            from: cId,
            name,
            avatar,
            callType: resolvedType,
            callerScreenshotPrivacy,
            ...(signalToken ? { signalToken } : {}),
            token: receiverAuth?.token || null,
            url: receiverAuth?.url || null,
        });
    }

    // Dispatch high-priority data-only FCM push in parallel when token exists and notifications are enabled
    if (targetPushToken || targetFcmToken) {
        const pushKey = `${cId}:${tId}`;
        pendingPushedCalls.set(pushKey, {
            expoPushToken: targetPushToken,
            fcmToken: targetFcmToken,
            callerId: cId,
            callerName: name || "Incoming Caller",
            callType: resolvedType,
            roomName: rName,
            wasOnline: isOnline,
        });
        const cleanupPushTimer = setTimeout(() => pendingPushedCalls.delete(pushKey), 52_000);
        if (typeof cleanupPushTimer.unref === "function") cleanupPushTimer.unref();

        sendIncomingCallPush({
            expoPushToken: targetPushToken,
            fcmToken: targetFcmToken,
            roomName: rName,
            callerId: cId,
            callerName: name,
            callerAvatar: avatar,
            callType: resolvedType,
            receiverToken: receiverAuth?.token || null,
            livekitUrl: receiverAuth?.url || null,
            callerScreenshotPrivacy,
            signalToken,
            onInvalidToken: () => clearDeadFcmToken(tId, targetFcmToken),
        });
    }

    return {
        ok: true,
        roomName: rName,
        token: callerAuth?.token || null,
        url: callerAuth?.url || null,
        peerScreenshotPrivacy: targetScreenshotPrivacy,
    };
    })();

    pendingCallInitiations.set(rName, initPromise);
    try {
        return await initPromise;
    } finally {
        if (pendingCallInitiations.get(rName) === initPromise) {
            pendingCallInitiations.delete(rName);
        }
    }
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

export function hasActiveMobileSocket(userId) {
    if (!userId) return false;
    const sockets = userSocketsMap.get(userId.toString());
    if (!sockets || sockets.size === 0) return false;
    for (const meta of sockets.values()) {
        if (meta?.platform === "android" || meta?.platform === "ios") {
            return true;
        }
    }
    return false;
}

export function hasForegroundMobileSocket(userId) {
    if (!userId) return false;
    const sockets = userSocketsMap.get(userId.toString());
    if (!sockets || sockets.size === 0) return false;
    for (const meta of sockets.values()) {
        if (
            (meta?.platform === "android" || meta?.platform === "ios") &&
            meta?.foreground !== false
        ) {
            return true;
        }
    }
    return false;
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
                // Fail closed: do not leak unfiltered presence on error
            }
        })
    );
}

function isUserSocketOnline(userId) {
    if (!userId) return false;
    const sockets = userSocketsMap.get(userId.toString());
    return Boolean(sockets && sockets.size > 0);
}

function hasAnyForegroundSocket(userId) {
    if (!userId) return false;
    const sockets = userSocketsMap.get(userId.toString());
    if (!sockets || sockets.size === 0) return false;
    for (const meta of sockets.values()) {
        if (meta?.foreground !== false) return true;
    }
    return false;
}

async function recordAndBroadcastLastSeen(uid) {
    try {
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
    } catch {
        // ignore lastSeen broadcast errors
    }
}

// Periodically purge offline voice messages older than 3 days from cloud and notify online senders
setInterval(() => {
    sweepExpiredPendingVoices(io, isUserSocketOnline).catch(() => {});
}, 15 * 60 * 1000).unref();

io.on("connection", (socket) => {
    const uid = socket.userId;
    if (!uid) {
        socket.disconnect(true);
        return;
    }

    socket.join(uid);
    socket.typingTargets = new Set();

    if (!userSocketsMap.has(uid)) {
        userSocketsMap.set(uid, new Map());
    }
    userSocketsMap.get(uid).set(socket.id, {
        platform: socket.clientPlatform || "unknown",
        foreground: socket.clientForeground !== false,
    });

    // Send LiveKit endpoint URL + lightweight region-probe token right on connect
    // so mobile clients pre-warm DNS/TLS AND cache the nearest regional edge before the 1st call!
    if (process.env.LIVEKIT_URL) {
        generateRegionPrewarmToken(uid)
            .then((prewarm) => {
                socket.emit("serverConfig", {
                    livekitUrl: process.env.LIVEKIT_URL,
                    livekitPrewarmToken: prewarm?.token || null,
                    serverRegion: process.env.RAILWAY_REPLICA_REGION || null,
                });
            })
            .catch(() => {
                socket.emit("serverConfig", {
                    livekitUrl: process.env.LIVEKIT_URL,
                    serverRegion: process.env.RAILWAY_REPLICA_REGION || null,
                });
            });
    }

    // Immediately push current online users to this socket for instant launch presence
    getBlockedPeerIdsForUser(uid)
        .then((blockedSet) => {
            const visibleAll = filterVisibleOnlineUserIds(userSocketsMap);
            const filtered =
                blockedSet.size > 0
                    ? visibleAll.filter((id) => !blockedSet.has(id))
                    : visibleAll;
            socket.emit("getOnlineUsers", filtered);
        })
        .catch(() => {});

    getUserPrivacy(uid)
        .then(() => {
            broadcastOnlineUsers();
        })
        .catch(() => {
            broadcastOnlineUsers();
        });
    markMessagesDelivered(uid, io);
    flushPendingVoicesForUser(uid, io, isUserSocketOnline);

    // Track mobile/web foreground/background state in real time so:
    // 1) Locked/backgrounded phones ALWAYS receive instant high-priority FCM pushes
    // 2) Users immediately switch between "Active now" <-> "Last seen just now" (never stuck Active!)
    socket.on("appState", ({ foreground } = {}) => {
        const isFg = Boolean(foreground);
        const wasActive = hasAnyForegroundSocket(uid);
        socket.clientForeground = isFg;
        const sockets = userSocketsMap.get(uid);
        const meta = sockets?.get(socket.id);
        if (meta) {
            meta.foreground = isFg;
        }
        const isActiveNow = hasAnyForegroundSocket(uid);
        if (wasActive !== isActiveNow) {
            broadcastOnlineUsers();
            if (!isActiveNow) {
                recordAndBroadcastLastSeen(uid);
            }
        }
    });

    socket.on("typing", async ({ to, activity } = {}) => {
        try {
            if (!to || !socket.userId) return;
            const targetId = to.toString();
            if (await isBlockedBetween(socket.userId, targetId)) return;
            const act = activity === "recording" ? "recording" : "typing";
            socket.typingTargets?.add(targetId);
            io.to(targetId).emit("typing", { from: socket.userId, activity: act });
        } catch {
            // Non-critical ephemeral event
        }
    });

    socket.on("stopTyping", async ({ to } = {}) => {
        try {
            if (!to || !socket.userId) return;
            const targetId = to.toString();
            socket.typingTargets?.delete(targetId);
            if (await isBlockedBetween(socket.userId, targetId)) return;
            io.to(targetId).emit("stopTyping", { from: socket.userId });
        } catch {
            // Non-critical ephemeral event
        }
    });

    // Durable WebSocket-first text & pre-uploaded image message pipeline:
    // Atomic monotonic seq + persisted MongoDB write BEFORE Server ACK (single tick)
    // + explicit recipient ackDelivered upgrades to double tick
    socket.on("sendMessage", async ({ to, text, imageUrl, localId, replyTo } = {}, ack) => {
        try {
            const senderId = socket.userId;
            if (!senderId || !to || !mongoose.Types.ObjectId.isValid(to.toString())) {
                if (typeof ack === "function") ack({ ok: false, message: "Invalid sender or recipient" });
                return;
            }

            const cleanText = typeof text === "string" ? text.trim() : "";
            const cleanImageUrl = isTrustedCloudinaryUrl(imageUrl) ? imageUrl.trim() : null;
            if (!cleanText && !cleanImageUrl) {
                if (typeof ack === "function") ack({ ok: false, message: "Message text or image is required" });
                return;
            }
            if (cleanText.length > 4000) {
                if (typeof ack === "function") ack({ ok: false, message: "Message text is too long" });
                return;
            }

            const targetId = to.toString();

            const { wire, deduplicated } = await runWithMessageIdempotency(senderId, localId, async () => {
                // Warm caches make these checks ~0ms on hot paths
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

                const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

                const isTargetOnline = isUserSocketOnline(targetId);
                const targetHasForegroundMobile = hasForegroundMobileSocket(targetId);

                const { wire: builtWire, deduplicated: dbDeduplicated, broadcasted } = await createDurableMessage({
                    senderId,
                    receiverId: targetId,
                    text: cleanText || undefined,
                    imageUrl: cleanImageUrl || undefined,
                    replyTo,
                    localId,
                    expiresAt,
                    // Push live to online recipient AT THE EXACT SAME INSTANT DB write starts (~15-35ms!)
                    onReadyToBroadcast: (liveWire) => {
                        if (isTargetOnline) {
                            io.to(targetId).emit("newMessage", liveWire);
                        }
                        socket.to(senderId.toString()).emit("newMessage", liveWire);
                    },
                });

                if (!dbDeduplicated) {
                    if (!broadcasted) {
                        if (isTargetOnline) {
                            io.to(targetId).emit("newMessage", builtWire);
                        }
                        socket.to(senderId.toString()).emit("newMessage", builtWire);
                    }

                    // Send high-priority data-only mobile push whenever target does not have
                    // an active FOREGROUND mobile app (handles killed, locked, backgrounded, AND muted phones —
                    // Android CallPushBridge decides banner visibility locally while still persisting & ACKing at 0ms!)
                    if (!targetHasForegroundMobile) {
                        Promise.all([
                            User.findById(senderId).select("fullName profilePic").lean(),
                            getCallTargetMeta(targetId),
                        ])
                            .then(([sender, target]) => {
                                if (target?.fcmToken || target?.expoPushToken) {
                                    sendNewMessagePush({
                                        expoPushToken: target.expoPushToken || "",
                                        fcmToken: target.fcmToken || "",
                                        senderId,
                                        senderName: sender?.fullName || "New message",
                                        senderAvatar: sender?.profilePic || "",
                                        messageId: builtWire._id,
                                        text: cleanText || "",
                                        image: cleanImageUrl || "",
                                        hasImage: Boolean(cleanImageUrl),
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

            if (typeof ack === "function") {
                ack({ ok: true, message: wire, localId, deduplicated });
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

    // Explicit recipient delivery confirmation (upgrades sender 1 tick -> 2 grey ticks at 0ms when `to` is provided)
    socket.on("ackDelivered", async ({ to, messageIds } = {}) => {
        try {
            if (!socket.userId || !Array.isArray(messageIds) || messageIds.length === 0) return;
            await acknowledgeMessagesDelivered(socket.userId, messageIds, io, to || null);
        } catch {
            // Safe fallback on next reconnect / getMessages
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

    // Fast WebSocket single message soft-delete (sender-only, cloud + peer device sync)
    socket.on("deleteMessage", async ({ messageId, to } = {}, ack) => {
        try {
            const actorId = socket.userId;
            const res = await deleteSingleMessageBySender({
                messageId,
                actorId,
                peerId: to,
                io,
            });
            if (typeof ack === "function") ack(res);
        } catch {
            if (typeof ack === "function") ack({ ok: false });
        }
    });

    // Lightweight heartbeat probe so mobile clients recover immediately from OS-suspended sockets
    socket.on("heartbeat", (ack) => {
        if (typeof ack === "function") ack({ ok: true });
    });

    socket.on("requestOnlineUsers", async () => {
        try {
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
        } catch {
            // Fail closed
        }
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

    // Reliable durable-first voice relay with 3-day temporary cloud mailbox + background FCM download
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
                replyTo,
                createdAt,
            } = payload;
            const targetId = to ? to.toString() : "";
            const isTargetOnline = isUserSocketOnline(targetId);
            const targetHasForegroundMobile = hasForegroundMobileSocket(targetId);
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
                replyTo,
                createdAt,
                expiresAt,
                io,
                isTargetOnline,
                excludeSenderSocket: socket,
            });

            if (typeof ack === "function") {
                ack(result);
            }

            if (result?.ok && !result.deduplicated && !targetHasForegroundMobile && targetId && senderId) {
                Promise.all([
                    User.findById(senderId).select("fullName profilePic").lean(),
                    getCallTargetMeta(targetId),
                ])
                    .then(([sender, target]) => {
                        if (target?.fcmToken || target?.expoPushToken) {
                            sendVoiceMessagePush({
                                expoPushToken: target.expoPushToken || "",
                                fcmToken: target.fcmToken || "",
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

    socket.on("voiceDelivered", async ({ to, messageId } = {}) => {
        try {
            if (!socket.userId || !messageId) return;
            const deletedPending = await acknowledgePendingVoice(messageId, socket.userId, io);
            // Only emit manually when it was a live relay (acknowledgePendingVoice already emitted if queued)
            if (!deletedPending && to) {
                io.to(to.toString()).emit("voiceDelivered", {
                    peerId: socket.userId.toString(),
                    messageId: messageId.toString(),
                });
            }
        } catch {
            // ignore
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

    // Reliable durable-first sticker relay (MongoDB store-and-forward, deleted immediately on recipient ACK)
    socket.on("sendSticker", async (payload = {}, ack) => {
        try {
            const senderId = socket.userId;
            const { to, messageId, stickerHash, isAnimated, width, height, dataBase64, replyTo, createdAt } = payload;
            const targetId = to ? to.toString() : "";
            const isTargetOnline = isUserSocketOnline(targetId);
            const targetHasForegroundMobile = hasForegroundMobileSocket(targetId);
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
                replyTo,
                createdAt,
                expiresAt,
                io,
                isTargetOnline,
                excludeSenderSocket: socket,
            });

            if (typeof ack === "function") {
                ack(result);
            }

            if (result?.ok && !result.deduplicated && !targetHasForegroundMobile && targetId && senderId) {
                Promise.all([
                    User.findById(senderId).select("fullName profilePic").lean(),
                    getCallTargetMeta(targetId),
                ])
                    .then(([sender, target]) => {
                        if (target?.fcmToken || target?.expoPushToken) {
                            sendNewMessagePush({
                                expoPushToken: target.expoPushToken || "",
                                fcmToken: target.fcmToken || "",
                                senderId,
                                senderName: sender?.fullName || "New sticker",
                                senderAvatar: sender?.profilePic || "",
                                messageId: result.messageId,
                                isSticker: true,
                                createdAt,
                                expiresAt: result.expiresAt || "",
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
        try {
            // Immediately clear any active typing/recording indicators on peer devices
            if (socket.userId && socket.typingTargets?.size) {
                for (const targetId of socket.typingTargets) {
                    io.to(targetId).emit("stopTyping", { from: socket.userId });
                }
                socket.typingTargets.clear();
            }
            if (socket.userId) {
                const uid = socket.userId;
                const sockets = userSocketsMap.get(uid);
                if (sockets) {
                    const wasActiveBeforeDisconnect = hasAnyForegroundSocket(uid);
                    sockets.delete(socket.id);
                    const isActiveAfterDisconnect = hasAnyForegroundSocket(uid);
                    if (sockets.size === 0) {
                        userSocketsMap.delete(uid);

                        // If caller drops offline while still ringing an unanswered call,
                        // wait 12s grace (survives Wi-Fi<->4G handoffs & permission popups) before cancelling.
                        const orphanRoom = userActiveCallRoom.get(uid);
                        if (orphanRoom) {
                            const sessionSnapshot = activeCallSessions.get(orphanRoom);
                            if (sessionSnapshot && sessionSnapshot.callerId === uid && !sessionSnapshot.answered) {
                                setTimeout(() => {
                                    if (isUserSocketOnline(uid)) return;
                                    const liveSession = activeCallSessions.get(orphanRoom);
                                    if (!liveSession || liveSession.answered) return;
                                    clearCallSession(orphanRoom);
                                    const pushed = dismissPendingCallPush(liveSession.callerId, liveSession.calleeId);
                                    if (pushed) {
                                        sendMissedCallPush(pushed);
                                    } else if (liveSession.targetPushToken || liveSession.targetFcmToken) {
                                        sendCallCancelledPush({
                                            expoPushToken: liveSession.targetPushToken || "",
                                            fcmToken: liveSession.targetFcmToken || "",
                                            callerId: liveSession.callerId,
                                            roomName: orphanRoom,
                                        });
                                        sendMissedCallPush({
                                            expoPushToken: liveSession.targetPushToken || "",
                                            fcmToken: liveSession.targetFcmToken || "",
                                            callerId: liveSession.callerId,
                                            callerName: liveSession.callerName,
                                            callType: liveSession.callType,
                                            roomName: orphanRoom,
                                        });
                                    }
                                    io.to(liveSession.calleeId).emit("callEnded", { roomName: orphanRoom });
                                    recordCallLogOnce({
                                        callerId: liveSession.callerId,
                                        calleeId: liveSession.calleeId,
                                        callType: liveSession.callType,
                                        status: "missed",
                                        durationSec: 0,
                                        roomName: orphanRoom,
                                        session: liveSession,
                                    });
                                }, 12_000);
                            } else if (sessionSnapshot && sessionSnapshot.answered) {
                                // NEVER kill a live answered LiveKit call when both phones lock and Android Doze
                                // drops Socket.IO! Verify actual LiveKit room occupancy before reaping.
                                const scheduleOfflineReap = (delayMs) => {
                                    const sNow = activeCallSessions.get(orphanRoom);
                                    if (!sNow || !sNow.answered) return;
                                    if (sNow.reapTimerId) clearTimeout(sNow.reapTimerId);
                                    sNow.reapTimerId = setTimeout(async () => {
                                        const liveSession = activeCallSessions.get(orphanRoom);
                                        if (!liveSession || !liveSession.answered) return;
                                        liveSession.reapTimerId = null;
                                        if (isUserSocketOnline(liveSession.callerId) || isUserSocketOnline(liveSession.calleeId)) {
                                            return;
                                        }
                                        const ageMs = Date.now() - (liveSession.answeredAt || liveSession.createdAt || Date.now());
                                        if (ageMs < MAX_ANSWERED_CALL_DURATION_MS) {
                                            const occupied = await isLiveKitRoomOccupied(orphanRoom, 1800);
                                            if (occupied === true || occupied === null) {
                                                // Room is still active (or LiveKit API transient timeout): re-check later
                                                scheduleOfflineReap(60_000);
                                                return;
                                            }
                                        }
                                        clearCallSession(orphanRoom);
                                        const dur = liveSession.answeredAt
                                            ? Math.max(1, Math.round((Date.now() - liveSession.answeredAt) / 1000))
                                            : 1;
                                        recordCallLogOnce({
                                            callerId: liveSession.callerId,
                                            calleeId: liveSession.calleeId,
                                            callType: liveSession.callType,
                                            status: "completed",
                                            durationSec: dur,
                                            roomName: orphanRoom,
                                            session: liveSession,
                                        });
                                    }, delayMs);
                                    if (typeof sNow.reapTimerId.unref === "function") sNow.reapTimerId.unref();
                                };
                                scheduleOfflineReap(60_000);
                            }
                        }
                    }
                    // Only stamp/broadcast lastSeen if this disconnect actually ended an active foreground session
                    // (avoids overwriting an accurate lastSeen when a backgrounded socket later times out in Doze)
                    if (wasActiveBeforeDisconnect && !isActiveAfterDisconnect) {
                        await recordAndBroadcastLastSeen(uid);
                    }
                }
            }
            broadcastOnlineUsers();
        } catch {
            // ignore disconnect errors
        }
    });

    // LiveKit Call Signalling Events
    socket.on("callUser", async ({ userToCall, roomName, from, name, avatar, callType, receiverName } = {}, ack) => {
        try {
            if (!userToCall || !roomName) return;
            const result = await initiateCallSession({
                callerId: (from || socket.userId || "").toString(),
                targetId: userToCall.toString(),
                roomName: roomName.toString(),
                name,
                avatar,
                callType,
                receiverName,
                callerSocket: socket,
            });
            if (typeof ack === "function") {
                ack(result);
            }
        } catch (err) {
            if (typeof ack === "function") {
                ack({ ok: false, reason: "error", message: err?.message || "Call setup failed" });
            }
        }
    });

    socket.on("callRinging", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        if (!callerId || !calleeId) return;
        handleCallSignalAction({
            callerId,
            calleeId,
            roomName: roomName || "",
            action: "ringing",
        });
    });

    socket.on("callHold", ({ to, roomName, onHold } = {}) => {
        if (!to || !socket.userId) return;
        const actorId = socket.userId.toString();
        const isHold = Boolean(onHold);
        const matched = roomName
            ? { roomName, session: activeCallSessions.get(roomName) }
            : findSessionBetween(actorId, to.toString());
        if (matched?.session) {
            if (!matched.session.holdBy) matched.session.holdBy = new Set();
            if (isHold) matched.session.holdBy.add(actorId);
            else matched.session.holdBy.delete(actorId);
        }
        socket.to(to.toString()).emit("callHold", {
            from: actorId,
            roomName: matched?.roomName || roomName || "",
            onHold: isHold,
        });
    });

    socket.on("answerCall", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        dismissPendingCallPush(callerId, calleeId, { notifyCancel: false });

        const matched = roomName
            ? { roomName, session: activeCallSessions.get(roomName) }
            : findSessionBetween(callerId, calleeId);

        // If caller already hung up or timed out, immediately tell callee so they NEVER sit on "Connecting..."!
        if (!matched?.session) {
            socket.emit("callEnded", { roomName: roomName || "", reason: "ended" });
            return;
        }

        matched.session.answered = true;
        if (!matched.session.answeredAt) {
            matched.session.answeredAt = Date.now();
        }
        if (matched.session.ringTimeoutId) {
            clearTimeout(matched.session.ringTimeoutId);
            matched.session.ringTimeoutId = null;
        }

        if (callerId) {
            socket.to(callerId).emit("callAccepted", { roomName: roomName || matched?.roomName || "" });
        }
        // Dismiss ringing modal on any other open tabs/devices of the receiver
        if (calleeId) {
            socket.to(calleeId).emit("callHandledElsewhere", { roomName: roomName || matched?.roomName || "" });
        }
    });

    socket.on("rejectCall", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        dismissPendingCallPush(callerId, calleeId, { notifyCancel: false });
        const matched = roomName
            ? { roomName, session: activeCallSessions.get(roomName) }
            : findSessionBetween(callerId, calleeId);
        const resolvedRoom = matched?.roomName || roomName || "";
        if (matched?.roomName) {
            clearCallSession(matched.roomName);
        }
        if (matched?.session) {
            recordCallLogOnce({
                callerId: matched.session.callerId,
                calleeId: matched.session.calleeId,
                callType: matched.session.callType,
                status: "declined",
                durationSec: 0,
                roomName: matched.roomName,
                session: matched.session,
            });
        }
        if (callerId) {
            socket.to(callerId).emit("callRejected", { roomName: resolvedRoom });
        }
        // Dismiss ringing modal on any other open tabs/devices of the receiver
        if (calleeId) {
            socket.to(calleeId).emit("callHandledElsewhere", { roomName: resolvedRoom });
        }
    });

    socket.on("userBusy", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        dismissPendingCallPush(callerId, calleeId, { notifyCancel: false });
        const matched = roomName
            ? { roomName, session: activeCallSessions.get(roomName) }
            : findSessionBetween(callerId, calleeId);
        const resolvedRoom = matched?.roomName || roomName || "";
        if (matched?.roomName && !matched.session?.answered) {
            clearCallSession(matched.roomName);
            if (matched.session) {
                recordCallLogOnce({
                    callerId: matched.session.callerId,
                    calleeId: matched.session.calleeId,
                    callType: matched.session.callType,
                    status: "busy",
                    durationSec: 0,
                    roomName: matched.roomName,
                    session: matched.session,
                });
            }
        }
        if (callerId) {
            socket.to(callerId).emit("userBusy", { roomName: resolvedRoom });
        }
    });

    socket.on("endCall", ({ to, roomName, durationSec } = {}) => {
        if (to) {
            const targetId = to.toString();
            const actorId = socket.userId?.toString() || "";
            const matched = roomName
                ? { roomName, session: activeCallSessions.get(roomName) }
                : findSessionBetween(actorId, targetId);
            const session = matched?.session || null;
            const wasAnswered = Boolean(session?.answered);
            const wasUnansweredCallerCancel = Boolean(
                session && !session.answered && session.callerId === actorId
            );
            const sessionPushToken = session?.targetPushToken || "";
            const sessionFcmToken = session?.targetFcmToken || "";
            const sessionCallerName = session?.callerName || "Incoming Caller";
            const sessionCallType = session?.callType || "video";
            const sessionRoomName = matched?.roomName || roomName || "";

            if (matched?.roomName) {
                clearCallSession(matched.roomName);
            }

            const pushedCall = dismissPendingCallPush(actorId, targetId);
            if (wasUnansweredCallerCancel) {
                if (pushedCall) {
                    sendMissedCallPush(pushedCall);
                } else if (sessionPushToken || sessionFcmToken) {
                    // Always send explicit call_cancelled push even if pendingPushedCalls was already cleared!
                    sendCallCancelledPush({
                        expoPushToken: sessionPushToken,
                        fcmToken: sessionFcmToken,
                        callerId: actorId,
                        roomName: sessionRoomName,
                    });
                    sendMissedCallPush({
                        expoPushToken: sessionPushToken,
                        fcmToken: sessionFcmToken,
                        callerId: actorId,
                        callerName: sessionCallerName,
                        callType: sessionCallType,
                        roomName: sessionRoomName,
                    });
                }
            } else if (!wasAnswered && !pushedCall) {
                // Defensive cancel push when session wasn't found (e.g. fast hangup/reconnect race)
                getCallTargetMeta(targetId)
                    .then((meta) => {
                        if (meta && !meta.muteAllNotifications && (meta.fcmToken || meta.expoPushToken)) {
                            sendCallCancelledPush({
                                expoPushToken: meta.expoPushToken || "",
                                fcmToken: meta.fcmToken || "",
                                callerId: actorId,
                                roomName: sessionRoomName,
                            });
                        }
                    })
                    .catch(() => {});
            } else if (wasAnswered && !isUserSocketOnline(targetId)) {
                // Callee answered via killed-app FCM wake (no JS/Socket.IO running yet):
                // send explicit `call_ended` FCM so NativeLiveKitEngine closes even if caller hung up before joining LiveKit.
                const answeredPushToken = session?.calleeId === targetId ? sessionPushToken : "";
                const answeredFcmToken = session?.calleeId === targetId ? sessionFcmToken : "";
                if (answeredPushToken || answeredFcmToken) {
                    sendCallCancelledPush({
                        expoPushToken: answeredPushToken,
                        fcmToken: answeredFcmToken,
                        callerId: actorId,
                        roomName: sessionRoomName,
                        type: "call_ended",
                        onInvalidToken: () => clearDeadFcmToken(targetId, answeredFcmToken),
                    });
                } else {
                    getCallTargetMeta(targetId)
                        .then((meta) => {
                            if (meta && (meta.fcmToken || meta.expoPushToken)) {
                                sendCallCancelledPush({
                                    expoPushToken: meta.expoPushToken || "",
                                    fcmToken: meta.fcmToken || "",
                                    callerId: actorId,
                                    roomName: sessionRoomName,
                                    type: "call_ended",
                                    onInvalidToken: () => clearDeadFcmToken(targetId, meta.fcmToken || ""),
                                });
                            }
                        })
                        .catch(() => {});
                }
            } else if (pushedCall && !pushedCall.wasOnline) {
                sendMissedCallPush(pushedCall);
            }

            socket.to(targetId).emit("callEnded", { roomName: sessionRoomName });

            if (session) {
                if (wasAnswered) {
                    const clientDur = Number(durationSec);
                    const serverDur = session.answeredAt
                        ? Math.max(1, Math.round((Date.now() - session.answeredAt) / 1000))
                        : 1;
                    const resolvedDuration = Number.isFinite(clientDur) && clientDur > 0
                        ? Math.round(clientDur)
                        : serverDur;
                    recordCallLogOnce({
                        callerId: session.callerId,
                        calleeId: session.calleeId,
                        callType: session.callType,
                        status: "completed",
                        durationSec: resolvedDuration,
                        roomName: sessionRoomName,
                        session,
                    });
                } else if (wasUnansweredCallerCancel) {
                    recordCallLogOnce({
                        callerId: session.callerId,
                        calleeId: session.calleeId,
                        callType: session.callType,
                        status: "missed",
                        durationSec: 0,
                        roomName: sessionRoomName,
                        session,
                    });
                }
            }
        }
    });
});


export {io, app, server};