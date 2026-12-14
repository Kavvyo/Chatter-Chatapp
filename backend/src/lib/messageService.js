import mongoose from "mongoose";
import Message from "../models/message.model.js";
import Conversation from "../models/conversation.model.js";
import ConversationSetting from "../models/conversationSetting.model.js";
import PendingSticker from "../models/pendingSticker.model.js";
import PendingVoice from "../models/pendingVoice.model.js";
import { getConversationPairKey } from "../models/conversationClear.model.js";

// Legacy write-behind map kept empty for durable writes (retained for API compatibility)
const pendingDocs = new Map();

// Bounded TTL cache for disappearing message timer settings (5-min TTL, max 5000 entries)
const DISAPPEAR_CACHE_TTL_MS = 5 * 60 * 1000;
const DISAPPEAR_CACHE_MAX = 5000;
const disappearDurationCache = new Map(); // participantsKey -> { val: number, expiresAtMs: number }

// Fast O(1) L1 idempotency cache backed by MongoDB unique index (senderId, localId) as L2
const recentClientMessages = new Map(); // `${senderId}:${localId}` -> { wire, expiresAtMs }
const inFlightClientMessages = new Map(); // `${senderId}:${localId}` -> Promise<wire>
const IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 4000;

// Throttle manual expired-message sweep so HTTP reads never hammer MongoDB with global deleteMany
let lastExpiredPurgeMs = 0;
const EXPIRED_PURGE_INTERVAL_MS = 30 * 1000;

function makeIdempotencyKey(senderId, localId) {
  if (!senderId || !localId || typeof localId !== "string") return null;
  const clean = localId.trim().slice(0, 128);
  if (!clean) return null;
  return `${senderId.toString()}:${clean}`;
}

export function cleanLocalId(localId) {
  if (!localId || typeof localId !== "string") return null;
  const clean = localId.trim().slice(0, 128);
  return clean || null;
}

export function serializeMessageDoc(doc) {
  if (!doc) return null;
  const createdAt = doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString();
  const updatedAt = doc.updatedAt ? new Date(doc.updatedAt).toISOString() : createdAt;
  if (doc.isDeleted) {
    return {
      _id: doc._id.toString(),
      senderId: doc.senderId.toString(),
      receiverId: doc.receiverId.toString(),
      ...(doc.participantsKey ? { participantsKey: doc.participantsKey } : {}),
      ...(typeof doc.seq === "number" && doc.seq > 0 ? { seq: doc.seq } : {}),
      ...(doc.localId ? { localId: doc.localId } : {}),
      isDeleted: true,
      deletedAt: doc.deletedAt ? new Date(doc.deletedAt).toISOString() : updatedAt,
      delivered: Boolean(doc.delivered),
      ...(doc.deliveredAt ? { deliveredAt: new Date(doc.deliveredAt).toISOString() } : {}),
      read: Boolean(doc.read),
      ...(doc.expiresAt ? { expiresAt: new Date(doc.expiresAt).toISOString() } : {}),
      createdAt,
      updatedAt,
    };
  }
  return {
    _id: doc._id.toString(),
    senderId: doc.senderId.toString(),
    receiverId: doc.receiverId.toString(),
    ...(doc.participantsKey ? { participantsKey: doc.participantsKey } : {}),
    ...(typeof doc.seq === "number" && doc.seq > 0 ? { seq: doc.seq } : {}),
    ...(doc.localId ? { localId: doc.localId } : {}),
    ...(doc.text !== undefined && doc.text !== null ? { text: doc.text } : {}),
    ...(doc.image !== undefined && doc.image !== null ? { image: doc.image } : {}),
    ...(doc.replyTo?.messageId ? { replyTo: doc.replyTo } : {}),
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
    ...(doc.deliveredAt ? { deliveredAt: new Date(doc.deliveredAt).toISOString() } : {}),
    read: Boolean(doc.read),
    ...(doc.isEdited ? { isEdited: true } : {}),
    ...(doc.editedAt ? { editedAt: new Date(doc.editedAt).toISOString() } : {}),
    ...(doc.expiresAt ? { expiresAt: new Date(doc.expiresAt).toISOString() } : {}),
    createdAt,
    updatedAt,
  };
}

export function getRecentMessageByLocalId(senderId, localId) {
  const key = makeIdempotencyKey(senderId, localId);
  if (!key) return null;
  const entry = recentClientMessages.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    recentClientMessages.delete(key);
    return null;
  }
  return entry.wire;
}

export function getInFlightMessageByLocalId(senderId, localId) {
  const key = makeIdempotencyKey(senderId, localId);
  if (!key) return null;
  return inFlightClientMessages.get(key) || null;
}

function cacheIdempotentWire(key, wire) {
  if (!key || !wire) return;
  if (recentClientMessages.size >= IDEMPOTENCY_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of recentClientMessages.entries()) {
      if (v.expiresAtMs <= now) recentClientMessages.delete(k);
    }
    if (recentClientMessages.size >= IDEMPOTENCY_MAX_ENTRIES) {
      let evict = Math.ceil(recentClientMessages.size * 0.2);
      for (const k of recentClientMessages.keys()) {
        recentClientMessages.delete(k);
        if (--evict <= 0) break;
      }
    }
  }
  recentClientMessages.set(key, {
    wire,
    expiresAtMs: Date.now() + IDEMPOTENCY_TTL_MS,
  });
}

// Per-conversation warm sequence cache so hot chats allocate monotonic `seq` in 0ms
// while persisting `$max: { lastSeq }` to MongoDB in parallel with Message.create.
const seqByPairKey = new Map(); // participantsKey -> number
const seqInitInFlight = new Map(); // participantsKey -> Promise<number>
const SEQ_CACHE_MAX = 10000;

/**
 * Pre-warms a conversation's sequence counter when a user opens a chat (GET /messages/:id)
 * so even the very first message in a cold chat allocates `seq` in 0ms with zero extra DB RTT.
 */
export function primePairSeq(participantsKey, lastSeq) {
  if (!participantsKey) return;
  const numeric = Number(lastSeq);
  if (!Number.isFinite(numeric) || numeric < 0) return;
  const prev = seqByPairKey.get(participantsKey);
  if (prev === undefined || numeric > prev) {
    if (seqByPairKey.size >= SEQ_CACHE_MAX && !seqByPairKey.has(participantsKey)) {
      const oldestKey = seqByPairKey.keys().next().value;
      if (oldestKey) seqByPairKey.delete(oldestKey);
    }
    seqByPairKey.set(participantsKey, numeric);
  }
}

async function ensurePairSeqLoaded(participantsKey, senderId, receiverId) {
  if (seqByPairKey.has(participantsKey)) {
    return seqByPairKey.get(participantsKey);
  }
  const existingInit = seqInitInFlight.get(participantsKey);
  if (existingInit) return existingInit;

  const initPromise = (async () => {
    const conv = await Conversation.findOne({ participantsKey })
      .select("lastSeq")
      .lean();
    let baseSeq = Number(conv?.lastSeq) || 0;
    if (baseSeq === 0) {
      const latestMsg = await Message.findOne({ participantsKey })
        .sort({ seq: -1 })
        .select("seq")
        .lean();
      baseSeq = Number(latestMsg?.seq) || 0;
    }
    if (seqByPairKey.size >= SEQ_CACHE_MAX) {
      const oldestKey = seqByPairKey.keys().next().value;
      if (oldestKey) seqByPairKey.delete(oldestKey);
    }
    if (!seqByPairKey.has(participantsKey)) {
      seqByPairKey.set(participantsKey, baseSeq);
    }
    return seqByPairKey.get(participantsKey);
  })();

  seqInitInFlight.set(participantsKey, initPromise);
  try {
    return await initPromise;
  } finally {
    seqInitInFlight.delete(participantsKey);
  }
}

/**
 * Two-tier durable idempotency with ZERO upfront DB RTT on brand-new messages:
 * L1: In-memory Map + inFlight Promise coalescing (O(1), 0ms)
 * L2: MongoDB unique partial index on (senderId, localId) caught via E11000 inside createDurableMessage.
 */
export async function runWithMessageIdempotency(senderId, localId, producerFn) {
  const cleanId = cleanLocalId(localId);
  const key = makeIdempotencyKey(senderId, cleanId);
  if (!key) {
    const wire = await producerFn();
    return { wire, deduplicated: false };
  }

  // L1 cache hit (0ms)
  const existing = getRecentMessageByLocalId(senderId, cleanId);
  if (existing) {
    return { wire: existing, deduplicated: true };
  }

  // Concurrent in-flight coalescing (e.g. WS + HTTP fallback racing simultaneously)
  const inFlight = inFlightClientMessages.get(key);
  if (inFlight) {
    const wire = await inFlight;
    return { wire, deduplicated: true };
  }

  const promise = (async () => {
    const wire = await producerFn();
    if (wire) {
      cacheIdempotentWire(key, wire);
    }
    return wire;
  })();

  inFlightClientMessages.set(key, promise);
  try {
    const wire = await promise;
    return { wire, deduplicated: false };
  } finally {
    inFlightClientMessages.delete(key);
  }
}

export function setDisappearCache(userA, userB, durationMs) {
  if (!userA || !userB) return;
  if (disappearDurationCache.size >= DISAPPEAR_CACHE_MAX) {
    const firstKey = disappearDurationCache.keys().next().value;
    if (firstKey) disappearDurationCache.delete(firstKey);
  }
  disappearDurationCache.set(getConversationPairKey(userA, userB), {
    val: Number(durationMs) || 0,
    expiresAtMs: Date.now() + DISAPPEAR_CACHE_TTL_MS,
  });
}

export async function getDisappearDurationMs(userA, userB) {
  if (!userA || !userB) return 0;
  const key = getConversationPairKey(userA, userB);
  const cached = disappearDurationCache.get(key);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.val;
  }
  try {
    const doc = await ConversationSetting.findOne({ participantsKey: key })
      .select("disappearAfterMs")
      .lean();
    const val = Number(doc?.disappearAfterMs) || 0;
    setDisappearCache(userA, userB, val);
    return val;
  } catch {
    return cached ? cached.val : 0;
  }
}

export function sanitizeReplyTo(raw) {
  if (!raw || typeof raw !== "object" || !raw.messageId) return null;
  const messageId = String(raw.messageId).trim().slice(0, 128);
  if (!messageId) return null;
  const senderId = raw.senderId ? String(raw.senderId).trim().slice(0, 64) : null;
  const senderName = raw.senderName ? String(raw.senderName).trim().slice(0, 80) : null;
  const text =
    typeof raw.text === "string" && raw.text.trim()
      ? raw.text.trim().slice(0, 240)
      : null;
  return {
    messageId,
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
    ...(text ? { text } : {}),
    ...(raw.hasImage ? { hasImage: true } : {}),
    ...(raw.isSticker ? { isSticker: true } : {}),
    ...(raw.isVoice ? { isVoice: true } : {}),
    ...(raw.voiceDurationMs
      ? { voiceDurationMs: Math.max(0, Math.round(Number(raw.voiceDurationMs) || 0)) }
      : {}),
  };
}

/**
 * Atomically allocates the next monotonic per-conversation sequence number.
 */
export async function allocateConversationSeq(senderId, receiverId, now = new Date()) {
  const participantsKey = getConversationPairKey(senderId, receiverId);
  const participants = [senderId, receiverId]
    .map((id) => id.toString())
    .sort()
    .map((id) => new mongoose.Types.ObjectId(id));

  const conv = await Conversation.findOneAndUpdate(
    { participantsKey },
    {
      $inc: { lastSeq: 1 },
      $set: { lastMessageAt: now },
      $setOnInsert: { participants },
    },
    { upsert: true, new: true, lean: true }
  );

  return {
    participantsKey,
    seq: Number(conv?.lastSeq) || 1,
  };
}

/**
 * Records a single-message deletion tombstone on Conversation so offline/reconnecting
 * clients performing delta sync (`updatedAfter`) reliably remove deleted messages.
 */
export async function recordDeletedTombstone(userA, userB, messageId, deletedAt = new Date()) {
  if (!userA || !userB || !messageId) return;
  try {
    const participantsKey = getConversationPairKey(userA, userB);
    const participants = [userA, userB]
      .map((id) => id.toString())
      .sort()
      .map((id) => new mongoose.Types.ObjectId(id));

    await Conversation.findOneAndUpdate(
      { participantsKey },
      {
        $push: {
          deletedTombstones: {
            $each: [{ messageId: messageId.toString(), deletedAt }],
            $slice: -100,
          },
        },
        $setOnInsert: { participants, lastSeq: 0 },
      },
      { upsert: true }
    );
  } catch (err) {
    console.warn("Failed to record delete tombstone:", err?.message || err);
  }
}

export function buildMessagePayload({
  senderId,
  receiverId,
  participantsKey = null,
  seq = 0,
  localId = null,
  text,
  imageUrl,
  replyTo = null,
  callLog = null,
  delivered = false,
  read = false,
  expiresAt = null,
}) {
  const id = new mongoose.Types.ObjectId();
  const now = new Date();
  const isDelivered = Boolean(delivered);
  const isRead = Boolean(read);
  const expDate = expiresAt ? new Date(expiresAt) : null;
  const cleanReply = sanitizeReplyTo(replyTo);
  const pairKey = participantsKey || getConversationPairKey(senderId, receiverId);
  const sanitizedLocalId = cleanLocalId(localId);
  const cleanCallLog =
    callLog && callLog.callType && callLog.status
      ? {
          callType: callLog.callType === "voice" ? "voice" : "video",
          status: callLog.status,
          durationSec: Math.max(0, Math.round(Number(callLog.durationSec) || 0)),
          ...(callLog.roomName ? { roomName: String(callLog.roomName).slice(0, 128) } : {}),
        }
      : null;

  const doc = {
    _id: id,
    senderId,
    receiverId,
    participantsKey: pairKey,
    seq: Number(seq) || 0,
    ...(sanitizedLocalId ? { localId: sanitizedLocalId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(imageUrl !== undefined ? { image: imageUrl } : {}),
    ...(cleanReply ? { replyTo: cleanReply } : {}),
    ...(cleanCallLog ? { callLog: cleanCallLog } : {}),
    delivered: isDelivered,
    deliveredAt: isDelivered ? now : null,
    read: isRead,
    expiresAt: expDate,
    createdAt: now,
    updatedAt: now,
  };

  const wire = serializeMessageDoc(doc);
  return { doc, wire };
}

/**
 * Durable single-RTT message creation:
 * 1. Allocates monotonic per-conversation `seq` in 0ms from warm memory (hydrated once per cold chat)
 * 2. Persists `Message.create` + `Conversation.$max.lastSeq` IN PARALLEL (1 single DB RTT total!)
 * 3. Handles MongoDB E11000 duplicate-key on (senderId, localId) for cross-restart durable idempotency
 */
export async function createDurableMessage({
  senderId,
  receiverId,
  text,
  imageUrl,
  replyTo = null,
  callLog = null,
  localId = null,
  delivered = false,
  read = false,
  expiresAt = null,
  onReadyToBroadcast = null,
}) {
  const now = new Date();
  const participantsKey = getConversationPairKey(senderId, receiverId);
  await ensurePairSeqLoaded(participantsKey, senderId, receiverId);
  const seq = (seqByPairKey.get(participantsKey) || 0) + 1;
  seqByPairKey.set(participantsKey, seq);

  const participants = [senderId, receiverId]
    .map((id) => id.toString())
    .sort()
    .map((id) => new mongoose.Types.ObjectId(id));

  const { doc, wire } = buildMessagePayload({
    senderId,
    receiverId,
    participantsKey,
    seq,
    localId,
    text,
    imageUrl,
    replyTo,
    callLog,
    delivered,
    read,
    expiresAt,
  });

  // Start durable primary message write immediately; update Conversation.$max.lastSeq
  // asynchronously in parallel so single-tick sender ACK never blocks on secondary metadata write.
  const messageWritePromise = Message.create(doc);
  Conversation.updateOne(
    { participantsKey },
    {
      $max: { lastSeq: seq },
      $set: { lastMessageAt: now },
      $setOnInsert: { participants },
    },
    { upsert: true }
  ).catch(() => {});

  // Low-latency WhatsApp relay: push live to online receiver IN PARALLEL with DB write (~15-35ms),
  // while still awaiting durable `Message.create` BEFORE returning single-tick ACK to sender!
  if (typeof onReadyToBroadcast === "function") {
    try {
      onReadyToBroadcast(wire);
    } catch {
      // non-fatal broadcast error
    }
  }

  try {
    await messageWritePromise;
    return { doc, wire, deduplicated: false, broadcasted: typeof onReadyToBroadcast === "function" };
  } catch (err) {
    // Durable L2 idempotency hit on (senderId, localId) after server restart / multi-instance race
    if (err?.code === 11000 && doc.localId) {
      const existing = await Message.findOne({
        senderId,
        localId: doc.localId,
      }).lean();
      if (existing) {
        return { doc: existing, wire: serializeMessageDoc(existing), deduplicated: true, broadcasted: true };
      }
    }
    throw err;
  }
}

/**
 * Creates a durable WhatsApp-style call log message in the chat timeline, deduplicated
 * strictly by `localId = call_${roomName}` so concurrent hangup events never create duplicates.
 */
export async function createCallLogMessage({
  callerId,
  calleeId,
  callType = "voice",
  status = "missed",
  durationSec = 0,
  roomName = null,
  onReadyToBroadcast = null,
}) {
  if (!callerId || !calleeId) return null;
  const resolvedType = callType === "voice" || callType === "audio" ? "voice" : "video";
  const resolvedDuration = status === "completed" ? Math.max(1, Math.round(Number(durationSec) || 0)) : 0;
  const cleanRoom = roomName ? String(roomName).trim().slice(0, 110) : null;
  const localId = cleanRoom ? `call_${cleanRoom}` : `call_${callerId}_${calleeId}_${Date.now()}`;
  const disappearAfterMs = await getDisappearDurationMs(callerId, calleeId);
  const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

  const { wire, deduplicated } = await runWithMessageIdempotency(callerId, localId, async () => {
    const res = await createDurableMessage({
      senderId: callerId,
      receiverId: calleeId,
      localId,
      callLog: {
        callType: resolvedType,
        status,
        durationSec: resolvedDuration,
        roomName: cleanRoom,
      },
      delivered: true,
      // Only missed calls should count as unread for the callee; completed/declined/no_answer calls are already known
      read: status !== "missed",
      expiresAt,
      onReadyToBroadcast,
    });
    return res.wire;
  });

  return { wire, deduplicated };
}

export function cancelPendingForConversation(userA, userB) {
  const a = userA.toString();
  const b = userB.toString();
  const cancelledIds = [];

  for (const [key, doc] of pendingDocs.entries()) {
    const s = doc.senderId?.toString();
    const r = doc.receiverId?.toString();
    if ((s === a && r === b) || (s === b && r === a)) {
      doc._cancelled = true;
      cancelledIds.push(doc._id);
      pendingDocs.delete(key);
    }
  }

  return cancelledIds;
}

export function cancelPendingForUser(userId) {
  const u = userId.toString();
  const cancelledIds = [];

  for (const [key, doc] of pendingDocs.entries()) {
    const s = doc.senderId?.toString();
    const r = doc.receiverId?.toString();
    if (s === u || r === u) {
      doc._cancelled = true;
      cancelledIds.push(doc._id);
      pendingDocs.delete(key);
    }
  }

  return cancelledIds;
}

/**
 * Authorization-checked cancel helper. When `senderOnly` is true, only the sender may cancel.
 */
export function cancelPendingMessageById(messageId, requesterId = null, { senderOnly = false } = {}) {
  if (!messageId) return null;
  const key = messageId.toString();
  const doc = pendingDocs.get(key);
  if (!doc) return null;
  if (requesterId) {
    const reqStr = requesterId.toString();
    const isSender = doc.senderId?.toString() === reqStr;
    const isReceiver = doc.receiverId?.toString() === reqStr;
    if (senderOnly ? !isSender : !isSender && !isReceiver) {
      return null;
    }
  }
  doc._cancelled = true;
  pendingDocs.delete(key);
  return doc;
}

/**
 * Sender-only single-message soft-delete shared by HTTP and Socket handlers.
 * Converts persisted messages to an `isDeleted: true` tombstone ("This message was deleted")
 * and records tombstones for local-relayed sticker/voice messages.
 */
export async function deleteSingleMessageBySender({ messageId, actorId, peerId = null, io = null }) {
  if (!messageId || !actorId) {
    return { ok: false, status: 400, message: "Missing messageId" };
  }

  const cleanId = messageId.toString();
  const actorStr = actorId.toString();
  const now = new Date();
  const deletedAtIso = now.toISOString();

  const cancelledDoc = cancelPendingMessageById(cleanId, actorStr, { senderOnly: true });
  let resolvedPeerId = peerId ? peerId.toString() : null;
  if (cancelledDoc) {
    resolvedPeerId = cancelledDoc.receiverId?.toString() || resolvedPeerId;
  }

  if (mongoose.Types.ObjectId.isValid(cleanId)) {
    const existing = await Message.findById(cleanId)
      .select("senderId receiverId isDeleted")
      .lean();

    if (existing) {
      if (existing.senderId?.toString() !== actorStr) {
        return {
          ok: false,
          status: 403,
          forbidden: true,
          message: "You can only delete your own messages",
        };
      }
      resolvedPeerId = existing.receiverId?.toString() || resolvedPeerId;

      if (!existing.isDeleted) {
        await Message.updateOne(
          { _id: cleanId, senderId: actorId },
          {
            $set: {
              isDeleted: true,
              deletedAt: now,
              text: null,
              image: null,
              isEdited: false,
              editedAt: null,
              replyTo: null,
            },
            $unset: { callLog: 1 },
          }
        );
      }
    }
  } else {
    const [pendingSticker, pendingVoice] = await Promise.all([
      PendingSticker.findOne({ messageId: cleanId }).select("from to").lean().catch(() => null),
      PendingVoice.findOne({ messageId: cleanId }).select("from to").lean().catch(() => null),
    ]);

    const pendingDoc = pendingSticker || pendingVoice;
    if (pendingDoc && pendingDoc.from?.toString() !== actorStr) {
      return {
        ok: false,
        status: 403,
        forbidden: true,
        message: "You can only delete your own messages",
      };
    }

    await Promise.all([
      pendingSticker
        ? PendingSticker.deleteOne({ messageId: cleanId, from: actorId }).catch(() => null)
        : Promise.resolve(),
      pendingVoice
        ? PendingVoice.deleteOne({ messageId: cleanId, from: actorId }).catch(() => null)
        : Promise.resolve(),
    ]);

    if (!resolvedPeerId && pendingDoc?.to) {
      resolvedPeerId = pendingDoc.to.toString();
    }

    if (resolvedPeerId) {
      await recordDeletedTombstone(actorStr, resolvedPeerId, cleanId, now);
    }
  }

  if (io && resolvedPeerId) {
    io.to(resolvedPeerId).emit("messageDeleted", {
      messageId: cleanId,
      peerId: actorStr,
      deletedBy: actorStr,
      isDeleted: true,
      deletedAt: deletedAtIso,
    });
    io.to(actorStr).emit("messageDeleted", {
      messageId: cleanId,
      peerId: resolvedPeerId,
      deletedBy: actorStr,
      isDeleted: true,
      deletedAt: deletedAtIso,
    });
  }

  return {
    ok: true,
    messageId: cleanId,
    peerId: resolvedPeerId,
    isDeleted: true,
    deletedAt: deletedAtIso,
  };
}

export function updatePendingMessageText(messageId, senderId, newText, editedAt = new Date()) {
  if (!messageId || !senderId) return null;
  const key = messageId.toString();
  const doc = pendingDocs.get(key);
  if (!doc || doc._cancelled) return null;
  if (doc.senderId?.toString() !== senderId.toString()) return null;
  doc.text = newText;
  doc.isEdited = true;
  doc.editedAt = editedAt;
  return doc;
}

export function getPendingMessagesForUser(userId, now = new Date()) {
  if (!userId || pendingDocs.size === 0) return [];
  const uid = userId.toString();
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const results = [];

  for (const doc of pendingDocs.values()) {
    if (doc._cancelled) continue;
    if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= nowMs) continue;
    const sId = doc.senderId?.toString();
    const rId = doc.receiverId?.toString();
    if (sId !== uid && rId !== uid) continue;
    results.push(serializeMessageDoc(doc));
  }

  return results;
}

export function persistMessageInBackground(doc) {
  // Retained for backward compatibility; prefer `createDurableMessage`.
  if (doc._cancelled) return;
  const docKey = doc._id.toString();
  pendingDocs.set(docKey, doc);
  Message.create(doc)
    .catch((err) => {
      if (err?.code !== 11000) {
        console.error("Message persist failed:", err?.message || err);
      }
    })
    .finally(() => {
      pendingDocs.delete(docKey);
    });
}

function emitReadReceipt(ioInstance, senderId, receiverId, ids) {
  if (!ioInstance || !ids || ids.length === 0) return;
  const docs = ids.map((_id) => ({ _id }));
  const payload = {
    readerId: receiverId.toString(),
    peerId: senderId.toString(),
    messages: docs,
    messageIds: ids,
  };
  // Notify the message sender (upgrades ticks to blue)
  ioInstance.to(senderId.toString()).emit("messageRead", payload);
  // Mirror to reader's own other tabs/devices so unread counts stay in sync everywhere
  ioInstance.to(receiverId.toString()).emit("messageReadSelf", {
    peerId: senderId.toString(),
    messageIds: ids,
  });
}

function emitDeliveredReceipt(ioInstance, senderId, receiverId, ids, deliveredAtIso) {
  if (!ioInstance || !ids || ids.length === 0) return;
  ioInstance.to(senderId.toString()).emit("messageDelivered", {
    receiverId: receiverId.toString(),
    messageIds: ids,
    deliveredAt: deliveredAtIso || new Date().toISOString(),
  });
}

/**
 * Explicit recipient delivery ACK (WhatsApp/Telegram style):
 * When `senderIdHint` (`to`) is provided by the recipient, emits double grey ticks to the sender
 * at 0ms (ZERO DB RTT wait!) and persists `delivered: true` in a single MongoDB write in parallel.
 */
export async function acknowledgeMessagesDelivered(
  receiverId,
  messageIds,
  ioInstance,
  senderIdHint = null
) {
  if (!receiverId || !Array.isArray(messageIds) || messageIds.length === 0) return [];
  const rId = receiverId.toString();
  const validObjectIds = [];
  const validStrIds = [];
  for (const raw of messageIds.slice(0, 100)) {
    const s = raw?.toString();
    if (s && mongoose.Types.ObjectId.isValid(s)) {
      validObjectIds.push(new mongoose.Types.ObjectId(s));
      validStrIds.push(s);
    }
  }
  if (validObjectIds.length === 0) return [];

  const now = new Date();
  const nowIso = now.toISOString();

  // Ultra-fast 0ms delivery receipt path when recipient includes senderId (`to`)
  if (senderIdHint && mongoose.Types.ObjectId.isValid(senderIdHint.toString())) {
    const sId = senderIdHint.toString();
    emitDeliveredReceipt(ioInstance, sId, rId, validStrIds, nowIso);
    try {
      await Message.updateMany(
        {
          _id: { $in: validObjectIds },
          senderId: sId,
          receiverId: rId,
          delivered: { $ne: true },
        },
        { $set: { delivered: true, deliveredAt: now } }
      );
    } catch (err) {
      console.warn("Failed persisting fast delivery ACK:", err?.message || err);
    }
    return validStrIds;
  }

  // Backward-compatible fallback for older clients that omit `to`
  try {
    const undelivered = await Message.find({
      _id: { $in: validObjectIds },
      receiverId: rId,
      delivered: { $ne: true },
    })
      .select("_id senderId")
      .lean();

    if (!undelivered || undelivered.length === 0) return [];

    const dbIds = undelivered.map((m) => m._id);
    const bySender = new Map();
    for (const msg of undelivered) {
      const sid = msg.senderId?.toString();
      if (!sid) continue;
      if (!bySender.has(sid)) bySender.set(sid, []);
      bySender.get(sid).push(msg._id.toString());
    }

    for (const [sid, ids] of bySender.entries()) {
      emitDeliveredReceipt(ioInstance, sid, rId, ids, nowIso);
    }

    await Message.updateMany(
      { _id: { $in: dbIds } },
      { $set: { delivered: true, deliveredAt: now } }
    );

    return dbIds.map((id) => id.toString());
  } catch (err) {
    console.warn("Failed acknowledging message delivery:", err?.message || err);
    return [];
  }
}

export async function markMessagesDelivered(receiverId, ioInstance, senderId = null) {
  if (!receiverId) return [];
  const rId = receiverId.toString();
  const sId = senderId ? senderId.toString() : null;
  const now = new Date();
  const nowIso = now.toISOString();

  try {
    const filter = {
      receiverId: rId,
      delivered: { $ne: true },
      ...(sId ? { senderId: sId } : {}),
    };
    const undelivered = await Message.find(filter).select("_id senderId").lean();
    if (!undelivered || undelivered.length === 0) return [];

    const dbIds = undelivered.map((m) => m._id);
    await Message.updateMany(
      { _id: { $in: dbIds } },
      { $set: { delivered: true, deliveredAt: now } }
    );

    const bySender = new Map();
    for (const msg of undelivered) {
      const k = msg.senderId?.toString();
      if (!k) continue;
      if (!bySender.has(k)) bySender.set(k, []);
      bySender.get(k).push(msg._id.toString());
    }

    for (const [sid, ids] of bySender.entries()) {
      emitDeliveredReceipt(ioInstance, sid, rId, ids, nowIso);
    }
    return dbIds;
  } catch (err) {
    console.warn("Failed marking messages delivered:", err?.message || err);
    return [];
  }
}

export async function purgeExpiredMessagesNow() {
  const nowMs = Date.now();
  if (nowMs - lastExpiredPurgeMs < EXPIRED_PURGE_INTERVAL_MS) return;
  lastExpiredPurgeMs = nowMs;
  try {
    await Message.deleteMany({ expiresAt: { $ne: null, $lte: new Date(nowMs) } });
  } catch {
    // Non-critical sweep (MongoDB TTL index also cleans automatically)
  }
}

export async function markConversationReadFast(senderId, receiverId, ioInstance, knownMessageIds = []) {
  if (!senderId || !receiverId) return [];
  const sId = senderId.toString();
  const rId = receiverId.toString();
  const now = new Date();

  // Instant 0ms blue-tick emit when recipient sends validated live message IDs
  const instantIds = Array.isArray(knownMessageIds)
    ? knownMessageIds
        .map((id) => id?.toString())
        .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
        .slice(0, 100)
    : [];
  const instantSet = new Set(instantIds);
  if (instantIds.length > 0) {
    emitReadReceipt(ioInstance, sId, rId, instantIds);
  }

  try {
    // Fast single-update path when marking specific live message IDs
    const unreadDocs = await Message.find({
      senderId: sId,
      receiverId: rId,
      read: false,
    })
      .select("_id deliveredAt")
      .lean();

    if (!unreadDocs || unreadDocs.length === 0) {
      return instantIds.map((_id) => ({ _id }));
    }

    const ids = unreadDocs.map((m) => m._id.toString());
    const dbObjectIds = unreadDocs.map((m) => m._id);
    const missingDeliveredAtIds = unreadDocs
      .filter((m) => !m.deliveredAt)
      .map((m) => m._id);

    // Emit any additional older unread IDs that weren't already emitted in the 0ms fast path
    const extraIds = ids.filter((id) => !instantSet.has(id));
    if (extraIds.length > 0) {
      emitReadReceipt(ioInstance, sId, rId, extraIds);
    }

    // Persist durably without overwriting existing deliveredAt timestamps
    const ops = [
      Message.updateMany(
        { _id: { $in: dbObjectIds } },
        { $set: { read: true, delivered: true } }
      ),
    ];
    if (missingDeliveredAtIds.length > 0) {
      ops.push(
        Message.updateMany(
          { _id: { $in: missingDeliveredAtIds }, deliveredAt: null },
          { $set: { deliveredAt: now } }
        )
      );
    }

    await Promise.all(ops);
    return unreadDocs.map((m) => ({ _id: m._id.toString() }));
  } catch (err) {
    console.warn("Mark-read sync failed:", err?.message || err);
    return instantIds.map((_id) => ({ _id }));
  }
}
