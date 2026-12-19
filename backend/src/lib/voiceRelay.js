import PendingVoice, { VOICE_CLOUD_TTL_MS } from "../models/pendingVoice.model.js";
import { checkAreFriends } from "./friendshipCache.js";
import { getBlockedPeerIdsForUser, isBlockedBetween } from "./block.helper.js";
import { sanitizeReplyTo, recordDeletedTombstone } from "./messageService.js";
import { BoundedTtlCache } from "./lruCache.js";

const MAX_VOICE_BYTES = 4 * 1024 * 1024; // ~15+ min of 32kbps AAC speech
const MAX_WAVEFORM_BARS = 64;

// Bounded L1 idempotency & fast-ACK caches
const recentVoiceIds = new BoundedTtlCache({ maxSize: 2000, ttlMs: 90_000 });
const recentlyAckedVoiceIds = new BoundedTtlCache({ maxSize: 2000, ttlMs: 15_000 });

export function extractBinaryBuffer(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  // Mongoose `.lean()` returns BSON Binary objects whose `.buffer` is a Node Buffer / Uint8Array
  if (raw._bsontype === "Binary") {
    const inner = raw.buffer;
    const length = typeof raw.position === "number" ? raw.position : inner?.byteLength || 0;
    if (Buffer.isBuffer(inner)) return inner.subarray(0, length);
    if (inner instanceof Uint8Array) {
      return Buffer.from(inner.buffer, inner.byteOffset, length);
    }
  }
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw);
  }
  return null;
}

function rememberVoiceId(messageId) {
  if (!messageId) return;
  recentVoiceIds.set(messageId.toString(), true);
}

function isRecentVoiceId(messageId) {
  if (!messageId) return false;
  return Boolean(recentVoiceIds.get(messageId.toString()));
}

function markVoiceRecentlyAcked(messageId) {
  if (!messageId) return;
  recentlyAckedVoiceIds.set(messageId.toString(), true);
}

function sanitizeWaveform(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, MAX_WAVEFORM_BARS)
    .map((v) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(100, Math.round(n)));
    });
}

function decodeBase64ToBuffer(dataBase64) {
  if (typeof dataBase64 !== "string" || !dataBase64.trim()) return null;
  const cleaned = dataBase64.includes(",") ? dataBase64.split(",").pop() : dataBase64;
  try {
    const buf = Buffer.from(cleaned, "base64");
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Deletes cloud audio payload immediately once recipient confirms local storage,
 * and notifies the sender that the voice message has been delivered.
 */
export async function acknowledgePendingVoice(messageId, receiverId, io) {
  if (!messageId) return null;
  const cleanId = messageId.toString();
  markVoiceRecentlyAcked(cleanId);
  try {
    const filter = receiverId
      ? { messageId: cleanId, to: receiverId }
      : { messageId: cleanId };
    const doc = await PendingVoice.findOneAndDelete(filter)
      .select("from to messageId")
      .lean();

    if (doc && io) {
      io.to(doc.from.toString()).emit("voiceDelivered", {
        peerId: doc.to.toString(),
        messageId: doc.messageId,
      });
    }
    return doc;
  } catch (err) {
    console.warn("Failed to acknowledge pending voice:", err?.message || err);
    return null;
  }
}

/**
 * Removes all cloud pending voice messages between two users when a conversation is cleared/deleted.
 */
export async function cleanupPendingVoicesForPair(userA, userB) {
  if (!userA || !userB) return;
  try {
    await PendingVoice.deleteMany({
      $or: [
        { from: userA, to: userB },
        { from: userB, to: userA },
      ],
    });
  } catch (err) {
    console.warn("Failed to cleanup pending voices for pair:", err?.message || err);
  }
}

/**
 * Removes cloud pending voice messages involving a user (used for Clear All / Auto-Clear on close).
 * Returns affected peer IDs.
 */
export async function cleanupPendingVoicesForUser(userId, beforeDate = null) {
  if (!userId) return [];
  const uid = userId.toString();
  try {
    const filter = {
      $or: [{ from: userId }, { to: userId }],
      ...(beforeDate ? { createdAt: { $lte: beforeDate } } : {}),
    };
    const docs = await PendingVoice.find(filter).select("from to").lean();
    if (!docs.length) return [];

    await PendingVoice.deleteMany(filter);

    const peers = new Set();
    for (const d of docs) {
      const f = d.from?.toString();
      const t = d.to?.toString();
      if (f && f !== uid) peers.add(f);
      if (t && t !== uid) peers.add(t);
    }
    return Array.from(peers);
  } catch (err) {
    console.warn("Failed to cleanup pending voices for user:", err?.message || err);
    return [];
  }
}

/**
 * Deletes a single voice message from cloud (sender-only) and broadcasts soft-delete tombstone to both peers.
 */
export async function deleteVoiceMessageEverywhere({ messageId, actorId, peerId, io }) {
  if (!messageId || !actorId) return { ok: false, status: 400 };
  const cleanId = messageId.toString();
  const actorStr = actorId.toString();
  const now = new Date();
  const deletedAtIso = now.toISOString();
  try {
    const existingPending = await PendingVoice.findOne({ messageId: cleanId })
      .select("from to")
      .lean();

    if (existingPending && existingPending.from?.toString() !== actorStr) {
      return {
        ok: false,
        status: 403,
        forbidden: true,
        message: "You can only delete your own messages",
      };
    }

    if (existingPending) {
      await PendingVoice.deleteOne({ messageId: cleanId, from: actorId });
    }

    let resolvedPeerId = peerId ? peerId.toString() : null;
    if (!resolvedPeerId && existingPending?.to) {
      resolvedPeerId = existingPending.to.toString();
    }

    if (resolvedPeerId) {
      await recordDeletedTombstone(actorStr, resolvedPeerId, cleanId, now);
    }

    if (io && resolvedPeerId) {
      io.to(resolvedPeerId).emit("voiceMessageDeleted", {
        messageId: cleanId,
        peerId: actorStr,
        deletedBy: actorStr,
        isDeleted: true,
        deletedAt: deletedAtIso,
      });
      io.to(actorStr).emit("voiceMessageDeleted", {
        messageId: cleanId,
        peerId: resolvedPeerId,
        deletedBy: actorStr,
        isDeleted: true,
        deletedAt: deletedAtIso,
      });
    }

    return { ok: true, peerId: resolvedPeerId, isDeleted: true, deletedAt: deletedAtIso };
  } catch (err) {
    console.warn("Failed to delete voice message:", err?.message || err);
    return { ok: false };
  }
}

/**
 * Purges cloud audio payloads older than 3 days (or past disappearing expiresAt).
 * For 3-day offline expirations, strips the audioBuffer immediately to free cloud storage
 * and marks status='expired' so the sender is notified to Retry if they still have the original file.
 */
export async function sweepExpiredPendingVoices(io = null, isUserOnlineFn = null) {
  const now = new Date();
  try {
    // 1. Disappearing messages whose timer expired: delete outright
    await PendingVoice.deleteMany({
      expiresAt: { $ne: null, $lte: now },
    });

    // 2. Truly offline > 3 days: strip audioBuffer from cloud and mark expired for sender retry notice
    const expiredDocs = await PendingVoice.find({
      status: "pending",
      cloudExpiresAt: { $lte: now },
    })
      .select("_id from to messageId")
      .limit(100)
      .lean();

    if (!expiredDocs.length) return;

    const onlineNotifiedIds = [];
    const offlineStubIds = [];

    for (const doc of expiredDocs) {
      const senderId = doc.from?.toString();
      const peerId = doc.to?.toString();
      const senderOnline =
        Boolean(io && senderId) &&
        (typeof isUserOnlineFn === "function" ? isUserOnlineFn(senderId) : false);

      if (senderOnline) {
        io.to(senderId).emit("voiceExpired", {
          messageId: doc.messageId,
          peerId,
          reason: "offline_3d",
        });
        onlineNotifiedIds.push(doc._id);
      } else {
        offlineStubIds.push(doc._id);
      }
    }

    // If sender was online and received the notice immediately, remove the doc completely
    if (onlineNotifiedIds.length > 0) {
      await PendingVoice.deleteMany({ _id: { $in: onlineNotifiedIds } });
    }

    // Otherwise wipe audioBuffer immediately (0 bytes audio in cloud) and leave tiny stub until sender reconnects
    if (offlineStubIds.length > 0) {
      await PendingVoice.updateMany(
        { _id: { $in: offlineStubIds } },
        {
          $set: {
            status: "expired",
            audioBuffer: null,
            sizeBytes: 0,
            expiredNotified: false,
          },
        }
      );
    }
  } catch (err) {
    console.warn("Failed to sweep expired pending voices:", err?.message || err);
  }
}

/**
 * Durable-first store-and-forward voice relay (identical trust model to text messages):
 * 1) Persists idempotently to PendingVoice BEFORE ACKing (prevents silent loss on half-open
 *    sockets or when recipient has an idle Web tab open).
 * 2) Immediately relays over Socket.IO if recipient is online; PendingVoice is deleted the
 *    millisecond recipient ACKs local storage via `voiceDelivered` (zero lingering cloud data).
 * 3) Automatically re-activates 3-day expired stubs if the sender taps Retry.
 */
export async function relayOrQueueVoice({
  senderId,
  targetId,
  messageId,
  durationMs = 0,
  waveform = [],
  mimeType = "audio/mp4",
  dataBase64,
  replyTo = null,
  createdAt,
  expiresAt = null,
  io,
  isTargetOnline,
  excludeSenderSocket = null,
}) {
  if (!senderId || !targetId || !messageId) {
    return { status: 400, ok: false, message: "Invalid voice message payload" };
  }

  const audioBuffer = decodeBase64ToBuffer(dataBase64);
  if (!audioBuffer) {
    return { status: 400, ok: false, message: "Missing voice audio data" };
  }
  if (audioBuffer.length > MAX_VOICE_BYTES) {
    return { status: 413, ok: false, message: "Voice message exceeds 4 MB limit" };
  }

  const fromId = senderId.toString();
  const toId = targetId.toString();

  const [blocked, areFriends] = await Promise.all([
    isBlockedBetween(fromId, toId),
    checkAreFriends(fromId, toId),
  ]);

  if (blocked) {
    return { status: 403, ok: false, blocked: true, message: "This user is unavailable." };
  }
  if (!areFriends) {
    return { status: 403, ok: false, message: "You must be friends to send voice messages." };
  }

  // Always use authoritative server time so skewed client clocks cannot break ordering
  const createdIso = new Date().toISOString();
  const cleanId = messageId.toString();
  const cleanWaveform = sanitizeWaveform(waveform);
  const cleanDuration = Math.max(0, Math.round(Number(durationMs) || 0));
  const cleanMime = typeof mimeType === "string" && mimeType.trim() ? mimeType.trim() : "audio/mp4";
  const cleanReplyTo = sanitizeReplyTo(replyTo);
  const expiresDate = expiresAt ? new Date(expiresAt) : null;
  const expiresIso = expiresDate ? expiresDate.toISOString() : null;
  const cloudExpiresAt = new Date(Date.now() + VOICE_CLOUD_TTL_MS);

  const wireVoice = {
    _id: cleanId,
    senderId: fromId,
    receiverId: toId,
    isVoice: true,
    voiceDurationMs: cleanDuration,
    voiceWaveform: cleanWaveform,
    mimeType: cleanMime,
    dataBase64,
    ...(cleanReplyTo ? { replyTo: cleanReplyTo } : {}),
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
    createdAt: createdIso,
  };

  // Durable-first single-RTT atomic upsert scoped by `from: fromId` so another user cannot overwrite:
  // - Brand new message -> inserts "pending" doc
  // - WS + HTTP race duplicate -> hits E11000 on unique messageId -> deduplicated=true
  // - Sender retrying their own 3-day "expired" stub -> matches status != "pending" and refreshes it
  const alreadySentRecently = isRecentVoiceId(cleanId);
  let deduplicated = false;
  try {
    await PendingVoice.findOneAndUpdate(
      { messageId: cleanId, from: fromId, status: { $ne: "pending" } },
      {
        $set: {
          to: toId,
          from: fromId,
          messageId: cleanId,
          durationMs: cleanDuration,
          waveform: cleanWaveform,
          mimeType: cleanMime,
          audioBuffer,
          sizeBytes: audioBuffer.length,
          replyTo: cleanReplyTo,
          status: "pending",
          expiredNotified: false,
          expiresAt: expiresDate,
          cloudExpiresAt,
          clientCreatedAt: createdIso,
        },
      },
      { upsert: true }
    );
  } catch (err) {
    if (err?.code === 11000) {
      deduplicated = true;
    } else {
      throw err;
    }
  }

  rememberVoiceId(cleanId);

  if (!deduplicated && !alreadySentRecently) {
    if (excludeSenderSocket) {
      excludeSenderSocket.to(fromId).emit("newVoiceMessage", wireVoice);
    } else if (io) {
      io.to(fromId).emit("newVoiceMessage", wireVoice);
    }
    if (isTargetOnline && io) {
      io.to(toId).emit("newVoiceMessage", wireVoice);
    }
  }

  // If ultra-fast recipient already ACKed `voiceDelivered`, clean up AND notify sender so ticks advance
  if (recentlyAckedVoiceIds.get(cleanId)) {
    PendingVoice.deleteOne({ messageId: cleanId, to: toId }).catch(() => {});
    if (io) {
      io.to(fromId).emit("voiceDelivered", {
        peerId: toId,
        messageId: cleanId,
      });
    }
  }

  return {
    status: 200,
    ok: true,
    // Never lie with delivered:true before recipient confirms local save via `voiceDelivered`
    delivered: false,
    serverQueued: true,
    deduplicated: deduplicated || alreadySentRecently,
    offline: !isTargetOnline,
    messageId: cleanId,
    createdAt: createdIso,
    cloudExpiresAt: cloudExpiresAt.toISOString(),
    ...(expiresIso ? { expiresAt: expiresIso } : {}),
  };
}

/**
 * On user connect / sync:
 * 1) Sweeps any expired (>3d) voices.
 * 2) Delivers pending incoming voices to the recipient (kept until recipient ACKs saving locally).
 * 3) Notifies the sender about any voices that expired after 3 days undelivered so they can retry.
 */
export async function flushPendingVoicesForUser(userId, io, _isUserOnlineFn = null) {
  if (!userId || !io) return;
  const uid = userId.toString();

  try {
    const nowMs = Date.now();
    const blockedSet = await getBlockedPeerIdsForUser(uid);

    // 1. Incoming pending voices for this recipient
    const incoming = await PendingVoice.find({ to: uid, status: "pending" })
      .sort({ createdAt: 1 })
      .limit(25)
      .lean();

    for (const item of incoming) {
      if (blockedSet.has(item.from?.toString())) continue;
      if (item.expiresAt && new Date(item.expiresAt).getTime() <= nowMs) {
        await PendingVoice.deleteOne({ _id: item._id }).catch(() => {});
        continue;
      }
      if (item.cloudExpiresAt && new Date(item.cloudExpiresAt).getTime() <= nowMs) {
        continue;
      }
      const rawBuf = extractBinaryBuffer(item.audioBuffer);
      if (!rawBuf || rawBuf.length === 0) continue;

      const expIso = item.expiresAt ? new Date(item.expiresAt).toISOString() : null;
      io.to(uid).emit("newVoiceMessage", {
        _id: item.messageId,
        senderId: item.from.toString(),
        receiverId: uid,
        isVoice: true,
        voiceDurationMs: item.durationMs || 0,
        voiceWaveform: Array.isArray(item.waveform) ? item.waveform : [],
        mimeType: item.mimeType || "audio/mp4",
        dataBase64: rawBuf.toString("base64"),
        ...(item.replyTo?.messageId ? { replyTo: item.replyTo } : {}),
        ...(expIso ? { expiresAt: expIso } : {}),
        createdAt: item.clientCreatedAt || item.createdAt?.toISOString() || new Date().toISOString(),
      });
    }

    // 2. Expired voice notices for this sender (3-day undelivered timeout)
    const expiredForSender = await PendingVoice.find({
      from: uid,
      status: "expired",
    })
      .select("_id to messageId")
      .limit(50)
      .lean();

    if (expiredForSender.length > 0) {
      const notifiedIds = [];
      for (const stub of expiredForSender) {
        io.to(uid).emit("voiceExpired", {
          messageId: stub.messageId,
          peerId: stub.to.toString(),
          reason: "offline_3d",
        });
        notifiedIds.push(stub._id);
      }
      await PendingVoice.deleteMany({ _id: { $in: notifiedIds } }).catch(() => {});
    }
  } catch (err) {
    console.warn("Failed to flush pending voices for user:", err?.message || err);
  }
}

/**
 * Latest pending voice summary per peer (no binary payload) for chat list summary sync.
 */
export async function getLatestPendingVoicesForUser(userId, now = new Date()) {
  if (!userId) return {};
  const uid = userId.toString();
  try {
    const [docs, blockedSet] = await Promise.all([
      PendingVoice.find({
        status: "pending",
        cloudExpiresAt: { $gt: now },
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
        .select("to from messageId durationMs waveform expiresAt clientCreatedAt createdAt")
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
        isVoice: true,
        voiceDurationMs: doc.durationMs || 0,
        voiceWaveform: Array.isArray(doc.waveform) ? doc.waveform : [],
        read: false,
        delivered: false,
        expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
        createdAt: createdIso,
      };
    }

    return byPeer;
  } catch (err) {
    console.warn("Failed getting latest pending voices:", err?.message || err);
    return {};
  }
}
