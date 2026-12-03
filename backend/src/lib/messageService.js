import mongoose from "mongoose";
import Message from "../models/message.model.js";
import ConversationSetting from "../models/conversationSetting.model.js";
import { getConversationPairKey } from "../models/conversationClear.model.js";

// Track messages currently waiting on background DB insertion so instant read receipts never miss them
const pendingDocs = new Map();
const disappearDurationCache = new Map();
// Fast O(1) idempotency cache so Socket.IO + HTTP fallback retries with the same localId never create duplicates
const recentClientMessages = new Map(); // `${senderId}:${localId}` -> { wire, expiresAtMs }
const inFlightClientMessages = new Map(); // `${senderId}:${localId}` -> Promise<wire>
const IDEMPOTENCY_TTL_MS = 2 * 60 * 1000;

function makeIdempotencyKey(senderId, localId) {
  if (!senderId || !localId || typeof localId !== "string") return null;
  const clean = localId.trim();
  if (!clean) return null;
  return `${senderId.toString()}:${clean}`;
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

export function runWithMessageIdempotency(senderId, localId, producerFn) {
  const key = makeIdempotencyKey(senderId, localId);
  if (!key) {
    return producerFn().then((wire) => ({ wire, deduplicated: false }));
  }

  const existing = getRecentMessageByLocalId(senderId, localId);
  if (existing) {
    return Promise.resolve({ wire: existing, deduplicated: true });
  }

  const inFlight = inFlightClientMessages.get(key);
  if (inFlight) {
    return inFlight.then((wire) => ({ wire, deduplicated: true }));
  }

  // Opportunistic prune to keep memory bounded
  if (recentClientMessages.size > 4000) {
    const now = Date.now();
    for (const [k, v] of recentClientMessages.entries()) {
      if (v.expiresAtMs <= now) recentClientMessages.delete(k);
    }
  }

  const promise = Promise.resolve()
    .then(() => producerFn())
    .then((wire) => {
      if (wire) {
        recentClientMessages.set(key, {
          wire,
          expiresAtMs: Date.now() + IDEMPOTENCY_TTL_MS,
        });
      }
      inFlightClientMessages.delete(key);
      return wire;
    })
    .catch((err) => {
      inFlightClientMessages.delete(key);
      throw err;
    });

  inFlightClientMessages.set(key, promise);
  return promise.then((wire) => ({ wire, deduplicated: false }));
}

export function setDisappearCache(userA, userB, durationMs) {
  if (!userA || !userB) return;
  disappearDurationCache.set(getConversationPairKey(userA, userB), Number(durationMs) || 0);
}

export async function getDisappearDurationMs(userA, userB) {
  if (!userA || !userB) return 0;
  const key = getConversationPairKey(userA, userB);
  if (disappearDurationCache.has(key)) {
    return disappearDurationCache.get(key) || 0;
  }
  try {
    const doc = await ConversationSetting.findOne({ participantsKey: key })
      .select("disappearAfterMs")
      .lean();
    const val = Number(doc?.disappearAfterMs) || 0;
    disappearDurationCache.set(key, val);
    return val;
  } catch {
    return 0;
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
    ...(raw.voiceDurationMs ? { voiceDurationMs: Math.max(0, Math.round(Number(raw.voiceDurationMs) || 0)) } : {}),
  };
}

export function buildMessagePayload({
  senderId,
  receiverId,
  text,
  imageUrl,
  replyTo = null,
  delivered = false,
  expiresAt = null,
}) {
  const id = new mongoose.Types.ObjectId();
  const now = new Date();
  const isDelivered = Boolean(delivered);
  const expDate = expiresAt ? new Date(expiresAt) : null;
  const cleanReply = sanitizeReplyTo(replyTo);

  const doc = {
    _id: id,
    senderId,
    receiverId,
    ...(text !== undefined ? { text } : {}),
    ...(imageUrl !== undefined ? { image: imageUrl } : {}),
    ...(cleanReply ? { replyTo: cleanReply } : {}),
    delivered: isDelivered,
    deliveredAt: isDelivered ? now : null,
    read: false,
    expiresAt: expDate,
    createdAt: now,
    updatedAt: now,
  };

  const wire = {
    _id: id.toString(),
    senderId: senderId.toString(),
    receiverId: receiverId.toString(),
    ...(text !== undefined ? { text } : {}),
    ...(imageUrl !== undefined ? { image: imageUrl } : {}),
    ...(cleanReply ? { replyTo: cleanReply } : {}),
    delivered: isDelivered,
    ...(isDelivered ? { deliveredAt: now.toISOString() } : {}),
    read: false,
    ...(expDate ? { expiresAt: expDate.toISOString() } : {}),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  return { doc, wire };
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

export function cancelPendingMessageById(messageId) {
  if (!messageId) return null;
  const key = messageId.toString();
  const doc = pendingDocs.get(key);
  if (!doc) return null;
  doc._cancelled = true;
  pendingDocs.delete(key);
  return doc;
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
  if (!userId) return [];
  const uid = userId.toString();
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const results = [];

  for (const doc of pendingDocs.values()) {
    if (doc._cancelled) continue;
    if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= nowMs) continue;
    const sId = doc.senderId?.toString();
    const rId = doc.receiverId?.toString();
    if (sId !== uid && rId !== uid) continue;

    results.push({
      _id: doc._id.toString(),
      senderId: sId,
      receiverId: rId,
      ...(doc.text !== undefined ? { text: doc.text } : {}),
      ...(doc.image !== undefined ? { image: doc.image } : {}),
      ...(doc.replyTo?.messageId ? { replyTo: doc.replyTo } : {}),
      delivered: Boolean(doc.delivered),
      read: Boolean(doc.read),
      expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
      createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date(nowMs).toISOString(),
    });
  }

  return results;
}

export function persistMessageInBackground(doc) {
  if (doc._cancelled) return;
  const docKey = doc._id.toString();
  pendingDocs.set(docKey, doc);

  Message.create(doc)
    .then(() => {
      pendingDocs.delete(docKey);
    })
    .catch((err) => {
      console.warn("Background message persist failed, retrying:", err?.message || err);
      setTimeout(() => {
        if (doc._cancelled) {
          pendingDocs.delete(docKey);
          return;
        }
        Message.create(doc)
          .catch((retryErr) => {
            console.error("Background message persist retry failed:", retryErr?.message || retryErr);
          })
          .finally(() => {
            pendingDocs.delete(docKey);
          });
      }, 1500);
    });
}

function emitReadReceipt(ioInstance, senderId, receiverId, ids) {
  if (!ioInstance || !ids || ids.length === 0) return;
  const docs = ids.map((_id) => ({ _id }));
  ioInstance.to(senderId).emit("messageRead", {
    readerId: receiverId,
    messages: docs,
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

export async function markMessagesDelivered(receiverId, ioInstance, senderId = null) {
  if (!receiverId) return [];
  const rId = receiverId.toString();
  const sId = senderId ? senderId.toString() : null;
  const now = new Date();
  const nowIso = now.toISOString();

  for (const doc of pendingDocs.values()) {
    if (
      doc.receiverId?.toString() === rId &&
      (!sId || doc.senderId?.toString() === sId) &&
      !doc.delivered
    ) {
      doc.delivered = true;
      doc.deliveredAt = now;
    }
  }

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
  try {
    await Message.deleteMany({ expiresAt: { $ne: null, $lte: new Date() } });
  } catch {
    // Non-critical sweep
  }
}

function syncReadInBackground(senderId, receiverId, emittedSet, hasInFlight, ioInstance) {
  const now = new Date();
  const runSync = async () => {
    const dbUnread = await Message.find({
      senderId,
      receiverId,
      read: false,
    })
      .select("_id")
      .lean();

    if (dbUnread.length > 0) {
      const dbIds = dbUnread.map((m) => m._id);
      await Message.updateMany(
        { _id: { $in: dbIds } },
        { $set: { read: true, delivered: true, deliveredAt: now } }
      );

      // Notify sender for any older unread DB docs not already included in immediate emit
      const extraIds = dbUnread
        .map((m) => m._id.toString())
        .filter((id) => !emittedSet.has(id));
      if (extraIds.length > 0) {
        emitReadReceipt(ioInstance, senderId, receiverId, extraIds);
      }
    }

    if (hasInFlight) {
      setTimeout(() => {
        Message.updateMany(
          { senderId, receiverId, read: false },
          { $set: { read: true, delivered: true, deliveredAt: new Date() } }
        ).catch(() => {});
      }, 450);
    }
  };

  runSync().catch((err) => {
    console.warn("Background mark-read sync failed:", err?.message || err);
  });
}

export async function markConversationReadFast(senderId, receiverId, ioInstance, knownMessageIds = []) {
  if (!senderId || !receiverId) return [];
  const sId = senderId.toString();
  const rId = receiverId.toString();

  const immediateSet = new Set();
  if (Array.isArray(knownMessageIds)) {
    for (const rawId of knownMessageIds) {
      const idStr = rawId?.toString();
      if (idStr && !idStr.startsWith("temp_")) {
        immediateSet.add(idStr);
      }
    }
  }

  let hasInFlight = false;
  for (const doc of pendingDocs.values()) {
    if (doc.senderId?.toString() === sId && doc.receiverId?.toString() === rId) {
      hasInFlight = true;
      doc.read = true;
      doc.delivered = true;
      doc.deliveredAt = doc.deliveredAt || new Date();
      immediateSet.add(doc._id.toString());
    }
  }

  // Zero-DB-wait path when client passes incoming message IDs or messages are still persisting
  if (immediateSet.size > 0) {
    const ids = Array.from(immediateSet);
    emitReadReceipt(ioInstance, sId, rId, ids);
    syncReadInBackground(sId, rId, immediateSet, hasInFlight, ioInstance);
    return ids.map((_id) => ({ _id }));
  }

  // Fallback path (e.g. HTTP PUT or initial open without cached IDs)
  const unreadDocs = await Message.find({
    senderId: sId,
    receiverId: rId,
    read: false,
  })
    .select("_id")
    .lean();

  if (!unreadDocs || unreadDocs.length === 0) {
    return [];
  }

  const ids = unreadDocs.map((m) => m._id.toString());
  emitReadReceipt(ioInstance, sId, rId, ids);

  Message.updateMany(
    { _id: { $in: unreadDocs.map((m) => m._id) } },
    { $set: { read: true, delivered: true, deliveredAt: new Date() } }
  ).catch((err) => {
    console.warn("Background mark-read update failed:", err?.message || err);
  });

  return unreadDocs;
}
