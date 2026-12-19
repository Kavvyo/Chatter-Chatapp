import { create } from 'zustand';
import { Directory, File as ExpoFile, Paths } from 'expo-file-system';
import { axiosInstance, getCachedJwtTokenSync, getStoredAuthCookie } from '../lib/axios';
import { API_URL } from '../lib/config';
import { useAuthStore } from './useAuthStore';
import { isChatterForegroundVisible } from './usePrivacyStore';
import {
  clearAllChatDataCaches,
  getAllCachedMessagesByPeer,
  getCachedConversationPeers,
  getCachedLastMessages,
  getCachedMessages,
  getCachedUnreadCounts,
  getCachedUsers,
  getKnownStickerHashesMap,
  getPendingMessageOutbox,
  getPendingStickerOutbox,
  getPendingVoiceOutbox,
  prefetchImageUrls,
  prefetchImageUrlWithTimeout,
  removePendingMessageOutboxItem,
  removePendingOutboxItemsForPeer,
  removePendingStickerOutboxItem,
  removePendingVoiceOutboxItem,
  setCachedConversationPeers,
  setCachedLastMessages,
  setCachedMessages,
  setCachedUnreadCounts,
  setCachedUsers,
  setKnownStickerHashesMap,
  setPendingMessageOutbox,
  setPendingStickerOutbox,
  setPendingVoiceOutbox,
  upsertPendingMessageOutboxItem,
  upsertPendingStickerOutboxItem,
  upsertPendingVoiceOutboxItem,
  type PendingMessageOutboxItem,
  type PendingStickerOutboxItem,
  type PendingVoiceOutboxItem,
} from '../lib/cache';
import {
  downloadStickerAsBase64,
  readStickerBase64,
  resolveLocalStickerUri,
  saveReceivedSticker,
  type StickerItem,
} from '../lib/stickers';
import {
  clearAllLocalVoiceFiles,
  deleteLocalVoiceFile,
  hasLocalVoiceFile,
  readVoiceAsBase64,
  saveVoiceFromBase64,
} from '../lib/voiceMessages';
import {
  clearNativeChatNotifications,
  consumePendingBackgroundMessages,
  consumePendingBackgroundVoices,
  type NativeBackgroundMessagePayload,
  type NativeBackgroundVoicePayload,
} from '../lib/callPush';
import { useStickerStore } from './useStickerStore';
import { useToastStore } from './useToastStore';

export interface ReplyToSnapshot {
  messageId: string;
  senderId: string;
  senderName?: string;
  text?: string;
  hasImage?: boolean;
  isSticker?: boolean;
  isVoice?: boolean;
  voiceDurationMs?: number;
}

export type MessageDeliveryStatus =
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed';

export interface CallLogInfo {
  callType: 'voice' | 'video';
  status: 'completed' | 'missed' | 'declined' | 'no_answer' | 'busy';
  durationSec?: number;
  roomName?: string | null;
}

export interface Message {
  _id: string;
  localId?: string;
  seq?: number;
  clientCreatedAt?: number;
  senderId: string;
  receiverId: string;
  text?: string;
  image?: string;
  localImageUri?: string;
  replyTo?: ReplyToSnapshot | null;
  callLog?: CallLogInfo | null;
  status?: MessageDeliveryStatus;
  errorMessage?: string;
  isSticker?: boolean;
  stickerHash?: string;
  stickerUri?: string;
  isAnimated?: boolean;
  stickerStatus?: 'uploading' | 'queued' | 'downloading' | 'sent' | 'failed';
  isVoice?: boolean;
  voiceUri?: string;
  voiceDurationMs?: number;
  voiceWaveform?: number[];
  voiceStatus?: 'uploading' | 'queued' | 'sent' | 'expired' | 'failed';
  localOnly?: boolean;
  fromBgPush?: boolean;
  read: boolean;
  delivered?: boolean;
  isEdited?: boolean;
  editedAt?: string | null;
  isDeleted?: boolean;
  deletedAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface ChatUser {
  _id: string;
  fullName: string;
  email?: string;
  profilePic?: string;
  isVerified: boolean;
  lastSeen?: string | null;
  screenshotPrivacy?: boolean;
  hideActiveStatus?: boolean;
  hideLastSeen?: boolean;
  isPublic?: boolean;
  hideEmail?: boolean;
}

const INITIAL_PAGE_LIMIT = 50;
let serverClockOffsetMs = 0;
let unreadFetchInFlight: Promise<void> | null = null;
let lastUnreadFetchedAtMs = 0;
const getMessagesInFlightByPeer = new Map<string, Promise<void>>();
let stage1CacheInFlight: Promise<void> | null = null;
let bgMessagesHydrateInFlight: Promise<void> | null = null;
let bgVoicesHydrateInFlight: Promise<void> | null = null;
const hydratedFromDiskPeers = new Set<string>();
const ingestedBgMessageIds = new Set<string>();

function rememberIngestedBgId(id: string): boolean {
  if (!id) return false;
  if (ingestedBgMessageIds.has(id)) return false;
  ingestedBgMessageIds.add(id);
  if (ingestedBgMessageIds.size > 500) {
    const keep = Array.from(ingestedBgMessageIds).slice(-250);
    ingestedBgMessageIds.clear();
    for (const k of keep) ingestedBgMessageIds.add(k);
  }
  return true;
}

function syncServerClock(serverNowIso?: string | null) {
  if (!serverNowIso) return;
  const parsed = new Date(serverNowIso).getTime();
  if (!Number.isNaN(parsed)) {
    serverClockOffsetMs = parsed - Date.now();
  }
}

function getEffectiveNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

function toLocalCutoffIso(serverClearedAtIso?: string | null, serverNowIso?: string | null): string | null {
  if (!serverClearedAtIso) return null;
  const serverClearMs = new Date(serverClearedAtIso).getTime();
  if (Number.isNaN(serverClearMs)) return null;
  const offsetMs = serverNowIso
    ? Date.now() - new Date(serverNowIso).getTime()
    : -serverClockOffsetMs;
  return new Date(serverClearMs + (Number.isNaN(offsetMs) ? 0 : offsetMs)).toISOString();
}

function filterExpiredMessages<T extends { expiresAt?: string | null }>(list: T[]): T[] {
  if (!Array.isArray(list) || list.length === 0) return list;
  const now = getEffectiveNowMs();
  return list.filter((m) => !m.expiresAt || new Date(m.expiresAt).getTime() > now);
}

function getLatestValidMessage(list?: Message[] | null): Message | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const valid = filterExpiredMessages(list);
  return valid.length > 0 ? valid[valid.length - 1] : null;
}

function getMessageTimeMs(msg?: { createdAt?: string; clientCreatedAt?: number } | null): number {
  if (!msg) return 0;
  const isoTs = msg.createdAt ? new Date(msg.createdAt).getTime() : NaN;
  if (!Number.isNaN(isoTs) && isoTs > 0) return isoTs;
  return typeof msg.clientCreatedAt === 'number' && !Number.isNaN(msg.clientCreatedAt)
    ? msg.clientCreatedAt
    : 0;
}

function withUpdatedLastMessage(
  prevMap: Record<string, Message>,
  peerId: string,
  latest: Message | null | undefined,
  myId?: string,
  persistToDisk = true,
  immediate = false
): Record<string, Message> {
  if (!latest) {
    if (!prevMap[peerId]) return prevMap;
    const next = { ...prevMap };
    delete next[peerId];
    if (persistToDisk && myId) setCachedLastMessages(myId, next, immediate);
    return next;
  }

  const next = { ...prevMap, [peerId]: latest };
  if (persistToDisk && myId && !latest._id.startsWith('temp_')) {
    setCachedLastMessages(myId, next, immediate);
  }
  return next;
}

const chatMutationEpochByPeer = new Map<string, number>();
let globalChatMutationEpoch = 0;
const typingTimeoutsByPeer = new Map<string, ReturnType<typeof setTimeout>>();

function bumpPeerMutationEpoch(peerId: string): number {
  const next = (chatMutationEpochByPeer.get(peerId) || 0) + 1;
  chatMutationEpochByPeer.set(peerId, next);
  return next;
}

function getPeerMutationEpoch(peerId: string): number {
  return (chatMutationEpochByPeer.get(peerId) || 0) + globalChatMutationEpoch;
}

function clearTypingTimeout(peerId: string) {
  const existing = typingTimeoutsByPeer.get(peerId);
  if (existing) {
    clearTimeout(existing);
    typingTimeoutsByPeer.delete(peerId);
  }
}

function pruneMessagesBefore(
  list: Message[],
  clearedAtIso?: string | null,
  preserveLocalOnly = false
): Message[] {
  if (list.length === 0) return list;
  if (!clearedAtIso) {
    return list.filter((m) => m._id.startsWith('temp_') || (preserveLocalOnly && m.localOnly));
  }

  const cutoffMs = new Date(clearedAtIso).getTime();
  if (Number.isNaN(cutoffMs)) return list;

  return list.filter((m) => {
    if (m._id.startsWith('temp_')) return true;
    if (preserveLocalOnly && m.localOnly) return true;
    const itemMs = m.clientCreatedAt || new Date(m.createdAt).getTime();
    return !Number.isNaN(itemMs) && itemMs > cutoffMs;
  });
}

async function applyConversationClear(
  peerId: string,
  clearedAtIso: string | undefined,
  get: () => ChatState,
  set: (fn: (state: ChatState) => Partial<ChatState>) => void,
  clearUnread = false
) {
  bumpPeerMutationEpoch(peerId);
  const myId = useAuthStore.getState().authUser?._id;
  let diskSeed: Message[] | null = null;
  if ((!get().messagesByUser[peerId] || get().messagesByUser[peerId].length === 0) && myId) {
    diskSeed = (await getCachedMessages<Message>(myId, peerId)) || [];
  }

  let prunedToCache: Message[] | null = null;
  const voicesToDelete: string[] = [];

  set((state) => {
    const base = state.messagesByUser[peerId]?.length ? state.messagesByUser[peerId] : diskSeed || [];
    const pruned = pruneMessagesBefore(base, clearedAtIso);
    const listChanged = pruned.length !== base.length;
    if (listChanged) {
      const keptIds = new Set(pruned.map((m) => m._id));
      for (const msg of base) {
        if (msg.isVoice && !keptIds.has(msg._id)) {
          voicesToDelete.push(msg.voiceUri || msg._id);
        }
      }
      prunedToCache = pruned;
    }

    const shouldClearUnread = clearUnread && (state.unreadCounts[peerId] || 0) > 0;
    const existingLast = state.lastMessageByUser[peerId];
    const cutoffMs = clearedAtIso ? new Date(clearedAtIso).getTime() : NaN;
    const lastShouldClear = Boolean(
      existingLast &&
        (!clearedAtIso ||
          (!Number.isNaN(cutoffMs) && getMessageTimeMs(existingLast) <= cutoffMs))
    );

    if (!listChanged && !shouldClearUnread && !lastShouldClear) return state;

    const nextUnread = shouldClearUnread
      ? { ...state.unreadCounts, [peerId]: 0 }
      : state.unreadCounts;
    if (nextUnread !== state.unreadCounts && myId) {
      setCachedUnreadCounts(myId, nextUnread);
    }

    const latestAfterClear = listChanged
      ? getLatestValidMessage(pruned)
      : lastShouldClear
      ? null
      : state.lastMessageByUser[peerId];
    const nextLastMessages =
      listChanged || lastShouldClear
        ? withUpdatedLastMessage(state.lastMessageByUser, peerId, latestAfterClear, myId)
        : state.lastMessageByUser;

    return {
      unreadCounts: nextUnread,
      lastMessageByUser: nextLastMessages,
      ...(listChanged
        ? {
            messagesByUser: { ...state.messagesByUser, [peerId]: pruned },
            messages: state.selectedUser?._id?.toString() === peerId ? pruned : state.messages,
            hasMoreOlderByUser: {
              ...state.hasMoreOlderByUser,
              [peerId]: pruned.length >= INITIAL_PAGE_LIMIT,
            },
          }
        : {}),
    };
  });

  for (const uri of voicesToDelete) {
    deleteLocalVoiceFile(uri);
  }
  if (prunedToCache && myId) {
    await setCachedMessages(myId, peerId, prunedToCache);
  }
}

function compareMessagesDeterministic(a: Message, b: Message): number {
  const aSeq = typeof a.seq === 'number' && a.seq > 0 ? a.seq : 0;
  const bSeq = typeof b.seq === 'number' && b.seq > 0 ? b.seq : 0;
  if (aSeq > 0 && bSeq > 0 && aSeq !== bSeq) {
    return aSeq - bSeq;
  }
  const timeDiff = getMessageTimeMs(a) - getMessageTimeMs(b);
  if (timeDiff !== 0) return timeDiff;
  return (a._id || '').localeCompare(b._id || '');
}

function markMessageAsDeleted(msg: Message, deletedAtIso?: string | null): Message {
  const deletedAt = deletedAtIso || msg.deletedAt || new Date().toISOString();
  return {
    _id: msg._id,
    ...(msg.localId ? { localId: msg.localId } : {}),
    ...(typeof msg.seq === 'number' && msg.seq > 0 ? { seq: msg.seq } : {}),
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

function mergeMessagesById(existing: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return existing;

  const byId = new Map<string, Message>();
  const localIdToId = new Map<string, string>();

  for (const msg of existing) {
    byId.set(msg._id, msg);
    if (msg.localId) localIdToId.set(msg.localId, msg._id);
  }
  for (const msg of incoming) {
    let existingKey = byId.has(msg._id) ? msg._id : undefined;
    if (!existingKey && msg.localId && localIdToId.has(msg.localId)) {
      existingKey = localIdToId.get(msg.localId);
    }
    const prev = existingKey ? byId.get(existingKey) : undefined;
    if (existingKey && existingKey !== msg._id) {
      byId.delete(existingKey);
    }
        const merged: Message = prev
          ? {
              ...prev,
              ...msg,
              ...(prev.localId || msg.localId ? { localId: prev.localId || msg.localId } : {}),
              ...(prev.clientCreatedAt ? { clientCreatedAt: prev.clientCreatedAt } : {}),
              read: Boolean(prev.read || msg.read),
              delivered: Boolean(prev.delivered || msg.delivered || prev.read || msg.read),
              status:
                msg.read || prev.read
                  ? 'read'
                  : msg.delivered || prev.delivered
                  ? 'delivered'
                  : msg._id.startsWith('temp_')
                  ? msg.status || prev.status
                  : 'sent',
            }
          : {
              ...msg,
              status: msg._id.startsWith('temp_')
                ? msg.status || 'queued'
                : msg.read
                ? 'read'
                : msg.delivered
                ? 'delivered'
                : 'sent',
            };
        const normalizedMerged = merged.isDeleted
          ? markMessageAsDeleted(merged, msg.deletedAt || prev?.deletedAt)
          : merged;
        byId.set(normalizedMerged._id, normalizedMerged);
        if (normalizedMerged.localId) localIdToId.set(normalizedMerged.localId, normalizedMerged._id);
  }

  return Array.from(byId.values()).sort(compareMessagesDeterministic);
}

function getMaxSeqCursor(cached: Message[]): number {
  let maxSeq = 0;
  for (const m of cached) {
    if (
      !m._id.startsWith('temp_') &&
      !m.localOnly &&
      !m.fromBgPush &&
      typeof m.seq === 'number' &&
      m.seq > maxSeq
    ) {
      maxSeq = m.seq;
    }
  }
  return maxSeq;
}

function getDeltaCursor(cached: Message[], myUserId?: string): string | null {
  const confirmed = cached.filter((m) => !m._id.startsWith('temp_') && !m.localOnly);
  if (confirmed.length === 0) return null;

  const recentWindow = confirmed.slice(-30);
  const earliestUnreadSent = myUserId
    ? recentWindow.find((m) => m.senderId === myUserId && !m.read)
    : undefined;

  if (earliestUnreadSent) {
    const ms = new Date(earliestUnreadSent.createdAt).getTime();
    return new Date(Math.max(0, ms - 1)).toISOString();
  }

  return confirmed[confirmed.length - 1].createdAt;
}

const recentReadIds = new Set<string>();
function rememberReadIds(ids: string[]) {
  for (const id of ids) {
    recentReadIds.add(id);
  }
  if (recentReadIds.size > 600) {
    const keep = Array.from(recentReadIds).slice(-300);
    recentReadIds.clear();
    for (const id of keep) recentReadIds.add(id);
  }
}

const recentDeliveredIds = new Set<string>();
function rememberDeliveredIds(ids: string[]) {
  for (const id of ids) {
    recentDeliveredIds.add(id);
  }
  if (recentDeliveredIds.size > 600) {
    const keep = Array.from(recentDeliveredIds).slice(-300);
    recentDeliveredIds.clear();
    for (const id of keep) recentDeliveredIds.add(id);
  }
}

const lastSyncAtByPeer = new Map<string, string>();
const contiguousSeqByPeer = new Map<string, number>();
const lastMarkReadAtByPeer = new Map<string, number>();
// Per-conversation serial FIFO send queue so rapid messages NEVER invert order
const peerSendChains = new Map<string, Promise<void>>();
const inFlightOutboxLocalIds = new Set<string>();
const inFlightStickerIds = new Set<string>();
const inFlightVoiceIds = new Set<string>();
let outboxRetryTimer: ReturnType<typeof setTimeout> | null = null;
let stickerRetryTimer: ReturnType<typeof setTimeout> | null = null;
let voiceRetryTimer: ReturnType<typeof setTimeout> | null = null;
let isFlushingMessageOutbox = false;

function enqueuePeerSend(peerId: string, task: () => Promise<void>): Promise<void> {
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

function scheduleOutboxRetry(delayMs: number, flushFn: () => Promise<void>) {
  if (outboxRetryTimer) return;
  outboxRetryTimer = setTimeout(() => {
    outboxRetryTimer = null;
    flushFn().catch(() => {});
  }, delayMs);
}

function scheduleStickerOutboxRetry(delayMs: number, flushFn: () => Promise<void>) {
  if (stickerRetryTimer) return;
  stickerRetryTimer = setTimeout(() => {
    stickerRetryTimer = null;
    flushFn().catch(() => {});
  }, delayMs);
}

function scheduleVoiceOutboxRetry(delayMs: number, flushFn: () => Promise<void>) {
  if (voiceRetryTimer) return;
  voiceRetryTimer = setTimeout(() => {
    voiceRetryTimer = null;
    flushFn().catch(() => {});
  }, delayMs);
}

function persistPendingImageLocally(sourceUri: string, localId: string): string {
  if (
    !sourceUri ||
    (!sourceUri.startsWith('file://') && !sourceUri.startsWith('content://')) ||
    sourceUri.includes('chatter_pending_images')
  ) {
    return sourceUri;
  }
  try {
    const dir = new Directory(Paths.document, 'chatter_pending_images');
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true });
    }
    const lower = sourceUri.toLowerCase();
    const ext = lower.endsWith('.png')
      ? 'png'
      : lower.endsWith('.webp')
      ? 'webp'
      : lower.endsWith('.gif')
      ? 'gif'
      : 'jpg';
    const safeName = `${localId.replace(/[^a-zA-Z0-9_-]/g, '_')}.${ext}`;
    const dest = new ExpoFile(dir, safeName);
    if (dest.exists) dest.delete();
    new ExpoFile(sourceUri).copy(dest);
    return dest.uri;
  } catch {
    return sourceUri;
  }
}

function deletePendingLocalImage(uri?: string | null) {
  if (!uri || !uri.includes('chatter_pending_images')) return;
  try {
    const file = new ExpoFile(uri);
    if (file.exists) file.delete();
  } catch {
    // ignore cleanup error
  }
}

async function uploadChatImageFast(
  localImageUri?: string,
  preEncodedImage?: string
): Promise<{
  imageUrl?: string;
  unsupported?: boolean;
  readFailed?: boolean;
  hardError?: string;
}> {
  if (localImageUri && localImageUri.startsWith('https://')) {
    return { imageUrl: localImageUri };
  }
  if (preEncodedImage && preEncodedImage.startsWith('https://')) {
    return { imageUrl: preEncodedImage };
  }

  const isLocalFile = Boolean(
    localImageUri &&
      (localImageUri.startsWith('file://') || localImageUri.startsWith('content://'))
  );

  if (isLocalFile && localImageUri) {
    let bytes: Uint8Array | null = null;
    try {
      bytes = await new ExpoFile(localImageUri).bytes();
    } catch {
      bytes = null;
    }

    if (bytes && bytes.length > 0) {
      const lower = localImageUri.toLowerCase();
      const mime = lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.webp')
        ? 'image/webp'
        : lower.endsWith('.gif')
        ? 'image/gif'
        : 'image/jpeg';

      // Slice an exact ArrayBuffer so React Native's Android fetch body never receives a larger/offset backing buffer
      const exactBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const cookie = await getStoredAuthCookie();
      const jwt = getCachedJwtTokenSync();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const res = await fetch(`${API_URL}/messages/upload-image`, {
          method: 'POST',
          headers: {
            'Content-Type': mime,
            ...(cookie ? { Cookie: cookie } : {}),
            ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
          },
          credentials: 'include',
          body: exactBuffer as unknown as BodyInit,
          signal: controller.signal,
        });

        const data = await res.json().catch(() => null);
        if (res.ok && data?.imageUrl) {
          return { imageUrl: String(data.imageUrl) };
        }
        if (res.status === 401) {
          return { hardError: data?.message || 'Session expired. Please log in again.' };
        }
        // If raw binary upload was rejected (e.g. 400/404/415) or errored on cold connection,
        // fall through automatically to the resilient Axios base64 JSON upload below!
      } catch {
        // Fall through to resilient Axios base64 JSON fallback below
      } finally {
        clearTimeout(timer);
      }
    }

    // Resilient fallback (handles content:// URIs, RN fetch Uint8Array/buffer edge cases, and cold TLS drops)
    const { dataUri, readFailed } = await resolveImageDataUri(localImageUri, preEncodedImage);
    if (readFailed || !dataUri) {
      return { readFailed: true };
    }
    try {
      const res = await axiosInstance.post(
        '/messages/upload-image',
        { image: dataUri },
        { timeout: 35000 }
      );
      if (res.data?.imageUrl) {
        return { imageUrl: String(res.data.imageUrl) };
      }
      return { unsupported: true };
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 404) return { unsupported: true };
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return { hardError: err?.response?.data?.message || 'Image could not be uploaded' };
      }
      throw err;
    }
  }

  if (preEncodedImage && preEncodedImage.startsWith('data:image/')) {
    try {
      const res = await axiosInstance.post(
        '/messages/upload-image',
        { image: preEncodedImage },
        { timeout: 35000 }
      );
      if (res.data?.imageUrl) {
        return { imageUrl: String(res.data.imageUrl) };
      }
      return { unsupported: true };
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 404) return { unsupported: true };
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return { hardError: err?.response?.data?.message || 'Image could not be uploaded' };
      }
      throw err;
    }
  }

  if (localImageUri || preEncodedImage) {
    return { unsupported: true };
  }

  return {};
}

function outboxItemToOptimisticMessage(item: PendingMessageOutboxItem, myId: string): Message {
  return {
    _id: item.localId,
    localId: item.localId,
    senderId: myId,
    receiverId: item.peerId,
    text: item.text,
    image: item.localImageUri || item.image,
    localImageUri: item.localImageUri,
    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
    status: item.status,
    ...(item.errorMessage ? { errorMessage: item.errorMessage } : {}),
    read: false,
    delivered: false,
    expiresAt: item.expiresAt || null,
    createdAt: item.createdAt,
  };
}

async function resolveImageDataUri(
  localImageUri?: string,
  preEncodedImage?: string
): Promise<{ dataUri?: string; readFailed?: boolean }> {
  if (preEncodedImage && preEncodedImage.startsWith('data:')) {
    return { dataUri: preEncodedImage };
  }
  if (!localImageUri) {
    return { dataUri: preEncodedImage };
  }
  if (localImageUri.startsWith('data:') || localImageUri.startsWith('http')) {
    return { dataUri: localImageUri };
  }
  try {
    const base64 = await new ExpoFile(localImageUri).base64();
    if (!base64) return { readFailed: true };
    const lower = localImageUri.toLowerCase();
    const mime = lower.endsWith('.png')
      ? 'image/png'
      : lower.endsWith('.webp')
      ? 'image/webp'
      : 'image/jpeg';
    return { dataUri: `data:${mime};base64,${base64}` };
  } catch {
    return { readFailed: true };
  }
}

const sentStickerHashesByPeer = new Map<string, Set<string>>();
let knownStickersLoadedForUser: string | null = null;

async function loadKnownStickerHashesForUser(userId: string) {
  if (!userId || knownStickersLoadedForUser === userId) return;
  knownStickersLoadedForUser = userId;
  try {
    const stored = await getKnownStickerHashesMap(userId);
    for (const [peerId, arr] of Object.entries(stored)) {
      if (!Array.isArray(arr) || arr.length === 0) continue;
      let set = sentStickerHashesByPeer.get(peerId);
      if (!set) {
        set = new Set<string>();
        sentStickerHashesByPeer.set(peerId, set);
      }
      for (const h of arr) {
        if (typeof h === 'string' && h) set.add(h);
      }
    }
  } catch {
    // ignore
  }
}

function persistKnownStickerHashes(userId?: string) {
  if (!userId) return;
  const plain: Record<string, string[]> = {};
  for (const [peerId, set] of sentStickerHashesByPeer.entries()) {
    plain[peerId] = Array.from(set).slice(-250);
  }
  setKnownStickerHashesMap(userId, plain);
}

function markStickerHashKnownByPeer(peerId: string, stickerHash: string, myUserId?: string) {
  let set = sentStickerHashesByPeer.get(peerId);
  if (!set) {
    set = new Set<string>();
    sentStickerHashesByPeer.set(peerId, set);
  }
  const alreadyHas = set.has(stickerHash);
  if (!alreadyHas) {
    set.add(stickerHash);
    if (myUserId) persistKnownStickerHashes(myUserId);
  }
}

let isFlushingStickerOutbox = false;

async function emitStickerOverSocket(params: {
  peerId: string;
  messageId: string;
  stickerHash: string;
  isAnimated?: boolean;
  createdAt: string;
  dataBase64?: string | null;
  replyTo?: ReplyToSnapshot | null;
}): Promise<{ delivered: boolean; serverQueued?: boolean; expiresAt?: string; error?: string }> {
  const socket = useAuthStore.getState().socket;
  if (!socket?.connected) {
    return { delivered: false };
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ delivered: false });
      }
    }, 2800);

    socket.emit(
      'sendSticker',
      {
        to: params.peerId,
        messageId: params.messageId,
        stickerHash: params.stickerHash,
        isAnimated: Boolean(params.isAnimated),
        width: 512,
        height: 512,
        ...(params.dataBase64 ? { dataBase64: params.dataBase64 } : {}),
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
        createdAt: params.createdAt,
      },
      (ack?: { ok?: boolean; delivered?: boolean; serverQueued?: boolean; expiresAt?: string; message?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ack?.ok === false) {
          resolve({ delivered: false, error: ack.message });
        } else {
          resolve({
            delivered: Boolean(ack?.delivered),
            serverQueued: Boolean(ack?.serverQueued),
            ...(ack?.expiresAt ? { expiresAt: ack.expiresAt } : {}),
          });
        }
      }
    );
  });
}

async function dispatchStickerReliable(params: {
  peerId: string;
  messageId: string;
  stickerHash: string;
  isAnimated?: boolean;
  createdAt: string;
  dataBase64?: string | null;
  replyTo?: ReplyToSnapshot | null;
}): Promise<{ delivered: boolean; serverQueued: boolean; expiresAt?: string; error?: string }> {
  const sockRes = await emitStickerOverSocket(params);
  if (sockRes.error || sockRes.delivered || sockRes.serverQueued) {
    return {
      delivered: Boolean(sockRes.delivered),
      serverQueued: Boolean(sockRes.serverQueued),
      ...(sockRes.expiresAt ? { expiresAt: sockRes.expiresAt } : {}),
      error: sockRes.error,
    };
  }

  // Fallback to HTTPS upload when mobile-data WebSocket stalls, drops, or is still connecting
  try {
    const httpRes = await axiosInstance.post(
      `/messages/sticker/${params.peerId}`,
      {
        messageId: params.messageId,
        stickerHash: params.stickerHash,
        isAnimated: Boolean(params.isAnimated),
        width: 512,
        height: 512,
        ...(params.dataBase64 ? { dataBase64: params.dataBase64 } : {}),
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
        createdAt: params.createdAt,
      },
      { timeout: 15000 }
    );
    return {
      delivered: Boolean(httpRes.data?.delivered),
      serverQueued: Boolean(httpRes.data?.serverQueued),
      ...(httpRes.data?.expiresAt ? { expiresAt: httpRes.data.expiresAt } : {}),
      error: httpRes.data?.ok === false ? httpRes.data?.message : undefined,
    };
  } catch (err: any) {
    const status = err?.response?.status;
    if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return {
        delivered: false,
        serverQueued: false,
        error: err?.response?.data?.message || 'Sticker could not be sent',
      };
    }
    return { delivered: false, serverQueued: false };
  }
}

async function queueStickerOutboxItem(userId: string, item: PendingStickerOutboxItem) {
  await upsertPendingStickerOutboxItem(userId, item);
}

async function removeStickerOutboxItem(userId: string, messageId: string) {
  await removePendingStickerOutboxItem(userId, messageId);
}

let isFlushingVoiceOutbox = false;

async function emitVoiceOverSocket(params: {
  peerId: string;
  messageId: string;
  durationMs: number;
  waveform: number[];
  mimeType: string;
  createdAt: string;
  dataBase64: string;
  replyTo?: ReplyToSnapshot | null;
}): Promise<{ delivered: boolean; serverQueued: boolean; expiresAt?: string | null; error?: string }> {
  const socket = useAuthStore.getState().socket;
  if (!socket?.connected) {
    return { delivered: false, serverQueued: false };
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ delivered: false, serverQueued: false });
      }
    }, 8500);

    socket.emit(
      'sendVoice',
      {
        to: params.peerId,
        messageId: params.messageId,
        durationMs: params.durationMs,
        waveform: params.waveform,
        mimeType: params.mimeType,
        createdAt: params.createdAt,
        dataBase64: params.dataBase64,
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      },
      (ack?: { ok?: boolean; delivered?: boolean; serverQueued?: boolean; expiresAt?: string | null; message?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ack?.ok === false) {
          resolve({ delivered: false, serverQueued: false, error: ack.message || 'Voice delivery rejected' });
        } else {
          resolve({
            delivered: Boolean(ack?.delivered),
            serverQueued: Boolean(ack?.serverQueued),
            ...(ack?.expiresAt ? { expiresAt: ack.expiresAt } : {}),
          });
        }
      }
    );
  });
}

async function dispatchVoiceReliable(params: {
  peerId: string;
  messageId: string;
  durationMs: number;
  waveform: number[];
  mimeType?: string;
  createdAt: string;
  dataBase64: string;
  replyTo?: ReplyToSnapshot | null;
}): Promise<{ delivered: boolean; serverQueued: boolean; expiresAt?: string | null; error?: string }> {
  const mimeType = params.mimeType || 'audio/mp4';
  const sockRes = await emitVoiceOverSocket({ ...params, mimeType });
  if (sockRes.delivered || sockRes.serverQueued || sockRes.error) {
    return sockRes;
  }

  try {
    const res = await axiosInstance.post(
      `/messages/voice/${params.peerId}`,
      {
        messageId: params.messageId,
        durationMs: params.durationMs,
        waveform: params.waveform,
        mimeType,
        createdAt: params.createdAt,
        dataBase64: params.dataBase64,
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      },
      { timeout: 25000 }
    );
    return {
      delivered: Boolean(res.data?.delivered),
      serverQueued: Boolean(res.data?.serverQueued),
      ...(res.data?.expiresAt ? { expiresAt: res.data.expiresAt } : {}),
    };
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 400 || status === 403 || status === 413) {
      return {
        delivered: false,
        serverQueued: false,
        error: err?.response?.data?.message || 'Failed to send voice message',
      };
    }
    return { delivered: false, serverQueued: false };
  }
}

async function queueVoiceOutboxItem(userId: string, item: PendingVoiceOutboxItem) {
  await upsertPendingVoiceOutboxItem(userId, item);
}

async function removeVoiceOutboxItem(userId: string, messageId: string) {
  await removePendingVoiceOutboxItem(userId, messageId);
}

async function ingestVoiceMessageIntoStore(
  params: {
    messageId: string;
    senderId: string;
    receiverId: string;
    voiceUri: string;
    durationMs: number;
    waveform: number[];
    replyTo?: ReplyToSnapshot | null;
    createdAt: string;
    expiresAt?: string | null;
    delivered?: boolean;
  },
  get: () => ChatState,
  set: (fn: (state: ChatState) => Partial<ChatState>) => void
) {
  const myId = useAuthStore.getState().authUser?._id;
  const senderId = params.senderId?.toString();
  const receiverId = params.receiverId?.toString() || myId?.toString() || '';
  const isFromMe = Boolean(myId && senderId === myId.toString());
  const peerId = isFromMe ? receiverId : senderId;
  if (!peerId || !params.messageId) return;

  bumpPeerMutationEpoch(peerId);
  clearTypingTimeout(peerId);

  let diskSeed: Message[] | null = null;
  if ((!get().messagesByUser[peerId] || get().messagesByUser[peerId].length === 0) && myId) {
    diskSeed = (await getCachedMessages<Message>(myId, peerId)) || [];
  }
  const receivedAt = Date.now();

  let shouldMarkRead = false;
  let updatedListToCache: Message[] | null = null;

  set((state) => {
    const baseList = state.messagesByUser[peerId]?.length
      ? state.messagesByUser[peerId]
      : diskSeed || [];
    const isViewingPeer = Boolean(state.selectedUser && state.selectedUser._id.toString() === peerId);
    const isActivelyViewing = Boolean(isViewingPeer && isChatterForegroundVisible());

    const voiceMsg: Message = {
      _id: params.messageId,
      senderId,
      receiverId,
      isVoice: true,
      voiceUri: params.voiceUri,
      voiceDurationMs: Math.max(0, Math.round(Number(params.durationMs) || 0)),
      voiceWaveform: Array.isArray(params.waveform) ? params.waveform : [],
      ...(params.replyTo?.messageId ? { replyTo: params.replyTo } : {}),
      voiceStatus: 'sent',
      localOnly: true,
      read: isFromMe ? false : isActivelyViewing,
      delivered: Boolean(params.delivered ?? true),
      expiresAt: params.expiresAt || null,
      createdAt: params.createdAt || new Date().toISOString(),
      clientCreatedAt: receivedAt,
    };

    const matchIdx = baseList.findIndex((m) => m._id === params.messageId);
    const updatedList =
      matchIdx !== -1
        ? baseList.map((m, idx) =>
            idx === matchIdx
              ? {
                  ...m,
                  ...voiceMsg,
                  voiceUri: params.voiceUri || m.voiceUri,
                  localId: m.localId,
                  clientCreatedAt: m.clientCreatedAt,
                }
              : m
          )
        : mergeMessagesById(baseList, [voiceMsg]);

    updatedListToCache = updatedList;
    const latestValid = getLatestValidMessage(updatedList);
    const isNewIncoming = matchIdx === -1 && !isFromMe;

    if (isActivelyViewing) {
      if (isNewIncoming) shouldMarkRead = true;
      return {
        messages: updatedList,
        messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId, true, true),
        ...(isFromMe
          ? {}
          : {
              isTyping: false,
              typingActivity: null,
              typingUsers: { ...state.typingUsers, [peerId]: false },
              typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
            }),
      };
    }

    if (isNewIncoming) {
      const nextUnread = {
        ...state.unreadCounts,
        [peerId]: (state.unreadCounts[peerId] || 0) + 1,
      };
      if (myId) setCachedUnreadCounts(myId, nextUnread, true);
      return {
        ...(isViewingPeer ? { messages: updatedList } : {}),
        messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId, true, true),
        unreadCounts: nextUnread,
        typingUsers: { ...state.typingUsers, [peerId]: false },
        typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
      };
    }

    return {
      ...(isViewingPeer ? { messages: updatedList } : {}),
      messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId, true, true),
    };
  });

  if (myId && updatedListToCache) {
    setCachedMessages(myId, peerId, updatedListToCache, true);
  }
  if (shouldMarkRead) {
    get().markMessageAsRead(peerId, [params.messageId]);
  }
}

async function patchPeerMessages(
  peerId: string,
  predicate: (m: Message) => boolean,
  updater: (m: Message) => Message,
  get: () => ChatState,
  set: (fn: (state: ChatState) => Partial<ChatState>) => void
) {
  const myId = useAuthStore.getState().authUser?._id;
  let diskSeed: Message[] | null = null;
  if ((!get().messagesByUser[peerId] || get().messagesByUser[peerId].length === 0) && myId) {
    diskSeed = (await getCachedMessages<Message>(myId, peerId)) || [];
  }

  let nextToCache: Message[] | null = null;
  set((state) => {
    const existing = state.messagesByUser[peerId]?.length
      ? state.messagesByUser[peerId]
      : diskSeed || [];
    if (existing.length === 0) return state;

    let changed = false;
    const next = existing.map((m) => {
      if (!predicate(m)) return m;
      changed = true;
      return updater(m);
    });
    if (!changed) return state;

    nextToCache = next;
    const latest = getLatestValidMessage(next);
    const currentLast = state.lastMessageByUser[peerId];
    const shouldSyncLast =
      Boolean(latest) &&
      (!currentLast ||
        currentLast._id === latest?._id ||
        getMessageTimeMs(latest) >= getMessageTimeMs(currentLast));

    return {
      messagesByUser: { ...state.messagesByUser, [peerId]: next },
      messages: state.selectedUser?._id === peerId ? next : state.messages,
      ...(shouldSyncLast
        ? {
            lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latest, myId),
          }
        : {}),
    };
  });

  if (myId && nextToCache) {
    setCachedMessages(myId, peerId, nextToCache);
  }
}

function nativeBackgroundPayloadToMessage(
  payload: NativeBackgroundMessagePayload,
  myId: string
): Message | null {
  const messageId = payload?.messageId?.trim();
  const senderId = payload?.senderId?.trim();
  if (!messageId || !senderId || payload.isSticker) return null;

  let parsedReply: ReplyToSnapshot | null = null;
  if (typeof payload.replyTo === 'string' && payload.replyTo.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(payload.replyTo);
      if (obj?.messageId) parsedReply = obj as ReplyToSnapshot;
    } catch {
      parsedReply = null;
    }
  }

  return {
    _id: messageId,
    senderId,
    receiverId: myId,
    // Mark as background-push message so getMaxSeqCursor never jumps past undelivered gaps
    fromBgPush: true,
    ...(!payload.truncated && typeof payload.seq === 'number' && payload.seq > 0
      ? { seq: payload.seq }
      : {}),
    ...(payload.text ? { text: payload.text } : {}),
    ...(payload.image ? { image: payload.image } : {}),
    ...(parsedReply ? { replyTo: parsedReply } : {}),
    delivered: true,
    read: false,
    status: 'delivered',
    expiresAt: payload.expiresAt || null,
    createdAt: payload.createdAt || new Date().toISOString(),
  };
}

function waitBrieflyForSocketConnect(socket: any, maxWaitMs = 450): Promise<boolean> {
  if (!socket) return Promise.resolve(false);
  if (socket.connected) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onConnect = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.off?.('connect', onConnect);
      resolve(Boolean(socket.connected));
    }, maxWaitMs);
    socket.once?.('connect', onConnect);
  });
}

interface ChatState {
  messages: Message[];
  messagesByUser: Record<string, Message[]>;
  lastMessageByUser: Record<string, Message>;
  conversationPeers: Record<string, ChatUser>;
  hasMoreOlderByUser: Record<string, boolean>;
  disappearAfterMsByUser: Record<string, number>;
  users: ChatUser[];
  selectedUser: ChatUser | null;
  isUsersLoading: boolean;
  isMessagesLoading: boolean;
  isLoadingOlder: boolean;
  unreadCounts: Record<string, number>;
  typingUsers: Record<string, boolean>;
  typingActivityByUser: Record<string, 'typing' | 'recording' | false>;
  isTyping: boolean;
  typingActivity: 'typing' | 'recording' | null;
  editingMessage: Message | null;
  replyingToMessage: Message | null;

  hydrateFromCache: (userId: string) => Promise<void>;
  getUsers: (silent?: boolean) => Promise<void>;
  getMessages: (userId: string, forceFull?: boolean) => Promise<void>;
  prewarmRecentChatsFromCache: (peerIds: string[]) => Promise<void>;
  loadOlderMessages: (userId: string) => Promise<void>;
  sendMessage: (messageData: {
    text?: string;
    image?: string;
    localImageUri?: string;
    replyTo?: ReplyToSnapshot | null;
  }) => Promise<{ success: boolean; message?: string }>;
  retryMessage: (localIdOrId: string, peerId: string) => Promise<{ success: boolean; message?: string }>;
  flushPendingMessages: () => Promise<void>;
  editMessage: (messageId: string, peerId: string, newText: string) => Promise<{ success: boolean; message?: string }>;
  deleteMessage: (messageId: string, peerId: string) => Promise<void>;
  setEditingMessage: (message: Message | null) => void;
  setReplyingToMessage: (message: Message | null) => void;
  sendSticker: (
    sticker: StickerItem,
    replyTo?: ReplyToSnapshot | null
  ) => Promise<{ success: boolean; message?: string }>;
  retrySticker: (messageId: string, peerId: string) => Promise<{ success: boolean; message?: string }>;
  flushPendingStickers: () => Promise<void>;
  sendVoiceMessage: (params: {
    uri: string;
    durationMs: number;
    waveform: number[];
    messageId?: string;
    replyTo?: ReplyToSnapshot | null;
  }) => Promise<{ success: boolean; message?: string }>;
  retryVoiceMessage: (messageId: string, peerId: string) => Promise<{ success: boolean; message?: string }>;
  deleteVoiceMessage: (messageId: string, peerId: string) => Promise<void>;
  flushPendingVoices: () => Promise<void>;
  hydrateBackgroundVoices: () => Promise<void>;
  ingestNativeBackgroundVoice: (payload: NativeBackgroundVoicePayload) => Promise<void>;
  hydrateBackgroundMessages: () => Promise<void>;
  ingestNativeBackgroundMessage: (payload: NativeBackgroundMessagePayload) => Promise<void>;
  subscribeToMessages: () => void;
  unSubscribeFromMessages: () => void;
  setSelectedUser: (user: ChatUser | null) => void;
  deleteAllMessages: (userId: string) => Promise<void>;
  fetchUnreadCounts: () => Promise<void>;
  markMessageAsRead: (userId: string, messageIds?: string[]) => Promise<void>;
  setIsTyping: (isTyping: boolean) => void;
  setDisappearingTimer: (userId: string, durationMs: number) => Promise<void>;
  purgeExpiredLocalMessages: () => Promise<void>;
  clearAllChatsLocal: (beforeIso?: string | null) => Promise<void>;
  hideBlockedPeers: (blockedIds: string[]) => void;
  reset: () => void;
}

export const useChatStore = create<ChatState>((set, get) => ({
  messages: [],
  messagesByUser: {},
  lastMessageByUser: {},
  conversationPeers: {},
  hasMoreOlderByUser: {},
  disappearAfterMsByUser: {},
  users: [],
  selectedUser: null,
  isUsersLoading: false,
  isMessagesLoading: false,
  isLoadingOlder: false,
  unreadCounts: {},
  typingUsers: {},
  typingActivityByUser: {},
  isTyping: false,
  typingActivity: null,
  editingMessage: null,
  replyingToMessage: null,

  hydrateFromCache: async (userId: string) => {
    if (!userId) return;
    loadKnownStickerHashesForUser(userId);

    // STAGE 1 (~2-5ms): Read ONLY lightweight summary keys + native FCM background messages FIRST!
    // Never wait for `getAllCachedMessagesByPeer()` (all chat histories) before showing new messages.
    const stage1Task = (async () => {
      const activeOpenPeerId = get().selectedUser?._id;
      const [
        cachedUnread,
        cachedUsers,
        cachedLastMsgs,
        cachedPeers,
        pendingMsgOutbox,
        pendingBgMessages,
        activePeerDiskMsgs,
      ] = await Promise.all([
        getCachedUnreadCounts(userId),
        getCachedUsers<ChatUser>(userId),
        getCachedLastMessages<Message>(userId),
        getCachedConversationPeers<ChatUser>(userId),
        getPendingMessageOutbox(userId),
        consumePendingBackgroundMessages(),
        activeOpenPeerId ? getCachedMessages<Message>(userId, activeOpenPeerId) : Promise.resolve(null),
      ]);

      const bgParsed: Array<{ raw: NativeBackgroundMessagePayload; msg: Message }> = [];
      const bgTouchedPeers = new Set<string>();
      if (Array.isArray(pendingBgMessages) && pendingBgMessages.length > 0) {
        for (const rawBg of pendingBgMessages) {
          const bgMsg = nativeBackgroundPayloadToMessage(rawBg, userId);
          if (!bgMsg) continue;
          if (filterExpiredMessages([bgMsg]).length === 0) continue;
          bgParsed.push({ raw: rawBg, msg: bgMsg });
          bgTouchedPeers.add(bgMsg.senderId);
        }
      }

      // Load ONLY disk histories for peers that got background FCM messages (1-2 keys, not all chats!)
      const bgDiskByPeer: Record<string, Message[]> = {};
      if (bgTouchedPeers.size > 0) {
        await Promise.all(
          Array.from(bgTouchedPeers).map(async (pid) => {
            if (pid === activeOpenPeerId && Array.isArray(activePeerDiskMsgs)) {
              bgDiskByPeer[pid] = activePeerDiskMsgs;
              hydratedFromDiskPeers.add(pid);
            } else {
              const diskList = await getCachedMessages<Message>(userId, pid);
              if (diskList && diskList.length > 0) {
                bgDiskByPeer[pid] = diskList;
              }
              hydratedFromDiskPeers.add(pid);
            }
          })
        );
      } else if (activeOpenPeerId && Array.isArray(activePeerDiskMsgs)) {
        bgDiskByPeer[activeOpenPeerId] = activePeerDiskMsgs;
        hydratedFromDiskPeers.add(activeOpenPeerId);
      }

      set((state) => {
        const updates: Partial<ChatState> = {};
        const nextUnread: Record<string, number> = {
          ...(cachedUnread || {}),
          ...state.unreadCounts,
        };
        if (cachedUsers && cachedUsers.length > 0 && state.users.length === 0) {
          updates.users = cachedUsers;
          prefetchImageUrls(cachedUsers.map((u) => u.profilePic));
          try {
            const { usePrivacyStore } = require('./usePrivacyStore');
            usePrivacyStore.getState().setPeerPrivacyBatch(cachedUsers);
          } catch {
            // ignore
          }
        }

        const nextPeers: Record<string, ChatUser> = {
          ...(cachedPeers || {}),
          ...state.conversationPeers,
        };
        if (Object.keys(nextPeers).length > 0) {
          const peerList = Object.values(nextPeers);
          prefetchImageUrls(peerList.map((u) => u.profilePic));
          try {
            const { usePrivacyStore } = require('./usePrivacyStore');
            usePrivacyStore.getState().setPeerPrivacyBatch(peerList);
          } catch {
            // ignore
          }
        }

        const nextLastMessages: Record<string, Message> = {};
        if (cachedLastMsgs) {
          for (const [peerId, msg] of Object.entries(cachedLastMsgs)) {
            if (!msg) continue;
            const valid = filterExpiredMessages([msg]);
            if (valid.length > 0) {
              nextLastMessages[peerId] = valid[0];
            }
          }
        }
        for (const [peerId, msg] of Object.entries(state.lastMessageByUser)) {
          const prev = nextLastMessages[peerId];
          if (!prev || getMessageTimeMs(msg) >= getMessageTimeMs(prev)) {
            nextLastMessages[peerId] = msg;
          }
        }

        const nextMessagesByUser: Record<string, Message[]> = { ...state.messagesByUser };
        for (const [pid, diskList] of Object.entries(bgDiskByPeer)) {
          const validDisk = filterExpiredMessages(diskList);
          const merged = mergeMessagesById(validDisk, nextMessagesByUser[pid] || []);
          if (merged.length > 0) {
            nextMessagesByUser[pid] = merged;
          }
        }

        let bgMergedAny = false;
        const imagesToPrefetch: string[] = [];
        for (const { raw, msg } of bgParsed) {
          const pid = msg.senderId;
          const existing = nextMessagesByUser[pid] || [];
          const alreadyPresent = existing.some((m) => m._id === msg._id);
          const merged = mergeMessagesById(existing, [msg]);
          nextMessagesByUser[pid] = merged;
          const latest = getLatestValidMessage(merged);
          if (latest) {
            const prevLast = nextLastMessages[pid];
            if (!prevLast || getMessageTimeMs(latest) >= getMessageTimeMs(prevLast)) {
              nextLastMessages[pid] = latest;
            }
          }
          const isNewUnseenBg = rememberIngestedBgId(msg._id) && !alreadyPresent;
          if (isNewUnseenBg) {
            nextUnread[pid] = (nextUnread[pid] || 0) + 1;
          }
          if (!nextPeers[pid] && raw.senderName) {
            nextPeers[pid] = {
              _id: pid,
              fullName: raw.senderName,
              profilePic: raw.senderAvatar || '',
              isVerified: true,
            };
          }
          if (msg.image) imagesToPrefetch.push(msg.image);
          bgMergedAny = true;
        }
        if (imagesToPrefetch.length > 0) {
          prefetchImageUrls(imagesToPrefetch);
        }

        if (Array.isArray(pendingMsgOutbox) && pendingMsgOutbox.length > 0) {
          for (const item of pendingMsgOutbox) {
            if (!item?.peerId || !item?.localId) continue;
            const opt = outboxItemToOptimisticMessage(item, userId);
            const existingForPeer = nextMessagesByUser[item.peerId] || [];
            const merged = mergeMessagesById(existingForPeer, [opt]);
            nextMessagesByUser[item.peerId] = merged;
            const latest = merged[merged.length - 1];
            if (latest) {
              nextLastMessages[item.peerId] = latest;
            }
          }
        }

        if (bgMergedAny) {
          for (const pid of bgTouchedPeers) {
            if (nextMessagesByUser[pid]) {
              setCachedMessages(userId, pid, nextMessagesByUser[pid], true);
            }
          }
          setCachedLastMessages(userId, nextLastMessages, true);
          setCachedUnreadCounts(userId, nextUnread, true);
          setCachedConversationPeers(userId, nextPeers, true);
        }

        const openId = state.selectedUser?._id;
        if (openId && nextMessagesByUser[openId]) {
          updates.messages = nextMessagesByUser[openId];
        }
        if (Object.keys(nextUnread).length > 0) {
          updates.unreadCounts = nextUnread;
        }
        if (Object.keys(nextPeers).length > 0) {
          updates.conversationPeers = nextPeers;
        }
        if (Object.keys(nextMessagesByUser).length > 0) {
          updates.messagesByUser = nextMessagesByUser;
        }
        if (Object.keys(nextLastMessages).length > 0) {
          updates.lastMessageByUser = nextLastMessages;
        }
        return updates;
      });
    })();

    stage1CacheInFlight = stage1Task;
    try {
      await stage1Task;
    } finally {
      if (stage1CacheInFlight === stage1Task) {
        stage1CacheInFlight = null;
      }
    }

    // Hydrate downloaded background voice notes immediately after Stage 1
    get().hydrateBackgroundVoices().catch(() => {});

    // STAGE 2: Hydrate all remaining chat histories in background WITHOUT ever overwriting
    // live/background messages already merged in Stage 1 or `getMessages()`!
    try {
      const cachedChatsByPeer = await getAllCachedMessagesByPeer<Message>(userId);
      const entries = Object.entries(cachedChatsByPeer);
      if (entries.length === 0) return;

      const diskCleanByPeer: Record<string, Message[]> = {};
      for (const [peerId, rawList] of entries) {
        hydratedFromDiskPeers.add(peerId);
        const recoveredList = rawList.map((m) =>
          m.isVoice && m.voiceStatus === 'uploading'
            ? { ...m, voiceStatus: 'queued' as const }
            : m.isSticker && m.stickerStatus === 'uploading'
            ? { ...m, stickerStatus: 'queued' as const }
            : m
        );
        const validList = filterExpiredMessages(recoveredList);
        if (validList.length !== rawList.length) {
          setCachedMessages(userId, peerId, validList);
        }
        if (validList.length > 0) {
          diskCleanByPeer[peerId] = validList;
        }
      }

      if (Object.keys(diskCleanByPeer).length === 0) return;

      set((state) => {
        const nextMessagesByUser: Record<string, Message[]> = { ...state.messagesByUser };
        const nextLastMessages: Record<string, Message> = { ...state.lastMessageByUser };
        const nextHasMoreOlder: Record<string, boolean> = { ...state.hasMoreOlderByUser };
        let changed = false;

        for (const [peerId, diskList] of Object.entries(diskCleanByPeer)) {
          const currentMem = nextMessagesByUser[peerId] || [];
          const merged = currentMem.length > 0 ? mergeMessagesById(diskList, currentMem) : diskList;
          if (merged.length !== currentMem.length || currentMem.length === 0) {
            nextMessagesByUser[peerId] = merged;
            changed = true;
          }
          if (nextHasMoreOlder[peerId] === undefined) {
            nextHasMoreOlder[peerId] = merged.length >= INITIAL_PAGE_LIMIT;
          }
          const latest = getLatestValidMessage(merged);
          const prevLast = nextLastMessages[peerId];
          if (latest && (!prevLast || getMessageTimeMs(latest) >= getMessageTimeMs(prevLast))) {
            if (!prevLast || prevLast._id !== latest._id) {
              nextLastMessages[peerId] = latest;
              changed = true;
            }
          }
        }

        if (!changed) return state;
        const openId = state.selectedUser?._id;
        return {
          messagesByUser: nextMessagesByUser,
          lastMessageByUser: nextLastMessages,
          hasMoreOlderByUser: nextHasMoreOlder,
          ...(openId && nextMessagesByUser[openId] ? { messages: nextMessagesByUser[openId] } : {}),
        };
      });
    } catch {
      // ignore Stage 2 read issues
    }
  },

  getUsers: async (silent = false) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!silent && get().users.length === 0) {
      set({ isUsersLoading: true });
    }

    try {
      const res = await axiosInstance.get('/messages/users');
      const verifiedUsers = (res.data as ChatUser[]).filter((u) => u.isVerified);
      set({ users: verifiedUsers });
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore.getState().setPeerPrivacyBatch(verifiedUsers);
      } catch {
        // ignore
      }
      if (myId) {
        setCachedUsers(myId, verifiedUsers);
      }
      prefetchImageUrls(verifiedUsers.map((u) => u.profilePic));
    } catch {
      // Keep cached users if offline
    } finally {
      set({ isUsersLoading: false });
    }
  },

  getMessages: async (peerId: string, forceFull = false) => {
    if (!forceFull) {
      const existingReq = getMessagesInFlightByPeer.get(peerId);
      if (existingReq) return existingReq;
    }

    const run = async () => {
    if (stage1CacheInFlight) {
      await stage1CacheInFlight.catch(() => {});
    }
    // Always merge any background FCM messages/voices before reading local cache so opening
    // a chat right from a notification renders new messages at 0ms without waiting for HTTP!
    await Promise.all([
      get().hydrateBackgroundMessages(),
      get().hydrateBackgroundVoices(),
    ]);

    const myId = useAuthStore.getState().authUser?._id;

    // 1. Check fast in-memory map + per-peer AsyncStorage disk cache (merge if Stage 2 hasn't loaded this peer yet)
    const memCached = get().messagesByUser[peerId];
    let rawCached = memCached;
    let cameFromDisk = false;
    if (myId && (!rawCached || rawCached.length === 0 || !hydratedFromDiskPeers.has(peerId))) {
      const diskCached = await getCachedMessages<Message>(myId, peerId);
      hydratedFromDiskPeers.add(peerId);
      const latestMem = get().messagesByUser[peerId];
      if (diskCached && diskCached.length > 0) {
        rawCached = latestMem && latestMem.length > 0
          ? mergeMessagesById(diskCached, latestMem)
          : diskCached;
        cameFromDisk = true;
      } else if (latestMem && latestMem.length > 0) {
        rawCached = latestMem;
      }
    }

    // Scrub any legacy empty callLog stubs from local cache once so normal chats never re-check them
    let scrubbedStaleCallLog = false;
    if (rawCached && rawCached.length > 0) {
      for (let i = 0; i < rawCached.length; i++) {
        const c = rawCached[i].callLog;
        if (c && (!c.callType || !c.status)) {
          scrubbedStaleCallLog = true;
          break;
        }
      }
      if (scrubbedStaleCallLog) {
        rawCached = rawCached.map((m) => {
          if (m.callLog && (!m.callLog.callType || !m.callLog.status)) {
            const { callLog: _drop, ...rest } = m;
            return rest;
          }
          return m;
        });
      }
    }

    const validCached = rawCached ? filterExpiredMessages(rawCached) : [];
    const hadExpiredCached = Boolean(rawCached && validCached.length !== rawCached.length);
    const cached = validCached.length > 0 ? validCached : undefined;
    const hasCachedData = Boolean(cached && cached.length > 0 && !forceFull);

    // Avoid redundant store updates during screen transition when in-memory messages are already rendered!
    const currentState = get();
    const needsMessagesUpdate =
      Boolean(rawCached && rawCached.length > 0) &&
      (cameFromDisk ||
        hadExpiredCached ||
        scrubbedStaleCallLog ||
        currentState.messagesByUser[peerId] !== rawCached ||
        (currentState.selectedUser?._id === peerId && currentState.messages !== rawCached));
    const targetLoading = !hasCachedData && !hadExpiredCached;
    const needsLoadingUpdate = currentState.isMessagesLoading !== targetLoading;

    if (needsMessagesUpdate) {
      const nextList = hadExpiredCached ? validCached : rawCached!;
      set((state) => ({
        messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
        messages: state.selectedUser?._id === peerId || !state.selectedUser ? nextList : state.messages,
        isMessagesLoading: targetLoading,
        ...(hadExpiredCached
          ? {
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                peerId,
                getLatestValidMessage(nextList),
                myId
              ),
            }
          : {}),
      }));
      if ((hadExpiredCached || scrubbedStaleCallLog) && myId) {
        setCachedMessages(myId, peerId, nextList);
      }
    } else if (needsLoadingUpdate) {
      set(targetLoading ? { isMessagesLoading: true, messages: [] } : { isMessagesLoading: false });
    }

    try {
      if (hasCachedData && cached) {
        let cursorSeq = contiguousSeqByPeer.get(peerId) ?? getMaxSeqCursor(cached);
        const cursor = getDeltaCursor(cached, myId);
        let effectiveUpdatedAfter = lastSyncAtByPeer.get(peerId);
        if (!effectiveUpdatedAfter && myId) {
          const earliestPendingReceipt = cached
            .slice(-50)
            .find(
              (m) =>
                !m._id.startsWith('temp_') &&
                !m.localOnly &&
                m.senderId === myId &&
                (!m.delivered || !m.read)
            );
          if (earliestPendingReceipt?.createdAt) {
            const ts = new Date(earliestPendingReceipt.createdAt).getTime();
            if (!Number.isNaN(ts)) {
              effectiveUpdatedAfter = new Date(Math.max(0, ts - 60_000)).toISOString();
            }
          }
        }

        type SyncPayload = {
          messages: Message[];
          updatedMessages?: Message[];
          deletedIds?: string[];
          lastSeq?: number;
          hasMore?: boolean;
          nextAfterSeq?: number | null;
          clearedAt?: string | null;
          serverCount?: number;
          serverNow?: string;
          disappearAfterMs?: number;
          peerScreenshotPrivacy?: boolean;
        };

        const delta: Message[] = [];
        const updatedMessages: Message[] = [];
        const deletedIds: string[] = [];
        let clearedAt: string | null = null;
        let serverCount: number | undefined;
        let serverNow: string | null = null;
        let lastSeqFromServer: number | undefined;
        let disappearMs: number | undefined;
        let peerScreenshotPrivacy: boolean | undefined;

        const MAX_DELTA_PAGES = 5;
        for (let page = 0; page < MAX_DELTA_PAGES; page++) {
          const res = await axiosInstance.get(`/messages/${peerId}`, {
            params: {
              ...(cursorSeq > 0
                ? { afterSeq: String(cursorSeq) }
                : page === 0 && cursor
                ? { after: cursor }
                : { limit: INITIAL_PAGE_LIMIT }),
              ...(page === 0 && effectiveUpdatedAfter ? { updatedAfter: effectiveUpdatedAfter } : {}),
              syncMeta: '1',
            },
          });
          const payload = res.data as Message[] | SyncPayload;
          const pageDelta = Array.isArray(payload) ? payload : payload.messages || [];
          delta.push(...pageDelta.map((m) => ({ ...m, fromBgPush: undefined })));

          if (!Array.isArray(payload)) {
            if (payload.updatedMessages?.length) {
              updatedMessages.push(...payload.updatedMessages.map((m) => ({ ...m, fromBgPush: undefined })));
            }
            if (payload.deletedIds?.length) deletedIds.push(...payload.deletedIds);
            if (page === 0) {
              clearedAt = payload.clearedAt || null;
              serverCount = payload.serverCount;
              serverNow = payload.serverNow || null;
              if (typeof payload.disappearAfterMs === 'number') disappearMs = payload.disappearAfterMs;
              if (typeof payload.peerScreenshotPrivacy === 'boolean') {
                peerScreenshotPrivacy = payload.peerScreenshotPrivacy;
              }
            }
            if (typeof payload.lastSeq === 'number' && payload.lastSeq > 0) {
              lastSeqFromServer = payload.lastSeq;
            }
            if (payload.hasMore && typeof payload.nextAfterSeq === 'number' && payload.nextAfterSeq > cursorSeq) {
              cursorSeq = payload.nextAfterSeq;
              continue;
            }
          }
          break;
        }

        syncServerClock(serverNow);
        if (serverNow) {
          lastSyncAtByPeer.set(peerId, serverNow);
        }
        if (typeof lastSeqFromServer === 'number' && lastSeqFromServer > 0) {
          contiguousSeqByPeer.set(peerId, lastSeqFromServer);
        }
        if (typeof peerScreenshotPrivacy === 'boolean') {
          try {
            const { usePrivacyStore } = require('./usePrivacyStore');
            usePrivacyStore.getState().setPeerScreenshotPrivacy(peerId, peerScreenshotPrivacy);
          } catch {
            // ignore
          }
        }
        if (disappearMs !== undefined && get().disappearAfterMsByUser[peerId] !== disappearMs) {
          set((state) => ({
            disappearAfterMsByUser: { ...state.disappearAfterMsByUser, [peerId]: disappearMs },
          }));
        }

        const incomingAll = [...delta, ...updatedMessages];
        const deletedSet = deletedIds.length > 0 ? new Set(deletedIds.map((d) => d.toString())) : null;
        let mergedToCache: Message[] | null = null;
        const voicesToDelete: string[] = [];

        set((state) => {
          const currentBase = state.messagesByUser[peerId] || cached;
          const latestList = filterExpiredMessages(currentBase);
          let prunedBase = latestList;
          if (clearedAt) {
            const localCutoff = toLocalCutoffIso(clearedAt, serverNow) || clearedAt;
            prunedBase = pruneMessagesBefore(latestList, localCutoff, false);
          } else if (serverCount === 0) {
            prunedBase = pruneMessagesBefore(latestList, null, true);
          }

          let wasSoftDeleted = false;
          if (deletedSet) {
            prunedBase = prunedBase.map((m) => {
              if (!deletedSet.has(m._id) || m.isDeleted) return m;
              wasSoftDeleted = true;
              if (m.isVoice) {
                voicesToDelete.push(m.voiceUri || m._id);
              }
              return markMessageAsDeleted(m);
            });
          }

          const wasPruned = prunedBase.length !== currentBase.length || wasSoftDeleted;
          if (hadExpiredCached || wasPruned || incomingAll.length > 0) {
            const merged = filterExpiredMessages(mergeMessagesById(prunedBase, incomingAll));
            mergedToCache = merged;
            const nextUnread =
              serverCount === 0 && (state.unreadCounts[peerId] || 0) > 0
                ? { ...state.unreadCounts, [peerId]: 0 }
                : state.unreadCounts;
            if (nextUnread !== state.unreadCounts && myId) {
              setCachedUnreadCounts(myId, nextUnread);
            }

            return {
              messagesByUser: { ...state.messagesByUser, [peerId]: merged },
              messages: state.selectedUser?._id === peerId ? merged : state.messages,
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                peerId,
                getLatestValidMessage(merged),
                myId
              ),
              hasMoreOlderByUser: {
                ...state.hasMoreOlderByUser,
                [peerId]:
                  serverCount === 0
                    ? false
                    : wasPruned
                    ? merged.length >= INITIAL_PAGE_LIMIT
                    : state.hasMoreOlderByUser[peerId] ?? merged.length >= INITIAL_PAGE_LIMIT,
              },
              unreadCounts: nextUnread,
            };
          }

          const latestLocal = getLatestValidMessage(prunedBase);
          const curLast = state.lastMessageByUser[peerId];
          if (
            latestLocal &&
            (!curLast ||
              curLast._id !== latestLocal._id ||
              Boolean(curLast.delivered) !== Boolean(latestLocal.delivered) ||
              Boolean(curLast.read) !== Boolean(latestLocal.read))
          ) {
            return {
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                peerId,
                latestLocal,
                myId
              ),
            };
          }
          return state;
        });

        for (const uri of voicesToDelete) {
          deleteLocalVoiceFile(uri);
        }
        if (mergedToCache && myId) {
          setCachedMessages(myId, peerId, mergedToCache);
        }
        if (incomingAll.length > 0) {
          prefetchImageUrls(incomingAll.map((m) => m.image));
        }

        if (get().selectedUser?._id === peerId && delta.length > 0 && isChatterForegroundVisible()) {
          const unreadIncoming = delta
            .filter((m) => m.senderId === peerId && !m.read)
            .map((m) => m._id);
          if (unreadIncoming.length > 0) {
            get().markMessageAsRead(peerId, unreadIncoming);
          }
        }
      } else {
        const res = await axiosInstance.get(`/messages/${peerId}`, {
          params: { limit: INITIAL_PAGE_LIMIT, syncMeta: '1' },
        });
        const payload = res.data as
          | Message[]
          | {
              messages: Message[];
              lastSeq?: number;
              clearedAt?: string | null;
              disappearAfterMs?: number;
              peerScreenshotPrivacy?: boolean;
              serverNow?: string;
            };
        if (!Array.isArray(payload) && payload.serverNow) {
          syncServerClock(payload.serverNow);
          lastSyncAtByPeer.set(peerId, payload.serverNow);
        }
        const fetchedRaw = (Array.isArray(payload) ? payload : payload.messages || []).map((m) => ({
          ...m,
          fromBgPush: undefined,
        }));
        const fetched = filterExpiredMessages(fetchedRaw);
        const serverLastSeq = !Array.isArray(payload) ? payload.lastSeq : undefined;
        const maxFetchedSeq = Math.max(serverLastSeq || 0, getMaxSeqCursor(fetched));
        if (maxFetchedSeq > 0) {
          contiguousSeqByPeer.set(peerId, maxFetchedSeq);
        }
        if (!Array.isArray(payload) && typeof payload.peerScreenshotPrivacy === 'boolean') {
          try {
            const { usePrivacyStore } = require('./usePrivacyStore');
            usePrivacyStore.getState().setPeerScreenshotPrivacy(peerId, payload.peerScreenshotPrivacy);
          } catch {
            // ignore
          }
        }
        const disappearMs =
          !Array.isArray(payload) && typeof payload.disappearAfterMs === 'number'
            ? payload.disappearAfterMs
            : undefined;

        let initialToCache: Message[] = fetched;
        set((state) => {
          const liveMem = state.messagesByUser[peerId] || [];
          const mergedInitial = liveMem.length > 0 ? mergeMessagesById(fetched, liveMem) : fetched;
          initialToCache = mergedInitial;
          return {
            messagesByUser: { ...state.messagesByUser, [peerId]: mergedInitial },
            lastMessageByUser: withUpdatedLastMessage(
              state.lastMessageByUser,
              peerId,
              getLatestValidMessage(mergedInitial),
              myId
            ),
            hasMoreOlderByUser: {
              ...state.hasMoreOlderByUser,
              [peerId]: fetched.length >= INITIAL_PAGE_LIMIT,
            },
            ...(disappearMs !== undefined
              ? {
                  disappearAfterMsByUser: {
                    ...state.disappearAfterMsByUser,
                    [peerId]: disappearMs,
                  },
                }
              : {}),
            messages:
              state.selectedUser?._id === peerId || !state.selectedUser
                ? mergedInitial
                : state.messages,
          };
        });

        if (myId) setCachedMessages(myId, peerId, initialToCache);
        prefetchImageUrls(fetched.map((m) => m.image));

        if (get().selectedUser?._id === peerId && isChatterForegroundVisible()) {
          const unreadIncoming = fetched
            .filter((m) => m.senderId === peerId && !m.read)
            .map((m) => m._id);
          if (unreadIncoming.length > 0) {
            get().markMessageAsRead(peerId, unreadIncoming);
          }
        }
      }
    } catch (error: any) {
      if (error?.response?.status === 403 && error?.response?.data?.blocked) {
        useAuthStore.getState().addBlockedPeerId(peerId);
      }
      // Stay cleanly on cached messages if offline
    } finally {
      set({ isMessagesLoading: false });
    }
    };

    const task = run();
    getMessagesInFlightByPeer.set(peerId, task);
    try {
      await task;
    } finally {
      if (getMessagesInFlightByPeer.get(peerId) === task) {
        getMessagesInFlightByPeer.delete(peerId);
      }
    }
  },

  loadOlderMessages: async (peerId: string) => {
    const { isLoadingOlder, hasMoreOlderByUser, messagesByUser } = get();
    if (isLoadingOlder || hasMoreOlderByUser[peerId] === false) return;

    const existing = messagesByUser[peerId] || [];
    const oldest = existing.find((m) => !m._id.startsWith('temp_'));
    if (!oldest) return;

    set({ isLoadingOlder: true });
    try {
      const res = await axiosInstance.get(`/messages/${peerId}`, {
        params: { before: oldest.createdAt, limit: INITIAL_PAGE_LIMIT },
      });
      const older = filterExpiredMessages((res.data || []) as Message[]);
      const merged = filterExpiredMessages(
        mergeMessagesById(older, get().messagesByUser[peerId] || existing)
      );

      set((state) => ({
        messagesByUser: { ...state.messagesByUser, [peerId]: merged },
        hasMoreOlderByUser: {
          ...state.hasMoreOlderByUser,
          [peerId]: older.length >= INITIAL_PAGE_LIMIT,
        },
        messages: state.selectedUser?._id === peerId ? merged : state.messages,
      }));

      prefetchImageUrls(older.map((m) => m.image));
    } catch {
      // ignore offline
    } finally {
      set({ isLoadingOlder: false });
    }
  },

  sendMessage: async (messageData) => {
    const { selectedUser, disappearAfterMsByUser } = get();
    if (!selectedUser) return { success: false, message: 'No recipient selected' };

    const peerId = selectedUser._id;
    const { authUser } = useAuthStore.getState();
    const myId = authUser?._id || 'temp_me';
    const tempId = `temp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const hadUnread = (get().unreadCounts[peerId] || 0) > 0;

    const now = Date.now();
    const createdAtIso = new Date(getEffectiveNowMs()).toISOString();
    const activeDisappearMs = disappearAfterMsByUser[peerId] || 0;
    const optimisticExpiresAt =
      activeDisappearMs > 0 ? new Date(getEffectiveNowMs() + activeDisappearMs).toISOString() : null;
    const persistentLocalUri = messageData.localImageUri
      ? persistPendingImageLocally(messageData.localImageUri, tempId)
      : undefined;
    const displayImage = persistentLocalUri || messageData.image;

    const optimisticMessage: Message = {
      _id: tempId,
      localId: tempId,
      clientCreatedAt: now,
      senderId: myId,
      receiverId: peerId,
      text: messageData.text,
      image: displayImage,
      localImageUri: persistentLocalUri,
      ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
      status: 'sending',
      read: false,
      delivered: false,
      expiresAt: optimisticExpiresAt,
      createdAt: createdAtIso,
    };

    const outboxItem: PendingMessageOutboxItem = {
      localId: tempId,
      peerId,
      ...(messageData.text ? { text: messageData.text } : {}),
      ...(persistentLocalUri ? { localImageUri: persistentLocalUri } : {}),
      ...(!persistentLocalUri && messageData.image ? { image: messageData.image } : {}),
      ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
      createdAt: createdAtIso,
      expiresAt: optimisticExpiresAt,
      status: 'queued',
      attempts: 0,
    };

    bumpPeerMutationEpoch(peerId);

    set((state) => {
      const currentList = state.messagesByUser[peerId] || [];
      const baseList = hadUnread
        ? currentList.map((m) =>
            m.senderId === peerId && !m.read
              ? { ...m, read: true, status: 'read' as const }
              : m
          )
        : currentList;
      const updated = [...baseList, optimisticMessage];
      const nextUnread =
        (state.unreadCounts[peerId] || 0) > 0
          ? { ...state.unreadCounts, [peerId]: 0 }
          : state.unreadCounts;
      if (nextUnread !== state.unreadCounts && myId !== 'temp_me') {
        setCachedUnreadCounts(myId, nextUnread);
      }

      return {
        messages: state.selectedUser?._id === peerId ? updated : state.messages,
        messagesByUser: { ...state.messagesByUser, [peerId]: updated },
        lastMessageByUser: withUpdatedLastMessage(
          state.lastMessageByUser,
          peerId,
          optimisticMessage,
          myId !== 'temp_me' ? myId : undefined,
          false
        ),
        unreadCounts: nextUnread,
      };
    });

    // Fire durable outbox persist concurrently (cache.ts serializes upsert -> remove in strict order)
    // so WebSocket transmit / binary upload begins in 0ms without waiting on AsyncStorage bridge I/O!
    if (myId !== 'temp_me') {
      upsertPendingMessageOutboxItem(myId, outboxItem).catch(() => {});
    }

    let outcome: { success: boolean; message?: string } = { success: true };

    // WhatsApp-style parallel media upload:
    // Upload raw image bytes OUTSIDE the serial text FIFO queue so subsequent text messages
    // never freeze behind a large photo upload! Once uploaded, commit the lightweight message
    // (imageUrl + text) over WebSocket in ~30ms.
    let preUploadedImageUrl: string | undefined;
    let useLegacyImageSend = false;

    if (persistentLocalUri || messageData.image) {
      try {
        const upRes = await uploadChatImageFast(persistentLocalUri, messageData.image);
        if (upRes.readFailed && !messageData.text) {
          const errMsg = 'Could not read selected image file';
          if (myId !== 'temp_me') {
            await upsertPendingMessageOutboxItem(myId, {
              ...outboxItem,
              status: 'failed',
              errorMessage: errMsg,
              attempts: 1,
            });
          }
          await patchPeerMessages(
            peerId,
            (m) => m._id === tempId || m.localId === tempId,
            (m) => ({ ...m, status: 'failed', errorMessage: errMsg }),
            get,
            set
          );
          useToastStore.getState().showToast(errMsg, 'error');
          return { success: false, message: errMsg };
        }
        if (upRes.hardError) {
          if (myId !== 'temp_me') {
            await upsertPendingMessageOutboxItem(myId, {
              ...outboxItem,
              status: 'failed',
              errorMessage: upRes.hardError,
              attempts: 1,
            });
          }
          await patchPeerMessages(
            peerId,
            (m) => m._id === tempId || m.localId === tempId,
            (m) => ({ ...m, status: 'failed', errorMessage: upRes.hardError }),
            get,
            set
          );
          useToastStore.getState().showToast(upRes.hardError, 'error');
          return { success: false, message: upRes.hardError };
        }
        if (upRes.imageUrl) {
          preUploadedImageUrl = upRes.imageUrl;
          outboxItem.uploadedImageUrl = upRes.imageUrl;
          // Persist uploadedImageUrl so any later retry skips re-uploading completely
          if (myId !== 'temp_me') {
            upsertPendingMessageOutboxItem(myId, { ...outboxItem }).catch(() => {});
          }
        } else {
          useLegacyImageSend = true;
        }
      } catch {
        // Network offline/timeout during binary upload -> mark queued & schedule retry backoff
        if (myId !== 'temp_me') {
          await upsertPendingMessageOutboxItem(myId, {
            ...outboxItem,
            status: 'queued',
            attempts: 1,
          });
        }
        await patchPeerMessages(
          peerId,
          (m) => m._id === tempId || m.localId === tempId,
          (m) => ({ ...m, status: 'queued' }),
          get,
          set
        );
        scheduleOutboxRetry(2500, () => get().flushPendingMessages());
        return { success: false, message: 'Queued to upload when online' };
      }
    }

    await enqueuePeerSend(peerId, async () => {
      if (inFlightOutboxLocalIds.has(tempId)) return;
      inFlightOutboxLocalIds.add(tempId);

      try {
        const currentList = get().messagesByUser[peerId] || [];
        if (!currentList.some((m) => m._id === tempId || m.localId === tempId)) {
          deletePendingLocalImage(persistentLocalUri);
          if (myId !== 'temp_me') await removePendingMessageOutboxItem(myId, tempId);
          return;
        }

        const { socket } = useAuthStore.getState();
        let legacyImageDataUri: string | undefined;
        if (useLegacyImageSend && !preUploadedImageUrl) {
          const { dataUri, readFailed } = await resolveImageDataUri(
            persistentLocalUri,
            messageData.image
          );
          if (readFailed && !messageData.text) {
            const errMsg = 'Could not read selected image file';
            if (myId !== 'temp_me') {
              await upsertPendingMessageOutboxItem(myId, {
                ...outboxItem,
                status: 'failed',
                errorMessage: errMsg,
                attempts: 1,
              });
            }
            await patchPeerMessages(
              peerId,
              (m) => m._id === tempId || m.localId === tempId,
              (m) => ({ ...m, status: 'failed', errorMessage: errMsg }),
              get,
              set
            );
            useToastStore.getState().showToast(errMsg, 'error');
            outcome = { success: false, message: errMsg };
            return;
          }
          legacyImageDataUri = dataUri;
        }

        let confirmed: Message | null = null;
        let hardRejected: string | null = null;

        // Fast WebSocket commit works for BOTH text messages AND pre-uploaded images!
        // If socket is mid-handshake right after cold launch, wait briefly (450ms) so we avoid
        // opening a slow cold TLS HTTP POST on cellular/2G; use 10s 2G-safe ack timeout.
        const socketReady =
          !legacyImageDataUri &&
          (messageData.text || preUploadedImageUrl) &&
          (socket?.connected || (await waitBrieflyForSocketConnect(socket, 150)));

        if (socketReady && socket?.connected) {
          const sockResult = await new Promise<{
            message: Message | null;
            rejected?: string;
            blocked?: boolean;
          }>((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (!settled) {
                settled = true;
                resolve({ message: null });
              }
            }, 10000);

            socket.emit(
              'sendMessage',
              {
                to: peerId,
                ...(messageData.text ? { text: messageData.text } : {}),
                ...(preUploadedImageUrl ? { imageUrl: preUploadedImageUrl } : {}),
                localId: tempId,
                ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
              },
              (ack?: { ok: boolean; message?: Message | string; blocked?: boolean }) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (ack?.ok && ack.message && typeof ack.message === 'object') {
                  resolve({ message: ack.message });
                } else if (ack?.ok === false) {
                  resolve({
                    message: null,
                    blocked: Boolean(ack.blocked),
                    rejected:
                      typeof ack.message === 'string' ? ack.message : 'Failed to send message',
                  });
                } else {
                  resolve({ message: null });
                }
              }
            );
          });

          if (sockResult.blocked) {
            useAuthStore.getState().addBlockedPeerId(peerId);
          }
          if (sockResult.rejected) {
            hardRejected = sockResult.rejected;
          }
          confirmed = sockResult.message;
        }

        if (hardRejected) {
          const err: any = new Error(hardRejected);
          err.isHardReject = true;
          throw err;
        }

        if (!confirmed) {
          const res = await axiosInstance.post(
            `/messages/send/${peerId}`,
            {
              ...(messageData.text ? { text: messageData.text } : {}),
              ...(preUploadedImageUrl ? { imageUrl: preUploadedImageUrl } : {}),
              ...(!preUploadedImageUrl && legacyImageDataUri ? { image: legacyImageDataUri } : {}),
              ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
              localId: tempId,
            },
            { timeout: legacyImageDataUri ? 45000 : 20000 }
          );
          confirmed = res.data as Message;
        }

        const remoteImageUrl = confirmed.image;
        const keepLocalWhilePrefetching = Boolean(remoteImageUrl && persistentLocalUri);

        const isRead = Boolean(confirmed.read || recentReadIds.has(confirmed._id));
        const isDelivered = Boolean(
          confirmed.delivered || isRead || recentDeliveredIds.has(confirmed._id)
        );
        const confirmedNormalized: Message = {
          ...confirmed,
          ...(keepLocalWhilePrefetching ? { image: persistentLocalUri } : {}),
          read: isRead,
          delivered: isDelivered,
          status: isRead ? 'read' : isDelivered ? 'delivered' : 'sent',
          errorMessage: undefined,
          localImageUri: undefined,
        };

        // Non-blocking outbox removal (cache.ts serializes upsert -> remove in strict order)
        if (myId !== 'temp_me') {
          removePendingMessageOutboxItem(myId, tempId).catch(() => {});
        }

        set((state) => {
          const cur = state.messagesByUser[peerId] || [];
          const hasTarget = cur.some(
            (m) => m._id === tempId || m.localId === tempId || m._id === confirmedNormalized._id
          );
          const rawReplaced = hasTarget
            ? cur.map((m) =>
                m._id === tempId || m.localId === tempId || m._id === confirmedNormalized._id
                  ? {
                      ...confirmedNormalized,
                      localId: m.localId || tempId,
                      clientCreatedAt: m.clientCreatedAt,
                    }
                  : m
              )
            : [...cur, { ...confirmedNormalized, localId: tempId, clientCreatedAt: now }];

          const seenIds = new Set<string>();
          const replaced: Message[] = [];
          for (const item of rawReplaced) {
            if (seenIds.has(item._id)) continue;
            seenIds.add(item._id);
            replaced.push(item);
          }

          if (myId !== 'temp_me') {
            const cacheSafeList =
              keepLocalWhilePrefetching && remoteImageUrl
                ? replaced.map((m) =>
                    m._id === confirmedNormalized._id ? { ...m, image: remoteImageUrl } : m
                  )
                : replaced;
            setCachedMessages(myId, peerId, cacheSafeList);
          }
          return {
            messages: state.selectedUser?._id === peerId ? replaced : state.messages,
            messagesByUser: { ...state.messagesByUser, [peerId]: replaced },
            lastMessageByUser: withUpdatedLastMessage(
              state.lastMessageByUser,
              peerId,
              getLatestValidMessage(replaced) || confirmedNormalized,
              myId !== 'temp_me' ? myId : undefined
            ),
          };
        });

        // Sync read receipt non-blocking in background if we had unread messages & haven't just emitted read
        if (hadUnread) {
          const lastReadMs = lastMarkReadAtByPeer.get(peerId) || 0;
          if (Date.now() - lastReadMs > 1200) {
            lastMarkReadAtByPeer.set(peerId, Date.now());
            const s = useAuthStore.getState().socket;
            if (s?.connected) {
              s.emit('markAsRead', { to: peerId });
            } else {
              axiosInstance.put(`/messages/read/${peerId}`).catch(() => {});
            }
          }
        }

        // Swap to remote Cloudinary URL in background AFTER instant tick confirmation (0ms tick, 0 flicker!)
        if (keepLocalWhilePrefetching && remoteImageUrl && persistentLocalUri) {
          const confirmedId = confirmed._id;
          prefetchImageUrlWithTimeout(remoteImageUrl, 2500)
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
              deletePendingLocalImage(persistentLocalUri);
            });
        } else if (remoteImageUrl) {
          prefetchImageUrls([remoteImageUrl]);
        }
      } catch (error: any) {
        const httpStatus = error?.response?.status;
        if (httpStatus === 403 && error?.response?.data?.blocked) {
          useAuthStore.getState().addBlockedPeerId(peerId);
        }

        const isHardFailure =
          Boolean(error?.isHardReject) ||
          (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 408 && httpStatus !== 429);

        const errMessage =
          error?.response?.data?.message || error?.message || 'Could not send message';

        const nextStatus: 'queued' | 'failed' = isHardFailure ? 'failed' : 'queued';
        if (myId !== 'temp_me') {
          await upsertPendingMessageOutboxItem(myId, {
            ...outboxItem,
            status: nextStatus,
            errorMessage: isHardFailure ? errMessage : undefined,
            attempts: 1,
          });
        }

        set((state) => {
          const cur = state.messagesByUser[peerId] || [];
          const patched = cur.map((m) =>
            m._id === tempId || m.localId === tempId
              ? {
                  ...m,
                  status: nextStatus,
                  errorMessage: isHardFailure ? errMessage : undefined,
                }
              : m
          );
          return {
            messages: state.selectedUser?._id === peerId ? patched : state.messages,
            messagesByUser: { ...state.messagesByUser, [peerId]: patched },
          };
        });

        if (isHardFailure) {
          useToastStore.getState().showToast(errMessage, 'error');
        } else {
          scheduleOutboxRetry(2500, () => get().flushPendingMessages());
        }

        outcome = { success: false, message: errMessage };
      } finally {
        inFlightOutboxLocalIds.delete(tempId);
      }
    });

    return outcome;
  },

  retryMessage: async (localIdOrId: string, peerId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId || !localIdOrId || !peerId) {
      return { success: false, message: 'Cannot retry message' };
    }

    const outbox = await getPendingMessageOutbox(myId);
    const existingItem = outbox.find((x) => x.localId === localIdOrId);
    const list = get().messagesByUser[peerId] || [];
    const bubble = list.find((m) => m._id === localIdOrId || m.localId === localIdOrId);

    const item: PendingMessageOutboxItem | null = existingItem
      ? { ...existingItem, status: 'queued', errorMessage: undefined }
      : bubble
      ? {
          localId: bubble.localId || bubble._id,
          peerId,
          text: bubble.text,
          localImageUri: bubble.localImageUri || (bubble.image?.startsWith('file://') ? bubble.image : undefined),
          image: bubble.image?.startsWith('data:') ? bubble.image : undefined,
          replyTo: bubble.replyTo || null,
          createdAt: bubble.createdAt,
          expiresAt: bubble.expiresAt || null,
          status: 'queued',
          attempts: 0,
        }
      : null;

    if (!item) return { success: false, message: 'Message not found in outbox' };

    await upsertPendingMessageOutboxItem(myId, item);
    set((state) => {
      const cur = state.messagesByUser[peerId] || [];
      const patched = cur.map((m) =>
        m._id === item.localId || m.localId === item.localId
          ? { ...m, status: 'sending' as const, errorMessage: undefined }
          : m
      );
      return {
        messagesByUser: { ...state.messagesByUser, [peerId]: patched },
        messages: state.selectedUser?._id === peerId ? patched : state.messages,
      };
    });

    await get().flushPendingMessages();
    return { success: true };
  },

  flushPendingMessages: async () => {
    if (isFlushingMessageOutbox) return;
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId) return;

    isFlushingMessageOutbox = true;
    try {
      const outbox = await getPendingMessageOutbox(myId);
      // Prioritize lightweight text-only messages BEFORE heavier photo uploads so 2G text stays instant
      const queuedItems = outbox
        .filter((item) => item.status === 'queued')
        .sort((a, b) => {
          const aHasImg = Boolean(a.localImageUri || a.image);
          const bHasImg = Boolean(b.localImageUri || b.image);
          if (aHasImg !== bHasImg) return aHasImg ? 1 : -1;
          return 0;
        });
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
              const cur = state.messagesByUser[item.peerId] || [];
              const patched = cur.map((m) =>
                m._id === item.localId || m.localId === item.localId
                  ? { ...m, status: 'sending' as const, errorMessage: undefined }
                  : m
              );
              return {
                messagesByUser: { ...state.messagesByUser, [item.peerId]: patched },
                messages: state.selectedUser?._id === item.peerId ? patched : state.messages,
              };
            });

            let uploadedImageUrl = item.uploadedImageUrl;
            let legacyImageDataUri: string | undefined;

            if (!uploadedImageUrl && (item.localImageUri || item.image)) {
              const upRes = await uploadChatImageFast(item.localImageUri, item.image);
              if (upRes.readFailed && !item.text) {
                const errMsg = 'Image file is no longer available';
                await upsertPendingMessageOutboxItem(myId, {
                  ...item,
                  status: 'failed',
                  errorMessage: errMsg,
                  attempts: item.attempts + 1,
                });
                set((state) => {
                  const cur = state.messagesByUser[item.peerId] || [];
                  const patched = cur.map((m) =>
                    m._id === item.localId || m.localId === item.localId
                      ? { ...m, status: 'failed' as const, errorMessage: errMsg }
                      : m
                  );
                  return {
                    messagesByUser: { ...state.messagesByUser, [item.peerId]: patched },
                    messages: state.selectedUser?._id === item.peerId ? patched : state.messages,
                  };
                });
                return;
              }
              if (upRes.hardError) {
                const err: any = new Error(upRes.hardError);
                err.isHardReject = true;
                throw err;
              }
              if (upRes.imageUrl) {
                uploadedImageUrl = upRes.imageUrl;
                item.uploadedImageUrl = upRes.imageUrl;
                await upsertPendingMessageOutboxItem(myId, {
                  ...item,
                  uploadedImageUrl: upRes.imageUrl,
                });
              } else if (upRes.unsupported) {
                const { dataUri, readFailed } = await resolveImageDataUri(
                  item.localImageUri,
                  item.image
                );
                if (readFailed && !item.text) {
                  const errMsg = 'Image file is no longer available';
                  await upsertPendingMessageOutboxItem(myId, {
                    ...item,
                    status: 'failed',
                    errorMessage: errMsg,
                    attempts: item.attempts + 1,
                  });
                  return;
                }
                legacyImageDataUri = dataUri;
              }
            }

            let confirmed: Message | null = null;
            let hardRejected: string | null = null;

            if (!legacyImageDataUri && (item.text || uploadedImageUrl) && socket?.connected) {
              const sockResult = await new Promise<{
                message: Message | null;
                rejected?: string;
                blocked?: boolean;
              }>((resolve) => {
                let settled = false;
                const timer = setTimeout(() => {
                  if (!settled) {
                    settled = true;
                    resolve({ message: null });
                  }
                }, 10000);

                socket.emit(
                  'sendMessage',
                  {
                    to: item.peerId,
                    ...(item.text ? { text: item.text } : {}),
                    ...(uploadedImageUrl ? { imageUrl: uploadedImageUrl } : {}),
                    localId: item.localId,
                    ...(item.replyTo ? { replyTo: item.replyTo } : {}),
                  },
                  (ack?: { ok: boolean; message?: Message | string; blocked?: boolean }) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (ack?.ok && ack.message && typeof ack.message === 'object') {
                      resolve({ message: ack.message });
                    } else if (ack?.ok === false) {
                      resolve({
                        message: null,
                        blocked: Boolean(ack.blocked),
                        rejected:
                          typeof ack.message === 'string' ? ack.message : 'Failed to send message',
                      });
                    } else {
                      resolve({ message: null });
                    }
                  }
                );
              });

              if (sockResult.blocked) {
                useAuthStore.getState().addBlockedPeerId(item.peerId);
              }
              if (sockResult.rejected) {
                hardRejected = sockResult.rejected;
              }
              confirmed = sockResult.message;
            }

            if (hardRejected) {
              const err: any = new Error(hardRejected);
              err.isHardReject = true;
              throw err;
            }

            if (!confirmed) {
              const res = await axiosInstance.post(
                `/messages/send/${item.peerId}`,
                {
                  ...(item.text ? { text: item.text } : {}),
                  ...(uploadedImageUrl ? { imageUrl: uploadedImageUrl } : {}),
                  ...(!uploadedImageUrl && legacyImageDataUri ? { image: legacyImageDataUri } : {}),
                  ...(item.replyTo ? { replyTo: item.replyTo } : {}),
                  localId: item.localId,
                },
                { timeout: legacyImageDataUri ? 45000 : 20000 }
              );
              confirmed = res.data as Message;
            }

            const isRead = Boolean(confirmed.read || recentReadIds.has(confirmed._id));
            const isDelivered = Boolean(
              confirmed.delivered || isRead || recentDeliveredIds.has(confirmed._id)
            );
            const confirmedNormalized: Message = {
              ...confirmed,
              localId: item.localId,
              read: isRead,
              delivered: isDelivered,
              status: isRead ? 'read' : isDelivered ? 'delivered' : 'sent',
              errorMessage: undefined,
              localImageUri: undefined,
            };

            removePendingMessageOutboxItem(myId, item.localId).catch(() => {});

            set((state) => {
              const cur = state.messagesByUser[item.peerId] || [];
              const merged = mergeMessagesById(cur, [confirmedNormalized]);
              setCachedMessages(myId, item.peerId, merged);
              return {
                messagesByUser: { ...state.messagesByUser, [item.peerId]: merged },
                messages: state.selectedUser?._id === item.peerId ? merged : state.messages,
                lastMessageByUser: withUpdatedLastMessage(
                  state.lastMessageByUser,
                  item.peerId,
                  getLatestValidMessage(merged) || confirmedNormalized,
                  myId
                ),
              };
            });

            if (confirmed.image && item.localImageUri) {
              prefetchImageUrlWithTimeout(confirmed.image, 2500)
                .catch(() => {})
                .finally(() => deletePendingLocalImage(item.localImageUri));
            } else if (confirmed.image) {
              prefetchImageUrls([confirmed.image]);
            }
          } catch (error: any) {
            const httpStatus = error?.response?.status;
            if (httpStatus === 403 && error?.response?.data?.blocked) {
              useAuthStore.getState().addBlockedPeerId(item.peerId);
            }
            const isHardFailure =
              Boolean(error?.isHardReject) ||
              (typeof httpStatus === 'number' &&
                httpStatus >= 400 &&
                httpStatus < 500 &&
                httpStatus !== 408 &&
                httpStatus !== 429);
            const nextAttempts = (item.attempts || 0) + 1;
            const errMessage =
              error?.response?.data?.message || error?.message || 'Could not send message';
            const nextStatus: 'queued' | 'failed' = isHardFailure ? 'failed' : 'queued';

            await upsertPendingMessageOutboxItem(myId, {
              ...item,
              status: nextStatus,
              errorMessage: isHardFailure ? errMessage : undefined,
              attempts: nextAttempts,
            });

            set((state) => {
              const cur = state.messagesByUser[item.peerId] || [];
              const patched = cur.map((m) =>
                m._id === item.localId || m.localId === item.localId
                  ? {
                      ...m,
                      status: nextStatus,
                      errorMessage: isHardFailure ? errMessage : undefined,
                    }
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

      if (anyRetryableFailed && maxAttempts <= 10) {
        const backoffMs = Math.min(20000, 1500 * Math.pow(2, Math.min(maxAttempts - 1, 4)));
        scheduleOutboxRetry(backoffMs, () => get().flushPendingMessages());
      }
    } finally {
      isFlushingMessageOutbox = false;
    }
  },

  sendSticker: async (sticker: StickerItem, replyTo?: ReplyToSnapshot | null) => {
    const { selectedUser, disappearAfterMsByUser } = get();
    if (!selectedUser) return { success: false, message: 'No recipient selected' };

    const peerId = selectedUser._id;
    const { authUser } = useAuthStore.getState();
    const myId = authUser?._id;
    if (!myId) return { success: false, message: 'Not authenticated' };

    loadKnownStickerHashesForUser(myId);

    const now = Date.now();
    const messageId = `stk_${now}_${Math.random().toString(36).substring(2, 7)}`;
    const createdAt = new Date(getEffectiveNowMs()).toISOString();
    const activeDisappearMs = disappearAfterMsByUser[peerId] || 0;
    const optimisticExpiresAt =
      activeDisappearMs > 0 ? new Date(getEffectiveNowMs() + activeDisappearMs).toISOString() : null;
    const localUri =
      sticker.uri || resolveLocalStickerUri(sticker.stickerHash, sticker.uri) || '';

    const localStickerMsg: Message = {
      _id: messageId,
      localId: messageId,
      clientCreatedAt: now,
      senderId: myId,
      receiverId: peerId,
      isSticker: true,
      stickerHash: sticker.stickerHash,
      stickerUri: localUri,
      isAnimated: sticker.isAnimated,
      ...(replyTo?.messageId ? { replyTo } : {}),
      stickerStatus: 'uploading',
      localOnly: true,
      read: false,
      delivered: false,
      ...(optimisticExpiresAt ? { expiresAt: optimisticExpiresAt } : {}),
      createdAt,
    };

    let updatedMessages: Message[] = [];
    let nextUnreadSnapshot: Record<string, number> = {};

    bumpPeerMutationEpoch(peerId);

    set((state) => {
      const currentList = state.messagesByUser[peerId] || [];
      updatedMessages = [...currentList, localStickerMsg];
      nextUnreadSnapshot = { ...state.unreadCounts, [peerId]: 0 };

      return {
        messages: state.selectedUser?._id === peerId ? updatedMessages : state.messages,
        messagesByUser: { ...state.messagesByUser, [peerId]: updatedMessages },
        lastMessageByUser: withUpdatedLastMessage(
          state.lastMessageByUser,
          peerId,
          localStickerMsg,
          myId
        ),
        unreadCounts: nextUnreadSnapshot,
      };
    });

    const resolvedUri = localUri || resolveLocalStickerUri(sticker.stickerHash) || '';
    const outboxItem: PendingStickerOutboxItem = {
      messageId,
      peerId,
      stickerHash: sticker.stickerHash,
      stickerUri: resolvedUri,
      isAnimated: sticker.isAnimated,
      ...(replyTo?.messageId ? { replyTo } : {}),
      createdAt,
      status: 'queued',
      attempts: 0,
    };

    // Persist outbox concurrently (0ms send latency; cache.ts serializes upsert -> remove)
    queueStickerOutboxItem(myId, outboxItem).catch(() => {});
    setCachedUnreadCounts(myId, nextUnreadSnapshot);
    useStickerStore.getState().recordRecentSticker(sticker).catch(() => {});

    // Pre-read Base64 concurrently (0ms if cached in Picker) BEFORE entering the per-peer serial queue,
    // and skip reading/uploading bytes completely when peer already confirmed this stickerHash!
    const peerAlreadyHasHash = Boolean(sentStickerHashesByPeer.get(peerId)?.has(sticker.stickerHash));
    const preReadBase64Promise = peerAlreadyHasHash
      ? Promise.resolve<string | null>(null)
      : readStickerBase64(sticker.stickerHash, resolvedUri);

    let outcome: { success: boolean; message?: string } = { success: true };

    await enqueuePeerSend(peerId, async () => {
      if (inFlightStickerIds.has(messageId)) return;
      inFlightStickerIds.add(messageId);
      try {
      const dataBase64 = peerAlreadyHasHash ? null : await preReadBase64Promise;

      if (!peerAlreadyHasHash && !dataBase64) {
        await removeStickerOutboxItem(myId, messageId);
        await patchPeerMessages(
          peerId,
          (m) => m._id === messageId,
          (m) => ({ ...m, stickerStatus: 'failed' }),
          get,
          set
        );
        useToastStore.getState().showToast('Sticker file missing from device storage', 'error');
        outcome = { success: false, message: 'Sticker file missing from device storage' };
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
          status: 'failed',
          errorMessage: result.error,
          attempts: 1,
        });
        await patchPeerMessages(
          peerId,
          (m) => m._id === messageId,
          (m) => ({ ...m, stickerStatus: 'failed', errorMessage: result.error }),
          get,
          set
        );
        useToastStore.getState().showToast(result.error, 'error');
        outcome = { success: false, message: result.error };
        return;
      }

      if (result.delivered || result.serverQueued) {
        await removeStickerOutboxItem(myId, messageId);
        if (result.delivered) {
          markStickerHashKnownByPeer(peerId, sticker.stickerHash, myId);
        }
        patchPeerMessages(
          peerId,
          (m) => m._id === messageId,
          (m) => ({
            ...m,
            stickerStatus: 'sent',
            delivered: result.delivered ? true : m.delivered,
            errorMessage: undefined,
            ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
          }),
          get,
          set
        );
        outcome = { success: true };
        return;
      }

      await queueStickerOutboxItem(myId, {
        ...outboxItem,
        status: 'queued',
        attempts: 1,
      });
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, stickerStatus: 'queued' }),
        get,
        set
      );
      scheduleStickerOutboxRetry(2500, () => get().flushPendingStickers());
      outcome = { success: true };
      } finally {
        inFlightStickerIds.delete(messageId);
      }
    });

    return outcome;
  },

  retrySticker: async (messageId: string, peerId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId || !messageId || !peerId) {
      return { success: false, message: 'Unable to retry sticker' };
    }

    const outbox = await getPendingStickerOutbox(myId);
    const existing = outbox.find((x) => x.messageId === messageId);
    const list = get().messagesByUser[peerId] || [];
    const bubble = list.find((m) => m._id === messageId);

    const item: PendingStickerOutboxItem | null = existing
      ? { ...existing, status: 'queued', errorMessage: undefined, attempts: 0 }
      : bubble?.stickerHash
      ? {
          messageId,
          peerId,
          stickerHash: bubble.stickerHash,
          stickerUri: bubble.stickerUri || resolveLocalStickerUri(bubble.stickerHash) || '',
          isAnimated: bubble.isAnimated,
          replyTo: bubble.replyTo || null,
          createdAt: bubble.createdAt || new Date().toISOString(),
          status: 'queued',
          attempts: 0,
        }
      : null;

    if (!item) {
      return { success: false, message: 'Sticker not found' };
    }

    await queueStickerOutboxItem(myId, item);
    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, stickerStatus: 'uploading', errorMessage: undefined }),
      get,
      set
    );
    await get().flushPendingStickers();
    return { success: true };
  },

  flushPendingStickers: async () => {
    if (isFlushingStickerOutbox) return;
    const { authUser } = useAuthStore.getState();
    const myId = authUser?._id;
    if (!myId) return;

    isFlushingStickerOutbox = true;
    try {
      const outbox = await getPendingStickerOutbox(myId);
      const queuedItems = outbox.filter((item) => item.status !== 'failed');
      if (queuedItems.length === 0) return;

      let anyRetryableFailed = false;
      let maxAttempts = 1;

      for (const item of queuedItems) {
        if (inFlightStickerIds.has(item.messageId)) continue;
        inFlightStickerIds.add(item.messageId);
        try {
        const peerAlreadyHasHash = sentStickerHashesByPeer.get(item.peerId)?.has(item.stickerHash);
        const dataBase64 = peerAlreadyHasHash
          ? null
          : await readStickerBase64(item.stickerHash, item.stickerUri);
        if (!peerAlreadyHasHash && !dataBase64) {
          await removeStickerOutboxItem(myId, item.messageId);
          continue;
        }

        await patchPeerMessages(
          item.peerId,
          (m) => m._id === item.messageId,
          (m) => ({ ...m, stickerStatus: 'uploading', errorMessage: undefined }),
          get,
          set
        );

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
          await removeStickerOutboxItem(myId, item.messageId);
          if (res.delivered) {
            markStickerHashKnownByPeer(item.peerId, item.stickerHash, myId);
          }
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({
              ...m,
              stickerStatus: 'sent',
              delivered: res.delivered ? true : m.delivered,
              errorMessage: undefined,
              ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
            }),
            get,
            set
          );
        } else if (res.error) {
          await queueStickerOutboxItem(myId, {
            ...item,
            status: 'failed',
            errorMessage: res.error,
            attempts: (item.attempts || 0) + 1,
          });
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({ ...m, stickerStatus: 'failed', errorMessage: res.error }),
            get,
            set
          );
        } else {
          const nextAttempts = (item.attempts || 0) + 1;
          anyRetryableFailed = true;
          maxAttempts = Math.max(maxAttempts, nextAttempts);
          await queueStickerOutboxItem(myId, {
            ...item,
            status: 'queued',
            attempts: nextAttempts,
          });
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({ ...m, stickerStatus: 'queued' }),
            get,
            set
          );
        }
        } finally {
          inFlightStickerIds.delete(item.messageId);
        }
      }

      if (anyRetryableFailed && maxAttempts <= 5) {
        const backoffMs = Math.min(20000, 2000 * Math.pow(2, Math.min(maxAttempts - 1, 3)));
        scheduleStickerOutboxRetry(backoffMs, () => get().flushPendingStickers());
      }
    } finally {
      isFlushingStickerOutbox = false;
    }
  },

  sendVoiceMessage: async ({ uri, durationMs, waveform, messageId: providedId, replyTo }) => {
    const { selectedUser } = get();
    const { authUser } = useAuthStore.getState();
    const myId = authUser?._id;
    if (!selectedUser || !myId || !uri) {
      return { success: false, message: 'No recipient or recording found' };
    }

    const peerId = selectedUser._id;
    const messageId =
      providedId || `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const nowMs = Date.now();
    const createdAt = new Date(getEffectiveNowMs()).toISOString();
    const disappearMs = get().disappearAfterMsByUser[peerId] || 0;
    const optimisticExpiresAt =
      disappearMs > 0 ? new Date(getEffectiveNowMs() + disappearMs).toISOString() : null;

    bumpPeerMutationEpoch(peerId);

    const optimisticMsg: Message = {
      _id: messageId,
      localId: messageId,
      clientCreatedAt: nowMs,
      senderId: myId,
      receiverId: peerId,
      isVoice: true,
      voiceUri: uri,
      voiceDurationMs: Math.max(0, Math.round(durationMs || 0)),
      voiceWaveform: waveform,
      ...(replyTo?.messageId ? { replyTo } : {}),
      voiceStatus: 'uploading',
      localOnly: true,
      read: false,
      delivered: false,
      expiresAt: optimisticExpiresAt,
      createdAt,
    };

    const outboxItem: PendingVoiceOutboxItem = {
      messageId,
      peerId,
      voiceUri: uri,
      durationMs: Math.max(0, Math.round(durationMs || 0)),
      waveform,
      mimeType: 'audio/mp4',
      ...(replyTo?.messageId ? { replyTo } : {}),
      createdAt,
      status: 'queued',
      attempts: 0,
    };

    set((state) => {
      const cur = state.messagesByUser[peerId] || [];
      const nextList = [...cur, optimisticMsg];
      setCachedMessages(myId, peerId, nextList);
      return {
        messages: state.selectedUser?._id === peerId ? nextList : state.messages,
        messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, optimisticMsg, myId),
      };
    });

    // Fire durable outbox persist concurrently (0ms latency; cache.ts serializes upsert -> remove)
    queueVoiceOutboxItem(myId, outboxItem).catch(() => {});

    if (inFlightVoiceIds.has(messageId)) {
      return { success: true };
    }
    inFlightVoiceIds.add(messageId);
    try {
    const dataBase64 = readVoiceAsBase64(uri);
    if (!dataBase64) {
      await removeVoiceOutboxItem(myId, messageId);
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, voiceStatus: 'failed' }),
        get,
        set
      );
      return { success: false, message: 'Failed to read recorded audio file' };
    }

    const result = await dispatchVoiceReliable({
      peerId,
      messageId,
      durationMs,
      waveform,
      mimeType: 'audio/mp4',
      createdAt,
      dataBase64,
      replyTo,
    });

    if (result.error) {
      await queueVoiceOutboxItem(myId, {
        ...outboxItem,
        status: 'failed',
        errorMessage: result.error,
        attempts: 1,
      });
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, voiceStatus: 'failed', errorMessage: result.error }),
        get,
        set
      );
      useToastStore.getState().showToast(result.error, 'error');
      return { success: false, message: result.error };
    }

    if (result.delivered || result.serverQueued) {
      await removeVoiceOutboxItem(myId, messageId);
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({
          ...m,
          voiceStatus: 'sent',
          delivered: result.delivered ? true : m.delivered,
          errorMessage: undefined,
          ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
        }),
        get,
        set
      );
      return { success: true };
    }

    // Sender is offline — keep in persistent outbox & schedule exponential backoff auto-retry
    await queueVoiceOutboxItem(myId, {
      ...outboxItem,
      status: 'queued',
      attempts: 1,
    });
    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, voiceStatus: 'queued' }),
      get,
      set
    );
    scheduleVoiceOutboxRetry(2500, () => get().flushPendingVoices());
    return { success: true };
    } finally {
      inFlightVoiceIds.delete(messageId);
    }
  },

  retryVoiceMessage: async (messageId: string, peerId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId || !messageId || !peerId) {
      return { success: false, message: 'Unable to retry voice message' };
    }

    let list = get().messagesByUser[peerId];
    if ((!list || list.length === 0) && myId) {
      list = (await getCachedMessages<Message>(myId, peerId)) || [];
    }
    const target = list?.find((m) => m._id === messageId);
    const localUri = target?.voiceUri || messageId;
    if (!target || !hasLocalVoiceFile(localUri)) {
      useToastStore
        .getState()
        .showToast('Original voice file is no longer available on this device', 'error');
      return { success: false, message: 'Original file not found' };
    }

    const dataBase64 = readVoiceAsBase64(localUri);
    if (!dataBase64) {
      useToastStore.getState().showToast('Could not read original voice file', 'error');
      return { success: false, message: 'Failed to read audio' };
    }

    if (inFlightVoiceIds.has(messageId)) {
      return { success: true };
    }
    inFlightVoiceIds.add(messageId);
    try {
    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, voiceStatus: 'uploading', delivered: false, errorMessage: undefined }),
      get,
      set
    );

    const res = await dispatchVoiceReliable({
      peerId,
      messageId,
      durationMs: target.voiceDurationMs || 0,
      waveform: target.voiceWaveform || [],
      mimeType: 'audio/mp4',
      createdAt: target.createdAt || new Date().toISOString(),
      dataBase64,
      replyTo: target.replyTo || null,
    });

    if (res.delivered || res.serverQueued) {
      await removeVoiceOutboxItem(myId, messageId);
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({
          ...m,
          voiceStatus: 'sent',
          delivered: res.delivered ? true : m.delivered,
          errorMessage: undefined,
          ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
        }),
        get,
        set
      );
      useToastStore.getState().showToast('Voice message resent', 'success');
      return { success: true };
    }

    if (res.error) {
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, voiceStatus: 'failed', errorMessage: res.error }),
        get,
        set
      );
      useToastStore.getState().showToast(res.error, 'error');
      return { success: false, message: res.error };
    }

    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, voiceStatus: 'queued' }),
      get,
      set
    );
    await queueVoiceOutboxItem(myId, {
      messageId,
      peerId,
      voiceUri: localUri,
      durationMs: target.voiceDurationMs || 0,
      waveform: target.voiceWaveform || [],
      mimeType: 'audio/mp4',
      replyTo: target.replyTo || null,
      createdAt: target.createdAt || new Date().toISOString(),
      status: 'queued',
      attempts: 1,
    });
    scheduleVoiceOutboxRetry(2500, () => get().flushPendingVoices());
    useToastStore.getState().showToast('Queued to retry when online', 'info');
    return { success: true };
    } finally {
      inFlightVoiceIds.delete(messageId);
    }
  },

  deleteVoiceMessage: async (messageId: string, peerId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!messageId || !peerId) return;

    let list = get().messagesByUser[peerId];
    if ((!list || list.length === 0) && myId) {
      list = (await getCachedMessages<Message>(myId, peerId)) || [];
    }
    const base = list || [];
    const target = base.find((m) => m._id === messageId);
    if (target && myId && target.senderId !== myId) {
      useToastStore.getState().showToast('You can only delete your own messages', 'error');
      return;
    }
    if (target?.isDeleted) return;

    bumpPeerMutationEpoch(peerId);
    deleteLocalVoiceFile(target?.voiceUri || messageId);

    const isLocalDraft = messageId.startsWith('temp_');
    let nextToCache: Message[] | null = null;
    set((state) => {
      const curBase = state.messagesByUser[peerId]?.length
        ? state.messagesByUser[peerId]
        : base;
      const nextList = isLocalDraft
        ? curBase.filter((m) => m._id !== messageId)
        : curBase.map((m) => (m._id === messageId ? markMessageAsDeleted(m) : m));
      nextToCache = nextList;
      const latest = getLatestValidMessage(nextList);
      return {
        messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
        messages: state.selectedUser?._id === peerId ? nextList : state.messages,
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latest, myId),
      };
    });

    if (myId) {
      if (nextToCache) setCachedMessages(myId, peerId, nextToCache);
      await removeVoiceOutboxItem(myId, messageId);
    }

    if (isLocalDraft) return;

    // Delete cloud PendingVoice & broadcast tombstone to peer device
    const socket = useAuthStore.getState().socket;
    if (socket?.connected) {
      socket.emit('deleteVoiceMessage', { messageId, to: peerId });
    } else {
      axiosInstance
        .delete(`/messages/voice/${encodeURIComponent(messageId)}`, {
          params: { peerId },
        })
        .catch(() => {});
    }
  },

  flushPendingVoices: async () => {
    if (isFlushingVoiceOutbox) return;
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId) return;

    isFlushingVoiceOutbox = true;
    try {
      const outbox = await getPendingVoiceOutbox(myId);
      const queuedItems = outbox.filter((item) => item.status !== 'failed');
      if (queuedItems.length === 0) return;

      let anyRetryableFailed = false;
      let maxAttempts = 1;

      for (const item of queuedItems) {
        if (inFlightVoiceIds.has(item.messageId)) continue;
        inFlightVoiceIds.add(item.messageId);
        try {
        if (!hasLocalVoiceFile(item.voiceUri || item.messageId)) {
          await removeVoiceOutboxItem(myId, item.messageId);
          continue;
        }
        const dataBase64 = readVoiceAsBase64(item.voiceUri || item.messageId);
        if (!dataBase64) {
          await removeVoiceOutboxItem(myId, item.messageId);
          continue;
        }

        await patchPeerMessages(
          item.peerId,
          (m) => m._id === item.messageId,
          (m) => ({ ...m, voiceStatus: 'uploading', errorMessage: undefined }),
          get,
          set
        );

        const res = await dispatchVoiceReliable({
          peerId: item.peerId,
          messageId: item.messageId,
          durationMs: item.durationMs,
          waveform: item.waveform,
          mimeType: item.mimeType || 'audio/mp4',
          createdAt: item.createdAt,
          dataBase64,
          replyTo: item.replyTo || null,
        });

        if (res.delivered || res.serverQueued) {
          await removeVoiceOutboxItem(myId, item.messageId);
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({
              ...m,
              voiceStatus: 'sent',
              delivered: res.delivered ? true : m.delivered,
              errorMessage: undefined,
              ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
            }),
            get,
            set
          );
        } else if (res.error) {
          await queueVoiceOutboxItem(myId, {
            ...item,
            status: 'failed',
            errorMessage: res.error,
            attempts: (item.attempts || 0) + 1,
          });
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({ ...m, voiceStatus: 'failed', errorMessage: res.error }),
            get,
            set
          );
        } else {
          const nextAttempts = (item.attempts || 0) + 1;
          anyRetryableFailed = true;
          maxAttempts = Math.max(maxAttempts, nextAttempts);
          await queueVoiceOutboxItem(myId, {
            ...item,
            status: 'queued',
            attempts: nextAttempts,
          });
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({ ...m, voiceStatus: 'queued' }),
            get,
            set
          );
        }
        } finally {
          inFlightVoiceIds.delete(item.messageId);
        }
      }

      if (anyRetryableFailed && maxAttempts <= 5) {
        const backoffMs = Math.min(20000, 2000 * Math.pow(2, Math.min(maxAttempts - 1, 3)));
        scheduleVoiceOutboxRetry(backoffMs, () => get().flushPendingVoices());
      }
    } finally {
      isFlushingVoiceOutbox = false;
    }
  },

  ingestNativeBackgroundVoice: async (payload: NativeBackgroundVoicePayload) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId || !payload?.messageId || !payload?.senderId || !payload?.localUri) return;

    let parsedWaveform: number[] = [];
    if (typeof payload.waveform === 'string' && payload.waveform.trim()) {
      try {
        const arr = JSON.parse(payload.waveform);
        if (Array.isArray(arr)) parsedWaveform = arr;
      } catch {
        // ignore
      }
    }

    await ingestVoiceMessageIntoStore(
      {
        messageId: payload.messageId,
        senderId: payload.senderId,
        receiverId: myId,
        voiceUri: payload.localUri,
        durationMs: Number(payload.durationMs) || 0,
        waveform: parsedWaveform,
        createdAt: payload.createdAt || new Date().toISOString(),
        expiresAt: payload.expiresAt || null,
        delivered: true,
      },
      get,
      set
    );
  },

  hydrateBackgroundVoices: async () => {
    if (bgVoicesHydrateInFlight) return bgVoicesHydrateInFlight;
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId) return;
    const task = (async () => {
      const pending = await consumePendingBackgroundVoices();
      if (!pending || pending.length === 0) return;
      for (const item of pending) {
        await get().ingestNativeBackgroundVoice(item);
      }
    })();
    bgVoicesHydrateInFlight = task;
    try {
      await task;
    } finally {
      if (bgVoicesHydrateInFlight === task) {
        bgVoicesHydrateInFlight = null;
      }
    }
  },

  ingestNativeBackgroundMessage: async (payload: NativeBackgroundMessagePayload) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId) return;
    const bgMsg = nativeBackgroundPayloadToMessage(payload, myId);
    if (!bgMsg) return;
    const valid = filterExpiredMessages([bgMsg]);
    if (valid.length === 0) return;

    const peerId = bgMsg.senderId;
    bumpPeerMutationEpoch(peerId);

    if (bgMsg.image) {
      prefetchImageUrls([bgMsg.image]);
    }

    let diskSeed: Message[] | null = null;
    if (!hydratedFromDiskPeers.has(peerId)) {
      diskSeed = (await getCachedMessages<Message>(myId, peerId)) || [];
      hydratedFromDiskPeers.add(peerId);
    }

    let isViewingPeerNow = false;
    set((state) => {
      const currentMem = state.messagesByUser[peerId] || [];
      const baseList = diskSeed && diskSeed.length > 0
        ? mergeMessagesById(diskSeed, currentMem)
        : currentMem;
      const alreadyHadId = baseList.some((m) => m._id === bgMsg._id);
      const updatedList = mergeMessagesById(baseList, [bgMsg]);
      // Write immediately (`immediate = true`) so Android background freeze never delays persistence
      setCachedMessages(myId, peerId, updatedList, true);
      const latestValid = getLatestValidMessage(updatedList);
      const isViewingPeer = Boolean(state.selectedUser && state.selectedUser._id.toString() === peerId);
      const isActivelyViewing = Boolean(isViewingPeer && isChatterForegroundVisible());
      isViewingPeerNow = isActivelyViewing;

      const nextPeers =
        !state.conversationPeers[peerId] && payload.senderName
          ? {
              ...state.conversationPeers,
              [peerId]: {
                _id: peerId,
                fullName: payload.senderName,
                profilePic: payload.senderAvatar || '',
                isVerified: true,
              },
            }
          : state.conversationPeers;
      if (nextPeers !== state.conversationPeers) {
        setCachedConversationPeers(myId, nextPeers, true);
      }

      if (isActivelyViewing) {
        return {
          messages: updatedList,
          messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId, true, true),
          conversationPeers: nextPeers,
        };
      }

      const isNewUnseenBg = rememberIngestedBgId(bgMsg._id) && !alreadyHadId;
      if (isNewUnseenBg) {
        const nextUnread = {
          ...state.unreadCounts,
          [peerId]: (state.unreadCounts[peerId] || 0) + 1,
        };
        setCachedUnreadCounts(myId, nextUnread, true);
        return {
          ...(isViewingPeer ? { messages: updatedList } : {}),
          messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId, true, true),
          conversationPeers: nextPeers,
          unreadCounts: nextUnread,
        };
      }

      return {
        ...(isViewingPeer ? { messages: updatedList } : {}),
        messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId, true, true),
        conversationPeers: nextPeers,
      };
    });

    if (isViewingPeerNow) {
      get().markMessageAsRead(peerId, [bgMsg._id]);
    }
  },

  hydrateBackgroundMessages: async () => {
    if (bgMessagesHydrateInFlight) return bgMessagesHydrateInFlight;
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId) return;
    const task = (async () => {
      const pending = await consumePendingBackgroundMessages();
      if (!pending || pending.length === 0) return;
      for (const item of pending) {
        await get().ingestNativeBackgroundMessage(item);
      }
    })();
    bgMessagesHydrateInFlight = task;
    try {
      await task;
    } finally {
      if (bgMessagesHydrateInFlight === task) {
        bgMessagesHydrateInFlight = null;
      }
    }
  },

  setEditingMessage: (editingMessage) =>
    set((state) => ({
      editingMessage,
      replyingToMessage: editingMessage ? null : state.replyingToMessage,
    })),

  setReplyingToMessage: (replyingToMessage) =>
    set((state) => ({
      replyingToMessage,
      editingMessage: replyingToMessage ? null : state.editingMessage,
    })),

  editMessage: async (messageId: string, peerId: string, newText: string) => {
    const cleanText = newText.trim();
    const myId = useAuthStore.getState().authUser?._id;
    if (!messageId || !peerId || !cleanText || !myId) {
      return { success: false, message: 'Message text cannot be empty' };
    }

    let existingList = get().messagesByUser[peerId];
    if ((!existingList || existingList.length === 0) && myId) {
      existingList = (await getCachedMessages<Message>(myId, peerId)) || [];
    }
    const target = existingList?.find((m) => m._id === messageId);
    const prevText = target?.text;
    const prevIsEdited = target?.isEdited;
    const prevEditedAt = target?.editedAt;

    if (prevText === cleanText) {
      set({ editingMessage: null });
      return { success: true };
    }

    const editedAtIso = new Date().toISOString();
    bumpPeerMutationEpoch(peerId);
    set({ editingMessage: null });

    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, text: cleanText, isEdited: true, editedAt: editedAtIso }),
      get,
      set
    );

    const socket = useAuthStore.getState().socket;
    let ok = false;
    let errMessage = '';

    if (socket?.connected) {
      const sockRes = await new Promise<{ ok: boolean; message?: string } | null>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve(null);
          }
        }, 6000);
        socket.emit(
          'editMessage',
          { messageId, text: cleanText, to: peerId },
          (ack?: { ok?: boolean; message?: string }) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ ok: Boolean(ack?.ok), message: ack?.message });
          }
        );
      });
      if (sockRes) {
        ok = sockRes.ok;
        errMessage = sockRes.message || '';
      }
    }

    if (!ok && !errMessage) {
      try {
        const res = await axiosInstance.put(`/messages/edit/${encodeURIComponent(messageId)}`, {
          text: cleanText,
        });
        ok = Boolean(res.data?.ok);
      } catch (err: any) {
        errMessage = err?.response?.data?.message || 'Failed to edit message';
      }
    }

    if (!ok) {
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({
          ...m,
          text: prevText,
          isEdited: prevIsEdited,
          editedAt: prevEditedAt,
        }),
        get,
        set
      );
      useToastStore.getState().showToast(errMessage || 'Failed to edit message', 'error');
      return { success: false, message: errMessage || 'Failed to edit message' };
    }

    return { success: true };
  },

  deleteMessage: async (messageId: string, peerId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!messageId || !peerId) return;

    let list = get().messagesByUser[peerId];
    if ((!list || list.length === 0) && myId) {
      list = (await getCachedMessages<Message>(myId, peerId)) || [];
    }
    const base = list || [];
    const target = base.find((m) => m._id === messageId || m.localId === messageId);
    if (target && myId && target.senderId !== myId) {
      useToastStore.getState().showToast('You can only delete your own messages', 'error');
      return;
    }
    if (target?.isDeleted) return;
    if (target?.isVoice) {
      await get().deleteVoiceMessage(messageId, peerId);
      return;
    }

    bumpPeerMutationEpoch(peerId);

    const isLocalDraft = messageId.startsWith('temp_');
    let nextToCache: Message[] | null = null;
    set((state) => {
      const curBase = state.messagesByUser[peerId]?.length
        ? state.messagesByUser[peerId]
        : base;
      const nextList = isLocalDraft
        ? curBase.filter((m) => m._id !== messageId && m.localId !== messageId)
        : curBase.map((m) =>
            m._id === messageId || m.localId === messageId ? markMessageAsDeleted(m) : m
          );
      nextToCache = nextList;
      const latest = getLatestValidMessage(nextList);
      return {
        messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
        messages: state.selectedUser?._id === peerId ? nextList : state.messages,
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latest, myId),
        editingMessage: state.editingMessage?._id === messageId ? null : state.editingMessage,
        replyingToMessage:
          state.replyingToMessage?._id === messageId ? null : state.replyingToMessage,
      };
    });

    if (myId) {
      if (nextToCache) setCachedMessages(myId, peerId, nextToCache);
      await removePendingMessageOutboxItem(myId, target?.localId || messageId);
      await removeVoiceOutboxItem(myId, messageId);
      await removeStickerOutboxItem(myId, messageId);
    }

    if (isLocalDraft) return;

    const socket = useAuthStore.getState().socket;
    if (socket?.connected) {
      socket.emit('deleteMessage', { messageId, to: peerId });
    } else {
      axiosInstance
        .delete(`/messages/item/${encodeURIComponent(messageId)}`, {
          params: { peerId },
        })
        .catch(() => {});
    }
  },

  subscribeToMessages: () => {
    const socket = useAuthStore.getState().socket;
    if (!socket) return;

    socket.off('newMessage');
    socket.off('messageEdited');
    socket.off('messageDeleted');
    socket.off('newSticker');
    socket.off('stickerRequested');
    socket.off('stickerDelivered');
    socket.off('newVoiceMessage');
    socket.off('voiceDelivered');
    socket.off('voiceExpired');
    socket.off('voiceMessageDeleted');
    socket.off('messageDelivered');
    socket.off('disappearingUpdated');
    socket.off('messageRead');
    socket.off('messageReadSelf');
    socket.off('conversationCleared');
    socket.off('allConversationsCleared');
    socket.off('typing');
    socket.off('stopTyping');

    socket.on('newMessage', async (newMessage: Message) => {
      const myId = useAuthStore.getState().authUser?._id;
      const senderId = newMessage.senderId.toString();
      const receiverId = newMessage.receiverId?.toString() || '';
      const isFromMe = Boolean(myId && senderId === myId.toString());
      const peerId = isFromMe ? receiverId : senderId;
      if (!peerId) return;

      bumpPeerMutationEpoch(peerId);
      clearTypingTimeout(peerId);

      if (newMessage.image) {
        prefetchImageUrls([newMessage.image]);
      }

      if (!isFromMe) {
        clearTypingTimeout(peerId);
      }

      if (!isFromMe && newMessage._id && !newMessage._id.startsWith('temp_')) {
        socket.emit('ackDelivered', { to: senderId, messageIds: [newMessage._id] });
      }

      let diskSeed: Message[] | null = null;
      if (!get().messagesByUser[peerId] && myId) {
        diskSeed = (await getCachedMessages<Message>(myId, peerId)) || [];
      }

      let wasNewUnread = false;
      let cacheListToPersist: Message[] | null = null;
      let unreadToPersist: Record<string, number> | null = null;
      set((state) => {
        const baseList = state.messagesByUser[peerId] || diskSeed || [];
        const liveMsg: Message = {
          ...newMessage,
          clientCreatedAt: Date.now(),
          status: newMessage.read ? 'read' : newMessage.delivered ? 'delivered' : 'sent',
        };
        const alreadyHadId = baseList.some(
          (m) =>
            m._id === newMessage._id ||
            (newMessage.localId && (m.localId === newMessage.localId || m._id === newMessage.localId))
        );
        const updatedList = mergeMessagesById(baseList, [liveMsg]);
        cacheListToPersist = updatedList;

        const latestValid = getLatestValidMessage(updatedList);
        const isViewingPeer = Boolean(state.selectedUser && state.selectedUser._id.toString() === peerId);
        const isActivelyViewing = Boolean(isViewingPeer && isChatterForegroundVisible());

        if (isActivelyViewing) {
          return {
            messages: updatedList,
            messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
            lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
            ...(isFromMe
              ? {}
              : {
                  isTyping: false,
                  typingActivity: null,
                  typingUsers: { ...state.typingUsers, [peerId]: false },
                  typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
                }),
          };
        }

        if (!isFromMe && !alreadyHadId && !newMessage.read) {
          wasNewUnread = true;
          const nextUnread = {
            ...state.unreadCounts,
            [peerId]: (state.unreadCounts[peerId] || 0) + 1,
          };
          unreadToPersist = nextUnread;
          return {
            ...(isViewingPeer ? { messages: updatedList } : {}),
            messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
            lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
            unreadCounts: nextUnread,
            typingUsers: { ...state.typingUsers, [peerId]: false },
            typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
          };
        }

        return {
          ...(isViewingPeer ? { messages: updatedList } : {}),
          messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
        };
      });

      if (myId && (cacheListToPersist || unreadToPersist)) {
        const listCopy = cacheListToPersist;
        const unreadCopy = unreadToPersist;
        setTimeout(() => {
          if (listCopy) setCachedMessages(myId, peerId, listCopy);
          if (unreadCopy) setCachedUnreadCounts(myId, unreadCopy);
        }, 0);
      }

      const activeSelected = get().selectedUser;
      if (
        activeSelected &&
        activeSelected._id.toString() === peerId &&
        !isFromMe &&
        !newMessage.read &&
        newMessage._id &&
        isChatterForegroundVisible()
      ) {
        get().markMessageAsRead(activeSelected._id, [newMessage._id]);
      }

      if (wasNewUnread || !isFromMe) {
        try {
          const { useFriendsStore } = require('./useFriendsStore');
          const known =
            Boolean(get().conversationPeers[peerId]) ||
            get().users.some((u) => u._id === peerId) ||
            useFriendsStore.getState().friends.some((f: ChatUser) => f._id === peerId);
          if (!known) {
            useFriendsStore.getState().getFriends(true);
            get().fetchUnreadCounts();
          }
        } catch {
          // ignore
        }
      }
    });

    socket.on('messageReadSelf', ({ peerId }: { peerId?: string }) => {
      const pId = peerId?.toString();
      if (!pId) return;
      const myId = useAuthStore.getState().authUser?._id;
      if ((get().unreadCounts[pId] || 0) === 0) return;
      set((state) => {
        const nextUnread = { ...state.unreadCounts, [pId]: 0 };
        if (myId) setCachedUnreadCounts(myId, nextUnread);
        return { unreadCounts: nextUnread };
      });
    });

    socket.on(
      'messageRead',
      async ({
        readerId,
        messages: readMessages = [],
        messageIds = [],
      }: {
        readerId: string;
        messages?: Array<{ _id?: string } | string>;
        messageIds?: string[];
      }) => {
        const rId = readerId?.toString();
        if (!rId) return;

        const collectedIds = [
          ...readMessages.map((r) => (typeof r === 'string' ? r : r?._id?.toString())),
          ...messageIds.map((id) => id?.toString()),
        ].filter((id): id is string => Boolean(id));

        if (collectedIds.length === 0) return;
        rememberReadIds(collectedIds);
        const readSet = new Set(collectedIds);

        const myId = useAuthStore.getState().authUser?._id;
        let diskSeed: Message[] | null = null;
        if ((!get().messagesByUser[rId] || get().messagesByUser[rId].length === 0) && myId) {
          diskSeed = (await getCachedMessages<Message>(myId, rId)) || [];
        }

        let updatedToCache: Message[] | null = null;
        set((state) => {
          const peerMessages = state.messagesByUser[rId]?.length
            ? state.messagesByUser[rId]
            : diskSeed || [];
          if (peerMessages.length > 0) {
            let changed = false;
            const updated = peerMessages.map((msg) => {
              if (readSet.has(msg._id?.toString()) && (!msg.read || !msg.delivered)) {
                changed = true;
                return { ...msg, read: true, delivered: true, status: 'read' as const };
              }
              return msg;
            });
            if (!changed) return state;
            updatedToCache = updated;
            const latest = getLatestValidMessage(updated);
            const curLast = state.lastMessageByUser[rId];
            const patchedLast =
              latest ||
              (curLast && readSet.has(curLast._id?.toString())
                ? { ...curLast, read: true, delivered: true, status: 'read' as const }
                : curLast);
            return {
              messagesByUser: { ...state.messagesByUser, [rId]: updated },
              messages: state.selectedUser?._id?.toString() === rId ? updated : state.messages,
              ...(patchedLast
                ? { lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, rId, patchedLast, myId) }
                : {}),
            };
          }

          const curLast = state.lastMessageByUser[rId];
          if (curLast && readSet.has(curLast._id?.toString()) && !curLast.read) {
            return {
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                rId,
                { ...curLast, read: true, delivered: true, status: 'read' as const },
                myId
              ),
            };
          }
          return state;
        });
        if (myId && updatedToCache) {
          setCachedMessages(myId, rId, updatedToCache);
        }
      }
    );

    socket.on(
      'typing',
      ({ from, activity }: { from: string; activity?: 'typing' | 'recording' }) => {
        if (!from) return;
        const fromId = from.toString();
        const act: 'typing' | 'recording' = activity === 'recording' ? 'recording' : 'typing';
        clearTypingTimeout(fromId);
        const timer = setTimeout(() => {
          typingTimeoutsByPeer.delete(fromId);
          set((state) => {
            if (!state.typingUsers[fromId] && !state.typingActivityByUser[fromId]) return state;
            return {
              typingUsers: { ...state.typingUsers, [fromId]: false },
              typingActivityByUser: { ...state.typingActivityByUser, [fromId]: false },
              ...(state.selectedUser?._id === fromId
                ? { isTyping: false, typingActivity: null }
                : {}),
            };
          });
        }, 4500);
        typingTimeoutsByPeer.set(fromId, timer);

        set((state) => {
          const isSelected = state.selectedUser?._id === fromId;
          if (
            state.typingUsers[fromId] === true &&
            state.typingActivityByUser[fromId] === act &&
            (!isSelected || (state.isTyping === true && state.typingActivity === act))
          ) {
            return state;
          }
          return {
            typingUsers: { ...state.typingUsers, [fromId]: true },
            typingActivityByUser: { ...state.typingActivityByUser, [fromId]: act },
            ...(isSelected ? { isTyping: true, typingActivity: act } : {}),
          };
        });
      }
    );

    socket.on('stopTyping', ({ from }: { from: string }) => {
      if (!from) return;
      const fromId = from.toString();
      clearTypingTimeout(fromId);
      set((state) => {
        const isSelected = state.selectedUser?._id === fromId;
        if (!state.typingUsers[fromId] && !state.typingActivityByUser[fromId] && (!isSelected || !state.isTyping)) {
          return state;
        }
        return {
          typingUsers: { ...state.typingUsers, [fromId]: false },
          typingActivityByUser: { ...state.typingActivityByUser, [fromId]: false },
          ...(isSelected ? { isTyping: false, typingActivity: null } : {}),
        };
      });
    });

    socket.on('messageDelivered', async ({ messageIds = [] }: { messageIds?: string[] }) => {
      const cleanIds = (Array.isArray(messageIds) ? messageIds : [])
        .map((id) => id?.toString())
        .filter((id): id is string => Boolean(id));
      const idSet = new Set(cleanIds);
      if (idSet.size === 0) return;
      rememberDeliveredIds(cleanIds);

      const myId = useAuthStore.getState().authUser?._id;
      const toCachePeers: Array<[string, Message[]]> = [];
      let lastMapToCache: Record<string, Message> | null = null;

      set((state) => {
        const nextByUser: Record<string, Message[]> = {};
        let nextLastByUser = state.lastMessageByUser;
        let anyChanged = false;
        let lastMapChanged = false;

        for (const [peerId, list] of Object.entries(state.messagesByUser)) {
          if (!Array.isArray(list)) continue;
          let peerChanged = false;
          const updated = list.map((m) => {
            if (idSet.has(m._id?.toString()) && !m.delivered) {
              peerChanged = true;
              return { ...m, delivered: true, status: m.read ? ('read' as const) : ('delivered' as const) };
            }
            return m;
          });
          nextByUser[peerId] = updated;
          if (peerChanged) {
            anyChanged = true;
            toCachePeers.push([peerId, updated]);
          }
        }

        for (const [peerId, lastMsg] of Object.entries(state.lastMessageByUser)) {
          if (lastMsg && idSet.has(lastMsg._id?.toString()) && !lastMsg.delivered) {
            if (!lastMapChanged) {
              nextLastByUser = { ...state.lastMessageByUser };
              lastMapChanged = true;
            }
            nextLastByUser[peerId] = {
              ...lastMsg,
              delivered: true,
              status: lastMsg.read ? 'read' : 'delivered',
            };
          }
        }

        if (!anyChanged && !lastMapChanged) return state;
        if (lastMapChanged) lastMapToCache = nextLastByUser;
        const activeId = state.selectedUser?._id;
        return {
          messagesByUser: anyChanged ? nextByUser : state.messagesByUser,
          lastMessageByUser: lastMapChanged ? nextLastByUser : state.lastMessageByUser,
          messages:
            anyChanged && activeId && nextByUser[activeId]
              ? nextByUser[activeId]
              : state.messages.map((m) =>
                  idSet.has(m._id?.toString()) && !m.delivered
                    ? { ...m, delivered: true, status: m.read ? ('read' as const) : ('delivered' as const) }
                    : m
                ),
        };
      });

      if (myId) {
        for (const [pid, list] of toCachePeers) {
          setCachedMessages(myId, pid, list);
        }
        if (lastMapToCache) {
          setCachedLastMessages(myId, lastMapToCache);
        }
      }
    });

    socket.on(
      'disappearingUpdated',
      ({
        peerId,
        userId,
        disappearAfterMs,
      }: {
        peerId?: string;
        userId?: string;
        disappearAfterMs?: number;
      }) => {
        const targetPeerId = peerId || userId;
        if (!targetPeerId || typeof disappearAfterMs !== 'number') return;
        set((state) => ({
          disappearAfterMsByUser: {
            ...state.disappearAfterMsByUser,
            [targetPeerId.toString()]: disappearAfterMs,
          },
        }));
      }
    );

    socket.on(
      'allConversationsCleared',
      async ({ clearedAt }: { clearedAt?: string }) => {
        const serverMs = clearedAt ? new Date(clearedAt).getTime() : NaN;
        const effectiveCutoffIso = new Date(
          Number.isNaN(serverMs) ? Date.now() : Math.max(serverMs, Date.now())
        ).toISOString();
        await get().clearAllChatsLocal(effectiveCutoffIso);
      }
    );

    socket.on(
      'conversationCleared',
      async ({ peerId, clearedAt }: { peerId: string; clearedAt?: string }) => {
        if (!peerId) return;
        const pId = peerId.toString();
        const serverMs = clearedAt ? new Date(clearedAt).getTime() : NaN;
        const effectiveCutoffIso = new Date(
          Number.isNaN(serverMs) ? Date.now() : Math.max(serverMs, Date.now())
        ).toISOString();

        const myId = useAuthStore.getState().authUser?._id;
        contiguousSeqByPeer.delete(pId);
        if (myId) {
          await removePendingOutboxItemsForPeer(myId, pId);
        }
        await applyConversationClear(pId, effectiveCutoffIso, get, set, true);
      }
    );

    socket.on(
      'newSticker',
      async (
        incoming: Message & { dataBase64?: string; stickerUrl?: string; stickerHash: string }
      ) => {
        const myId = useAuthStore.getState().authUser?._id;
        const senderId = incoming.senderId?.toString();
        const receiverId = incoming.receiverId?.toString() || '';
        const isFromMe = Boolean(myId && senderId === myId.toString());
        const peerId = isFromMe ? receiverId : senderId;
        if (!peerId || !incoming.stickerHash) return;

        bumpPeerMutationEpoch(peerId);
        clearTypingTimeout(peerId);

        const existingLocalUri = resolveLocalStickerUri(incoming.stickerHash);
        const alreadyOnDevice = Boolean(existingLocalUri);
        const isRetryPayload = incoming._id?.startsWith('stk_retry_');
        const receivedAt = Date.now();

        const { dataBase64, stickerUrl, ...rest } = incoming;
        const cleanDataBase64 = dataBase64?.replace(/^data:[^;]+;base64,/, '')?.trim();
        const instantDataUri =
          !existingLocalUri && cleanDataBase64
            ? `data:${cleanDataBase64.startsWith('iVBORw') ? 'image/png' : 'image/webp'};base64,${cleanDataBase64}`
            : null;
        const previewUri = existingLocalUri || instantDataUri || undefined;

        let diskSeed: Message[] | null = null;
        if ((!get().messagesByUser[peerId] || get().messagesByUser[peerId].length === 0) && myId) {
          diskSeed = (await getCachedMessages<Message>(myId, peerId)) || [];
        }

        const initialMsg: Message = {
          ...rest,
          isSticker: true,
          stickerHash: incoming.stickerHash,
          ...(previewUri ? { stickerUri: previewUri } : {}),
          stickerStatus: alreadyOnDevice || Boolean(instantDataUri) ? 'sent' : 'downloading',
          localOnly: true,
          delivered: Boolean(incoming.delivered),
          expiresAt: incoming.expiresAt || null,
          clientCreatedAt: receivedAt,
        };

        const ackStickerReceipt = () => {
          if (isFromMe) return;
          socket.emit('stickerDelivered', {
            to: senderId,
            messageId: incoming._id,
            stickerHash: incoming.stickerHash,
          });
          const activePeerId = get().selectedUser?._id?.toString();
          if (activePeerId === peerId && isChatterForegroundVisible()) {
            get().markMessageAsRead(activePeerId, [incoming._id]);
          }
        };

        if (!isFromMe) {
          clearTypingTimeout(peerId);
        }

        let updatedListSnapshot: Message[] = [];
        set((state) => {
          const baseList = state.messagesByUser[peerId]?.length
            ? state.messagesByUser[peerId]
            : diskSeed || [];
          const waitingMatchIdx = isRetryPayload
            ? baseList.findIndex(
                (m) => m.stickerHash === incoming.stickerHash && !m.stickerUri
              )
            : baseList.findIndex((m) => m._id === incoming._id);

          const updatedList =
            waitingMatchIdx !== -1
              ? baseList.map((m, idx) =>
                  idx === waitingMatchIdx
                    ? {
                        ...m,
                        ...initialMsg,
                        _id: m._id,
                        stickerUri: previewUri || m.stickerUri,
                        localId: m.localId,
                        clientCreatedAt: m.clientCreatedAt,
                      }
                    : m
                )
              : mergeMessagesById(baseList, [initialMsg]);

          updatedListSnapshot = updatedList;
          const isViewing = Boolean(state.selectedUser && state.selectedUser._id.toString() === peerId);
          const isActivelyViewing = Boolean(isViewing && isChatterForegroundVisible());
          const latestValidSticker = getLatestValidMessage(updatedList);

          if (isActivelyViewing) {
            return {
              messages: updatedList,
              messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                peerId,
                latestValidSticker,
                myId
              ),
              ...(isFromMe
                ? {}
                : {
                    isTyping: false,
                    typingActivity: null,
                    typingUsers: { ...state.typingUsers, [peerId]: false },
                    typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
                  }),
            };
          }
          if (!isFromMe && waitingMatchIdx === -1) {
            const nextUnread = {
              ...state.unreadCounts,
              [peerId]: (state.unreadCounts[peerId] || 0) + 1,
            };
            if (myId) setCachedUnreadCounts(myId, nextUnread);
            return {
              ...(isViewing ? { messages: updatedList } : {}),
              messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                peerId,
                latestValidSticker,
                myId
              ),
              unreadCounts: nextUnread,
              typingUsers: { ...state.typingUsers, [peerId]: false },
              typingActivityByUser: { ...state.typingActivityByUser, [peerId]: false },
            };
          }
          return {
            ...(isViewing ? { messages: updatedList } : {}),
            messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
            lastMessageByUser: withUpdatedLastMessage(
              state.lastMessageByUser,
              peerId,
              latestValidSticker,
              myId
            ),
          };
        });

        const updatedList = updatedListSnapshot;

        try {
          const { useFriendsStore } = require('./useFriendsStore');
          const known =
            Boolean(get().conversationPeers[peerId]) ||
            get().users.some((u) => u._id === peerId) ||
            useFriendsStore.getState().friends.some((f: ChatUser) => f._id === peerId);
          if (!known) {
            useFriendsStore.getState().getFriends(true);
            get().fetchUnreadCounts();
          }
        } catch {
          // ignore
        }

        // Atomic ACK: ONLY acknowledge stickerDelivered once bytes are confirmed on device disk!
        if (alreadyOnDevice) {
          if (!isFromMe) {
            markStickerHashKnownByPeer(peerId, incoming.stickerHash, myId);
            ackStickerReceipt();
          }
          if (myId) setCachedMessages(myId, peerId, updatedList);
          return;
        }

        let resolvedBase64 = dataBase64 || null;
        if (!resolvedBase64 && stickerUrl) {
          resolvedBase64 = await downloadStickerAsBase64(stickerUrl);
        }

        if (resolvedBase64) {
          const savedUri = await saveReceivedSticker(incoming.stickerHash, resolvedBase64);
          if (!isFromMe) {
            markStickerHashKnownByPeer(peerId, incoming.stickerHash, myId);
          }
          patchPeerMessages(
            peerId,
            (m) =>
              m._id === incoming._id ||
              (m.stickerHash === incoming.stickerHash && !m.stickerUri),
            (m) => ({
              ...m,
              ...(savedUri ? { stickerUri: savedUri } : {}),
              stickerStatus: 'sent',
            }),
            get,
            set
          );
          if (!isFromMe && savedUri) {
            ackStickerReceipt();
          }
        } else if (!isFromMe) {
          if (myId) setCachedMessages(myId, peerId, updatedList);
          socket.emit('requestSticker', {
            to: senderId,
            messageId: incoming._id,
            stickerHash: incoming.stickerHash,
          });
        }
      }
    );

    socket.on(
      'stickerRequested',
      async ({
        from,
        messageId,
        stickerHash,
      }: {
        from: string;
        messageId?: string;
        stickerHash: string;
      }) => {
        if (!from || !stickerHash) return;
        const dataBase64 = await readStickerBase64(stickerHash);
        if (!dataBase64) return;

        await dispatchStickerReliable({
          peerId: from.toString(),
          messageId: messageId || `stk_retry_${Date.now()}`,
          stickerHash,
          createdAt: new Date().toISOString(),
          dataBase64,
        });
      }
    );

    socket.on(
      'stickerDelivered',
      async ({
        peerId,
        messageId,
        stickerHash,
      }: {
        peerId: string;
        messageId: string;
        stickerHash?: string;
      }) => {
        const myIdForHash = useAuthStore.getState().authUser?._id;
        if (peerId && stickerHash) {
          markStickerHashKnownByPeer(peerId.toString(), stickerHash, myIdForHash);
        }
        if (peerId && messageId) {
          await patchPeerMessages(
            peerId.toString(),
            (m) => m._id === messageId && !m.delivered,
            (m) => ({ ...m, delivered: true }),
            get,
            set
          );
        }
        const myId = useAuthStore.getState().authUser?._id;
        if (myId && messageId) {
          const outbox = await getPendingStickerOutbox(myId);
          const filtered = outbox.filter((x) => x.messageId !== messageId);
          if (filtered.length !== outbox.length) {
            await setPendingStickerOutbox(myId, filtered);
          }
        }
      }
    );

    socket.on(
      'newVoiceMessage',
      async (
        incoming: Message & {
          dataBase64?: string;
          voiceDurationMs?: number;
          voiceWaveform?: number[];
        }
      ) => {
        const myId = useAuthStore.getState().authUser?._id;
        const senderId = incoming.senderId?.toString();
        const receiverId = incoming.receiverId?.toString() || myId?.toString() || '';
        const isFromMe = Boolean(myId && senderId === myId.toString());
        if (!senderId || !incoming._id) return;

        let localUri = incoming.voiceUri || '';
        if (incoming.dataBase64) {
          const saved = saveVoiceFromBase64(incoming._id, incoming.dataBase64);
          if (saved) localUri = saved;
        }
        if (!localUri) return;

        await ingestVoiceMessageIntoStore(
          {
            messageId: incoming._id,
            senderId,
            receiverId,
            voiceUri: localUri,
            durationMs: incoming.voiceDurationMs || 0,
            waveform: incoming.voiceWaveform || [],
            replyTo: incoming.replyTo || null,
            createdAt: incoming.createdAt || new Date().toISOString(),
            expiresAt: incoming.expiresAt || null,
            delivered: true,
          },
          get,
          set
        );

        // Immediately ACK so server deletes cloud PendingVoice copy & notifies sender
        if (!isFromMe) {
          socket.emit('voiceDelivered', {
            to: senderId,
            messageId: incoming._id,
          });
        }
      }
    );

    socket.on(
      'voiceDelivered',
      async ({ peerId, messageId }: { peerId: string; messageId: string }) => {
        if (!peerId || !messageId) return;
        await patchPeerMessages(
          peerId.toString(),
          (m) => m._id === messageId,
          (m) => ({ ...m, delivered: true, voiceStatus: 'sent' }),
          get,
          set
        );
        const myId = useAuthStore.getState().authUser?._id;
        if (myId) {
          await removeVoiceOutboxItem(myId, messageId);
        }
      }
    );

    socket.on(
      'voiceExpired',
      async ({ peerId, messageId }: { peerId: string; messageId: string }) => {
        if (!peerId || !messageId) return;
        await patchPeerMessages(
          peerId.toString(),
          (m) => m._id === messageId && !m.delivered,
          (m) => ({ ...m, delivered: false, voiceStatus: 'expired' }),
          get,
          set
        );
      }
    );

    socket.on(
      'voiceMessageDeleted',
      async ({ peerId, messageId, deletedAt }: { peerId: string; messageId: string; deletedAt?: string }) => {
        if (!peerId || !messageId) return;
        const pId = peerId.toString();
        const myId = useAuthStore.getState().authUser?._id;
        bumpPeerMutationEpoch(pId);

        let diskSeed: Message[] | null = null;
        if ((!get().messagesByUser[pId] || get().messagesByUser[pId].length === 0) && myId) {
          diskSeed = (await getCachedMessages<Message>(myId, pId)) || [];
        }

        let voiceUriToDelete: string = messageId;
        let nextToCache: Message[] | null = null;
        set((state) => {
          const base = state.messagesByUser[pId]?.length ? state.messagesByUser[pId] : diskSeed || [];
          const target = base.find((m) => m._id === messageId);
          if (target?.voiceUri) voiceUriToDelete = target.voiceUri;
          const nextList = base.map((m) =>
            m._id === messageId ? markMessageAsDeleted(m, deletedAt) : m
          );
          nextToCache = nextList;
          const latest = getLatestValidMessage(nextList);
          return {
            messagesByUser: { ...state.messagesByUser, [pId]: nextList },
            messages: state.selectedUser?._id === pId ? nextList : state.messages,
            lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, pId, latest, myId),
          };
        });
        deleteLocalVoiceFile(voiceUriToDelete);
        if (myId) {
          if (nextToCache) setCachedMessages(myId, pId, nextToCache);
          await removeVoiceOutboxItem(myId, messageId);
        }
      }
    );

    socket.on(
      'messageEdited',
      async ({
        peerId,
        messageId,
        text,
        editedAt,
      }: {
        peerId: string;
        messageId: string;
        text: string;
        editedAt?: string;
      }) => {
        if (!peerId || !messageId || typeof text !== 'string') return;
        await patchPeerMessages(
          peerId.toString(),
          (m) => m._id === messageId,
          (m) => ({
            ...m,
            text,
            isEdited: true,
            editedAt: editedAt || new Date().toISOString(),
          }),
          get,
          set
        );
      }
    );

    socket.on(
      'messageDeleted',
      async ({ peerId, messageId, deletedAt }: { peerId: string; messageId: string; deletedAt?: string }) => {
        if (!peerId || !messageId) return;
        const pId = peerId.toString();
        const myId = useAuthStore.getState().authUser?._id;
        bumpPeerMutationEpoch(pId);

        let diskSeed: Message[] | null = null;
        if ((!get().messagesByUser[pId] || get().messagesByUser[pId].length === 0) && myId) {
          diskSeed = (await getCachedMessages<Message>(myId, pId)) || [];
        }

        let voiceUriToDelete: string | null = null;
        let nextToCache: Message[] | null = null;
        set((state) => {
          const base = state.messagesByUser[pId]?.length ? state.messagesByUser[pId] : diskSeed || [];
          const target = base.find((m) => m._id === messageId || m.localId === messageId);
          if (target?.isVoice) {
            voiceUriToDelete = target.voiceUri || messageId;
          }
          const nextList = base.map((m) =>
            m._id === messageId || m.localId === messageId
              ? markMessageAsDeleted(m, deletedAt)
              : m
          );
          nextToCache = nextList;
          const latest = getLatestValidMessage(nextList);
          return {
            messagesByUser: { ...state.messagesByUser, [pId]: nextList },
            messages: state.selectedUser?._id === pId ? nextList : state.messages,
            lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, pId, latest, myId),
            editingMessage: state.editingMessage?._id === messageId ? null : state.editingMessage,
            replyingToMessage:
              state.replyingToMessage?._id === messageId ? null : state.replyingToMessage,
          };
        });
        if (voiceUriToDelete) {
          deleteLocalVoiceFile(voiceUriToDelete);
        }
        if (myId) {
          if (nextToCache) setCachedMessages(myId, pId, nextToCache);
          await removeVoiceOutboxItem(myId, messageId);
          await removeStickerOutboxItem(myId, messageId);
        }
      }
    );

    if (socket.connected) {
      socket.emit('syncPendingStickers');
      socket.emit('syncPendingVoices');
    }
  },

  unSubscribeFromMessages: () => {
    const socket = useAuthStore.getState().socket;
    if (!socket) return;
    socket.off('newMessage');
    socket.off('messageEdited');
    socket.off('messageDeleted');
    socket.off('newSticker');
    socket.off('stickerRequested');
    socket.off('stickerDelivered');
    socket.off('newVoiceMessage');
    socket.off('voiceDelivered');
    socket.off('voiceExpired');
    socket.off('voiceMessageDeleted');
    socket.off('messageDelivered');
    socket.off('disappearingUpdated');
    socket.off('messageRead');
    socket.off('messageReadSelf');
    socket.off('conversationCleared');
    socket.off('allConversationsCleared');
    socket.off('typing');
    socket.off('stopTyping');
  },

  prewarmRecentChatsFromCache: async (peerIds: string[]) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId || peerIds.length === 0) return;
    const currentMap = get().messagesByUser;
    const missing = peerIds
      .filter((pid) => pid && (!currentMap[pid] || currentMap[pid].length === 0))
      .slice(0, 5);
    if (missing.length === 0) return;

    const loaded: Record<string, Message[]> = {};
    for (const pid of missing) {
      try {
        const disk = await getCachedMessages<Message>(myId, pid);
        if (disk && disk.length > 0) {
          const valid = filterExpiredMessages(disk);
          if (valid.length > 0) {
            loaded[pid] = valid;
          }
        }
      } catch {
        // ignore cache read error
      }
    }
    const keys = Object.keys(loaded);
    if (keys.length === 0) return;
    set((state) => {
      const nextByUser = { ...state.messagesByUser };
      let changed = false;
      for (const pid of keys) {
        if (!nextByUser[pid] || nextByUser[pid].length === 0) {
          nextByUser[pid] = loaded[pid];
          changed = true;
        }
      }
      return changed ? { messagesByUser: nextByUser } : state;
    });
  },

  setSelectedUser: (selectedUser) => {
    const peerId = selectedUser?._id;
    if (peerId) {
      clearNativeChatNotifications(peerId);
    }
    const peerMessages = peerId ? get().messagesByUser[peerId] || [] : [];
    const peerTyping = peerId ? Boolean(get().typingUsers[peerId]) : false;
    const peerAct = peerId ? get().typingActivityByUser[peerId] || null : null;
    set({
      selectedUser,
      isTyping: peerTyping,
      typingActivity: peerTyping ? (peerAct || 'typing') : null,
      messages: peerMessages,
      isMessagesLoading: false,
      editingMessage: null,
      replyingToMessage: null,
    });
  },

  deleteAllMessages: async (userId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    bumpPeerMutationEpoch(userId);

    // Delete all local .m4a voice files for this chat from device storage
    const memList = get().messagesByUser[userId] || [];
    for (const msg of memList) {
      if (msg.isVoice) deleteLocalVoiceFile(msg.voiceUri || msg._id);
    }
    if (myId) {
      const cached = (await getCachedMessages<Message>(myId, userId)) || [];
      for (const msg of cached) {
        if (msg.isVoice) deleteLocalVoiceFile(msg.voiceUri || msg._id);
      }
    }

    set((state) => {
      const nextUnread = { ...state.unreadCounts, [userId]: 0 };
      if (myId) setCachedUnreadCounts(myId, nextUnread);
      return {
        messages: state.selectedUser?._id === userId ? [] : state.messages,
        messagesByUser: { ...state.messagesByUser, [userId]: [] },
        lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, userId, null, myId),
        hasMoreOlderByUser: { ...state.hasMoreOlderByUser, [userId]: false },
        unreadCounts: nextUnread,
      };
    });
    contiguousSeqByPeer.delete(userId);
    if (myId) {
      setCachedMessages(myId, userId, []);
      await removePendingOutboxItemsForPeer(myId, userId);
    }

    try {
      await axiosInstance.delete(`/messages/deleteAll/${userId}`);
    } catch {
      await get().getMessages(userId, true);
    }
  },

  fetchUnreadCounts: async () => {
    if (unreadFetchInFlight) return unreadFetchInFlight;
    if (Date.now() - lastUnreadFetchedAtMs < 1500) return;

    const myId = useAuthStore.getState().authUser?._id;
    const globalEpochAtStart = globalChatMutationEpoch;
    const peerEpochAtStart = new Map(chatMutationEpochByPeer);

    const task = (async () => {
    try {
      const res = await axiosInstance.get('/messages/unreadcounts', {
        params: { includeClears: '1', includeLastMessages: '1' },
      });
      lastUnreadFetchedAtMs = Date.now();
      if (globalChatMutationEpoch !== globalEpochAtStart) return;

      const payload = res.data as
        | Array<{ _id: string; count: number }>
        | {
            counts: Array<{ _id: string; count: number }>;
            clears?: Record<string, string>;
            disappears?: Record<string, number>;
            blockedPeerIds?: string[];
            lastMessages?: Record<string, Message>;
            peers?: Record<string, ChatUser>;
            serverNow?: string;
          };

      if (!Array.isArray(payload) && Array.isArray(payload.blockedPeerIds)) {
        useAuthStore.getState().syncBlockedPeerIds(payload.blockedPeerIds);
      }

      const countsList = Array.isArray(payload) ? payload : payload.counts || [];
      const clears = Array.isArray(payload) ? {} : payload.clears || {};
      const disappears = Array.isArray(payload) ? {} : payload.disappears || {};
      const serverLastMessages = !Array.isArray(payload) ? payload.lastMessages : undefined;
      const serverPeers = !Array.isArray(payload) ? payload.peers : undefined;
      const serverNow = Array.isArray(payload) ? null : payload.serverNow || null;
      syncServerClock(serverNow);

      // Record peers mutated locally while this HTTP call was in flight
      const mutatedDuringRequest = new Set<string>();
      for (const [pid, epochNow] of chatMutationEpochByPeer.entries()) {
        if (epochNow !== (peerEpochAtStart.get(pid) || 0)) {
          mutatedDuringRequest.add(pid);
        }
      }

      const localCutoffMsByPeer: Record<string, number> = {};
      if (clears) {
        for (const [peerId, clearedAt] of Object.entries(clears)) {
          if (clearedAt && !mutatedDuringRequest.has(peerId)) {
            const localCutoff = toLocalCutoffIso(clearedAt, serverNow) || clearedAt;
            const ms = new Date(localCutoff).getTime();
            if (!Number.isNaN(ms)) localCutoffMsByPeer[peerId] = ms;
            await applyConversationClear(peerId, localCutoff, get, set);
          }
        }
      }

      const countMap: Record<string, number> = {};
      countsList.forEach((item) => {
        countMap[item._id] = item.count;
      });
      for (const pid of mutatedDuringRequest) {
        if ((get().unreadCounts[pid] || 0) === 0) {
          delete countMap[pid];
        } else {
          countMap[pid] = get().unreadCounts[pid];
        }
      }

      if (serverPeers && typeof serverPeers === 'object') {
        const peerList = Object.values(serverPeers);
        if (peerList.length > 0) {
          prefetchImageUrls(peerList.map((u) => u.profilePic));
          try {
            const { usePrivacyStore } = require('./usePrivacyStore');
            usePrivacyStore.getState().setPeerPrivacyBatch(peerList);
          } catch {
            // ignore
          }
        }
      }

      const now = getEffectiveNowMs();
      const currentStateLast = get().lastMessageByUser;
      const nextLastMessages: Record<string, Message> = {};

      for (const [peerId, localMsg] of Object.entries(currentStateLast)) {
        if (!localMsg) continue;
        if (localMsg.expiresAt && new Date(localMsg.expiresAt).getTime() <= now) continue;
        const clearCutoffMs = localCutoffMsByPeer[peerId];
        if (
          clearCutoffMs &&
          !localMsg._id.startsWith('temp_') &&
          getMessageTimeMs(localMsg) <= clearCutoffMs
        ) {
          continue;
        }
        if (serverLastMessages && !mutatedDuringRequest.has(peerId)) {
          const serverMsg = serverLastMessages[peerId];
          if (!serverMsg && !localMsg._id.startsWith('temp_') && !localMsg.localOnly) {
            continue;
          }
        }
        nextLastMessages[peerId] = localMsg;
      }

      if (serverLastMessages && typeof serverLastMessages === 'object') {
        for (const [peerId, rawServerMsg] of Object.entries(serverLastMessages)) {
          if (!rawServerMsg || mutatedDuringRequest.has(peerId)) continue;
          if (rawServerMsg.expiresAt && new Date(rawServerMsg.expiresAt).getTime() <= now) continue;

          const normalizedServerMsg: Message = {
            ...rawServerMsg,
            delivered: Boolean(rawServerMsg.delivered || rawServerMsg.read),
            read: Boolean(rawServerMsg.read),
            status: rawServerMsg.read
              ? 'read'
              : rawServerMsg.delivered
              ? 'delivered'
              : 'sent',
          };

          const existing = nextLastMessages[peerId];
          if (!existing) {
            nextLastMessages[peerId] = normalizedServerMsg;
          } else if (existing._id === normalizedServerMsg._id) {
            nextLastMessages[peerId] = {
              ...existing,
              ...normalizedServerMsg,
            };
          } else if (
            !existing._id.startsWith('temp_') &&
            !existing.localOnly &&
            existing.status !== 'sending' &&
            existing.status !== 'queued'
          ) {
            if (getMessageTimeMs(normalizedServerMsg) >= getMessageTimeMs(existing)) {
              nextLastMessages[peerId] = normalizedServerMsg;
            }
          }
        }
      } else {
        for (const [pid, count] of Object.entries(countMap)) {
          if (count > 0 && !nextLastMessages[pid]) {
            get().getMessages(pid);
          }
        }
      }

      set((state) => {
        const mergedPeers = serverPeers
          ? { ...state.conversationPeers, ...serverPeers }
          : state.conversationPeers;

        // Keep loaded messagesByUser & active chat messages in lockstep with serverLastMessages delivery/read state
        let nextMessagesByUser = state.messagesByUser;
        let nextActiveMessages = state.messages;
        let syncedAnyMessages = false;

        if (serverLastMessages && typeof serverLastMessages === 'object') {
          for (const [peerId, syncedLast] of Object.entries(nextLastMessages)) {
            const existingList = nextMessagesByUser[peerId];
            if (!syncedLast || !Array.isArray(existingList) || existingList.length === 0) continue;

            let peerChanged = false;
            const updatedList = existingList.map((m) => {
              if (m._id !== syncedLast._id) return m;
              const nextDelivered = Boolean(m.delivered || syncedLast.delivered || m.read || syncedLast.read);
              const nextRead = Boolean(m.read || syncedLast.read);
              const nextStatus = nextRead ? 'read' : nextDelivered ? 'delivered' : m.status || 'sent';
              if (
                Boolean(m.delivered) === nextDelivered &&
                Boolean(m.read) === nextRead &&
                m.status === nextStatus
              ) {
                return m;
              }
              peerChanged = true;
              return {
                ...m,
                delivered: nextDelivered,
                read: nextRead,
                status: nextStatus,
              };
            });

            if (peerChanged) {
              if (!syncedAnyMessages) {
                nextMessagesByUser = { ...nextMessagesByUser };
                syncedAnyMessages = true;
              }
              nextMessagesByUser[peerId] = updatedList;
              if (myId) setCachedMessages(myId, peerId, updatedList);
              if (state.selectedUser?._id === peerId) {
                nextActiveMessages = updatedList;
              }
            }
          }
        }

        if (myId) {
          setCachedLastMessages(myId, nextLastMessages);
          if (serverPeers) setCachedConversationPeers(myId, mergedPeers);
        }
        return {
          unreadCounts: countMap,
          lastMessageByUser: nextLastMessages,
          ...(syncedAnyMessages ? { messagesByUser: nextMessagesByUser, messages: nextActiveMessages } : {}),
          conversationPeers: mergedPeers,
          ...(Object.keys(disappears).length > 0
            ? {
                disappearAfterMsByUser: {
                  ...state.disappearAfterMsByUser,
                  ...disappears,
                },
              }
            : {}),
        };
      });
      if (myId) setCachedUnreadCounts(myId, countMap);

      // Background pre-warm: if any conversation has a newer server message not yet in memory
      // (e.g. arrived while offline or before socket connected), pre-fetch its messages quietly
      // so tapping that chat later renders everything at 0ms.
      if (serverLastMessages && typeof serverLastMessages === 'object') {
        const memByUser = get().messagesByUser;
        const peersToPrefetch: string[] = [];
        for (const [pid, srvLast] of Object.entries(nextLastMessages)) {
          if (!srvLast || srvLast._id.startsWith('temp_') || srvLast.localOnly) continue;
          const memList = memByUser[pid];
          if (!memList || !memList.some((m) => m._id === srvLast._id)) {
            peersToPrefetch.push(pid);
          }
        }
        for (const pid of peersToPrefetch.slice(0, 4)) {
          get().getMessages(pid).catch(() => {});
        }
      }
    } catch {
      // Keep cached unread counts & last messages if offline
    }
    })();

    unreadFetchInFlight = task;
    try {
      await task;
    } finally {
      if (unreadFetchInFlight === task) {
        unreadFetchInFlight = null;
      }
    }
  },

  markMessageAsRead: async (userId: string, messageIds?: string[]) => {
    if (!userId) return;
    // Hard safety gate: NEVER send a blue "Seen" receipt or clear notifications while the app
    // is in background, screen-locked, covered by BiometricLockOverlay, or disguised as Notes.
    if (!isChatterForegroundVisible()) return;
    clearNativeChatNotifications(userId);
    const myId = useAuthStore.getState().authUser?._id;
    const existingList = get().messagesByUser[userId] || [];
    const localUnreadIds = existingList
      .filter((m) => m.senderId === userId && !m.read && !m._id.startsWith('temp_'))
      .map((m) => m._id);

    const mergedIds = Array.from(
      new Set([...(messageIds || []), ...localUnreadIds].filter((id) => id && !id.startsWith('temp_')))
    );

    const hadUnreadCount = (get().unreadCounts[userId] || 0) > 0;
    if (!hadUnreadCount && mergedIds.length === 0) {
      return;
    }
    bumpPeerMutationEpoch(userId);
    lastMarkReadAtByPeer.set(userId, Date.now());

    set((state) => {
      const nextUnread =
        (state.unreadCounts[userId] || 0) > 0
          ? { ...state.unreadCounts, [userId]: 0 }
          : state.unreadCounts;
      if (nextUnread !== state.unreadCounts && myId) {
        setCachedUnreadCounts(myId, nextUnread);
      }

      const list = state.messagesByUser[userId];
      if (!list || list.length === 0) {
        return nextUnread !== state.unreadCounts ? { unreadCounts: nextUnread } : {};
      }

      const idSet = mergedIds.length > 0 ? new Set(mergedIds) : null;
      let changed = false;
      const updated = list.map((m) => {
        if (m.senderId === userId && !m.read && (!idSet || idSet.has(m._id))) {
          changed = true;
          return { ...m, read: true, status: 'read' as const };
        }
        return m;
      });

      if (changed && myId) {
        setCachedMessages(myId, userId, updated);
      }

      if (!changed && nextUnread === state.unreadCounts) {
        return {};
      }

      return {
        ...(nextUnread !== state.unreadCounts ? { unreadCounts: nextUnread } : {}),
        ...(changed
          ? {
              messagesByUser: { ...state.messagesByUser, [userId]: updated },
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                userId,
                getLatestValidMessage(updated),
                myId
              ),
              messages: state.selectedUser?._id === userId ? updated : state.messages,
            }
          : {}),
      };
    });

    const socket = useAuthStore.getState().socket;
    const localStickerIds = existingList
      .filter(
        (m) =>
          m.localOnly &&
          m.isSticker &&
          m.senderId === userId &&
          !m.read &&
          (mergedIds.length === 0 || mergedIds.includes(m._id))
      )
      .map((m) => m._id);

    const localVoiceIds = existingList
      .filter(
        (m) =>
          m.localOnly &&
          m.isVoice &&
          m.senderId === userId &&
          !m.read &&
          (mergedIds.length === 0 || mergedIds.includes(m._id))
      )
      .map((m) => m._id);

    const serverUnreadIds = mergedIds.filter(
      (id) => !localStickerIds.includes(id) && !localVoiceIds.includes(id)
    );

    if (socket?.connected) {
      if (localStickerIds.length > 0) {
        socket.emit('stickerRead', { to: userId, messageIds: localStickerIds });
      }
      if (localVoiceIds.length > 0) {
        socket.emit('voiceRead', { to: userId, messageIds: localVoiceIds });
      }
      if (serverUnreadIds.length > 0 || mergedIds.length === 0) {
        socket.emit('markAsRead', {
          to: userId,
          ...(serverUnreadIds.length > 0 ? { messageIds: serverUnreadIds } : {}),
        });
      }
      return;
    }

    axiosInstance.put(`/messages/read/${userId}`).catch(() => {});
  },

  setIsTyping: (isTyping: boolean) => set({ isTyping }),

  setDisappearingTimer: async (userId: string, durationMs: number) => {
    if (!userId) return;
    const prev = get().disappearAfterMsByUser[userId] || 0;
    set((state) => ({
      disappearAfterMsByUser: { ...state.disappearAfterMsByUser, [userId]: durationMs },
    }));
    try {
      await axiosInstance.put(`/messages/disappearing/${userId}`, { durationMs });
    } catch (error: any) {
      set((state) => ({
        disappearAfterMsByUser: { ...state.disappearAfterMsByUser, [userId]: prev },
      }));
      useToastStore.getState().showToast(
        error?.response?.data?.message || 'Failed to update disappearing messages',
        'error'
      );
    }
  },

  purgeExpiredLocalMessages: async () => {
    const myId = useAuthStore.getState().authUser?._id;
    const { messagesByUser, lastMessageByUser, messages: activeMessages, selectedUser } = get();
    const now = getEffectiveNowMs();
    const nextByUser: Record<string, Message[]> = {};
    const nextLastByUser: Record<string, Message> = { ...lastMessageByUser };
    let changedAny = false;
    let lastMapChanged = false;

    for (const [peerId, list] of Object.entries(messagesByUser)) {
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((m) => !m.expiresAt || new Date(m.expiresAt).getTime() > now);
      if (filtered.length !== list.length) {
        const keptIds = new Set(filtered.map((m) => m._id));
        for (const msg of list) {
          if (msg.isVoice && !keptIds.has(msg._id)) {
            deleteLocalVoiceFile(msg.voiceUri || msg._id);
          }
        }
        changedAny = true;
        nextByUser[peerId] = filtered;
        if (myId) {
          setCachedMessages(myId, peerId, filtered);
        }
        const newLast = filtered.length > 0 ? filtered[filtered.length - 1] : null;
        if (newLast) {
          nextLastByUser[peerId] = newLast;
        } else {
          delete nextLastByUser[peerId];
        }
        lastMapChanged = true;
      } else {
        nextByUser[peerId] = list;
      }
    }

    for (const [peerId, msg] of Object.entries(nextLastByUser)) {
      if (msg?.expiresAt && new Date(msg.expiresAt).getTime() <= now) {
        const listFallback = getLatestValidMessage(nextByUser[peerId]);
        if (listFallback) {
          nextLastByUser[peerId] = listFallback;
        } else {
          delete nextLastByUser[peerId];
        }
        lastMapChanged = true;
      }
    }

    const filteredActive = activeMessages.filter(
      (m) => !m.expiresAt || new Date(m.expiresAt).getTime() > now
    );
    if (!changedAny && !lastMapChanged && filteredActive.length === activeMessages.length) return;

    if (lastMapChanged && myId) {
      setCachedLastMessages(myId, nextLastByUser);
    }

    set((state) => {
      const activeId = selectedUser?._id?.toString();
      const nextActive =
        activeId && nextByUser[activeId]
          ? nextByUser[activeId]
          : state.messages.filter((m) => !m.expiresAt || new Date(m.expiresAt).getTime() > now);
      return {
        messagesByUser: changedAny ? nextByUser : state.messagesByUser,
        lastMessageByUser: lastMapChanged ? nextLastByUser : state.lastMessageByUser,
        messages: nextActive,
      };
    });
  },

  clearAllChatsLocal: async (beforeIso?: string | null) => {
    globalChatMutationEpoch += 1;
    const myId = useAuthStore.getState().authUser?._id;
    if (myId) {
      await clearAllChatDataCaches(myId, beforeIso);
    }
    const cutoffMs = beforeIso ? new Date(beforeIso).getTime() : NaN;
    const hasCutoff = !Number.isNaN(cutoffMs);

    if (!hasCutoff) {
      clearAllLocalVoiceFiles();
      set({
        messages: [],
        messagesByUser: {},
        lastMessageByUser: {},
        hasMoreOlderByUser: {},
        unreadCounts: {},
      });
      return;
    }

    set((state) => {
      const nextByUser: Record<string, Message[]> = {};
      const nextLastByUser: Record<string, Message> = {};
      for (const [pid, list] of Object.entries(state.messagesByUser)) {
        if (!Array.isArray(list)) continue;
        const kept = list.filter((m) => {
          const t = m.clientCreatedAt || new Date(m.createdAt).getTime();
          const keep = !Number.isNaN(t) && t > cutoffMs;
          if (!keep && m.isVoice) {
            deleteLocalVoiceFile(m.voiceUri || m._id);
          }
          return keep;
        });
        nextByUser[pid] = kept;
        const latest = getLatestValidMessage(kept);
        if (latest) nextLastByUser[pid] = latest;
      }
      for (const [pid, msg] of Object.entries(state.lastMessageByUser)) {
        if (!msg || nextLastByUser[pid]) continue;
        const t = msg.clientCreatedAt || new Date(msg.createdAt).getTime();
        if (!Number.isNaN(t) && t > cutoffMs) {
          nextLastByUser[pid] = msg;
        }
      }
      if (myId) setCachedLastMessages(myId, nextLastByUser);
      const activePid = state.selectedUser?._id?.toString();
      return {
        messagesByUser: nextByUser,
        lastMessageByUser: nextLastByUser,
        messages: activePid && nextByUser[activePid] ? nextByUser[activePid] : [],
        unreadCounts: {},
      };
    });
  },

  hideBlockedPeers: (blockedIds: string[]) => {
    if (!blockedIds || blockedIds.length === 0) return;
    const blockedSet = new Set(blockedIds.map(String));
    const myId = useAuthStore.getState().authUser?._id;
    set((state) => {
      const nextUsers = state.users.filter((u) => !blockedSet.has(u._id));
      const nextByUser = { ...state.messagesByUser };
      const nextLast = { ...state.lastMessageByUser };
      const nextPeers = { ...state.conversationPeers };
      const nextUnread = { ...state.unreadCounts };
      const nextTyping = { ...state.typingUsers };
      const nextTypingActivity = { ...state.typingActivityByUser };
      let changedLast = false;
      let changedPeers = false;
      let changedUnread = false;

      for (const bid of blockedSet) {
        clearTypingTimeout(bid);
        if (bid in nextByUser) delete nextByUser[bid];
        if (bid in nextLast) {
          delete nextLast[bid];
          changedLast = true;
        }
        if (bid in nextPeers) {
          delete nextPeers[bid];
          changedPeers = true;
        }
        if (bid in nextUnread) {
          delete nextUnread[bid];
          changedUnread = true;
        }
        if (bid in nextTyping) delete nextTyping[bid];
        if (bid in nextTypingActivity) delete nextTypingActivity[bid];
      }

      if (myId) {
        if (nextUsers.length !== state.users.length) setCachedUsers(myId, nextUsers);
        if (changedLast) setCachedLastMessages(myId, nextLast);
        if (changedPeers) setCachedConversationPeers(myId, nextPeers);
        if (changedUnread) setCachedUnreadCounts(myId, nextUnread);
      }

      const selectedBlocked = Boolean(
        state.selectedUser?._id && blockedSet.has(state.selectedUser._id)
      );

      return {
        users: nextUsers,
        messagesByUser: nextByUser,
        lastMessageByUser: nextLast,
        conversationPeers: nextPeers,
        unreadCounts: nextUnread,
        typingUsers: nextTyping,
        typingActivityByUser: nextTypingActivity,
        ...(selectedBlocked
          ? {
              selectedUser: null,
              messages: [],
              isTyping: false,
              typingActivity: null,
              editingMessage: null,
              replyingToMessage: null,
            }
          : {}),
      };
    });
  },

  reset: () => {
    sentStickerHashesByPeer.clear();
    knownStickersLoadedForUser = null;
    recentReadIds.clear();
    recentDeliveredIds.clear();
    lastSyncAtByPeer.clear();
    contiguousSeqByPeer.clear();
    peerSendChains.clear();
    inFlightOutboxLocalIds.clear();
    inFlightStickerIds.clear();
    inFlightVoiceIds.clear();
    unreadFetchInFlight = null;
    lastUnreadFetchedAtMs = 0;
    getMessagesInFlightByPeer.clear();
    stage1CacheInFlight = null;
    bgMessagesHydrateInFlight = null;
    bgVoicesHydrateInFlight = null;
    hydratedFromDiskPeers.clear();
    ingestedBgMessageIds.clear();
    if (outboxRetryTimer) {
      clearTimeout(outboxRetryTimer);
      outboxRetryTimer = null;
    }
    if (stickerRetryTimer) {
      clearTimeout(stickerRetryTimer);
      stickerRetryTimer = null;
    }
    if (voiceRetryTimer) {
      clearTimeout(voiceRetryTimer);
      voiceRetryTimer = null;
    }
    chatMutationEpochByPeer.clear();
    globalChatMutationEpoch = 0;
    for (const t of typingTimeoutsByPeer.values()) {
      clearTimeout(t);
    }
    typingTimeoutsByPeer.clear();
    set({
      messages: [],
      messagesByUser: {},
      lastMessageByUser: {},
      conversationPeers: {},
      hasMoreOlderByUser: {},
      disappearAfterMsByUser: {},
      users: [],
      selectedUser: null,
      isUsersLoading: false,
      isMessagesLoading: false,
      isLoadingOlder: false,
      unreadCounts: {},
      typingUsers: {},
      typingActivityByUser: {},
      isTyping: false,
      typingActivity: null,
      editingMessage: null,
      replyingToMessage: null,
    });
  },
}));
