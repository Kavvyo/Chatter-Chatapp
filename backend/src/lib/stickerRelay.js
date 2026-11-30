import cloudinary from "./cloudinary.js";
import PendingSticker from "../models/pendingSticker.model.js";
import { checkAreFriends } from "./friendshipCache.js";

// Base64 expansion adds ~33%, so 2.6M chars covers up to ~1.9 MB binary stickers cleanly.
export const MAX_STICKER_BASE64_CHARS = 2_600_000;

function detectStickerDataUri(base64Str) {
  if (typeof base64Str !== "string" || !base64Str) return null;
  if (base64Str.startsWith("data:")) return base64Str;
  // iVBORw0KGgo = PNG magic bytes in base64; default to WebP otherwise
  const mime = base64Str.startsWith("iVBORw") ? "image/png" : "image/webp";
  return `data:${mime};base64,${base64Str}`;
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
 * Deletes one pending sticker record + its temporary Cloudinary asset once delivered or seen.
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
 * Deletes any pending stickers and Cloudinary assets for a cleared conversation.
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
 * Relays a sticker immediately over P2P when recipient is connected, or temporarily stores
 * undelivered stickers on Cloudinary (linked in PendingSticker) until delivered/seen.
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

  const areFriends = await checkAreFriends(fromId, toId);
  if (!areFriends) {
    return { status: 403, ok: false, message: "You must be friends to send stickers." };
  }

  const createdIso = createdAt || new Date().toISOString();
  const cleanId = messageId.toString();
  const cleanHash = stickerHash.toString();
  const hasBase64 = typeof dataBase64 === "string" && dataBase64.length > 0;
  const expiresIso = expiresAt ? new Date(expiresAt).toISOString() : null;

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

  // Recipient offline: upload temporarily to Cloudinary instead of bloating MongoDB
  let stickerUrl = null;
  let cloudinaryPublicId = null;
  let storedBase64 = null;

  if (hasBase64) {
    const dataUri = detectStickerDataUri(dataBase64);
    try {
      const upload = await cloudinary.uploader.upload(dataUri, {
        folder: "chatter_pending_stickers",
        resource_type: "image",
      });
      stickerUrl = upload.secure_url || null;
      cloudinaryPublicId = upload.public_id || null;
    } catch (uploadErr) {
      console.warn("Cloudinary pending sticker fallback failed, keeping inline payload:", uploadErr?.message || uploadErr);
      storedBase64 = dataBase64;
    }
  }

  await PendingSticker.updateOne(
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
        dataBase64: storedBase64,
        stickerUrl,
        cloudinaryPublicId,
        clientCreatedAt: createdIso,
      },
    },
    { upsert: true }
  );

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
 * Emits queued Cloudinary-backed stickers when recipient reconnects; asset deletion happens
 * cleanly as soon as the recipient confirms download/seen via stickerDelivered or stickerRead.
 */
export async function flushPendingStickersForUser(userId, io) {
  if (!userId || !io) return;
  const uid = userId.toString();
  try {
    const queued = await PendingSticker.find({ to: uid }).sort({ createdAt: 1 }).limit(40).lean();
    if (!queued.length) return;

    const legacyIdsWithoutCloudinary = [];
    for (const item of queued) {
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
        createdAt: item.clientCreatedAt || item.createdAt?.toISOString() || new Date().toISOString(),
      });

      if (!item.cloudinaryPublicId) {
        legacyIdsWithoutCloudinary.push(item._id);
      }
    }

    if (legacyIdsWithoutCloudinary.length > 0) {
      await PendingSticker.deleteMany({ _id: { $in: legacyIdsWithoutCloudinary } });
    }
  } catch (err) {
    console.warn("Failed to flush pending stickers for user:", err?.message || err);
  }
}
