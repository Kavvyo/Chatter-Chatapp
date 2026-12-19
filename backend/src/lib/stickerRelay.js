import cloudinary from "./cloudinary.js";
import PendingSticker from "../models/pendingSticker.model.js";
import { checkAreFriends } from "./friendshipCache.js";
import { getBlockedPeerIdsForUser, isBlockedBetween } from "./block.helper.js";
import { sanitizeReplyTo } from "./messageService.js";
import { BoundedTtlCache } from "./lruCache.js";

// Base64 expansion adds ~33%, so 2.6M chars covers up to ~1.9 MB binary stickers cleanly.
export const MAX_STICKER_BASE64_CHARS = 2_600_000;

// Bounded L1 idempotency cache for concurrent WS + HTTP sticker retries
const STICKER_IDEMPOTENCY_TTL_MS = 2 * 60 * 1000;
const recentStickerIds = new BoundedTtlCache({ maxSize: 2500, ttlMs: STICKER_IDEMPOTENCY_TTL_MS });
const recentlyAckedStickerIds = new BoundedTtlCache({ maxSize: 2500, ttlMs: 15_000 });

function markStickerRecentlyAcked(messageId) {
  if (!messageId) return;
  recentlyAckedStickerIds.set(messageId.toString(), true);
}

function rememberStickerId(messageId) {
  if (!messageId) return;
  recentStickerIds.set(messageId.toString(), true);
}

function isRecentStickerId(messageId) {
  if (!messageId) return false;
  return Boolean(recentStickerIds.get(messageId.toString()));
}

async function destroyCloudinarySticker(publicId) {
  if (!publicId) return;
  try {
    await cloudinary.uploader.destroy(publicId, {
      resource_type: "image",
      invalidate: true,
    });
  } catch (err) {
    console.warn("Failed to delete pending sticker from Cloudinary:", err?.message || err);
  }
}

/**
 * Deletes one pending sticker record + any legacy Cloudinary asset once delivered or seen.
 * Scoped to `receiverId` (`to`) when supplied so third parties cannot delete another user's pending sticker.
 */
export async function acknowledgePendingSticker(messageId, receiverId = null) {
  if (!messageId) return null;
  const cleanId = messageId.toString();
  const filter = receiverId
    ? { messageId: cleanId, to: receiverId.toString() }
    : { messageId: cleanId };
  markStickerRecentlyAcked(cleanId);
  try {
    const doc = await PendingSticker.findOneAndDelete(filter).lean();
    if (doc?.cloudinaryPublicId) {
      await destroyCloudinarySticker(doc.cloudinaryPublicId);
    }
    return doc;
  } catch (err) {
    console.warn("Failed to acknowledge pending sticker:", err?.message || err);
    return null;
  }
}

/**
 * Deletes any pending stickers and legacy Cloudinary assets for a cleared conversation.
 */
export async function cleanupPendingStickersForPair(userA, userB) {
  if (!userA || !userB) return;
  try {
    const docs = await PendingSticker.find({
      $or: [
        { from: userA, to: userB },
        { from: userB, to: userA },
      ],
    }).lean();

    if (docs.length === 0) return;
    await PendingSticker.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
    await Promise.all(
      docs
        .filter((d) => d.cloudinaryPublicId)
        .map((d) => destroyCloudinarySticker(d.cloudinaryPublicId))
    );
  } catch (err) {
    console.warn("Failed to clean conversation pending stickers:", err?.message || err);
  }
}

/**
 * Deletes all pending stickers involving a user (used for auto-clear on app close).
 */
export async function cleanupPendingStickersForUser(userId, beforeDate = null) {
  if (!userId) return [];
  const uid = userId.toString();
  try {
    const filter = {
      $or: [{ from: userId }, { to: userId }],
      ...(beforeDate ? { createdAt: { $lte: beforeDate } } : {}),
    };
    const docs = await PendingSticker.find(filter).select("_id from to cloudinaryPublicId").lean();
    if (docs.length === 0) return [];

    const peerIds = new Set();
    for (const doc of docs) {
      const f = doc.from?.toString();
      const t = doc.to?.toString();
      if (f && f !== uid) peerIds.add(f);
      if (t && t !== uid) peerIds.add(t);
    }

    await PendingSticker.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
    const withCloud = docs.filter((d) => d.cloudinaryPublicId);
    if (withCloud.length > 0) {
      await Promise.all(withCloud.map((d) => destroyCloudinarySticker(d.cloudinaryPublicId)));
    }
    return Array.from(peerIds);
  } catch (err) {
    console.warn("Failed to clean user pending stickers:", err?.message || err);
    return [];
  }
}

/**
 * Durable-first store-and-forward sticker relay (identical trust model to text messages):
 * 1) Persists idempotently to PendingSticker BEFORE ACKing (so half-open sockets or
 *    Web/Mobile handoffs NEVER silently drop a sticker).
 * 2) Immediately pushes over Socket.IO if recipient is online; PendingSticker is deleted
 *    the millisecond the recipient emits `stickerDelivered` (real double-tick ACK!).
 */
export async function relayOrQueueSticker({
  senderId,
  targetId,
  messageId,
  stickerHash,
  isAnimated = false,
  width = 512,
  height = 512,
  dataBase64,
  replyTo = null,
  createdAt,
  expiresAt = null,
  io,
  isTargetOnline,
  excludeSenderSocket = null,
}) {
  if (!senderId || !targetId || !messageId || !stickerHash) {
    return { status: 400, ok: false, message: "Invalid sticker payload" };
  }

  if (typeof dataBase64 === "string" && dataBase64.length > MAX_STICKER_BASE64_CHARS) {
    return { status: 413, ok: false, message: "Sticker exceeds 1.8 MB limit" };
  }

  const fromId = senderId.toString();
  const toId = targetId.toString();
  const cleanId = messageId.toString();
  const cleanHash = stickerHash.toString();
  const hasBase64 = typeof dataBase64 === "string" && dataBase64.length > 0;

  const [blocked, areFriends] = await Promise.all([
    isBlockedBetween(fromId, toId),
    checkAreFriends(fromId, toId),
  ]);

  if (blocked) {
    return { status: 403, ok: false, blocked: true, message: "This user is unavailable." };
  }
  if (!areFriends) {
    return { status: 403, ok: false, message: "You must be friends to send stickers." };
  }

  // Always use authoritative server time to avoid skewed client clocks breaking ordering
  const createdIso = new Date().toISOString();
  const expiresDate = expiresAt ? new Date(expiresAt) : null;
  const expiresIso = expiresDate ? expiresDate.toISOString() : null;
  const cleanReplyTo = sanitizeReplyTo(replyTo);

  const wireSticker = {
    _id: cleanId,
    senderId: fromId,
    receiverId: toId,
    isSticker: true,
    stickerHash: cleanHash,
    isAnimated: Boolean(isAnimated),
    width: width || 512,
    height: height || 512,
    ...(hasBase64 ? { dataBase64 } : {}),
    ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
    createdAt: createdIso,
  };

  // Durable-first: await MongoDB upsert BEFORE broadcasting or ACKing so stickers are never silently lost.
  const alreadySentRecently = isRecentStickerId(cleanId);
  let insertedNow = false;
  let hydratedMissingBytes = false;

  try {
    const upsertRes = await PendingSticker.updateOne(
      { messageId: cleanId },
      {
        $setOnInsert: {
          to: toId,
          from: fromId,
          messageId: cleanId,
          stickerHash: cleanHash,
          isAnimated: Boolean(isAnimated),
          width: width || 512,
          height: height || 512,
          dataBase64: hasBase64 ? dataBase64 : null,
          stickerUrl: null,
          cloudinaryPublicId: null,
          replyTo: cleanReplyTo,
          expiresAt: expiresDate,
          clientCreatedAt: createdIso,
        },
      },
      { upsert: true }
    );
    insertedNow = Boolean(upsertRes.upsertedCount > 0);
    if (!insertedNow && hasBase64) {
      const hydrateRes = await PendingSticker.updateOne(
        { messageId: cleanId, from: fromId, dataBase64: null },
        { $set: { dataBase64 } }
      );
      hydratedMissingBytes = Boolean(hydrateRes.modifiedCount > 0);
    }
  } catch (err) {
    if (err?.code !== 11000) {
      throw err;
    }
  }

  rememberStickerId(cleanId);

  const isDuplicate = !insertedNow && !hydratedMissingBytes && alreadySentRecently;
  if (!isDuplicate) {
    if (excludeSenderSocket) {
      excludeSenderSocket.to(fromId).emit("newSticker", wireSticker);
    } else if (io) {
      io.to(fromId).emit("newSticker", wireSticker);
    }
    if (isTargetOnline && io) {
      io.to(toId).emit("newSticker", wireSticker);
    }
  }

  if (recentlyAckedStickerIds.get(cleanId)) {
    PendingSticker.deleteOne({ messageId: cleanId, to: toId }).catch(() => {});
  }

  return {
    status: 200,
    ok: true,
    delivered: false,
    serverQueued: true,
    deduplicated: isDuplicate,
    offline: !isTargetOnline,
    messageId: cleanId,
    createdAt: createdIso,
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
  };
}

/**
 * Emits queued stickers directly when recipient reconnects and prunes expired items.
 */
export async function flushPendingStickersForUser(userId, io) {
  if (!userId || !io) return;
  const uid = userId.toString();
  try {
    const [queued, blockedSet] = await Promise.all([
      PendingSticker.find({ to: uid }).sort({ createdAt: 1 }).limit(40).lean(),
      getBlockedPeerIdsForUser(uid),
    ]);
    if (!queued.length) return;

    const nowMs = Date.now();
    const expiredIds = [];

    for (const item of queued) {
      if (blockedSet.has(item.from?.toString())) continue;
      if (item.expiresAt && new Date(item.expiresAt).getTime() <= nowMs) {
        expiredIds.push(item._id);
        if (item.cloudinaryPublicId) {
          destroyCloudinarySticker(item.cloudinaryPublicId);
        }
        continue;
      }

      const expIso = item.expiresAt ? new Date(item.expiresAt).toISOString() : null;
      io.to(uid).emit("newSticker", {
        _id: item.messageId,
        senderId: item.from.toString(),
        receiverId: uid,
        isSticker: true,
        stickerHash: item.stickerHash,
        isAnimated: Boolean(item.isAnimated),
        width: item.width || 512,
        height: item.height || 512,
        ...(item.stickerUrl ? { stickerUrl: item.stickerUrl } : {}),
        ...(item.dataBase64 ? { dataBase64: item.dataBase64 } : {}),
        ...(item.replyTo?.messageId ? { replyTo: item.replyTo } : {}),
        ...(expIso ? { expiresAt: expIso } : {}),
        createdAt: item.clientCreatedAt || item.createdAt?.toISOString() || new Date().toISOString(),
      });
    }

    // Only delete expired stickers on flush; delivered rows are deleted upon recipient `stickerDelivered` ACK
    if (expiredIds.length > 0) {
      await PendingSticker.deleteMany({ _id: { $in: expiredIds } });
    }
  } catch (err) {
    console.warn("Failed to flush pending stickers for user:", err?.message || err);
  }
}

/**
 * Returns the latest non-expired pending sticker summary per peer without transferring binary data.
 */
export async function getLatestPendingStickersForUser(userId, now = new Date()) {
  if (!userId) return {};
  const uid = userId.toString();
  try {
    const [docs, blockedSet] = await Promise.all([
      PendingSticker.find({
        $and: [
          { $or: [{ to: userId }, { from: userId }] },
          {
            $or: [
              { expiresAt: null },
              { expiresAt: { $exists: false } },
              { expiresAt: { $gt: now } },
            ],
          },
        ],
      })
        .select("to from messageId stickerHash isAnimated expiresAt clientCreatedAt createdAt")
        .sort({ createdAt: -1 })
        .lean(),
      getBlockedPeerIdsForUser(uid),
    ]);

    const byPeer = {};
    for (const doc of docs) {
      const fromId = doc.from?.toString();
      const toId = doc.to?.toString();
      if (!fromId || !toId) continue;
      const peerId = fromId === uid ? toId : fromId;
      if (!peerId || peerId === uid || blockedSet.has(peerId)) continue;

      const createdIso = doc.clientCreatedAt || doc.createdAt?.toISOString() || now.toISOString();
      const msgTs = new Date(createdIso).getTime() || 0;
      const prev = byPeer[peerId];
      const prevTs = prev ? new Date(prev.createdAt).getTime() || 0 : -1;
      if (msgTs < prevTs) continue;

      byPeer[peerId] = {
        _id: doc.messageId?.toString() || doc._id?.toString(),
        senderId: fromId,
        receiverId: toId,
        isSticker: true,
        stickerHash: doc.stickerHash,
        isAnimated: Boolean(doc.isAnimated),
        read: false,
        delivered: false,
        expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
        createdAt: createdIso,
      };
    }

    return byPeer;
  } catch (err) {
    console.warn("Failed getting latest pending stickers:", err?.message || err);
    return {};
  }
}
