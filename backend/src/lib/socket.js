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
import { BoundedTtlCache } from './lruCache.js';
import { invalidateAuthUserCache } from '../middleware/auth.middleware.js';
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

const STATIC_ALLOWED_ORIGINS = new Set([
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8081",
    "http://127.0.0.1:8081",
    "http://localhost:5001",
    "https://chatter-chatapp.duckdns.org",
    "https://chatter-chatapp.vercel.app",
    "https://chatter-chatapp-production.up.railway.app",
]);

const VERCEL_PREVIEW_ORIGIN_RE =
    /^https:\/\/chatter-chatapp-[a-z0-9-]+-kavvyos-projects\.vercel\.app$/i;

export function isAllowedOrigin(origin) {
    // Allow non-browser requests (native mobile apps, curl, server-to-server)
    if (!origin) return true;
    const normalized = String(origin).trim().replace(/\/+$/, "");
    if (STATIC_ALLOWED_ORIGINS.has(normalized)) return true;
    if (VERCEL_PREVIEW_ORIGIN_RE.test(normalized)) return true;
    if (
        normalized.startsWith("http://localhost:") ||
        normalized.startsWith("http://127.0.0.1:") ||
        normalized.startsWith("http://192.168.")
    ) {
        return true;
    }
    const railwayDomain = (process.env.RAILWAY_PUBLIC_DOMAIN || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (railwayDomain && normalized === `https://${railwayDomain}`) {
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
    pingInterval: 10000,
    pingTimeout: 12000, // Detects dead/half-open mobile sockets in <=22s so FCM pushes activate faster
    perMessageDeflate: false,
});

// Store connected sockets per user: userId -> Map<socket.id, { platform: string, foreground: boolean }>
const userSocketsMap = new Map();
// Track active offline pushed calls keyed by roomName (never caller:callee, so Call 1 never cancels Call 2)
const pendingPushedCalls = new Map(); // roomName -> { ...pushMeta, cleanupTimer }
const cancelledBeforeReady = new BoundedTtlCache({ maxSize: 1000, ttlMs: 30_000 });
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

async function clearDeadFcmToken(userId, deadFcmToken) {
    if (!userId || !deadFcmToken) return;
    const uid = userId.toString();
    try {
        await User.updateOne({ _id: uid, fcmToken: deadFcmToken }, { $set: { fcmToken: "" } });
    } catch {
        // ignore
    }
    invalidateCallTargetCache(uid);
    invalidateAuthUserCache(uid);
}

async function clearDeadExpoToken(userId, deadExpoToken) {
    if (!userId || !deadExpoToken) return;
    const uid = userId.toString();
    try {
        await User.updateOne({ _id: uid, expoPushToken: deadExpoToken }, { $set: { expoPushToken: "" } });
    } catch {
        // ignore
    }
    invalidateCallTargetCache(uid);
    invalidateAuthUserCache(uid);
}

// Track active/ringing call sessions for instant orphan cleanup, busy detection, and missed-call pushes
const activeCallSessions = new Map(); // roomName -> { callerId, calleeId, callType, answered, callerName, targetPushToken, targetFcmToken, createdAt, ringTimeoutId, reapTimerId, callerDisconnectGraceTimer, holdBy }
const userActiveCallRoom = new Map(); // userId -> roomName
// In-flight initiation lock prevents socket + 350ms HTTP hedge from double-creating timers & FCM pushes
const pendingCallInitiations = new Map(); // roomName -> { callerId, promise }
const MAX_ANSWERED_CALL_DURATION_MS = 4 * 60 * 60 * 1000; // 4h hard ceiling against leaked busy sessions
// Bounded 10-min in-memory cache of call push target metadata (explicitly invalidated on push-token/privacy changes)
const callTargetCache = new BoundedTtlCache({ maxSize: 5000, ttlMs: 10 * 60_000 });

export function invalidateCallTargetCache(userId) {
    if (!userId) return;
    callTargetCache.delete(userId.toString());
}

async function getCallTargetMeta(userId) {
    const uid = userId.toString();
    const cached = callTargetCache.get(uid);
    if (cached) return cached;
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
    };
    callTargetCache.set(uid, entry);
    return entry;
}

function clearCallSession(roomName) {
    if (!roomName) return null;
    const rName = roomName.toString();
    const session = activeCallSessions.get(rName);
    if (!session) return null;
    if (session.ringTimeoutId) clearTimeout(session.ringTimeoutId);
    if (session.reapTimerId) clearTimeout(session.reapTimerId);
    if (session.callerDisconnectGraceTimer) clearTimeout(session.callerDisconnectGraceTimer);
    activeCallSessions.delete(rName);
    if (userActiveCallRoom.get(session.callerId) === rName) {
        userActiveCallRoom.delete(session.callerId);
    }
    if (userActiveCallRoom.get(session.calleeId) === rName) {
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
    try {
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
                io.to(session.callerId).emit("callEnded", { roomName: rName, reason: "ended" });
                io.to(session.calleeId).emit("callEnded", { roomName: rName, reason: "ended" });
                recordCallLogOnce({
                    callerId: session.callerId,
                    calleeId: session.calleeId,
                    callType: session.callType,
                    status: "completed",
                    durationSec: Math.round(MAX_ANSWERED_CALL_DURATION_MS / 1000),
                    roomName: rName,
                    session,
                });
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
    } catch (err) {
        console.warn("[Calls] staleCallSweeper error:", err?.message || err);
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

        // Require signed JWT by default (set ALLOW_LEGACY_SOCKET_USERID=true only for emergency legacy rollout)
        if (process.env.ALLOW_LEGACY_SOCKET_USERID !== "true") {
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
            { expiresIn: "2h" } // Matches LiveKit JWT TTL so long calls never 401 on native hangup/hold
        );
    } catch {
        return "";
    }
}

export function dismissPendingCallPush(roomNameOrCaller, calleeUid = null, { notifyCancel = true } = {}) {
    if (!roomNameOrCaller) return null;
    const keyStr = roomNameOrCaller.toString();
    let pushedCall = pendingPushedCalls.get(keyStr);
    let foundKey = pushedCall ? keyStr : null;

    // Fallback scan by (callerId, calleeId) only when caller didn't pass roomName
    if (!pushedCall && calleeUid) {
        const cId = keyStr;
        const tId = calleeUid.toString();
        for (const [rKey, entry] of pendingPushedCalls.entries()) {
            if (entry.callerId === cId && entry.calleeId === tId) {
                pushedCall = entry;
                foundKey = rKey;
                break;
            }
        }
    }
    if (!pushedCall || !foundKey) return null;
    if (pushedCall.cleanupTimer) clearTimeout(pushedCall.cleanupTimer);
    pendingPushedCalls.delete(foundKey);
    // Only dispatch `call_cancelled` FCM when caller cancelled/timed out — NEVER when callee
    // accepted/declined, otherwise the callee's own phone receives `call_cancelled` ~300ms later
    // and kills the call they just answered!
    if (notifyCancel) {
        sendCallCancelledPush({
            ...pushedCall,
            onInvalidToken: () => clearDeadFcmToken(pushedCall.calleeId, pushedCall.fcmToken),
            onInvalidExpoToken: () => clearDeadExpoToken(pushedCall.calleeId, pushedCall.expoPushToken),
        });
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

export function handleCallSignalAction({
    callerId = "",
    calleeId = "",
    actorId = "",
    roomName = "",
    action,
    excludeSocketId = null,
    fromHttpSignal = false,
    durationSec = null,
}) {
    if (!action) return { ok: false, ended: false };
    const resolvedActor = (actorId || calleeId || "").toString();
    const cHint = callerId ? callerId.toString() : "";
    const tHint = calleeId ? calleeId.toString() : "";
    const rHint = roomName ? roomName.toString().trim() : "";
    if (!resolvedActor) return { ok: false, ended: false };

    const matched = rHint
        ? { roomName: rHint, session: activeCallSessions.get(rHint) }
        : findSessionBetween(cHint || resolvedActor, tHint || resolvedActor);

    const session = matched?.session || null;
    const resolvedRoom = matched?.roomName || rHint || "";

    // Enforce strict participant ownership whenever a live session exists
    if (session) {
        const isCaller = session.callerId === resolvedActor;
        const isCallee = session.calleeId === resolvedActor;
        if (!isCaller && !isCallee) {
            return { ok: false, ended: false, forbidden: true };
        }
        if ((action === "ringing" || action === "accept" || action === "decline" || action === "busy") && !isCallee) {
            return { ok: false, ended: false, forbidden: true };
        }
    }

    const emitToUserExcept = (uid, event, payload, skipSocketId) => {
        if (!uid) return;
        if (skipSocketId) {
            io.to(uid).except(skipSocketId).emit(event, payload);
        } else {
            io.to(uid).emit(event, payload);
        }
    };

    if (action === "ringing") {
        if (!session) {
            io.to(resolvedActor).emit("callEnded", { roomName: resolvedRoom, reason: "ended" });
            return { ok: false, ended: true };
        }
        if (session.answered || session.ringing) {
            return { ok: true, ended: false };
        }
        session.ringing = true;
        io.to(session.callerId).emit("callRinging", {
            roomName: resolvedRoom,
            from: session.calleeId,
        });
        return { ok: true, ended: false };
    }

    if (action === "accept") {
        dismissPendingCallPush(resolvedRoom || cHint, tHint || resolvedActor, { notifyCancel: false });
        if (!session) {
            io.to(resolvedActor).emit("callEnded", { roomName: resolvedRoom, reason: "ended" });
            return { ok: false, ended: true };
        }
        session.answered = true;
        if (!session.answeredAt) {
            session.answeredAt = Date.now();
        }
        if (session.ringTimeoutId) {
            clearTimeout(session.ringTimeoutId);
            session.ringTimeoutId = null;
        }
        if (session.callerDisconnectGraceTimer) {
            clearTimeout(session.callerDisconnectGraceTimer);
            session.callerDisconnectGraceTimer = null;
        }

        // Bind callee's active call room & reject any OTHER concurrent ringing sessions targeting this callee
        userActiveCallRoom.set(session.calleeId, resolvedRoom);
        for (const [otherRoom, otherSession] of Array.from(activeCallSessions.entries())) {
            if (otherRoom !== resolvedRoom && !otherSession.answered && otherSession.calleeId === session.calleeId) {
                clearCallSession(otherRoom);
                dismissPendingCallPush(otherRoom, session.calleeId, { notifyCancel: false });
                io.to(otherSession.callerId).emit("userBusy", { roomName: otherRoom });
                recordCallLogOnce({
                    callerId: otherSession.callerId,
                    calleeId: otherSession.calleeId,
                    callType: otherSession.callType,
                    status: "busy",
                    durationSec: 0,
                    roomName: otherRoom,
                    session: otherSession,
                });
            }
        }

        io.to(session.callerId).emit("callAccepted", { roomName: resolvedRoom });
        // Dismiss ringing UI on peer devices/tabs without killing the answering socket
        emitToUserExcept(
            session.calleeId,
            "callHandledElsewhere",
            { roomName: resolvedRoom, ...(fromHttpSignal ? { source: "native" } : {}) },
            excludeSocketId
        );
        return { ok: true, ended: false };
    }

    if (action === "decline") {
        dismissPendingCallPush(resolvedRoom || cHint, tHint || resolvedActor, { notifyCancel: false });
        if (resolvedRoom) {
            cancelledBeforeReady.set(resolvedRoom, true);
            clearCallSession(resolvedRoom);
        }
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
            io.to(session.callerId).emit("callRejected", { roomName: resolvedRoom });
            emitToUserExcept(
                session.calleeId,
                "callHandledElsewhere",
                { roomName: resolvedRoom, ...(fromHttpSignal ? { source: "native" } : {}) },
                excludeSocketId
            );
        } else if (cHint && cHint !== resolvedActor) {
            io.to(cHint).emit("callRejected", { roomName: resolvedRoom });
            emitToUserExcept(resolvedActor, "callHandledElsewhere", { roomName: resolvedRoom }, excludeSocketId);
        }
        return { ok: true, ended: true };
    }

    if (action === "hold" || action === "unhold") {
        const isHold = action === "hold";
        if (!session) return { ok: false, ended: true };
        if (!session.holdBy) session.holdBy = new Set();
        if (isHold) {
            session.holdBy.add(resolvedActor);
        } else {
            session.holdBy.delete(resolvedActor);
        }
        const peerId = session.callerId === resolvedActor ? session.calleeId : session.callerId;
        if (peerId) {
            io.to(peerId).emit("callHold", {
                from: resolvedActor,
                roomName: resolvedRoom,
                onHold: isHold,
            });
        }
        return { ok: true, ended: false };
    }

    if (action === "busy") {
        dismissPendingCallPush(resolvedRoom || cHint, tHint || resolvedActor, { notifyCancel: false });
        if (session && !session.answered) {
            if (resolvedRoom) clearCallSession(resolvedRoom);
            recordCallLogOnce({
                callerId: session.callerId,
                calleeId: session.calleeId,
                callType: session.callType,
                status: "busy",
                durationSec: 0,
                roomName: resolvedRoom,
                session,
            });
            io.to(session.callerId).emit("userBusy", { roomName: resolvedRoom });
        } else if (!session && cHint && cHint !== resolvedActor) {
            io.to(cHint).emit("userBusy", { roomName: resolvedRoom });
        }
        return { ok: true, ended: true };
    }

    if (action === "end") {
        if (resolvedRoom) {
            cancelledBeforeReady.set(resolvedRoom, true);
            clearCallSession(resolvedRoom);
        }
        if (session) {
            const wasAnswered = Boolean(session.answered);
            const wasUnansweredCallerCancel = !wasAnswered && session.callerId === resolvedActor;
            const wasUnansweredCalleeDecline = !wasAnswered && session.calleeId === resolvedActor;
            const serverDur = wasAnswered && session.answeredAt
                ? Math.max(1, Math.round((Date.now() - session.answeredAt) / 1000))
                : 0;
            const parsedClientDur = Number(durationSec);
            // Sanity-cap client duration to server duration + 15s skew tolerance
            const resolvedDur = wasAnswered
                ? Number.isFinite(parsedClientDur) && parsedClientDur > 0 && parsedClientDur <= serverDur + 15
                    ? Math.round(parsedClientDur)
                    : serverDur
                : 0;

            recordCallLogOnce({
                callerId: session.callerId,
                calleeId: session.calleeId,
                callType: session.callType,
                status: wasAnswered ? "completed" : wasUnansweredCalleeDecline ? "declined" : "missed",
                durationSec: resolvedDur,
                roomName: resolvedRoom,
                session,
            });

            // Notify both peers (excluding originating socket for actor's own devices)
            const peerId = session.callerId === resolvedActor ? session.calleeId : session.callerId;
            if (peerId) {
                io.to(peerId).emit("callEnded", { roomName: resolvedRoom, reason: "ended" });
            }
            emitToUserExcept(resolvedActor, "callEnded", { roomName: resolvedRoom, reason: "ended" }, excludeSocketId);

            if (wasUnansweredCallerCancel) {
                const pushed = dismissPendingCallPush(resolvedRoom, session.calleeId, { notifyCancel: true });
                if (pushed) {
                    sendMissedCallPush({
                        ...pushed,
                        onInvalidToken: () => clearDeadFcmToken(session.calleeId, pushed.fcmToken),
                        onInvalidExpoToken: () => clearDeadExpoToken(session.calleeId, pushed.expoPushToken),
                    });
                } else if (session.targetPushToken || session.targetFcmToken) {
                    sendCallCancelledPush({
                        expoPushToken: session.targetPushToken,
                        fcmToken: session.targetFcmToken,
                        callerId: session.callerId,
                        roomName: resolvedRoom,
                        onInvalidToken: () => clearDeadFcmToken(session.calleeId, session.targetFcmToken),
                        onInvalidExpoToken: () => clearDeadExpoToken(session.calleeId, session.targetPushToken),
                    });
                    sendMissedCallPush({
                        expoPushToken: session.targetPushToken,
                        fcmToken: session.targetFcmToken,
                        callerId: session.callerId,
                        callerName: session.callerName || "Incoming Caller",
                        callType: session.callType || "video",
                        roomName: resolvedRoom,
                        onInvalidToken: () => clearDeadFcmToken(session.calleeId, session.targetFcmToken),
                        onInvalidExpoToken: () => clearDeadExpoToken(session.calleeId, session.targetPushToken),
                    });
                }
            } else if (wasUnansweredCalleeDecline) {
                // Callee hung up before answering: dismiss push silently without bouncing call_cancelled back to callee!
                dismissPendingCallPush(resolvedRoom, session.calleeId, { notifyCancel: false });
            } else if (wasAnswered && peerId && !isUserSocketOnline(peerId)) {
                // Answered call ended while peer has no live socket (killed-app / Doze): send explicit `call_ended` FCM
                getCallTargetMeta(peerId)
                    .then((meta) => {
                        if (meta && (meta.fcmToken || meta.expoPushToken)) {
                            sendCallCancelledPush({
                                expoPushToken: meta.expoPushToken || "",
                                fcmToken: meta.fcmToken || "",
                                callerId: resolvedActor,
                                roomName: resolvedRoom,
                                type: "call_ended",
                                onInvalidToken: () => clearDeadFcmToken(peerId, meta.fcmToken || ""),
                                onInvalidExpoToken: () => clearDeadExpoToken(peerId, meta.expoPushToken || ""),
                            });
                        }
                    })
                    .catch(() => {});
            }
            return { ok: true, ended: true };
        }

        // No active session found (already ended or cancelled mid-initiation): clean up any room-matched push only
        if (resolvedRoom) {
            dismissPendingCallPush(resolvedRoom, null, { notifyCancel: false });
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

    // Atomic idempotency: coalesce concurrent socket + 350ms HTTP hedge ONLY for the same caller
    const inFlightInit = pendingCallInitiations.get(rName);
    if (inFlightInit) {
        if (inFlightInit.callerId !== cId) {
            return { ok: false, reason: "forbidden", message: "Room name collision" };
        }
        return await inFlightInit.promise;
    }

    // Idempotent fast-path: if this exact roomName was already initiated by this caller,
    // return credentials; if owned by someone else, reject roomName collision hijack!
    const existingSameRoom = activeCallSessions.get(rName);
    if (existingSameRoom) {
        if (existingSameRoom.callerId !== cId || existingSameRoom.calleeId !== tId) {
            return { ok: false, reason: "forbidden", message: "Room name already in use" };
        }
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

    // Run friendship + block checks, cached push metadata, privacy lookup, and both LiveKit JWTs in parallel
    const [areFriends, blocked, targetMeta, callerAuth, receiverAuth, callerPrivacy] = await Promise.all([
        checkAreFriends(cId, tId),
        isBlockedBetween(cId, tId),
        getCallTargetMeta(tId),
        generateCallToken(cId, name, rName),
        generateCallToken(tId, receiverName || "User", rName),
        getUserPrivacy(cId),
    ]);

    if (cancelledBeforeReady.has(rName)) {
        cancelledBeforeReady.delete(rName);
        return { ok: false, reason: "cancelled", message: "Call cancelled before setup finished" };
    }

    if (blocked || !areFriends) {
        if (callerSocket) {
            callerSocket.emit("callFailed", { roomName: rName, reason: "offline", message: "User is unavailable" });
        }
        return { ok: false, reason: blocked ? "blocked" : "not_friends", message: "User is unavailable" };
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

    // Cleanly terminate any stale/prior call on caller instead of silently dropping it
    const prevCallerRoom = userActiveCallRoom.get(cId);
    if (prevCallerRoom && prevCallerRoom !== rName) {
        const prevSession = activeCallSessions.get(prevCallerRoom);
        if (prevSession && !prevSession.answered && prevSession.calleeId === cId && prevSession.callerId !== tId) {
            handleCallSignalAction({
                callerId: prevSession.callerId,
                calleeId: cId,
                actorId: cId,
                roomName: prevCallerRoom,
                action: "busy",
            });
        } else if (prevSession) {
            handleCallSignalAction({
                callerId: prevSession.callerId,
                calleeId: prevSession.calleeId,
                actorId: cId,
                roomName: prevCallerRoom,
                action: "end",
            });
        } else {
            clearCallSession(prevCallerRoom);
        }
    }

    const ringTimeoutId = setTimeout(() => {
        const live = activeCallSessions.get(rName);
        if (!live || live.answered) return;
        clearCallSession(rName);
        const pushed = dismissPendingCallPush(rName, tId, { notifyCancel: true });
        if (pushed) {
            sendMissedCallPush({
                ...pushed,
                onInvalidToken: () => clearDeadFcmToken(tId, pushed.fcmToken),
                onInvalidExpoToken: () => clearDeadExpoToken(tId, pushed.expoPushToken),
            });
        } else if (targetPushToken || targetFcmToken) {
            sendCallCancelledPush({
                expoPushToken: targetPushToken,
                fcmToken: targetFcmToken,
                callerId: cId,
                roomName: rName,
                onInvalidToken: () => clearDeadFcmToken(tId, targetFcmToken),
                onInvalidExpoToken: () => clearDeadExpoToken(tId, targetPushToken),
            });
            sendMissedCallPush({
                expoPushToken: targetPushToken,
                fcmToken: targetFcmToken,
                callerId: cId,
                callerName: name || "Incoming Caller",
                callType: resolvedType,
                roomName: rName,
                onInvalidToken: () => clearDeadFcmToken(tId, targetFcmToken),
                onInvalidExpoToken: () => clearDeadExpoToken(tId, targetPushToken),
            });
        }
        // Notify BOTH caller and callee on 48s no-answer timeout
        io.to(tId).emit("callEnded", { roomName: rName, reason: "no_answer" });
        io.to(cId).emit("callEnded", { roomName: rName, reason: "no_answer" });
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
        callerDisconnectGraceTimer: null,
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
        const cleanupTimer = setTimeout(() => {
            pendingPushedCalls.delete(rName);
        }, 52_000);
        if (typeof cleanupTimer.unref === "function") cleanupTimer.unref();

        pendingPushedCalls.set(rName, {
            expoPushToken: targetPushToken,
            fcmToken: targetFcmToken,
            callerId: cId,
            calleeId: tId,
            callerName: name || "Incoming Caller",
            callType: resolvedType,
            roomName: rName,
            wasOnline: isOnline,
            cleanupTimer,
        });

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
            onInvalidExpoToken: () => clearDeadExpoToken(tId, targetPushToken),
        })
            .then((delivered) => {
                if (!delivered && !isOnline && !isUserSocketOnline(tId)) {
                    const live = activeCallSessions.get(rName);
                    if (live && !live.answered && !live.ringing) {
                        clearCallSession(rName);
                        dismissPendingCallPush(rName, tId, { notifyCancel: false });
                        io.to(cId).emit("callFailed", {
                            roomName: rName,
                            reason: "offline",
                            message: "User is unreachable right now",
                        });
                    }
                }
            })
            .catch(() => {});
    }

    return {
        ok: true,
        roomName: rName,
        token: callerAuth?.token || null,
        url: callerAuth?.url || null,
        peerScreenshotPrivacy: targetScreenshotPrivacy,
    };
    })();

    const pendingRecord = { callerId: cId, promise: initPromise };
    pendingCallInitiations.set(rName, pendingRecord);
    try {
        return await initPromise;
    } finally {
        if (pendingCallInitiations.get(rName) === pendingRecord) {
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

    // Cancel any pending caller-disconnect grace timer if user just reconnected mid-ring
    const existingRoomForUid = userActiveCallRoom.get(uid);
    if (existingRoomForUid) {
        const liveSess = activeCallSessions.get(existingRoomForUid);
        if (liveSess?.callerDisconnectGraceTimer) {
            clearTimeout(liveSess.callerDisconnectGraceTimer);
            liveSess.callerDisconnectGraceTimer = null;
        }
    }

    // Load user privacy FIRST so hideActiveStatus users never flash online on cold boot
    Promise.all([getUserPrivacy(uid), getBlockedPeerIdsForUser(uid)])
        .then(([, blockedSet]) => {
            const visibleAll = filterVisibleOnlineUserIds(userSocketsMap);
            const filtered =
                blockedSet.size > 0
                    ? visibleAll.filter((id) => !blockedSet.has(id))
                    : visibleAll;
            socket.emit("getOnlineUsers", filtered);
            broadcastOnlineUsers();
        })
        .catch(() => {
            broadcastOnlineUsers();
        });
    // NOTE: Do NOT call blind markMessagesDelivered on socket connect (wait for explicit client ACK)
    // and let mobile explicitly request pending voices via `syncPendingVoices` to avoid double-blasting 133MB!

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
            if (!senderId || !messageId || !cleanText || cleanText.length > 4000) {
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
                    {
                        _id: cleanId,
                        senderId,
                        isDeleted: { $ne: true },
                        callLog: { $exists: false },
                    },
                    { $set: { text: cleanText, isEdited: true, editedAt } },
                    { new: true }
                ).lean();
            }

            if (!updatedDoc && !pendingUpdated) {
                if (typeof ack === "function") ack({ ok: false, message: "Message not found or cannot be edited" });
                return;
            }

            const targetId = (updatedDoc?.receiverId || pendingUpdated?.receiverId || to)?.toString();
            if (targetId && (await isBlockedBetween(senderId, targetId))) {
                if (typeof ack === "function") ack({ ok: false, blocked: true, message: "This user is unavailable." });
                return;
            }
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
        acknowledgePendingSticker(messageId, socket.userId);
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
        cleanIds.forEach((id) => acknowledgePendingSticker(id, socket.userId));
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
                                if (sessionSnapshot.callerDisconnectGraceTimer) {
                                    clearTimeout(sessionSnapshot.callerDisconnectGraceTimer);
                                }
                                sessionSnapshot.callerDisconnectGraceTimer = setTimeout(() => {
                                    try {
                                        if (isUserSocketOnline(uid)) return;
                                        const liveSession = activeCallSessions.get(orphanRoom);
                                        if (!liveSession || liveSession.answered) return;
                                        liveSession.callerDisconnectGraceTimer = null;
                                        handleCallSignalAction({
                                            callerId: liveSession.callerId,
                                            calleeId: liveSession.calleeId,
                                            actorId: liveSession.callerId,
                                            roomName: orphanRoom,
                                            action: "end",
                                        });
                                    } catch (err) {
                                        console.warn("[Calls] callerDisconnectGraceTimer error:", err?.message || err);
                                    }
                                }, 12_000);
                                if (typeof sessionSnapshot.callerDisconnectGraceTimer.unref === "function") {
                                    sessionSnapshot.callerDisconnectGraceTimer.unref();
                                }
                            } else if (sessionSnapshot && sessionSnapshot.answered) {
                                // NEVER kill a live answered LiveKit call when both phones lock and Android Doze
                                // drops Socket.IO! Verify actual LiveKit room occupancy before reaping.
                                const scheduleOfflineReap = (delayMs) => {
                                    const sNow = activeCallSessions.get(orphanRoom);
                                    if (!sNow || !sNow.answered) return;
                                    if (sNow.reapTimerId) clearTimeout(sNow.reapTimerId);
                                    sNow.reapTimerId = setTimeout(async () => {
                                        try {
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
                                        } catch (err) {
                                            console.warn("[Calls] scheduleOfflineReap error:", err?.message || err);
                                        }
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

    // LiveKit Call Signalling Events (all routed through unified ACL-checked handleCallSignalAction)
    socket.on("callUser", async ({ userToCall, roomName, name, avatar, callType, receiverName } = {}, ack) => {
        try {
            const authCallerId = socket.userId?.toString() || "";
            if (!authCallerId || !userToCall || !roomName) {
                if (typeof ack === "function") {
                    ack({ ok: false, reason: "invalid", message: "Missing userToCall or roomName" });
                }
                return;
            }
            const result = await initiateCallSession({
                callerId: authCallerId,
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
        if (!calleeId || (!callerId && !roomName)) return;
        handleCallSignalAction({
            callerId,
            calleeId,
            actorId: calleeId,
            roomName: roomName || "",
            action: "ringing",
            excludeSocketId: socket.id,
        });
    });

    socket.on("callHold", ({ to, roomName, onHold } = {}) => {
        const actorId = socket.userId?.toString() || "";
        if (!actorId || (!to && !roomName)) return;
        handleCallSignalAction({
            callerId: to ? to.toString() : "",
            calleeId: actorId,
            actorId,
            roomName: roomName || "",
            action: onHold ? "hold" : "unhold",
            excludeSocketId: socket.id,
        });
    });

    socket.on("answerCall", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        if (!calleeId || (!callerId && !roomName)) return;
        handleCallSignalAction({
            callerId,
            calleeId,
            actorId: calleeId,
            roomName: roomName || "",
            action: "accept",
            excludeSocketId: socket.id,
        });
    });

    socket.on("rejectCall", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        if (!calleeId || (!callerId && !roomName)) return;
        handleCallSignalAction({
            callerId,
            calleeId,
            actorId: calleeId,
            roomName: roomName || "",
            action: "decline",
            excludeSocketId: socket.id,
        });
    });

    socket.on("userBusy", ({ to, roomName } = {}) => {
        const calleeId = socket.userId?.toString() || "";
        const callerId = to ? to.toString() : "";
        if (!calleeId || (!callerId && !roomName)) return;
        handleCallSignalAction({
            callerId,
            calleeId,
            actorId: calleeId,
            roomName: roomName || "",
            action: "busy",
            excludeSocketId: socket.id,
        });
    });

    socket.on("endCall", ({ to, roomName, durationSec } = {}) => {
        const actorId = socket.userId?.toString() || "";
        if (!actorId || (!to && !roomName)) return;
        handleCallSignalAction({
            callerId: to ? to.toString() : "",
            calleeId: actorId,
            actorId,
            roomName: roomName || "",
            action: "end",
            excludeSocketId: socket.id,
            durationSec,
        });
    });
});


export {io, app, server};