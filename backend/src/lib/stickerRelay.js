import cloudinary from "./cloudinary.js";
import PendingSticker from "../models/pendingSticker.model.js";
import { checkAreFriends } from "./friendshipCache.js";
import { getBlockedPeerIdsForUser, isBlockedBetween } from "./block.helper.js";

// Base64 expansion adds ~33%, so 2.6M chars covers up to ~1.9 MB binary stickers cleanly.
export const MAX_STICKER_BASE64_CHARS = 2_600_000;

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
 */
export async function acknowledgePendingSticker(messageId) {
  if (!messageId) return;
  try {
    const doc = await PendingSticker.findOneAndDelete({ messageId: messageId.toString() }).lean();
    if (doc?.cloudinaryPublicId) {
      await destroyCloudinarySticker(doc.cloudinaryPublicId);
    }
  } catch (err) {
    console.warn("Failed to acknowledge pending sticker:", err?.message || err);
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
 * Relays a sticker immediately over P2P when recipient is connected, or queues directly
 * in MongoDB PendingSticker (zero blocking Cloudinary upload!) until delivered/seen.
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

  if (await isBlockedBetween(fromId, toId)) {
    return { status: 403, ok: false, message: "This user is unavailable." };
  }

  const areFriends = await checkAreFriends(fromId, toId);
  if (!areFriends) {
    return { status: 403, ok: false, message: "You must be friends to send stickers." };
  }

  const createdIso = createdAt || new Date().toISOString();
  const cleanId = messageId.toString();
  const cleanHash = stickerHash.toString();
  const hasBase64 = typeof dataBase64 === "string" && dataBase64.length > 0;
  const expiresDate = expiresAt ? new Date(expiresAt) : null;
  const expiresIso = expiresDate ? expiresDate.toISOString() : null;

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
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
    createdAt: createdIso,
  };

  if (excludeSenderSocket) {
    excludeSenderSocket.to(fromId).emit("newSticker", wireSticker);
  } else {
    io.to(fromId).emit("newSticker", wireSticker);
  }

  if (isTargetOnline) {
    io.to(toId).emit("newSticker", wireSticker);
    return {
      status: 200,
      ok: true,
      delivered: true,
      serverQueued: false,
      offline: false,
      messageId: cleanId,
      ...(expiresIso ? { expiresAt: expiresIso } : {}),
    };
  }

  // Queue inline directly in PendingSticker (background persistence avoids Cloudinary upload & download round-trips)
  PendingSticker.updateOne(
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
        expiresAt: expiresDate,
        clientCreatedAt: createdIso,
      },
    },
    { upsert: true }
  ).catch((err) => {
    console.warn("Failed to queue offline pending sticker:", err?.message || err);
  });

  return {
    status: 200,
    ok: true,
    delivered: false,
    serverQueued: true,
    offline: true,
    messageId: cleanId,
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
    const idsWithoutCloudinary = [];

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
        ...(expIso ? { expiresAt: expIso } : {}),
        createdAt: item.clientCreatedAt || item.createdAt?.toISOString() || new Date().toISOString(),
      });

      if (!item.cloudinaryPublicId) {
        idsWithoutCloudinary.push(item._id);
      }
    }

    const toDelete = [...expiredIds, ...idsWithoutCloudinary];
    if (toDelete.length > 0) {
      await PendingSticker.deleteMany({ _id: { $in: toDelete } });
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
