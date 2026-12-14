import { create } from "zustand";
import toast from "react-hot-toast";
import { axiosInstanace } from "../lib/axios";
import { useAuthStore } from "./useAuthStore";
import { useStickerStore } from "./useStickerStore";
import { usePrivacyStore } from "./usePrivacyStore";
import {
  clearLocalStickerMessages,
  downloadStickerAsBase64,
  getCachedStickerUrlSync,
  getLocalStickerMessages,
  getStickerOutbox,
  markLocalStickersRead,
  pruneLocalStickerMessagesBefore,
  readStickerBase64,
  removeExpiredLocalStickerMessages,
  resolveLocalStickerUri,
  saveLocalStickerMessage,
  saveReceivedSticker,
  setStickerOutbox,
} from "../lib/stickers";

import {
  clearAllUserChatDb,
  clearCachedChatMessages,
  clearLocalVoiceMessages,
  clearPeerOutbox,
  dataUrlToBlob,
  deleteLocalVoiceMessage,
  getCachedChatMessages,
  getLocalVoiceMessages,
  getUserOutbox,
  postCrossTabEvent,
  preloadRemoteImage,
  pruneLocalVoiceMessagesBefore,
  removeOutboxItem,
  saveCachedChatMessages,
  saveLocalVoiceMessage,
  subscribeCrossTabEvents,
  upsertOutboxItem,
} from "../lib/chatDb";

const recentReadIds = new Set();
const recentDeliveredIds = new Set();
const sentStickerHashesByPeer = new Map();
const lastSyncAtByPeer = new Map();
const typingWatchdogsByPeer = new Map();
const peerSendChains = new Map();
const inFlightOutboxLocalIds = new Set();
let isFlushingOutbox = false;
let isFlushingMessageOutbox = false;
let messageRetryTimer = null;
let stickerRetryTimer = null;
let serverClockOffsetMs = 0;
let crossTabUnsub = null;

// Always include sticker bytes when <= 480k base64 chars (~350KB) so cross-device / cleared-cache
// peers never stall waiting on P2P `requestSticker` when the sender closes their browser.
const INLINE_STICKER_BASE64_LIMIT = 480_000;

function scheduleStickerOutboxRetry(delayMs, flushFn) {
  if (stickerRetryTimer) return;
  stickerRetryTimer = setTimeout(() => {
    stickerRetryTimer = null;
    flushFn().catch(() => {});
  }, delayMs);
}

/**
 * WhatsApp-style raw binary image upload: converts compressed data URL to binary Blob
 * (33% smaller wire payload, zero JSON base64 overhead) and streams straight to Cloudinary.
 * Automatically signals `{ unsupported: true }` on 404 for seamless fallback to legacy endpoint.
 */
async function uploadChatImageFast(imageInput) {
  if (!imageInput || typeof imageInput !== "string") return {};
  if (imageInput.startsWith("https://")) {
    return { imageUrl: imageInput };
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error("Offline");
  }

  const blob = dataUrlToBlob(imageInput);
  if (!blob || blob.size === 0) {
    return { unsupported: true };
  }

  const baseURL = axiosInstanace.defaults.baseURL || "/api";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(`${baseURL}/messages/upload-image`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": blob.type || "image/jpeg",
      },
      body: blob,
      signal: controller.signal,
    });

    if (res.status === 404) {
      return { unsupported: true };
    }

    const data = await res.json().catch(() => null);
    if (res.ok && data?.imageUrl) {
      return { imageUrl: String(data.imageUrl) };
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      return { hardError: data?.message || "Image could not be uploaded" };
    }
    throw new Error(data?.message || `Upload failed (${res.status})`);
  } finally {
    clearTimeout(timer);
  }
}

function rememberBoundedId(setRef, ids) {
  for (const id of ids) {
    if (id) setRef.add(id.toString());
  }
  if (setRef.size > 600) {
    const keep = Array.from(setRef).slice(-300);
    setRef.clear();
    for (const id of keep) setRef.add(id);
  }
}

function compareMessagesDeterministic(a, b) {
  const aSeq = typeof a?.seq === "number" && a.seq > 0 ? a.seq : 0;
  const bSeq = typeof b?.seq === "number" && b.seq > 0 ? b.seq : 0;
  if (aSeq > 0 && bSeq > 0 && aSeq !== bSeq) return aSeq - bSeq;
  const tA = new Date(a?.createdAt || 0).getTime() || a?.clientCreatedAt || 0;
  const tB = new Date(b?.createdAt || 0).getTime() || b?.clientCreatedAt || 0;
  if (tA !== tB) return tA - tB;
  return String(a?._id || "").localeCompare(String(b?._id || ""));
}

function markWebMessageAsDeleted(msg, deletedAtIso = null) {
  if (!msg) return msg;
  const deletedAt = deletedAtIso || msg.deletedAt || new Date().toISOString();
  return {
    _id: msg._id,
    ...(msg.localId ? { localId: msg.localId } : {}),
    ...(typeof msg.seq === "number" && msg.seq > 0 ? { seq: msg.seq } : {}),
    ...(msg.clientCreatedAt ? { clientCreatedAt: msg.clientCreatedAt } : {}),
    senderId: msg.senderId,
    receiverId: msg.receiverId,
    isDeleted: true,
    deletedAt,
    delivered: msg.delivered,
    read: msg.read,
    ...(msg.expiresAt ? { expiresAt: msg.expiresAt } : {}),
    createdAt: msg.createdAt,
    updatedAt: deletedAt,
  };
}

function mergeMessagesById(existing, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return existing || [];
  const byId = new Map();
  const localIdToId = new Map();

  for (const msg of existing || []) {
    if (!msg?._id) continue;
    byId.set(msg._id, msg);
    if (msg.localId) localIdToId.set(msg.localId, msg._id);
  }
  for (const msg of incoming) {
    if (!msg?._id) continue;
    let existingKey = byId.has(msg._id) ? msg._id : undefined;
    if (!existingKey && msg.localId && localIdToId.has(msg.localId)) {
      existingKey = localIdToId.get(msg.localId);
    }
    const prev = existingKey ? byId.get(existingKey) : undefined;
    if (existingKey && existingKey !== msg._id) {
      byId.delete(existingKey);
    }
    const merged = prev
      ? {
          ...prev,
          ...msg,
          ...(prev.localId || msg.localId ? { localId: prev.localId || msg.localId } : {}),
          ...(prev.clientCreatedAt ? { clientCreatedAt: prev.clientCreatedAt } : {}),
          read: Boolean(prev.read || msg.read),
          delivered: Boolean(prev.delivered || msg.delivered || prev.read || msg.read),
          status:
            msg.read || prev.read
              ? "read"
              : msg.delivered || prev.delivered
              ? "delivered"
              : msg._id.toString().startsWith("temp_")
              ? msg.status || prev.status
              : "sent",
        }
      : {
          ...msg,
          status: msg._id.toString().startsWith("temp_")
            ? msg.status || "queued"
            : msg.read
            ? "read"
            : msg.delivered
            ? "delivered"
            : "sent",
        };
    const normalizedMerged = merged.isDeleted
      ? markWebMessageAsDeleted(merged, msg.deletedAt || prev?.deletedAt)
      : merged;
    byId.set(normalizedMerged._id, normalizedMerged);
    if (normalizedMerged.localId) localIdToId.set(normalizedMerged.localId, normalizedMerged._id);
  }
  return Array.from(byId.values()).sort(compareMessagesDeterministic);
}

function getMaxSeqCursor(list) {
  let maxSeq = 0;
  for (const m of list || []) {
    if (m && !m._id?.toString().startsWith("temp_") && !m.localOnly && typeof m.seq === "number" && m.seq > maxSeq) {
      maxSeq = m.seq;
    }
  }
  return maxSeq;
}

function enqueuePeerSend(peerId, task) {
  const prev = peerSendChains.get(peerId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .catch(() => {});
  peerSendChains.set(peerId, next);
  next.finally(() => {
    if (peerSendChains.get(peerId) === next) {
      peerSendChains.delete(peerId);
    }
  });
  return next;
}

function scheduleMessageOutboxRetry(delayMs, flushFn) {
  if (messageRetryTimer) return;
  messageRetryTimer = setTimeout(() => {
    messageRetryTimer = null;
    flushFn().catch(() => {});
  }, delayMs);
}

function clearTypingWatchdog(peerId) {
  const existing = typingWatchdogsByPeer.get(peerId);
  if (existing) {
    clearTimeout(existing);
    typingWatchdogsByPeer.delete(peerId);
  }
}

function syncServerClock(serverNowIso) {
  if (!serverNowIso) return;
  const parsed = new Date(serverNowIso).getTime();
  if (!Number.isNaN(parsed)) {
    serverClockOffsetMs = parsed - Date.now();
  }
}

function getEffectiveNowMs() {
  return Date.now() + serverClockOffsetMs;
}

function markStickerHashKnownByPeer(peerId, stickerHash) {
  if (!peerId || !stickerHash) return;
  let setForPeer = sentStickerHashesByPeer.get(peerId);
  if (!setForPeer) {
    setForPeer = new Set();
    sentStickerHashesByPeer.set(peerId, setForPeer);
  }
  setForPeer.add(stickerHash);
}

function emitStickerOverSocket({
  peerId,
  messageId,
  stickerHash,
  isAnimated,
  createdAt,
  dataBase64,
  replyTo,
}) {
  const socket = useAuthStore.getState().socket;
  if (!socket?.connected) {
    return Promise.resolve({ ok: false, delivered: false, serverQueued: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, delivered: false, serverQueued: false });
      }
    }, 4500);

    socket.emit(
      "sendSticker",
      {
        to: peerId,
        messageId,
        stickerHash,
        isAnimated: Boolean(isAnimated),
        createdAt,
        ...(dataBase64 ? { dataBase64 } : {}),
        ...(replyTo?.messageId ? { replyTo } : {}),
      },
      (ack) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ack?.ok === false) {
          resolve({ ok: false, delivered: false, serverQueued: false, error: ack.message });
        } else {
          resolve({
            ok: true,
            delivered: Boolean(ack?.delivered),
            serverQueued: Boolean(ack?.serverQueued),
            ...(ack?.expiresAt ? { expiresAt: ack.expiresAt } : {}),
          });
        }
      }
    );
  });
}

async function dispatchStickerReliable(params) {
  const sockRes = await emitStickerOverSocket(params);
  if (sockRes.error || sockRes.delivered || sockRes.serverQueued) {
    return sockRes;
  }

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { ok: false, delivered: false, serverQueued: false };
  }

  try {
    const httpRes = await axiosInstanace.post(
      `/messages/sticker/${params.peerId}`,
      {
        messageId: params.messageId,
        stickerHash: params.stickerHash,
        isAnimated: Boolean(params.isAnimated),
        width: 512,
        height: 512,
        ...(params.dataBase64 ? { dataBase64: params.dataBase64 } : {}),
        ...(params.replyTo?.messageId ? { replyTo: params.replyTo } : {}),
        createdAt: params.createdAt,
      },
      { timeout: 15000 }
    );
    return {
      ok: Boolean(httpRes.data?.ok),
      delivered: Boolean(httpRes.data?.delivered),
      serverQueued: Boolean(httpRes.data?.serverQueued),
      ...(httpRes.data?.expiresAt ? { expiresAt: httpRes.data.expiresAt } : {}),
      error: httpRes.data?.ok === false ? httpRes.data?.message : undefined,
    };
  } catch (err) {
    const status = err?.response?.status;
    if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return {
        ok: false,
        delivered: false,
        serverQueued: false,
        error: err?.response?.data?.message || "Sticker could not be sent",
      };
    }
    return { ok: false, delivered: false, serverQueued: false };
  }
}

async function queueStickerOutboxItem(myId, item) {
  if (!myId) return;
  const list = await getStickerOutbox(myId);
  const next = list.filter((x) => x.messageId !== item.messageId);
  next.push(item);
  await setStickerOutbox(myId, next);
}

async function removeStickerOutboxItem(myId, messageId) {
  if (!myId || !messageId) return;
  const list = await getStickerOutbox(myId);
  const next = list.filter((x) => x.messageId !== messageId);
  if (next.length !== list.length) {
    await setStickerOutbox(myId, next);
  }
}

export const useChatStore = create((set, get) => ({
    messages: [],
    messagesByUser: {},
    users: [],
    selectedUser: null,
    replyingToMessage: null,
    disappearAfterMsByUser: {},
    isUsersLoading: false,
    isMessagesLoading: false,
    unreadCounts: {},
    typingUsers: {},
    typingActivityByUser: {},

    setReplyingToMessage: (replyingToMessage) => set({ replyingToMessage }),


    getUsers: async () => {
        set({isUsersLoading: true});
        try {
            const res = await axiosInstanace.get('/messages/users');
            const blockedSet = new Set(useAuthStore.getState().blockedPeerIds || []);
            const verifiedUsers = res.data.filter(
                (user) => user.isVerified && !blockedSet.has(user._id?.toString())
            );
            set({ users: verifiedUsers });
            usePrivacyStore.getState().setPeerPrivacyBatch(verifiedUsers);
        } catch (error) {
            toast.error(error.response?.data?.message || "Failed to load users");
        }
        finally{
            set({isUsersLoading: false});
        }
    },

    getMessages: async (userId, { silent = false } = {}) => {
        if (!userId) return;
        const myId = useAuthStore.getState().authUser?._id;
        let cachedList = get().messagesByUser[userId] || [];

        if (cachedList.length === 0 && myId) {
            const [idbMsgs, outboxRows, localStickers, localVoices] = await Promise.all([
                getCachedChatMessages(myId, userId),
                getUserOutbox(myId),
                getLocalStickerMessages(myId, userId),
                getLocalVoiceMessages(myId, userId),
            ]);
            const peerOutboxMsgs = outboxRows
                .filter((x) => x.peerId === userId.toString())
                .map((x) => ({
                    _id: x.localId,
                    localId: x.localId,
                    senderId: myId,
                    receiverId: x.peerId,
                    text: x.text,
                    image: x.image,
                    ...(x.replyTo ? { replyTo: x.replyTo } : {}),
                    status: x.status || "queued",
                    ...(x.errorMessage ? { errorMessage: x.errorMessage } : {}),
                    read: false,
                    delivered: false,
                    expiresAt: x.expiresAt || null,
                    createdAt: x.createdAt,
                }));
            const hydrated = mergeMessagesById(
                mergeMessagesById(idbMsgs, [...localStickers, ...localVoices]),
                peerOutboxMsgs
            );
            if (hydrated.length > 0) {
                cachedList = hydrated;
                set((state) => ({
                    messagesByUser: { ...state.messagesByUser, [userId]: hydrated },
                    messages: state.selectedUser?._id === userId ? hydrated : state.messages,
                }));
            }
        }

        const hasCached = cachedList.length > 0;
        if (!hasCached && !silent) {
            set({ isMessagesLoading: true });
        }

        try {
            const maxSeq = getMaxSeqCursor(cachedList);
            const lastSyncAt = lastSyncAtByPeer.get(userId);
            const [res, localStickers, localVoices] = await Promise.all([
                axiosInstanace.get(`/messages/${userId}`, {
                    params: {
                        ...(hasCached && maxSeq > 0 ? { afterSeq: String(maxSeq) } : {}),
                        ...(hasCached && lastSyncAt ? { updatedAfter: lastSyncAt } : {}),
                        syncMeta: "1",
                    },
                }),
                myId ? getLocalStickerMessages(myId, userId) : Promise.resolve([]),
                myId ? getLocalVoiceMessages(myId, userId) : Promise.resolve([]),
            ]);

            const payload = res.data;
            const serverMsgs = Array.isArray(payload) ? payload : payload?.messages || [];
            const updatedMessages = Array.isArray(payload) ? [] : payload?.updatedMessages || [];
            const deletedIds = Array.isArray(payload) ? [] : payload?.deletedIds || [];
            const clearedAt = Array.isArray(payload) ? null : payload?.clearedAt || null;
            const serverNow = Array.isArray(payload) ? null : payload?.serverNow || null;
            syncServerClock(serverNow);
            if (serverNow) {
                lastSyncAtByPeer.set(userId, serverNow);
            }
            const disappearMs = !Array.isArray(payload) && typeof payload?.disappearAfterMs === "number"
                ? payload.disappearAfterMs
                : undefined;

            if (disappearMs !== undefined && get().disappearAfterMsByUser[userId] !== disappearMs) {
                set((state) => ({
                    disappearAfterMsByUser: {
                        ...state.disappearAfterMsByUser,
                        [userId]: disappearMs,
                    },
                }));
            }

            let validStickers = localStickers;
            let validVoices = localVoices;
            let cutoffMs = NaN;
            if (clearedAt) {
                const offsetMs = serverNow
                    ? Date.now() - new Date(serverNow).getTime()
                    : 0;
                cutoffMs = new Date(clearedAt).getTime() + offsetMs;
                if (!Number.isNaN(cutoffMs)) {
                    validStickers = localStickers.filter((s) => {
                        const t = s.clientCreatedAt || new Date(s.createdAt || 0).getTime();
                        return !Number.isNaN(t) && t > cutoffMs;
                    });
                    if (myId && validStickers.length !== localStickers.length) {
                        pruneLocalStickerMessagesBefore(myId, userId, cutoffMs);
                    }
                    validVoices = localVoices.filter((v) => {
                        const t = new Date(v.createdAt || 0).getTime();
                        return !Number.isNaN(t) && t > cutoffMs;
                    });
                    if (myId && validVoices.length !== localVoices.length) {
                        pruneLocalVoiceMessagesBefore(myId, userId, cutoffMs);
                    }
                }
            }

            const deletedSet = new Set(deletedIds.map((id) => id.toString()));
            const currentBase = get().messagesByUser[userId] || cachedList;
            let baseList = hasCached && maxSeq > 0
                ? currentBase
                : currentBase.filter((m) => m._id?.toString().startsWith("temp_") || m.localOnly);

            if (!Number.isNaN(cutoffMs)) {
                baseList = baseList.filter((m) => {
                    if (m._id?.toString().startsWith("temp_")) return true;
                    const t = m.clientCreatedAt || new Date(m.createdAt || 0).getTime();
                    return !Number.isNaN(t) && t > cutoffMs;
                });
            }
            if (deletedSet.size > 0) {
                baseList = baseList.map((m) =>
                    deletedSet.has(m._id?.toString()) && !m.isDeleted
                        ? markWebMessageAsDeleted(m)
                        : m
                );
            }

            const incomingCombined = [...serverMsgs, ...updatedMessages, ...validStickers, ...validVoices];
            const merged = mergeMessagesById(baseList, incomingCombined);
            const nowMs = getEffectiveNowMs();
            const nonExpired = merged.filter((m) => !m.expiresAt || new Date(m.expiresAt).getTime() > nowMs);

            set((state) => ({
                messagesByUser: { ...state.messagesByUser, [userId]: nonExpired },
                messages: state.selectedUser?._id === userId ? nonExpired : state.messages,
            }));

            if (myId) {
                saveCachedChatMessages(myId, userId, nonExpired);
                removeExpiredLocalStickerMessages(myId);
            }

            const unreadIncomingStickers = validStickers.filter(
                (s) => s.senderId?.toString() === userId?.toString() && !s.read
            );
            if (unreadIncomingStickers.length > 0 && myId) {
                const unreadIds = unreadIncomingStickers.map((s) => s._id);
                const socket = useAuthStore.getState().socket;
                if (socket?.connected) {
                    socket.emit("stickerRead", { to: userId, messageIds: unreadIds });
                }
                markLocalStickersRead(myId, userId, userId);
            }
        } catch (error) {
            if (error?.response?.status === 403 && error?.response?.data?.blocked) {
                useAuthStore.getState().addBlockedPeerId(userId);
                return;
            }
            if (!hasCached && !silent) {
                toast.error(error?.response?.data?.message || "Failed to load messages");
            }
        } finally {
            // Only clear loading flag if this peer is still the active selection (prevents A->B switch race)
            if (get().selectedUser?._id === userId || !get().selectedUser) {
                set({ isMessagesLoading: false });
            }
        }
    },

    sendMessage: async (messageData) => {
        const { selectedUser, disappearAfterMsByUser } = get();
        if (!selectedUser?._id) return;

        const peerId = selectedUser._id;
        const { authUser } = useAuthStore.getState();
        const myId = authUser?._id || "temp_me";
        const tempId = `temp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const nowMs = Date.now();
        const createdAtIso = new Date(getEffectiveNowMs()).toISOString();
        const disappearMs = disappearAfterMsByUser?.[peerId] || 0;
        const optimisticExpiresAt =
            disappearMs > 0 ? new Date(getEffectiveNowMs() + disappearMs).toISOString() : null;

        const optimisticMessage = {
            _id: tempId,
            localId: tempId,
            clientCreatedAt: nowMs,
            senderId: myId,
            receiverId: peerId,
            text: messageData.text,
            image: messageData.image,
            ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
            status: "sending",
            read: false,
            delivered: false,
            expiresAt: optimisticExpiresAt,
            createdAt: createdAtIso,
        };

        const outboxItem = {
            localId: tempId,
            userId: myId,
            peerId,
            ...(messageData.text ? { text: messageData.text } : {}),
            ...(messageData.image ? { image: messageData.image } : {}),
            ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
            createdAt: createdAtIso,
            expiresAt: optimisticExpiresAt,
            status: "queued",
            attempts: 0,
        };

        // 0ms optimistic render
        set((state) => {
            const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
            const nextList = [...cur, optimisticMessage];
            return {
                messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
                messages: state.selectedUser?._id === peerId ? nextList : state.messages,
            };
        });

        // Persist to IndexedDB outbox concurrently (chatDb serializes upsert -> remove)
        // so WebSocket transmit / binary upload fires at 0ms without waiting on IndexedDB commit!
        if (myId !== "temp_me") {
            upsertOutboxItem(outboxItem).catch(() => {});
        }

        // Parallel raw-binary image upload OUTSIDE serial text FIFO queue so quick text messages
        // sent right after picking a photo NEVER wait behind the photo upload!
        let preUploadedImageUrl = null;
        let useLegacyImageSend = false;

        if (messageData.image) {
            try {
                const upRes = await uploadChatImageFast(messageData.image);
                if (upRes.hardError) {
                    if (myId !== "temp_me") {
                        await upsertOutboxItem({
                            ...outboxItem,
                            status: "failed",
                            errorMessage: upRes.hardError,
                            attempts: 1,
                        });
                    }
                    set((state) => {
                        const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
                        const patched = cur.map((m) =>
                            m._id === tempId || m.localId === tempId
                                ? { ...m, status: "failed", errorMessage: upRes.hardError }
                                : m
                        );
                        return {
                            messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                            messages: state.selectedUser?._id === peerId ? patched : state.messages,
                        };
                    });
                    toast.error(upRes.hardError);
                    return;
                }
                if (upRes.imageUrl) {
                    preUploadedImageUrl = upRes.imageUrl;
                    outboxItem.uploadedImageUrl = upRes.imageUrl;
                    if (myId !== "temp_me") {
                        upsertOutboxItem({ ...outboxItem }).catch(() => {});
                    }
                } else if (upRes.unsupported) {
                    useLegacyImageSend = true;
                }
            } catch {
                if (myId !== "temp_me") {
                    await upsertOutboxItem({
                        ...outboxItem,
                        status: "queued",
                        attempts: 1,
                    });
                }
                set((state) => {
                    const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
                    const patched = cur.map((m) =>
                        m._id === tempId || m.localId === tempId ? { ...m, status: "queued" } : m
                    );
                    return {
                        messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                        messages: state.selectedUser?._id === peerId ? patched : state.messages,
                    };
                });
                scheduleMessageOutboxRetry(2500, () => get().flushPendingMessages());
                return;
            }
        }

        // Per-chat serial FIFO send queue so rapid messages NEVER invert order
        await enqueuePeerSend(peerId, async () => {
            if (inFlightOutboxLocalIds.has(tempId)) return;
            inFlightOutboxLocalIds.add(tempId);

            try {
                const curList = get().messagesByUser[peerId] || [];
                if (!curList.some((m) => m._id === tempId || m.localId === tempId)) {
                    await removeOutboxItem(tempId);
                    return;
                }

                const { socket } = useAuthStore.getState();
                let confirmed = null;
                let hardRejected = null;

                // Instant offline short-circuit: don't stall 8s on an HTTP request when browser is offline
                if (typeof navigator !== "undefined" && navigator.onLine === false && !socket?.connected) {
                    throw new Error("Offline");
                }

                // Fast WebSocket commit works for BOTH text AND pre-uploaded images!
                if (!useLegacyImageSend && (messageData.text || preUploadedImageUrl) && socket?.connected) {
                    const sockRes = await new Promise((resolve) => {
                        let settled = false;
                        const timer = setTimeout(() => {
                            if (!settled) {
                                settled = true;
                                resolve({ message: null });
                            }
                        }, 3500);

                        socket.emit(
                            "sendMessage",
                            {
                                to: peerId,
                                ...(messageData.text ? { text: messageData.text } : {}),
                                ...(preUploadedImageUrl ? { imageUrl: preUploadedImageUrl } : {}),
                                localId: tempId,
                                ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
                            },
                            (ack) => {
                                if (settled) return;
                                settled = true;
                                clearTimeout(timer);
                                if (ack?.ok && ack.message && typeof ack.message === "object") {
                                    resolve({ message: ack.message });
                                } else if (ack?.ok === false) {
                                    resolve({
                                        message: null,
                                        blocked: Boolean(ack.blocked),
                                        rejected:
                                            typeof ack.message === "string"
                                                ? ack.message
                                                : "Failed to send message",
                                    });
                                } else {
                                    resolve({ message: null });
                                }
                            }
                        );
                    });

                    if (sockRes.blocked) {
                        useAuthStore.getState().addBlockedPeerId(peerId);
                    }
                    if (sockRes.rejected) {
                        hardRejected = sockRes.rejected;
                    }
                    confirmed = sockRes.message;
                }

                if (hardRejected) {
                    const err = new Error(hardRejected);
                    err.isHardReject = true;
                    throw err;
                }

                if (!confirmed) {
                    const res = await axiosInstanace.post(
                        `/messages/send/${peerId}`,
                        {
                            ...(messageData.text ? { text: messageData.text } : {}),
                            ...(preUploadedImageUrl ? { imageUrl: preUploadedImageUrl } : {}),
                            ...(!preUploadedImageUrl && messageData.image ? { image: messageData.image } : {}),
                            ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
                            localId: tempId,
                        },
                        { timeout: !preUploadedImageUrl && messageData.image ? 28000 : 8000 }
                    );
                    confirmed = res.data;
                }

                const remoteImageUrl = confirmed.image;
                const keepLocalDataUrl = Boolean(remoteImageUrl && messageData.image?.startsWith("data:"));

                const isRead = Boolean(confirmed.read || recentReadIds.has(confirmed._id?.toString()));
                const isDelivered = Boolean(
                    confirmed.delivered || isRead || recentDeliveredIds.has(confirmed._id?.toString())
                );
                const confirmedNormalized = {
                    ...confirmed,
                    ...(keepLocalDataUrl ? { image: messageData.image } : {}),
                    localId: tempId,
                    read: isRead,
                    delivered: isDelivered,
                    status: isRead ? "read" : isDelivered ? "delivered" : "sent",
                    errorMessage: undefined,
                };

                removeOutboxItem(tempId).catch(() => {});

                set((state) => {
                    const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
                    const merged = mergeMessagesById(cur, [confirmedNormalized]);
                    if (myId !== "temp_me") {
                        const cacheSafe = keepLocalDataUrl
                            ? merged.map((m) =>
                                  m._id === confirmedNormalized._id ? { ...m, image: remoteImageUrl } : m
                              )
                            : merged;
                        saveCachedChatMessages(myId, peerId, cacheSafe);
                    }
                    return {
                        messagesByUser: { ...state.messagesByUser, [peerId]: merged },
                        messages: state.selectedUser?._id === peerId ? merged : state.messages,
                    };
                });

                // Preload remote Cloudinary URL in background AFTER instant tick confirmation (0ms tick, 0 flicker!)
                if (keepLocalDataUrl && remoteImageUrl) {
                    const confirmedId = confirmed._id;
                    preloadRemoteImage(remoteImageUrl, 2500)
                        .catch(() => {})
                        .finally(() => {
                            set((state) => {
                                const cur = state.messagesByUser[peerId];
                                if (!cur) return state;
                                const swapped = cur.map((m) =>
                                    m._id === confirmedId ? { ...m, image: remoteImageUrl } : m
                                );
                                return {
                                    messagesByUser: { ...state.messagesByUser, [peerId]: swapped },
                                    messages: state.selectedUser?._id === peerId ? swapped : state.messages,
                                };
                            });
                        });
                }

                postCrossTabEvent("messageConfirmed", {
                    peerId,
                    message: keepLocalDataUrl ? { ...confirmedNormalized, image: remoteImageUrl } : confirmedNormalized,
                });
            } catch (error) {
                const httpStatus = error?.response?.status;
                if (httpStatus === 403 && error?.response?.data?.blocked) {
                    useAuthStore.getState().addBlockedPeerId(peerId);
                }
                const isHardFailure =
                    Boolean(error?.isHardReject) ||
                    (typeof httpStatus === "number" &&
                        httpStatus >= 400 &&
                        httpStatus < 500 &&
                        httpStatus !== 408 &&
                        httpStatus !== 429);
                const errMsg =
                    error?.response?.data?.message || error?.message || "Failed to send message";
                const nextStatus = isHardFailure ? "failed" : "queued";

                // NEVER delete the user's message! Keep it in IndexedDB outbox as queued (auto-retry) or failed (tap to retry).
                if (myId !== "temp_me") {
                    await upsertOutboxItem({
                        ...outboxItem,
                        status: nextStatus,
                        errorMessage: isHardFailure ? errMsg : undefined,
                        attempts: 1,
                    });
                }

                set((state) => {
                    const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
                    const patched = cur.map((m) =>
                        m._id === tempId || m.localId === tempId
                            ? { ...m, status: nextStatus, errorMessage: isHardFailure ? errMsg : undefined }
                            : m
                    );
                    return {
                        messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                        messages: state.selectedUser?._id === peerId ? patched : state.messages,
                    };
                });

                if (isHardFailure) {
                    toast.error(errMsg);
                } else {
                    scheduleMessageOutboxRetry(2500, () => get().flushPendingMessages());
                }
            } finally {
                inFlightOutboxLocalIds.delete(tempId);
            }
        });
    },

    retryMessage: async (localIdOrId, peerId) => {
        const myId = useAuthStore.getState().authUser?._id;
        if (!myId || !localIdOrId || !peerId) return;

        const outbox = await getUserOutbox(myId);
        const existing = outbox.find((x) => x.localId === localIdOrId);
        const cur = get().messagesByUser[peerId] || get().messages;
        const msg = cur.find((m) => m._id === localIdOrId || m.localId === localIdOrId);

        const item = existing
            ? { ...existing, status: "queued", errorMessage: undefined }
            : msg
            ? {
                  localId: msg.localId || msg._id,
                  userId: myId,
                  peerId,
                  ...(msg.text ? { text: msg.text } : {}),
                  ...(msg.image ? { image: msg.image } : {}),
                  ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
                  createdAt: msg.createdAt,
                  expiresAt: msg.expiresAt || null,
                  status: "queued",
                  attempts: 0,
              }
            : null;

        if (!item) return;

        await upsertOutboxItem(item);
        set((state) => {
            const list = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
            const patched = list.map((m) =>
                m._id === item.localId || m.localId === item.localId
                    ? { ...m, status: "sending", errorMessage: undefined }
                    : m
            );
            return {
                messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                messages: state.selectedUser?._id === peerId ? patched : state.messages,
            };
        });
        await get().flushPendingMessages();
    },

    deleteLocalOrServerMessage: async (messageId, peerId) => {
        const myId = useAuthStore.getState().authUser?._id;
        if (!messageId || !peerId) return;

        const idStr = messageId.toString();
        const curList =
            get().messagesByUser[peerId] ||
            (get().selectedUser?._id === peerId ? get().messages : []);
        const target = curList.find(
            (m) => m._id?.toString() === idStr || m.localId?.toString() === idStr
        );
        if (target && myId && target.senderId?.toString() !== myId.toString()) {
            toast.error("You can only delete your own messages");
            return;
        }
        if (target?.isDeleted) return;

        const realId = target?._id?.toString() || idStr;
        const isLocalDraft = realId.startsWith("temp_");

        await removeOutboxItem(target?.localId || idStr);
        if (myId && realId.startsWith("stk_")) {
            await removeStickerOutboxItem(myId, realId);
        }
        if (realId.startsWith("voice_")) {
            await deleteLocalVoiceMessage(realId);
        }
        set((state) => {
            const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
            const nextList = isLocalDraft
                ? cur.filter((m) => m._id !== idStr && m.localId !== idStr)
                : cur.map((m) =>
                      m._id?.toString() === realId || m.localId?.toString() === idStr
                          ? markWebMessageAsDeleted(m)
                          : m
                  );
            if (myId) saveCachedChatMessages(myId, peerId, nextList);
            return {
                messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
                messages: state.selectedUser?._id === peerId ? nextList : state.messages,
            };
        });

        if (isLocalDraft) return;

        const socket = useAuthStore.getState().socket;
        if (realId.startsWith("voice_")) {
            if (socket?.connected) {
                socket.emit("deleteVoiceMessage", { messageId: realId, to: peerId });
            } else {
                axiosInstanace
                    .delete(`/messages/voice/${encodeURIComponent(realId)}`, { params: { peerId } })
                    .catch(() => {});
            }
            return;
        }

        if (socket?.connected) {
            socket.emit("deleteMessage", { messageId: realId, to: peerId });
        } else {
            axiosInstanace
                .delete(`/messages/item/${encodeURIComponent(realId)}`, { params: { peerId } })
                .catch(() => {});
        }
    },

    flushPendingMessages: async () => {
        if (isFlushingMessageOutbox) return;
        const myId = useAuthStore.getState().authUser?._id;
        if (!myId) return;

        isFlushingMessageOutbox = true;
        try {
            const outbox = await getUserOutbox(myId);
            const queuedItems = outbox.filter((x) => x.status === "queued");
            if (queuedItems.length === 0) return;

            let anyRetryableFailed = false;
            let maxAttempts = 1;

            for (const item of queuedItems) {
                if (inFlightOutboxLocalIds.has(item.localId)) continue;

                await enqueuePeerSend(item.peerId, async () => {
                    if (inFlightOutboxLocalIds.has(item.localId)) return;
                    inFlightOutboxLocalIds.add(item.localId);
                    try {
                        const { socket } = useAuthStore.getState();

                        set((state) => {
                            const list = state.messagesByUser[item.peerId] || [];
                            const patched = list.map((m) =>
                                m._id === item.localId || m.localId === item.localId
                                    ? { ...m, status: "sending", errorMessage: undefined }
                                    : m
                            );
                            return {
                                messagesByUser: { ...state.messagesByUser, [item.peerId]: patched },
                                messages: state.selectedUser?._id === item.peerId ? patched : state.messages,
                            };
                        });

                        let uploadedImageUrl = item.uploadedImageUrl || null;
                        let useLegacyImage = false;
                        if (!uploadedImageUrl && item.image) {
                            const upRes = await uploadChatImageFast(item.image);
                            if (upRes.hardError) {
                                const err = new Error(upRes.hardError);
                                err.isHardReject = true;
                                throw err;
                            }
                            if (upRes.imageUrl) {
                                uploadedImageUrl = upRes.imageUrl;
                                item.uploadedImageUrl = upRes.imageUrl;
                                await upsertOutboxItem({ ...item, uploadedImageUrl: upRes.imageUrl });
                            } else if (upRes.unsupported) {
                                useLegacyImage = true;
                            }
                        }

                        let confirmed = null;
                        let hardRejected = null;

                        if (!useLegacyImage && (item.text || uploadedImageUrl) && socket?.connected) {
                            const sockRes = await new Promise((resolve) => {
                                let settled = false;
                                const timer = setTimeout(() => {
                                    if (!settled) {
                                        settled = true;
                                        resolve({ message: null });
                                    }
                                }, 4500);

                                socket.emit(
                                    "sendMessage",
                                    {
                                        to: item.peerId,
                                        ...(item.text ? { text: item.text } : {}),
                                        ...(uploadedImageUrl ? { imageUrl: uploadedImageUrl } : {}),
                                        localId: item.localId,
                                        ...(item.replyTo ? { replyTo: item.replyTo } : {}),
                                    },
                                    (ack) => {
                                        if (settled) return;
                                        settled = true;
                                        clearTimeout(timer);
                                        if (ack?.ok && ack.message && typeof ack.message === "object") {
                                            resolve({ message: ack.message });
                                        } else if (ack?.ok === false) {
                                            resolve({
                                                message: null,
                                                blocked: Boolean(ack.blocked),
                                                rejected:
                                                    typeof ack.message === "string"
                                                        ? ack.message
                                                        : "Failed to send message",
                                            });
                                        } else {
                                            resolve({ message: null });
                                        }
                                    }
                                );
                            });

                            if (sockRes.blocked) {
                                useAuthStore.getState().addBlockedPeerId(item.peerId);
                            }
                            if (sockRes.rejected) {
                                hardRejected = sockRes.rejected;
                            }
                            confirmed = sockRes.message;
                        }

                        if (hardRejected) {
                            const err = new Error(hardRejected);
                            err.isHardReject = true;
                            throw err;
                        }

                        if (!confirmed) {
                            const res = await axiosInstanace.post(
                                `/messages/send/${item.peerId}`,
                                {
                                    ...(item.text ? { text: item.text } : {}),
                                    ...(uploadedImageUrl ? { imageUrl: uploadedImageUrl } : {}),
                                    ...(!uploadedImageUrl && item.image ? { image: item.image } : {}),
                                    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
                                    localId: item.localId,
                                },
                                { timeout: !uploadedImageUrl && item.image ? 28000 : 12000 }
                            );
                            confirmed = res.data;
                        }

                        if (confirmed.image && item.image?.startsWith("data:")) {
                            await preloadRemoteImage(confirmed.image, 1800);
                        }

                        const isRead = Boolean(confirmed.read || recentReadIds.has(confirmed._id?.toString()));
                        const isDelivered = Boolean(
                            confirmed.delivered || isRead || recentDeliveredIds.has(confirmed._id?.toString())
                        );
                        const confirmedNormalized = {
                            ...confirmed,
                            localId: item.localId,
                            read: isRead,
                            delivered: isDelivered,
                            status: isRead ? "read" : isDelivered ? "delivered" : "sent",
                            errorMessage: undefined,
                        };

                        await removeOutboxItem(item.localId);

                        set((state) => {
                            const list = state.messagesByUser[item.peerId] || [];
                            const merged = mergeMessagesById(list, [confirmedNormalized]);
                            saveCachedChatMessages(myId, item.peerId, merged);
                            return {
                                messagesByUser: { ...state.messagesByUser, [item.peerId]: merged },
                                messages: state.selectedUser?._id === item.peerId ? merged : state.messages,
                            };
                        });

                        postCrossTabEvent("messageConfirmed", { peerId: item.peerId, message: confirmedNormalized });
                    } catch (error) {
                        const httpStatus = error?.response?.status;
                        if (httpStatus === 403 && error?.response?.data?.blocked) {
                            useAuthStore.getState().addBlockedPeerId(item.peerId);
                        }
                        const isHardFailure =
                            Boolean(error?.isHardReject) ||
                            (typeof httpStatus === "number" &&
                                httpStatus >= 400 &&
                                httpStatus < 500 &&
                                httpStatus !== 408 &&
                                httpStatus !== 429);
                        const nextAttempts = (item.attempts || 0) + 1;
                        const errMsg =
                            error?.response?.data?.message || error?.message || "Failed to send message";
                        const nextStatus = isHardFailure ? "failed" : "queued";

                        await upsertOutboxItem({
                            ...item,
                            status: nextStatus,
                            errorMessage: isHardFailure ? errMsg : undefined,
                            attempts: nextAttempts,
                        });

                        set((state) => {
                            const list = state.messagesByUser[item.peerId] || [];
                            const patched = list.map((m) =>
                                m._id === item.localId || m.localId === item.localId
                                    ? { ...m, status: nextStatus, errorMessage: isHardFailure ? errMsg : undefined }
                                    : m
                            );
                            return {
                                messagesByUser: { ...state.messagesByUser, [item.peerId]: patched },
                                messages: state.selectedUser?._id === item.peerId ? patched : state.messages,
                            };
                        });

                        if (!isHardFailure) {
                            anyRetryableFailed = true;
                            maxAttempts = Math.max(maxAttempts, nextAttempts);
                        }
                    } finally {
                        inFlightOutboxLocalIds.delete(item.localId);
                    }
                });
            }

            if (anyRetryableFailed && maxAttempts <= 5) {
                const backoffMs = Math.min(20000, 2000 * Math.pow(2, Math.min(maxAttempts - 1, 3)));
                scheduleMessageOutboxRetry(backoffMs, () => get().flushPendingMessages());
            }
        } finally {
            isFlushingMessageOutbox = false;
        }
    },

    sendSticker: async (sticker, replyTo = null) => {
        const { selectedUser, disappearAfterMsByUser } = get();
        if (!selectedUser?._id || !sticker?.stickerHash) {
            return { success: false, message: "No recipient selected" };
        }

        const peerId = selectedUser._id;
        const { authUser } = useAuthStore.getState();
        const myId = authUser?._id;
        if (!myId) return { success: false, message: "Not authenticated" };

        const now = Date.now();
        const messageId = `stk_${now}_${Math.random().toString(36).substring(2, 7)}`;
        const createdAt = new Date(getEffectiveNowMs()).toISOString();
        const activeDisappearMs = disappearAfterMsByUser?.[peerId] || 0;
        const optimisticExpiresAt =
            activeDisappearMs > 0 ? new Date(getEffectiveNowMs() + activeDisappearMs).toISOString() : null;
        const localUri = sticker.uri || getCachedStickerUrlSync(sticker.stickerHash) || null;

        const patchPeerSticker = (targetPeerId, targetId, patch) => {
            set((state) => {
                const cur =
                    state.messagesByUser[targetPeerId] ||
                    (state.selectedUser?._id === targetPeerId ? state.messages : []);
                const patched = cur.map((m) => (m._id === targetId ? { ...m, ...patch } : m));
                return {
                    messagesByUser: { ...state.messagesByUser, [targetPeerId]: patched },
                    messages: state.selectedUser?._id === targetPeerId ? patched : state.messages,
                };
            });
        };

        const localStickerMsg = {
            _id: messageId,
            localId: messageId,
            clientCreatedAt: now,
            senderId: myId,
            receiverId: peerId,
            isSticker: true,
            stickerHash: sticker.stickerHash,
            stickerUri: localUri,
            isAnimated: Boolean(sticker.isAnimated),
            ...(replyTo?.messageId ? { replyTo } : {}),
            stickerStatus: "uploading",
            localOnly: true,
            read: false,
            delivered: false,
            ...(optimisticExpiresAt ? { expiresAt: optimisticExpiresAt } : {}),
            createdAt,
        };

        const outboxItem = {
            messageId,
            peerId,
            stickerHash: sticker.stickerHash,
            isAnimated: Boolean(sticker.isAnimated),
            ...(replyTo?.messageId ? { replyTo } : {}),
            createdAt,
            status: "queued",
            attempts: 0,
        };

        // 0ms optimistic render in BOTH messagesByUser[peerId] and messages
        set((state) => {
            const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
            const nextList = [...cur, localStickerMsg];
            return {
                messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
                messages: state.selectedUser?._id === peerId ? nextList : state.messages,
            };
        });

        // Persist sticker & outbox concurrently BEFORE dispatch so tab close never drops it
        queueStickerOutboxItem(myId, outboxItem).catch(() => {});
        saveLocalStickerMessage(myId, peerId, {
            ...localStickerMsg,
            stickerStatus: "queued",
        });
        useStickerStore.getState().recordRecentSticker(sticker).catch(() => {});

        let outcome = { success: true };

        await enqueuePeerSend(peerId, async () => {
            const peerAlreadyHasHash = sentStickerHashesByPeer.get(peerId)?.has(sticker.stickerHash);
            const rawBase64 = await readStickerBase64(sticker.stickerHash);
            const dataBase64 =
                rawBase64 && (!peerAlreadyHasHash || rawBase64.length <= INLINE_STICKER_BASE64_LIMIT)
                    ? rawBase64
                    : null;

            if (!peerAlreadyHasHash && !dataBase64) {
                await removeStickerOutboxItem(myId, messageId);
                patchPeerSticker(peerId, messageId, {
                    stickerStatus: "failed",
                    errorMessage: "Sticker file missing from local browser storage",
                });
                outcome = { success: false, message: "Sticker file missing from local browser storage" };
                return;
            }

            const result = await dispatchStickerReliable({
                peerId,
                messageId,
                stickerHash: sticker.stickerHash,
                isAnimated: sticker.isAnimated,
                createdAt,
                dataBase64,
                replyTo,
            });

            if (result.error) {
                await queueStickerOutboxItem(myId, {
                    ...outboxItem,
                    status: "failed",
                    errorMessage: result.error,
                    attempts: 1,
                });
                patchPeerSticker(peerId, messageId, {
                    stickerStatus: "failed",
                    errorMessage: result.error,
                });
                toast.error(result.error);
                outcome = { success: false, message: result.error };
                return;
            }

            if (result.delivered || result.serverQueued) {
                await removeStickerOutboxItem(myId, messageId);
                if (result.delivered) {
                    markStickerHashKnownByPeer(peerId, sticker.stickerHash);
                }
                const resolvedExpiresAt = result.expiresAt || optimisticExpiresAt;
                saveLocalStickerMessage(myId, peerId, {
                    ...localStickerMsg,
                    ...(resolvedExpiresAt ? { expiresAt: resolvedExpiresAt } : {}),
                    delivered: Boolean(result.delivered),
                    stickerStatus: "sent",
                });
                patchPeerSticker(peerId, messageId, {
                    stickerStatus: "sent",
                    ...(result.delivered ? { delivered: true } : {}),
                    errorMessage: undefined,
                    ...(resolvedExpiresAt ? { expiresAt: resolvedExpiresAt } : {}),
                });
                outcome = { success: true };
                return;
            }

            await queueStickerOutboxItem(myId, {
                ...outboxItem,
                status: "queued",
                attempts: 1,
            });
            patchPeerSticker(peerId, messageId, { stickerStatus: "queued" });
            scheduleStickerOutboxRetry(2500, () => get().flushStickerOutbox());
            outcome = { success: true };
        });

        return outcome;
    },

    retrySticker: async (messageId, peerId) => {
        const myId = useAuthStore.getState().authUser?._id;
        if (!myId || !messageId || !peerId) return;

        const queue = await getStickerOutbox(myId);
        const existing = queue.find((x) => x.messageId === messageId);
        const cur = get().messagesByUser[peerId] || get().messages;
        const msg = cur.find((m) => m._id === messageId);

        const item = existing
            ? { ...existing, status: "queued", errorMessage: undefined, attempts: 0 }
            : msg?.stickerHash
            ? {
                  messageId,
                  peerId,
                  stickerHash: msg.stickerHash,
                  isAnimated: Boolean(msg.isAnimated),
                  ...(msg.replyTo?.messageId ? { replyTo: msg.replyTo } : {}),
                  createdAt: msg.createdAt || new Date().toISOString(),
                  status: "queued",
                  attempts: 0,
              }
            : null;
        if (!item) return;

        await queueStickerOutboxItem(myId, item);
        set((state) => {
            const list = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
            const patched = list.map((m) =>
                m._id === messageId ? { ...m, stickerStatus: "uploading", errorMessage: undefined } : m
            );
            return {
                messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                messages: state.selectedUser?._id === peerId ? patched : state.messages,
            };
        });
        await get().flushStickerOutbox();
    },

    flushStickerOutbox: async () => {
        if (isFlushingOutbox) return;
        const { authUser } = useAuthStore.getState();
        const myId = authUser?._id;
        if (!myId) return;

        isFlushingOutbox = true;
        try {
            const queue = await getStickerOutbox(myId);
            if (!queue.length) return;

            const remaining = [];
            let anyRetryableFailed = false;
            let maxAttempts = 1;

            const patchStickerState = (peerId, messageId, patch) => {
                set((state) => {
                    const cur =
                        state.messagesByUser[peerId] ||
                        (state.selectedUser?._id === peerId ? state.messages : []);
                    const patched = cur.map((m) => (m._id === messageId ? { ...m, ...patch } : m));
                    return {
                        messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                        messages: state.selectedUser?._id === peerId ? patched : state.messages,
                    };
                });
            };

            for (const item of queue) {
                if (item.status === "failed") {
                    remaining.push(item);
                    continue;
                }

                const peerHas = sentStickerHashesByPeer.get(item.peerId)?.has(item.stickerHash);
                const rawBase64 = await readStickerBase64(item.stickerHash);
                const dataBase64 =
                    rawBase64 && (!peerHas || rawBase64.length <= INLINE_STICKER_BASE64_LIMIT)
                        ? rawBase64
                        : null;
                if (!peerHas && !dataBase64) {
                    continue; // Local file gone, drop cleanly
                }

                patchStickerState(item.peerId, item.messageId, {
                    stickerStatus: "uploading",
                    errorMessage: undefined,
                });

                const res = await dispatchStickerReliable({
                    peerId: item.peerId,
                    messageId: item.messageId,
                    stickerHash: item.stickerHash,
                    isAnimated: item.isAnimated,
                    createdAt: item.createdAt,
                    dataBase64,
                    replyTo: item.replyTo || null,
                });

                if (res.delivered || res.serverQueued) {
                    if (res.delivered) {
                        markStickerHashKnownByPeer(item.peerId, item.stickerHash);
                    }
                    patchStickerState(item.peerId, item.messageId, {
                        stickerStatus: "sent",
                        ...(res.delivered ? { delivered: true } : {}),
                        errorMessage: undefined,
                        ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
                    });
                } else if (res.error) {
                    patchStickerState(item.peerId, item.messageId, {
                        stickerStatus: "failed",
                        errorMessage: res.error,
                    });
                    remaining.push({
                        ...item,
                        status: "failed",
                        errorMessage: res.error,
                        attempts: (item.attempts || 0) + 1,
                    });
                } else {
                    const nextAttempts = (item.attempts || 0) + 1;
                    anyRetryableFailed = true;
                    maxAttempts = Math.max(maxAttempts, nextAttempts);
                    patchStickerState(item.peerId, item.messageId, { stickerStatus: "queued" });
                    remaining.push({
                        ...item,
                        status: "queued",
                        attempts: nextAttempts,
                    });
                }
            }

            await setStickerOutbox(myId, remaining);

            if (anyRetryableFailed && maxAttempts <= 5) {
                const backoffMs = Math.min(20000, 2000 * Math.pow(2, Math.min(maxAttempts - 1, 3)));
                scheduleStickerOutboxRetry(backoffMs, () => get().flushStickerOutbox());
            }
        } finally {
            isFlushingOutbox = false;
        }
    },

    subscribeToMessages: () => {
        const socket = useAuthStore.getState().socket;
        if (!socket) return;

        socket.off("newMessage");
        socket.off("messageEdited");
        socket.off("messageDeleted");
        socket.off("newSticker");
        socket.off("stickerRequested");
        socket.off("stickerDelivered");
        socket.off("newVoiceMessage");
        socket.off("voiceDelivered");
        socket.off("voiceMessageDeleted");
        socket.off("messageDelivered");
        socket.off("disappearingUpdated");
        socket.off("messageRead");
        socket.off("messageReadSelf");
        socket.off("conversationCleared");
        socket.off("allConversationsCleared");
        socket.off("typing");
        socket.off("stopTyping");

        // Cross-tab BroadcastChannel sync so multiple browser tabs stay in sync
        if (!crossTabUnsub) {
            crossTabUnsub = subscribeCrossTabEvents((type, payload) => {
                if (type === "unreadCleared" && payload?.peerId) {
                    set((state) => {
                        if (!state.unreadCounts[payload.peerId]) return state;
                        const next = { ...state.unreadCounts };
                        delete next[payload.peerId];
                        return { unreadCounts: next };
                    });
                } else if (type === "messageConfirmed" && payload?.peerId && payload?.message) {
                    set((state) => {
                        const cur = state.messagesByUser[payload.peerId] || [];
                        const merged = mergeMessagesById(cur, [payload.message]);
                        return {
                            messagesByUser: { ...state.messagesByUser, [payload.peerId]: merged },
                            messages: state.selectedUser?._id === payload.peerId ? merged : state.messages,
                        };
                    });
                }
            });
        }

        // WhatsApp-style typing / voice-recording indicator with 4.5s safety watchdog
        socket.on("typing", ({ from, activity } = {}) => {
            if (!from) return;
            const fromId = from.toString();
            const act = activity === "recording" ? "recording" : "typing";
            clearTypingWatchdog(fromId);
            const timer = setTimeout(() => {
                typingWatchdogsByPeer.delete(fromId);
                set((state) => {
                    if (!state.typingUsers[fromId] && !state.typingActivityByUser[fromId]) {
                        return state;
                    }
                    return {
                        typingUsers: { ...state.typingUsers, [fromId]: false },
                        typingActivityByUser: { ...state.typingActivityByUser, [fromId]: false },
                    };
                });
            }, 4500);
            typingWatchdogsByPeer.set(fromId, timer);

            set((state) => {
                if (state.typingUsers[fromId] === true && state.typingActivityByUser[fromId] === act) {
                    return state;
                }
                return {
                    typingUsers: { ...state.typingUsers, [fromId]: true },
                    typingActivityByUser: { ...state.typingActivityByUser, [fromId]: act },
                };
            });
        });

        socket.on("stopTyping", ({ from } = {}) => {
            if (!from) return;
            const fromId = from.toString();
            clearTypingWatchdog(fromId);
            set((state) => {
                if (!state.typingUsers[fromId] && !state.typingActivityByUser[fromId]) {
                    return state;
                }
                return {
                    typingUsers: { ...state.typingUsers, [fromId]: false },
                    typingActivityByUser: { ...state.typingActivityByUser, [fromId]: false },
                };
            });
        });

        socket.on("newMessage", (newMessage) => {
            const { authUser } = useAuthStore.getState();
            const myId = authUser?._id;
            const senderId = newMessage.senderId?.toString();
            const receiverId = newMessage.receiverId?.toString();
            const isFromMe = Boolean(myId && senderId === myId.toString());
            const peerId = isFromMe ? receiverId : senderId;
            if (!peerId) return;

            clearTypingWatchdog(peerId);

            // Explicit recipient delivery ACK -> upgrades sender 1 tick -> 2 grey ticks at 0ms
            if (!isFromMe && newMessage._id && !newMessage._id.toString().startsWith("temp_")) {
                socket.emit("ackDelivered", { to: senderId, messageIds: [newMessage._id] });
            }

            const isTabVisible =
                typeof document === "undefined" || document.visibilityState === "visible";

            let shouldMarkRead = false;
            set((state) => {
                const cur = state.messagesByUser[peerId] || (state.selectedUser?._id === peerId ? state.messages : []);
                const alreadyHad = cur.some(
                    (m) =>
                        m._id === newMessage._id ||
                        (newMessage.localId && (m.localId === newMessage.localId || m._id === newMessage.localId))
                );
                const liveMsg = {
                    ...newMessage,
                    clientCreatedAt: Date.now(),
                    status: newMessage.read ? "read" : newMessage.delivered ? "delivered" : "sent",
                };
                const merged = mergeMessagesById(cur, [liveMsg]);
                if (myId) saveCachedChatMessages(myId, peerId, merged);

                const isViewingPeer = Boolean(state.selectedUser && state.selectedUser._id.toString() === peerId);
                if (isViewingPeer && !isFromMe && !newMessage.read && isTabVisible) {
                    shouldMarkRead = true;
                }

                const nextTyping = !isFromMe && state.typingUsers[peerId]
                    ? { ...state.typingUsers, [peerId]: false }
                    : state.typingUsers;
                const nextTypingActivity = !isFromMe && state.typingActivityByUser[peerId]
                    ? { ...state.typingActivityByUser, [peerId]: false }
                    : state.typingActivityByUser;

                if (!isFromMe && !alreadyHad && !newMessage.read && (!isViewingPeer || !isTabVisible)) {
                    const currentCount = state.unreadCounts[peerId] || 0;
                    return {
                        messagesByUser: { ...state.messagesByUser, [peerId]: merged },
                        messages: isViewingPeer ? merged : state.messages,
                        unreadCounts: { ...state.unreadCounts, [peerId]: currentCount + 1 },
                        typingUsers: nextTyping,
                        typingActivityByUser: nextTypingActivity,
                    };
                }

                return {
                    messagesByUser: { ...state.messagesByUser, [peerId]: merged },
                    messages: isViewingPeer ? merged : state.messages,
                    typingUsers: nextTyping,
                    typingActivityByUser: nextTypingActivity,
                };
            });

            if (shouldMarkRead && newMessage._id) {
                get().markMessageAsRead(peerId, [newMessage._id]);
            }
        });

        // Live 1-tick -> 2-grey-tick delivery receipts (previously missing on Web!)
        socket.on("messageDelivered", ({ messageIds = [] }) => {
            const cleanIds = (Array.isArray(messageIds) ? messageIds : [])
                .map((id) => id?.toString())
                .filter(Boolean);
            if (cleanIds.length === 0) return;
            rememberBoundedId(recentDeliveredIds, cleanIds);
            const idSet = new Set(cleanIds);
            const myId = useAuthStore.getState().authUser?._id;

            set((state) => {
                let anyChanged = false;
                const nextByUser = { ...state.messagesByUser };
                for (const [pId, list] of Object.entries(state.messagesByUser)) {
                    if (!Array.isArray(list)) continue;
                    let peerChanged = false;
                    const updated = list.map((m) => {
                        if (idSet.has(m._id?.toString()) && !m.delivered) {
                            peerChanged = true;
                            return { ...m, delivered: true, status: m.read ? "read" : "delivered" };
                        }
                        return m;
                    });
                    if (peerChanged) {
                        anyChanged = true;
                        nextByUser[pId] = updated;
                        if (myId) saveCachedChatMessages(myId, pId, updated);
                    }
                }
                const selectedId = state.selectedUser?._id?.toString();
                if (!anyChanged) {
                    let openChanged = false;
                    const nextOpen = state.messages.map((m) => {
                        if (idSet.has(m._id?.toString()) && !m.delivered) {
                            openChanged = true;
                            return { ...m, delivered: true, status: m.read ? "read" : "delivered" };
                        }
                        return m;
                    });
                    return openChanged ? { messages: nextOpen } : state;
                }
                return {
                    messagesByUser: nextByUser,
                    messages: selectedId && nextByUser[selectedId] ? nextByUser[selectedId] : state.messages,
                };
            });
        });

        // Live edits from mobile / other tabs
        socket.on("messageEdited", ({ messageId, text, editedAt, peerId }) => {
            if (!messageId || typeof text !== "string") return;
            const cleanId = messageId.toString();
            const myId = useAuthStore.getState().authUser?._id;
            set((state) => {
                const pId = peerId?.toString() || state.selectedUser?._id?.toString();
                const cur = pId ? state.messagesByUser[pId] || state.messages : state.messages;
                const updated = cur.map((m) =>
                    m._id?.toString() === cleanId
                        ? { ...m, text, isEdited: true, editedAt: editedAt || new Date().toISOString() }
                        : m
                );
                if (myId && pId) saveCachedChatMessages(myId, pId, updated);
                return {
                    ...(pId ? { messagesByUser: { ...state.messagesByUser, [pId]: updated } } : {}),
                    messages:
                        !pId || state.selectedUser?._id?.toString() === pId
                            ? updated
                            : state.messages,
                };
            });
        });

        // Live single-message soft-deletes from mobile / other tabs
        socket.on("messageDeleted", ({ messageId, peerId, deletedAt }) => {
            if (!messageId) return;
            const cleanId = messageId.toString();
            const myId = useAuthStore.getState().authUser?._id;
            set((state) => {
                const pId = peerId?.toString() || state.selectedUser?._id?.toString();
                const cur = pId ? state.messagesByUser[pId] || state.messages : state.messages;
                const nextList = cur.map((m) =>
                    m._id?.toString() === cleanId || m.localId?.toString() === cleanId
                        ? markWebMessageAsDeleted(m, deletedAt)
                        : m
                );
                if (myId && pId) saveCachedChatMessages(myId, pId, nextList);
                return {
                    ...(pId ? { messagesByUser: { ...state.messagesByUser, [pId]: nextList } } : {}),
                    messages:
                        !pId || state.selectedUser?._id?.toString() === pId
                            ? nextList
                            : state.messages,
                };
            });
        });

        // Cross-device read sync (e.g. read on Mobile -> clear unread badge on Web)
        socket.on("messageReadSelf", ({ peerId }) => {
            const pId = peerId?.toString();
            if (!pId) return;
            set((state) => {
                if (!state.unreadCounts[pId]) return state;
                const next = { ...state.unreadCounts };
                delete next[pId];
                return { unreadCounts: next };
            });
        });

        socket.on("messageRead", ({ readerId, messages: readMessages = [], messageIds = [] }) => {
            const myId = useAuthStore.getState().authUser?._id;
            const rId = readerId?.toString();
            const collected = [
                ...readMessages.map((r) => (typeof r === "string" ? r : r?._id?.toString())),
                ...messageIds.map((id) => id?.toString()),
            ].filter(Boolean);

            if (collected.length === 0) return;
            rememberBoundedId(recentReadIds, collected);

            if (myId && rId) {
                markLocalStickersRead(myId, rId, myId);
            }

            if (rId) {
                const readSet = new Set(collected);
                set((state) => {
                    const baseList =
                        state.messagesByUser[rId] ||
                        (state.selectedUser?._id?.toString() === rId ? state.messages : null);
                    if (!baseList) return state;
                    const updatedMessages = baseList.map((msg) =>
                        readSet.has(msg._id?.toString())
                            ? { ...msg, read: true, delivered: true, status: "read" }
                            : msg
                    );
                    if (myId) saveCachedChatMessages(myId, rId, updatedMessages);
                    return {
                        messagesByUser: { ...state.messagesByUser, [rId]: updatedMessages },
                        messages:
                            state.selectedUser?._id?.toString() === rId
                                ? updatedMessages
                                : state.messages,
                    };
                });
            }
        });

        socket.on("disappearingUpdated", ({ peerId, userId, disappearAfterMs }) => {
            const targetPeerId = peerId || userId;
            if (!targetPeerId || typeof disappearAfterMs !== "number") return;
            set((state) => ({
                disappearAfterMsByUser: {
                    ...state.disappearAfterMsByUser,
                    [targetPeerId.toString()]: disappearAfterMs,
                },
            }));
        });

        socket.on("allConversationsCleared", async ({ peerIds = [] }) => {
            const myId = useAuthStore.getState().authUser?._id;
            if (myId && Array.isArray(peerIds)) {
                for (const pid of peerIds) {
                    await clearLocalStickerMessages(myId, pid.toString());
                }
                await setStickerOutbox(myId, []);
            }
            set({ unreadCounts: {}, messages: [] });
        });

        socket.on("conversationCleared", async ({ peerId, clearedAt }) => {
            if (!peerId) return;
            const pId = peerId.toString();
            const parsedCutoff = clearedAt ? new Date(clearedAt).getTime() : NaN;
            // Cover minor clock skew on live conversation clears so existing local stickers clear immediately
            const effectiveCutoff = Number.isNaN(parsedCutoff)
                ? Date.now()
                : Math.max(parsedCutoff, Date.now());
            const myId = useAuthStore.getState().authUser?._id;
            if (myId) {
                await clearLocalStickerMessages(myId, pId);
                await clearLocalVoiceMessages(myId, pId);
                const outbox = await getStickerOutbox(myId);
                const filteredOutbox = outbox.filter((item) => item.peerId?.toString() !== pId);
                if (filteredOutbox.length !== outbox.length) {
                    await setStickerOutbox(myId, filteredOutbox);
                }
            }

            set((state) => {
                const nextUnread = { ...state.unreadCounts };
                delete nextUnread[pId];
                const curPeerMsgs = state.messagesByUser[pId] || [];
                const remaining = curPeerMsgs.filter(
                    (m) =>
                        m._id?.toString().startsWith("temp_") &&
                        new Date(m.createdAt || 0).getTime() > effectiveCutoff
                );

                return {
                    unreadCounts: nextUnread,
                    messagesByUser: { ...state.messagesByUser, [pId]: remaining },
                    messages: state.selectedUser?._id?.toString() === pId ? remaining : state.messages,
                };
            });
        });

        socket.on("newSticker", async (incoming) => {
            const { authUser } = useAuthStore.getState();
            const myId = authUser?._id;
            const senderId = incoming.senderId?.toString();
            const receiverId = incoming.receiverId?.toString();
            const isFromMe = Boolean(myId && senderId === myId.toString());
            const peerId = isFromMe ? receiverId : senderId;
            if (!peerId || !incoming.stickerHash) return;

            const receivedAt = Date.now();
            const existingUri =
                getCachedStickerUrlSync(incoming.stickerHash) ||
                (await resolveLocalStickerUri(incoming.stickerHash));
            const alreadyOnDevice = Boolean(existingUri);
            const isRetryPayload = incoming._id?.toString().startsWith("stk_res_");
            const isViewingChat = get().selectedUser?._id?.toString() === peerId;

            const stickerMsg = {
                _id: incoming._id,
                localId: incoming._id,
                senderId: incoming.senderId,
                receiverId: incoming.receiverId,
                isSticker: true,
                stickerHash: incoming.stickerHash,
                stickerUri: existingUri || null,
                isAnimated: Boolean(incoming.isAnimated),
                ...(incoming.replyTo?.messageId ? { replyTo: incoming.replyTo } : {}),
                stickerStatus: alreadyOnDevice ? "sent" : "downloading",
                localOnly: true,
                read: Boolean(isViewingChat && !isFromMe),
                delivered: Boolean(incoming.delivered),
                expiresAt: incoming.expiresAt || null,
                createdAt: incoming.createdAt || new Date().toISOString(),
                clientCreatedAt: receivedAt,
            };

            const ackStickerReceipt = () => {
                if (isFromMe) return;
                socket.emit("stickerDelivered", {
                    to: senderId,
                    messageId: incoming._id,
                    stickerHash: incoming.stickerHash,
                });
                const isTabVisible =
                    typeof document === "undefined" || document.visibilityState === "visible";
                if (get().selectedUser?._id?.toString() === peerId && isTabVisible) {
                    socket.emit("stickerRead", { to: senderId, messageIds: [incoming._id] });
                }
            };

            if (!isFromMe) {
                clearTypingWatchdog(peerId);
            }

            set((state) => {
                const cur = state.messagesByUser[peerId] || (state.selectedUser?._id?.toString() === peerId ? state.messages : []);
                const idx = isRetryPayload
                    ? cur.findIndex((m) => m.stickerHash === incoming.stickerHash && !m.stickerUri)
                    : cur.findIndex((m) => m._id === stickerMsg._id);
                const nextMsgs =
                    idx !== -1
                        ? cur.map((m, i) =>
                              i === idx
                                  ? {
                                        ...m,
                                        ...stickerMsg,
                                        _id: m._id,
                                        stickerUri: existingUri || m.stickerUri,
                                        localId: m.localId,
                                        clientCreatedAt: m.clientCreatedAt,
                                    }
                                  : m
                          )
                        : [...cur, stickerMsg];

                const isTabVisible =
                    typeof document === "undefined" || document.visibilityState === "visible";
                const viewingNow = state.selectedUser?._id?.toString() === peerId;
                const incrementUnread = !isFromMe && idx === -1 && (!viewingNow || !isTabVisible);

                return {
                    messagesByUser: { ...state.messagesByUser, [peerId]: nextMsgs },
                    messages: viewingNow ? nextMsgs : state.messages,
                    ...(incrementUnread
                        ? {
                              unreadCounts: {
                                  ...state.unreadCounts,
                                  [peerId]: (state.unreadCounts[peerId] || 0) + 1,
                              },
                          }
                        : {}),
                    ...(!isFromMe && (state.typingUsers[peerId] || state.typingActivityByUser[peerId])
                        ? {
                              typingUsers: { ...state.typingUsers, [peerId]: false },
                              typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
                          }
                        : {}),
                };
            });

            // Atomic ACK: ONLY emit stickerDelivered after bytes exist safely on device!
            if (alreadyOnDevice) {
                if (!isFromMe) {
                    markStickerHashKnownByPeer(peerId, incoming.stickerHash);
                    ackStickerReceipt();
                }
                if (myId) saveLocalStickerMessage(myId, peerId, stickerMsg);
                return;
            }

            let resolvedBase64 = incoming.dataBase64 || null;
            if (!resolvedBase64 && incoming.stickerUrl) {
                resolvedBase64 = await downloadStickerAsBase64(incoming.stickerUrl);
            }

            if (resolvedBase64) {
                let finalUri = null;
                try {
                    const saved = await saveReceivedSticker({
                        stickerHash: incoming.stickerHash,
                        dataBase64: resolvedBase64,
                        isAnimated: incoming.isAnimated,
                    });
                    finalUri = saved?.uri || null;
                } catch {
                    finalUri = `data:image/webp;base64,${resolvedBase64}`;
                }

                if (!isFromMe) {
                    markStickerHashKnownByPeer(peerId, incoming.stickerHash);
                }

                const finalized = {
                    ...stickerMsg,
                    stickerUri: finalUri,
                    stickerStatus: "sent",
                };
                if (myId) {
                    saveLocalStickerMessage(myId, peerId, finalized);
                }

                set((state) => {
                    const cur = state.messagesByUser[peerId] || [];
                    const patched = cur.map((m) =>
                        m._id === incoming._id ||
                        (m.stickerHash === incoming.stickerHash && !m.stickerUri)
                            ? { ...m, stickerUri: finalUri, stickerStatus: "sent" }
                            : m
                    );
                    return {
                        messagesByUser: { ...state.messagesByUser, [peerId]: patched },
                        messages: state.selectedUser?._id?.toString() === peerId ? patched : state.messages,
                    };
                });

                if (!isFromMe && finalUri) {
                    ackStickerReceipt();
                }
            } else {
                if (myId) saveLocalStickerMessage(myId, peerId, stickerMsg);
                if (!isFromMe) {
                    socket.emit("requestSticker", {
                        to: senderId,
                        messageId: incoming._id,
                        stickerHash: incoming.stickerHash,
                    });
                }
            }
        });

        socket.on("stickerDelivered", ({ peerId, messageId, stickerHash }) => {
            const pId = peerId ? peerId.toString() : null;
            if (pId && stickerHash) {
                markStickerHashKnownByPeer(pId, stickerHash);
            }
            if (messageId) {
                set((state) => {
                    const nextByUser = { ...state.messagesByUser };
                    if (pId && Array.isArray(nextByUser[pId])) {
                        nextByUser[pId] = nextByUser[pId].map((m) =>
                            m._id === messageId ? { ...m, delivered: true, stickerStatus: "sent" } : m
                        );
                    }
                    return {
                        messagesByUser: nextByUser,
                        messages: state.messages.map((m) =>
                            m._id === messageId ? { ...m, delivered: true, stickerStatus: "sent" } : m
                        ),
                    };
                });
            }
        });

        // Full Web voice message support (receive, store in IndexedDB, play, & real delivery/read ACK)
        socket.on("newVoiceMessage", async (incoming) => {
            const { authUser } = useAuthStore.getState();
            const myId = authUser?._id;
            const senderId = incoming?.senderId?.toString();
            const receiverId = incoming?.receiverId?.toString() || myId?.toString();
            if (!myId || !senderId || !incoming?._id) return;

            const isFromMe = senderId === myId.toString();
            const peerId = isFromMe ? receiverId : senderId;
            if (!peerId) return;

            if (!isFromMe) {
                clearTypingWatchdog(peerId);
            }

            const voiceUri = await saveLocalVoiceMessage(myId, peerId, incoming);
            if (!voiceUri) return;

            const isTabVisible =
                typeof document === "undefined" || document.visibilityState === "visible";
            const isViewingNow = get().selectedUser?._id?.toString() === peerId;

            const voiceMsg = {
                _id: incoming._id.toString(),
                localId: incoming._id.toString(),
                senderId,
                receiverId,
                isVoice: true,
                voiceUri,
                voiceDurationMs: Math.max(0, Math.round(Number(incoming.voiceDurationMs) || 0)),
                voiceWaveform: Array.isArray(incoming.voiceWaveform) ? incoming.voiceWaveform : [],
                mimeType: incoming.mimeType || "audio/mp4",
                ...(incoming.replyTo?.messageId ? { replyTo: incoming.replyTo } : {}),
                voiceStatus: "sent",
                localOnly: true,
                read: Boolean(!isFromMe && isViewingNow && isTabVisible),
                delivered: true,
                expiresAt: incoming.expiresAt || null,
                createdAt: incoming.createdAt || new Date().toISOString(),
                clientCreatedAt: Date.now(),
            };

            set((state) => {
                const cur = state.messagesByUser[peerId] || (state.selectedUser?._id?.toString() === peerId ? state.messages : []);
                const alreadyHad = cur.some((m) => m._id === voiceMsg._id);
                const merged = mergeMessagesById(cur, [voiceMsg]);
                const viewingPeer = state.selectedUser?._id?.toString() === peerId;
                const incrementUnread = !isFromMe && !alreadyHad && (!viewingPeer || !isTabVisible);

                return {
                    messagesByUser: { ...state.messagesByUser, [peerId]: merged },
                    messages: viewingPeer ? merged : state.messages,
                    ...(incrementUnread
                        ? {
                              unreadCounts: {
                                  ...state.unreadCounts,
                                  [peerId]: (state.unreadCounts[peerId] || 0) + 1,
                              },
                          }
                        : {}),
                    ...(!isFromMe && (state.typingUsers[peerId] || state.typingActivityByUser[peerId])
                        ? {
                              typingUsers: { ...state.typingUsers, [peerId]: false },
                              typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
                          }
                        : {}),
                };
            });

            if (!isFromMe) {
                socket.emit("voiceDelivered", {
                    to: senderId,
                    messageId: incoming._id.toString(),
                });
                if (isViewingNow && isTabVisible) {
                    socket.emit("voiceRead", {
                        to: senderId,
                        messageIds: [incoming._id.toString()],
                    });
                }
            }
        });

        socket.on("voiceDelivered", ({ peerId, messageId } = {}) => {
            if (!messageId) return;
            const pId = peerId ? peerId.toString() : null;
            set((state) => {
                const nextByUser = { ...state.messagesByUser };
                if (pId && Array.isArray(nextByUser[pId])) {
                    nextByUser[pId] = nextByUser[pId].map((m) =>
                        m._id === messageId ? { ...m, delivered: true, voiceStatus: "sent" } : m
                    );
                }
                return {
                    messagesByUser: nextByUser,
                    messages: state.messages.map((m) =>
                        m._id === messageId ? { ...m, delivered: true, voiceStatus: "sent" } : m
                    ),
                };
            });
        });

        socket.on("voiceMessageDeleted", async ({ peerId, messageId, deletedAt } = {}) => {
            if (!messageId) return;
            const cleanId = messageId.toString();
            const pId = peerId ? peerId.toString() : null;
            const myId = useAuthStore.getState().authUser?._id;
            await deleteLocalVoiceMessage(cleanId);
            set((state) => {
                const nextByUser = { ...state.messagesByUser };
                if (pId && Array.isArray(nextByUser[pId])) {
                    nextByUser[pId] = nextByUser[pId].map((m) =>
                        m._id?.toString() === cleanId ? markWebMessageAsDeleted(m, deletedAt) : m
                    );
                    if (myId) saveCachedChatMessages(myId, pId, nextByUser[pId]);
                }
                return {
                    messagesByUser: nextByUser,
                    messages: state.messages.map((m) =>
                        m._id?.toString() === cleanId ? markWebMessageAsDeleted(m, deletedAt) : m
                    ),
                };
            });
        });

        socket.on("stickerRequested", async ({ from, messageId, stickerHash }) => {
            if (!from || !stickerHash) return;
            const dataBase64 = await readStickerBase64(stickerHash);
            if (!dataBase64) return;
            const targetId = from.toString();
            const res = await dispatchStickerReliable({
                peerId: targetId,
                messageId: messageId || `stk_res_${Date.now()}`,
                stickerHash,
                createdAt: new Date().toISOString(),
                dataBase64,
            });
            if (res.delivered) {
                markStickerHashKnownByPeer(targetId, stickerHash);
            }
        });

        if (socket.connected) {
            socket.emit("syncPendingStickers");
            socket.emit("syncPendingVoices");
        }

    },

    unSubscribeFromMessages: () => {
        const socket = useAuthStore.getState().socket;
        if (!socket) return;
        socket.off("newMessage");
        socket.off("messageEdited");
        socket.off("messageDeleted");
        socket.off("newSticker");
        socket.off("stickerRequested");
        socket.off("stickerDelivered");
        socket.off("newVoiceMessage");
        socket.off("voiceDelivered");
        socket.off("voiceMessageDeleted");
        socket.off("messageDelivered");
        socket.off("disappearingUpdated");
        socket.off("messageRead");
        socket.off("messageReadSelf");
        socket.off("conversationCleared");
        socket.off("allConversationsCleared");
        socket.off("typing");
        socket.off("stopTyping");
    },

    setDisappearingTimer: async (userId, durationMs) => {
        if (!userId) return;
        set((state) => ({
            disappearAfterMsByUser: {
                ...state.disappearAfterMsByUser,
                [userId]: durationMs,
            },
        }));
        try {
            await axiosInstanace.put(`/messages/disappearing/${userId}`, { durationMs });
        } catch (error) {
            toast.error(error?.response?.data?.message || "Failed to update disappearing timer");
        }
    },

    purgeExpiredLocalMessages: () => {
        const now = getEffectiveNowMs();
        set((state) => {
            const filtered = state.messages.filter(
                (m) => !m.expiresAt || new Date(m.expiresAt).getTime() > now
            );
            return filtered.length === state.messages.length ? state : { messages: filtered };
        });
        const myId = useAuthStore.getState().authUser?._id;
        if (myId) {
            removeExpiredLocalStickerMessages(myId);
        }
    },

    setSelectedUser: (selectedUser) => {
        if (selectedUser && useAuthStore.getState().blockedPeerIds?.includes(selectedUser._id?.toString())) {
            return;
        }
        const peerId = selectedUser?._id;
        const { unreadCounts, messagesByUser } = get();
        const cachedPeerMessages = peerId ? messagesByUser[peerId] || [] : [];

        if (peerId && unreadCounts[peerId]) {
            const updatedCounts = { ...unreadCounts };
            delete updatedCounts[peerId];
            set({
                selectedUser,
                messages: cachedPeerMessages,
                unreadCounts: updatedCounts,
                replyingToMessage: null,
                isMessagesLoading: false,
            });
            postCrossTabEvent("unreadCleared", { peerId });
        } else {
            set({
                selectedUser,
                messages: cachedPeerMessages,
                replyingToMessage: null,
                isMessagesLoading: false,
            });
        }

        if (peerId) get().markMessageAsRead(peerId);
    },

    hideBlockedPeers: (blockedIds) => {
        if (!Array.isArray(blockedIds) || blockedIds.length === 0) return;
        const blockedSet = new Set(blockedIds.map(String));
        set((state) => {
            const nextUsers = state.users.filter((u) => !blockedSet.has(u._id?.toString()));
            const nextUnread = { ...state.unreadCounts };
            const nextTyping = { ...state.typingUsers };
            const nextTypingActivity = { ...state.typingActivityByUser };
            for (const bid of blockedSet) {
                clearTypingWatchdog(bid);
                delete nextUnread[bid];
                delete nextTyping[bid];
                delete nextTypingActivity[bid];
            }
            const selectedBlocked = Boolean(
                state.selectedUser?._id && blockedSet.has(state.selectedUser._id.toString())
            );
            return {
                users: nextUsers,
                unreadCounts: nextUnread,
                typingUsers: nextTyping,
                typingActivityByUser: nextTypingActivity,
                ...(selectedBlocked ? { selectedUser: null, messages: [] } : {}),
            };
        });
    },
    
    deleteAllMessages: async (userId) => {
        const myId = useAuthStore.getState().authUser?._id;
        if (myId) {
            clearCachedChatMessages(myId, userId);
            clearPeerOutbox(myId, userId);
            clearLocalStickerMessages(myId, userId);
            clearLocalVoiceMessages(myId, userId);
            getStickerOutbox(myId).then((outbox) => {
                const next = outbox.filter((item) => item.peerId?.toString() !== userId?.toString());
                if (next.length !== outbox.length) {
                    setStickerOutbox(myId, next);
                }
            });
        }
        set((state) => {
            const nextUnread = { ...state.unreadCounts };
            delete nextUnread[userId];
            const nextByUser = { ...state.messagesByUser, [userId]: [] };
            return {
                unreadCounts: nextUnread,
                messagesByUser: nextByUser,
                messages: state.selectedUser?._id === userId ? [] : state.messages,
            };
        });
        try {
            await axiosInstanace.delete(`/messages/deleteAll/${userId}`);
            toast.success("Conversation deleted");
        } catch (error) {
            get().getMessages(userId);
            toast.error(error.response?.data?.message || "Faild to delete messages");
        }

    },

    fetchUnreadCounts: async ({ silent = false } = {}) => {
        try {
            const res = await axiosInstanace.get('/messages/unreadcounts', {
                params: { includeClears: '1' },
            });
            const payload = res.data;
            if (!Array.isArray(payload) && Array.isArray(payload?.blockedPeerIds)) {
                useAuthStore.getState().syncBlockedPeerIds(payload.blockedPeerIds);
            }
            const countsList = Array.isArray(payload) ? payload : payload?.counts || [];
            const disappears = Array.isArray(payload) ? {} : payload?.disappears || {};
            if (!Array.isArray(payload) && payload?.serverNow) {
                syncServerClock(payload.serverNow);
            }
            const countMap = {};
            countsList.forEach(item => {
                countMap[item._id] = item.count;
            });
            set((state) => ({
                unreadCounts: countMap,
                ...(Object.keys(disappears).length > 0
                    ? {
                          disappearAfterMsByUser: {
                              ...state.disappearAfterMsByUser,
                              ...disappears,
                          },
                      }
                    : {}),
            }));
        } catch (error) {
            if (!silent) {
                toast.error(error?.response?.data?.message || "Failed to load unread counts");
            }
        }
    },

    markMessageAsRead: async (userId, messageIds) => {
        if (!userId) return;
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        postCrossTabEvent("unreadCleared", { peerId: userId });
        const socket = useAuthStore.getState().socket;
        if (socket?.connected) {
            socket.emit("markAsRead", {
                to: userId,
                ...(Array.isArray(messageIds) && messageIds.length > 0 ? { messageIds } : {}),
            });
            return;
        }
        try {
            await axiosInstanace.put(`/messages/read/${userId}`);
        } catch (error) {
            console.error("Failed to mark messages as read", error);
        }
    },

    reset: (prevUserId) => {
        for (const t of typingWatchdogsByPeer.values()) clearTimeout(t);
        typingWatchdogsByPeer.clear();
        recentReadIds.clear();
        recentDeliveredIds.clear();
        lastSyncAtByPeer.clear();
        peerSendChains.clear();
        inFlightOutboxLocalIds.clear();
        if (messageRetryTimer) {
            clearTimeout(messageRetryTimer);
            messageRetryTimer = null;
        }
        if (stickerRetryTimer) {
            clearTimeout(stickerRetryTimer);
            stickerRetryTimer = null;
        }
        if (prevUserId) {
            clearAllUserChatDb(prevUserId).catch(() => {});
        }
        set({
            messages: [],
            messagesByUser: {},
            users: [],
            selectedUser: null,
            replyingToMessage: null,
            disappearAfterMsByUser: {},
            isUsersLoading: false,
            isMessagesLoading: false,
            unreadCounts: {},
            typingUsers: {},
            typingActivityByUser: {},
        });
    },

}));