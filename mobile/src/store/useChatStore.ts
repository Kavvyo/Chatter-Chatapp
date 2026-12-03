import { create } from 'zustand';
import { axiosInstance } from '../lib/axios';
import { useAuthStore } from './useAuthStore';
import {
  clearAllChatDataCaches,
  getAllCachedMessagesByPeer,
  getCachedConversationPeers,
  getCachedLastMessages,
  getCachedMessages,
  getCachedUnreadCounts,
  getCachedUsers,
  getKnownStickerHashesMap,
  getPendingStickerOutbox,
  getPendingVoiceOutbox,
  prefetchImageUrls,
  setCachedConversationPeers,
  setCachedLastMessages,
  setCachedMessages,
  setCachedUnreadCounts,
  setCachedUsers,
  setKnownStickerHashesMap,
  setPendingStickerOutbox,
  setPendingVoiceOutbox,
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
  consumePendingBackgroundVoices,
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

export interface Message {
  _id: string;
  localId?: string;
  clientCreatedAt?: number;
  senderId: string;
  receiverId: string;
  text?: string;
  image?: string;
  replyTo?: ReplyToSnapshot | null;
  isSticker?: boolean;
  stickerHash?: string;
  stickerUri?: string;
  isAnimated?: boolean;
  stickerStatus?: 'uploading' | 'queued' | 'downloading' | 'sent';
  isVoice?: boolean;
  voiceUri?: string;
  voiceDurationMs?: number;
  voiceWaveform?: number[];
  voiceStatus?: 'uploading' | 'queued' | 'sent' | 'expired' | 'failed';
  localOnly?: boolean;
  read: boolean;
  delivered?: boolean;
  isEdited?: boolean;
  editedAt?: string | null;
  expiresAt?: string | null;
  createdAt: string;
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
  persistToDisk = true
): Record<string, Message> {
  if (!latest) {
    if (!prevMap[peerId]) return prevMap;
    const next = { ...prevMap };
    delete next[peerId];
    if (persistToDisk && myId) setCachedLastMessages(myId, next);
    return next;
  }

  const next = { ...prevMap, [peerId]: latest };
  if (persistToDisk && myId && !latest._id.startsWith('temp_')) {
    setCachedLastMessages(myId, next);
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
  let existing = get().messagesByUser[peerId];
  if ((!existing || existing.length === 0) && myId) {
    existing = (await getCachedMessages<Message>(myId, peerId)) || [];
  }

  const base = existing || [];
  const pruned = pruneMessagesBefore(base, clearedAtIso);
  const listChanged = pruned.length !== base.length;
  if (listChanged) {
    const keptIds = new Set(pruned.map((m) => m._id));
    for (const msg of base) {
      if (msg.isVoice && !keptIds.has(msg._id)) {
        deleteLocalVoiceFile(msg.voiceUri || msg._id);
      }
    }
  }
  const shouldClearUnread = clearUnread && (get().unreadCounts[peerId] || 0) > 0;
  const existingLast = get().lastMessageByUser[peerId];
  const cutoffMs = clearedAtIso ? new Date(clearedAtIso).getTime() : NaN;
  const lastShouldClear = Boolean(
    existingLast &&
      (!clearedAtIso ||
        (!Number.isNaN(cutoffMs) && getMessageTimeMs(existingLast) <= cutoffMs))
  );

  if (!listChanged && !shouldClearUnread && !lastShouldClear) return;

  if (listChanged && myId) {
    await setCachedMessages(myId, peerId, pruned);
  }

  set((state) => {
    const nextUnread =
      clearUnread && (state.unreadCounts[peerId] || 0) > 0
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
}

function mergeMessagesById(existing: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return existing;

  const byId = new Map<string, Message>();
  for (const msg of existing) {
    byId.set(msg._id, msg);
  }
  for (const msg of incoming) {
    const prev = byId.get(msg._id);
    byId.set(
      msg._id,
      prev
        ? {
            ...msg,
            ...(prev.localId ? { localId: prev.localId } : {}),
            ...(prev.clientCreatedAt ? { clientCreatedAt: prev.clientCreatedAt } : {}),
          }
        : msg
    );
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
}

function getDeltaCursor(cached: Message[], myUserId?: string): string | null {
  const confirmed = cached.filter((m) => !m._id.startsWith('temp_') && !m.localOnly);
  if (confirmed.length === 0) return null;

  // Include recent unread sent messages in delta window so read receipts catch up too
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
  if (recentReadIds.size > 500) {
    recentReadIds.clear();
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
    }, 3500);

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
    if (status && status >= 400 && status < 500) {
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
  const existing = await getPendingStickerOutbox(userId);
  if (existing.some((x) => x.messageId === item.messageId)) return;
  await setPendingStickerOutbox(userId, [...existing, item]);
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
  const existing = await getPendingVoiceOutbox(userId);
  const filtered = existing.filter((x) => x.messageId !== item.messageId);
  await setPendingVoiceOutbox(userId, [...filtered, item]);
}

async function removeVoiceOutboxItem(userId: string, messageId: string) {
  const existing = await getPendingVoiceOutbox(userId);
  const filtered = existing.filter((x) => x.messageId !== messageId);
  if (filtered.length !== existing.length) {
    await setPendingVoiceOutbox(userId, filtered);
  }
}

async function ingestVoiceMessageIntoStore(
  params: {
    messageId: string;
    senderId: string;
    receiverId: string;
    voiceUri: string;
    durationMs: number;
    waveform: number[];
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

  let existingList = get().messagesByUser[peerId];
  if ((!existingList || existingList.length === 0) && myId) {
    existingList = (await getCachedMessages<Message>(myId, peerId)) || [];
  }
  const baseList = existingList || [];
  const receivedAt = Date.now();

  const voiceMsg: Message = {
    _id: params.messageId,
    senderId,
    receiverId,
    isVoice: true,
    voiceUri: params.voiceUri,
    voiceDurationMs: Math.max(0, Math.round(Number(params.durationMs) || 0)),
    voiceWaveform: Array.isArray(params.waveform) ? params.waveform : [],
    voiceStatus: 'sent',
    localOnly: true,
    read: isFromMe ? false : get().selectedUser?._id?.toString() === peerId,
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
      : [...baseList, voiceMsg];

  if (myId) {
    setCachedMessages(myId, peerId, updatedList);
  }
  const latestValid = getLatestValidMessage(updatedList);
  const { selectedUser, unreadCounts } = get();
  const isNewIncoming = matchIdx === -1 && !isFromMe;

  if (selectedUser && selectedUser._id.toString() === peerId) {
    set((state) => ({
      messages: updatedList,
      messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
      ...(isFromMe
        ? {}
        : {
            isTyping: false,
            typingUsers: { ...state.typingUsers, [peerId]: false },
          }),
    }));
    if (isNewIncoming) {
      get().markMessageAsRead(peerId, [params.messageId]);
    }
  } else if (isNewIncoming) {
    const nextUnread = {
      ...unreadCounts,
      [peerId]: (unreadCounts[peerId] || 0) + 1,
    };
    if (myId) setCachedUnreadCounts(myId, nextUnread);
    set((state) => ({
      messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
      unreadCounts: nextUnread,
      typingUsers: { ...state.typingUsers, [peerId]: false },
    }));
  } else {
    set((state) => ({
      messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
    }));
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
  let existing = get().messagesByUser[peerId];
  if ((!existing || existing.length === 0) && myId) {
    existing = (await getCachedMessages<Message>(myId, peerId)) || [];
  }
  if (!existing || existing.length === 0) return;

  let changed = false;
  const next = existing.map((m) => {
    if (!predicate(m)) return m;
    changed = true;
    return updater(m);
  });
  if (!changed) return;

  if (myId) {
    setCachedMessages(myId, peerId, next);
  }
  set((state) => {
    const latest = getLatestValidMessage(next);
    const currentLast = state.lastMessageByUser[peerId];
    const shouldSyncLast =
      Boolean(latest) && (!currentLast || currentLast._id === latest?._id || getMessageTimeMs(latest) >= getMessageTimeMs(currentLast));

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
  isTyping: boolean;
  editingMessage: Message | null;
  replyingToMessage: Message | null;

  hydrateFromCache: (userId: string) => Promise<void>;
  getUsers: (silent?: boolean) => Promise<void>;
  getMessages: (userId: string, forceFull?: boolean) => Promise<void>;
  loadOlderMessages: (userId: string) => Promise<void>;
  sendMessage: (messageData: {
    text?: string;
    image?: string;
    replyTo?: ReplyToSnapshot | null;
  }) => Promise<{ success: boolean; message?: string }>;
  editMessage: (messageId: string, peerId: string, newText: string) => Promise<{ success: boolean; message?: string }>;
  deleteMessage: (messageId: string, peerId: string) => Promise<void>;
  setEditingMessage: (message: Message | null) => void;
  setReplyingToMessage: (message: Message | null) => void;
  sendSticker: (sticker: StickerItem) => Promise<{ success: boolean; message?: string }>;
  flushPendingStickers: () => Promise<void>;
  sendVoiceMessage: (params: {
    uri: string;
    durationMs: number;
    waveform: number[];
    messageId?: string;
  }) => Promise<{ success: boolean; message?: string }>;
  retryVoiceMessage: (messageId: string, peerId: string) => Promise<{ success: boolean; message?: string }>;
  deleteVoiceMessage: (messageId: string, peerId: string) => Promise<void>;
  flushPendingVoices: () => Promise<void>;
  hydrateBackgroundVoices: () => Promise<void>;
  ingestNativeBackgroundVoice: (payload: NativeBackgroundVoicePayload) => Promise<void>;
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
  isTyping: false,
  editingMessage: null,
  replyingToMessage: null,

  hydrateFromCache: async (userId: string) => {
    if (!userId) return;
    loadKnownStickerHashesForUser(userId);
    const [cachedUnread, cachedUsers, cachedLastMsgs, cachedPeers, cachedChatsByPeer] =
      await Promise.all([
        getCachedUnreadCounts(userId),
        getCachedUsers<ChatUser>(userId),
        getCachedLastMessages<Message>(userId),
        getCachedConversationPeers<ChatUser>(userId),
        getAllCachedMessagesByPeer<Message>(userId),
      ]);

    const updates: Partial<ChatState> = {};
    if (cachedUnread && Object.keys(get().unreadCounts).length === 0) {
      updates.unreadCounts = cachedUnread;
    }
    if (cachedUsers && cachedUsers.length > 0 && get().users.length === 0) {
      updates.users = cachedUsers;
      prefetchImageUrls(cachedUsers.map((u) => u.profilePic));
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore.getState().setPeerPrivacyBatch(cachedUsers);
      } catch {
        // ignore
      }
    }

    if (cachedPeers && Object.keys(cachedPeers).length > 0) {
      const mergedPeers = { ...cachedPeers, ...get().conversationPeers };
      updates.conversationPeers = mergedPeers;
      const peerList = Object.values(mergedPeers);
      prefetchImageUrls(peerList.map((u) => u.profilePic));
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore.getState().setPeerPrivacyBatch(peerList);
      } catch {
        // ignore
      }
    }

    const hydratedMessagesByUser: Record<string, Message[]> = {};
    const hydratedLastMessages: Record<string, Message> = {};

    if (cachedLastMsgs) {
      for (const [peerId, msg] of Object.entries(cachedLastMsgs)) {
        if (!msg) continue;
        const valid = filterExpiredMessages([msg]);
        if (valid.length > 0) {
          hydratedLastMessages[peerId] = valid[0];
        }
      }
    }

    for (const [peerId, rawList] of Object.entries(cachedChatsByPeer)) {
      const validList = filterExpiredMessages(rawList);
      if (validList.length !== rawList.length) {
        setCachedMessages(userId, peerId, validList);
      }
      if (validList.length > 0) {
        hydratedMessagesByUser[peerId] = validList;
        const latestFromList = validList[validList.length - 1];
        const prev = hydratedLastMessages[peerId];
        if (!prev || getMessageTimeMs(latestFromList) >= getMessageTimeMs(prev)) {
          hydratedLastMessages[peerId] = latestFromList;
        }
      } else if (rawList.length > 0 && !hydratedLastMessages[peerId]) {
        delete hydratedLastMessages[peerId];
      }
    }

    if (Object.keys(hydratedMessagesByUser).length > 0) {
      updates.messagesByUser = { ...hydratedMessagesByUser, ...get().messagesByUser };
    }
    if (Object.keys(hydratedLastMessages).length > 0) {
      updates.lastMessageByUser = { ...hydratedLastMessages, ...get().lastMessageByUser };
    }

    if (Object.keys(updates).length > 0) {
      set(updates);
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
    const myId = useAuthStore.getState().authUser?._id;

    // 1. Check fast in-memory map first, then AsyncStorage disk cache (filtering out expired messages before render)
    let rawCached = get().messagesByUser[peerId];
    if ((!rawCached || rawCached.length === 0) && myId) {
      const diskCached = await getCachedMessages<Message>(myId, peerId);
      if (diskCached && diskCached.length > 0) {
        rawCached = diskCached;
      }
    }

    const validCached = rawCached ? filterExpiredMessages(rawCached) : [];
    const hadExpiredCached = Boolean(rawCached && validCached.length !== rawCached.length);
    if (rawCached && rawCached.length > 0) {
      set((state) => ({
        messagesByUser: { ...state.messagesByUser, [peerId]: validCached },
        messages: state.selectedUser?._id === peerId || !state.selectedUser ? validCached : state.messages,
        ...(hadExpiredCached
          ? {
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                peerId,
                getLatestValidMessage(validCached),
                myId
              ),
            }
          : {}),
      }));
      if (hadExpiredCached && myId) {
        setCachedMessages(myId, peerId, validCached);
      }
    }

    const cached = validCached.length > 0 ? validCached : undefined;
    const hasCachedData = Boolean(cached && cached.length > 0 && !forceFull);

    // Show spinner ONLY when no local messages exist yet
    if (!hasCachedData && !hadExpiredCached) {
      set({ isMessagesLoading: true, messages: [] });
    } else {
      set({ isMessagesLoading: false });
    }

    try {
      if (hasCachedData && cached) {
        // 2a. Incremental delta sync + deletion reconciliation (clearedAt & serverCount)
        const cursor = getDeltaCursor(cached, myId);
        const res = await axiosInstance.get(`/messages/${peerId}`, {
          params: {
            ...(cursor ? { after: cursor } : { limit: INITIAL_PAGE_LIMIT }),
            syncMeta: '1',
          },
        });
        const payload = res.data as
          | Message[]
          | {
              messages: Message[];
              clearedAt?: string | null;
              serverCount?: number;
              serverNow?: string;
              disappearAfterMs?: number;
              peerScreenshotPrivacy?: boolean;
            };
        const delta = Array.isArray(payload) ? payload : payload.messages || [];
        const clearedAt = Array.isArray(payload) ? null : payload.clearedAt || null;
        const serverCount = Array.isArray(payload) ? undefined : payload.serverCount;
        const serverNow = Array.isArray(payload) ? null : payload.serverNow || null;
        syncServerClock(serverNow);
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
        if (disappearMs !== undefined) {
          set((state) => ({
            disappearAfterMsByUser: { ...state.disappearAfterMsByUser, [peerId]: disappearMs },
          }));
        }

        const currentBase = get().messagesByUser[peerId] || cached;
        const latestList = filterExpiredMessages(currentBase);
        let prunedBase = latestList;
        if (clearedAt) {
          const localCutoff = toLocalCutoffIso(clearedAt, serverNow) || clearedAt;
          prunedBase = pruneMessagesBefore(latestList, localCutoff, false);
        } else if (serverCount === 0) {
          // Only prune server-synced items; preserve already-downloaded P2P local stickers
          prunedBase = pruneMessagesBefore(latestList, null, true);
        }

        const wasPruned = prunedBase.length !== currentBase.length;

        if (hadExpiredCached || wasPruned || delta.length > 0) {
          const merged = filterExpiredMessages(mergeMessagesById(prunedBase, delta));

          set((state) => {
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
                    : state.hasMoreOlderByUser[peerId],
              },
              unreadCounts: nextUnread,
            };
          });

          if (myId) setCachedMessages(myId, peerId, merged);
          if (delta.length > 0) {
            prefetchImageUrls(delta.map((m) => m.image));
          }

          if (get().selectedUser?._id === peerId && delta.length > 0) {
            const unreadIncoming = delta
              .filter((m) => m.senderId === peerId && !m.read)
              .map((m) => m._id);
            if (unreadIncoming.length > 0) {
              get().markMessageAsRead(peerId, unreadIncoming);
            }
          }
        }
      } else {
        // 2b. Initial sync (fetch newest page of 50 messages)
        const res = await axiosInstance.get(`/messages/${peerId}`, {
          params: { limit: INITIAL_PAGE_LIMIT, syncMeta: '1' },
        });
        const payload = res.data as
          | Message[]
          | {
              messages: Message[];
              clearedAt?: string | null;
              disappearAfterMs?: number;
              peerScreenshotPrivacy?: boolean;
              serverNow?: string;
            };
        if (!Array.isArray(payload) && payload.serverNow) {
          syncServerClock(payload.serverNow);
        }
        const fetchedRaw = Array.isArray(payload) ? payload : payload.messages || [];
        const fetched = filterExpiredMessages(fetchedRaw);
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

        set((state) => ({
          messagesByUser: { ...state.messagesByUser, [peerId]: fetched },
          lastMessageByUser: withUpdatedLastMessage(
            state.lastMessageByUser,
            peerId,
            getLatestValidMessage(fetched),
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
          messages: state.selectedUser?._id === peerId || !state.selectedUser ? fetched : state.messages,
        }));

        if (myId) setCachedMessages(myId, peerId, fetched);
        prefetchImageUrls(fetched.map((m) => m.image));

        if (get().selectedUser?._id === peerId) {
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
    const { selectedUser } = get();
    if (!selectedUser) return { success: false, message: 'No recipient selected' };

    const peerId = selectedUser._id;
    const { authUser, socket } = useAuthStore.getState();
    const myId = authUser?._id || 'temp_me';
    const tempId = `temp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const hadUnread = (get().unreadCounts[peerId] || 0) > 0;

    const now = Date.now();
    const optimisticMessage: Message = {
      _id: tempId,
      localId: tempId,
      clientCreatedAt: now,
      senderId: myId,
      receiverId: peerId,
      text: messageData.text,
      image: messageData.image,
      ...(messageData.replyTo ? { replyTo: messageData.replyTo } : {}),
      read: false,
      createdAt: new Date(now).toISOString(),
    };

    bumpPeerMutationEpoch(peerId);

    set((state) => {
      const currentList = state.messagesByUser[peerId] || state.messages;
      const updated = [...currentList, optimisticMessage];
      const nextUnread = { ...state.unreadCounts, [peerId]: 0 };
      if (myId !== 'temp_me') setCachedUnreadCounts(myId, nextUnread);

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

    try {
      let confirmed: Message | null = null;
      let rejectedMessage: string | null = null;

      // Text-only messages travel directly over WebSocket; images use HTTP upload
      if (!messageData.image && messageData.text && socket?.connected) {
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
          }, 4500);

          socket.emit(
            'sendMessage',
            {
              to: peerId,
              text: messageData.text,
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
          rejectedMessage = sockResult.rejected;
        }
        confirmed = sockResult.message;
      }

      if (rejectedMessage) {
        throw new Error(rejectedMessage);
      }

      if (!confirmed) {
        const res = await axiosInstance.post(`/messages/send/${peerId}`, {
          ...messageData,
          localId: tempId,
        });
        confirmed = res.data as Message;
      }

      if (hadUnread) {
        get().markMessageAsRead(peerId);
      }

      const confirmedWithRead = recentReadIds.has(confirmed._id)
        ? { ...confirmed, read: true }
        : confirmed;

      set((state) => {
        const currentList = state.messagesByUser[peerId] || state.messages;
        const hasTarget = currentList.some(
          (m) => m._id === tempId || m.localId === tempId || m._id === confirmedWithRead._id
        );
        const rawReplaced = hasTarget
          ? currentList.map((m) =>
              m._id === tempId || m.localId === tempId || m._id === confirmedWithRead._id
                ? {
                    ...confirmedWithRead,
                    localId: m.localId || tempId,
                    clientCreatedAt: m.clientCreatedAt,
                  }
                : m
            )
          : [...currentList, { ...confirmedWithRead, localId: tempId, clientCreatedAt: now }];

        // Guarantee zero duplicate _id entries even if ack and socket mirror race
        const seenIds = new Set<string>();
        const replaced: Message[] = [];
        for (const item of rawReplaced) {
          if (seenIds.has(item._id)) continue;
          seenIds.add(item._id);
          replaced.push(item);
        }

        if (myId !== 'temp_me') setCachedMessages(myId, peerId, replaced);
        return {
          messages: state.selectedUser?._id === peerId ? replaced : state.messages,
          messagesByUser: { ...state.messagesByUser, [peerId]: replaced },
          lastMessageByUser: withUpdatedLastMessage(
            state.lastMessageByUser,
            peerId,
            getLatestValidMessage(replaced) || confirmedWithRead,
            myId !== 'temp_me' ? myId : undefined
          ),
        };
      });

      if (confirmed.image) {
        prefetchImageUrls([confirmed.image]);
      }
      return { success: true };
    } catch (error: any) {
      if (error?.response?.status === 403 && error?.response?.data?.blocked) {
        useAuthStore.getState().addBlockedPeerId(peerId);
      }
      set((state) => {
        const currentList = state.messagesByUser[peerId] || state.messages;
        const rolledBack = currentList.filter((m) => m._id !== tempId);
        return {
          messages: state.selectedUser?._id === peerId ? rolledBack : state.messages,
          messagesByUser: { ...state.messagesByUser, [peerId]: rolledBack },
          lastMessageByUser: withUpdatedLastMessage(
            state.lastMessageByUser,
            peerId,
            getLatestValidMessage(rolledBack),
            myId !== 'temp_me' ? myId : undefined
          ),
        };
      });
      const message = error.response?.data?.message || error?.message || 'Failed to send message';
      return { success: false, message };
    }
  },

  sendSticker: async (sticker: StickerItem) => {
    const { selectedUser, disappearAfterMsByUser } = get();
    if (!selectedUser) return { success: false, message: 'No recipient selected' };

    const peerId = selectedUser._id;
    const { authUser } = useAuthStore.getState();
    const myId = authUser?._id;
    if (!myId) return { success: false, message: 'Not authenticated' };

    loadKnownStickerHashesForUser(myId);

    const now = Date.now();
    const messageId = `stk_${now}_${Math.random().toString(36).substring(2, 7)}`;
    const createdAt = new Date(now).toISOString();
    const activeDisappearMs = disappearAfterMsByUser[peerId] || 0;
    const optimisticExpiresAt =
      activeDisappearMs > 0 ? new Date(getEffectiveNowMs() + activeDisappearMs).toISOString() : null;
    // Avoid synchronous file.exists bridges on tap when the pack item already has a file URI.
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
      stickerStatus: 'uploading',
      localOnly: true,
      read: false,
      ...(optimisticExpiresAt ? { expiresAt: optimisticExpiresAt } : {}),
      createdAt,
    };

    let updatedMessages: Message[] = [];
    let nextUnreadSnapshot: Record<string, number> = {};

    bumpPeerMutationEpoch(peerId);

    set((state) => {
      const currentList = state.messagesByUser[peerId] || state.messages;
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

    // Yield a single frame so the optimistic sticker renders smoothly while disk read starts immediately
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

    setCachedUnreadCounts(myId, nextUnreadSnapshot);
    useStickerStore.getState().recordRecentSticker(sticker).catch(() => {});

    const resolvedUri = localUri || resolveLocalStickerUri(sticker.stickerHash) || '';
    const peerAlreadyHasHash = sentStickerHashesByPeer.get(peerId)?.has(sticker.stickerHash);
    const dataBase64 = peerAlreadyHasHash
      ? null
      : await readStickerBase64(sticker.stickerHash, resolvedUri);

    if (!peerAlreadyHasHash && !dataBase64) {
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, stickerStatus: 'queued' }),
        get,
        set
      );
      return { success: false, message: 'Sticker file missing from device storage' };
    }

    const result = await dispatchStickerReliable({
      peerId,
      messageId,
      stickerHash: sticker.stickerHash,
      isAnimated: sticker.isAnimated,
      createdAt,
      dataBase64,
    });

    if (result.error) {
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, stickerStatus: 'queued' }),
        get,
        set
      );
      return { success: false, message: result.error };
    }

    if (result.delivered || result.serverQueued) {
      if (result.delivered) {
        markStickerHashKnownByPeer(peerId, sticker.stickerHash, myId);
      }
      patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({
          ...m,
          stickerStatus: 'sent',
          ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
        }),
        get,
        set
      );
      return { success: true };
    }

    // Both WebSocket and HTTPS failed (device offline): hold locally and auto-flush once connectivity returns
    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, stickerStatus: 'queued' }),
      get,
      set
    );
    await queueStickerOutboxItem(myId, {
      messageId,
      peerId,
      stickerHash: sticker.stickerHash,
      stickerUri: resolvedUri,
      isAnimated: sticker.isAnimated,
      createdAt,
    });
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
      if (outbox.length === 0) return;

      const remaining: PendingStickerOutboxItem[] = [];

      for (const item of outbox) {
        const dataBase64 = await readStickerBase64(item.stickerHash, item.stickerUri);
        if (!dataBase64) {
          continue;
        }

        await patchPeerMessages(
          item.peerId,
          (m) => m._id === item.messageId,
          (m) => ({ ...m, stickerStatus: 'uploading' }),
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
        });

        if (res.delivered || res.serverQueued) {
          if (res.delivered) {
            markStickerHashKnownByPeer(item.peerId, item.stickerHash, myId);
          }
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({
              ...m,
              stickerStatus: 'sent',
              ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
            }),
            get,
            set
          );
        } else {
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({ ...m, stickerStatus: 'queued' }),
            get,
            set
          );
          if (!res.error) {
            remaining.push(item);
          }
        }
      }

      if (remaining.length !== outbox.length) {
        await setPendingStickerOutbox(myId, remaining);
      }
    } finally {
      isFlushingStickerOutbox = false;
    }
  },

  sendVoiceMessage: async ({ uri, durationMs, waveform, messageId: providedId }) => {
    const { selectedUser, messages } = get();
    const { authUser } = useAuthStore.getState();
    const myId = authUser?._id;
    if (!selectedUser || !myId || !uri) {
      return { success: false, message: 'No recipient or recording found' };
    }

    const peerId = selectedUser._id;
    const messageId =
      providedId || `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const disappearMs = get().disappearAfterMsByUser[peerId] || 0;
    const optimisticExpiresAt = disappearMs > 0 ? new Date(nowMs + disappearMs).toISOString() : null;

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
      voiceStatus: 'uploading',
      localOnly: true,
      read: false,
      delivered: false,
      expiresAt: optimisticExpiresAt,
      createdAt,
    };

    const nextList = [...messages, optimisticMsg];
    set((state) => ({
      messages: nextList,
      messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, optimisticMsg, myId),
    }));
    setCachedMessages(myId, peerId, nextList);

    const dataBase64 = readVoiceAsBase64(uri);
    if (!dataBase64) {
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
    });

    if (result.error) {
      await patchPeerMessages(
        peerId,
        (m) => m._id === messageId,
        (m) => ({ ...m, voiceStatus: 'failed' }),
        get,
        set
      );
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
          ...(result.expiresAt ? { expiresAt: result.expiresAt } : {}),
        }),
        get,
        set
      );
      return { success: true };
    }

    // Sender is offline — queue locally and auto-flush once connectivity returns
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
      voiceUri: uri,
      durationMs,
      waveform,
      mimeType: 'audio/mp4',
      createdAt,
    });
    return { success: true };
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

    await patchPeerMessages(
      peerId,
      (m) => m._id === messageId,
      (m) => ({ ...m, voiceStatus: 'uploading', delivered: false }),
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
        (m) => ({ ...m, voiceStatus: 'failed' }),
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
      createdAt: target.createdAt || new Date().toISOString(),
    });
    useToastStore.getState().showToast('Queued to retry when online', 'info');
    return { success: true };
  },

  deleteVoiceMessage: async (messageId: string, peerId: string) => {
    const myId = useAuthStore.getState().authUser?._id;
    if (!messageId || !peerId) return;

    bumpPeerMutationEpoch(peerId);

    let list = get().messagesByUser[peerId];
    if ((!list || list.length === 0) && myId) {
      list = (await getCachedMessages<Message>(myId, peerId)) || [];
    }
    const base = list || [];
    const target = base.find((m) => m._id === messageId);
    deleteLocalVoiceFile(target?.voiceUri || messageId);

    const nextList = base.filter((m) => m._id !== messageId);
    if (myId) {
      setCachedMessages(myId, peerId, nextList);
      await removeVoiceOutboxItem(myId, messageId);
    }

    const latest = getLatestValidMessage(nextList);
    set((state) => ({
      messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
      messages: state.selectedUser?._id === peerId ? nextList : state.messages,
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latest, myId),
    }));

    // Delete cloud PendingVoice & notify peer device to delete its local copy too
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
      if (outbox.length === 0) return;

      const remaining: PendingVoiceOutboxItem[] = [];
      for (const item of outbox) {
        if (!hasLocalVoiceFile(item.voiceUri || item.messageId)) {
          continue;
        }
        const dataBase64 = readVoiceAsBase64(item.voiceUri || item.messageId);
        if (!dataBase64) continue;

        await patchPeerMessages(
          item.peerId,
          (m) => m._id === item.messageId,
          (m) => ({ ...m, voiceStatus: 'uploading' }),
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
        });

        if (res.delivered || res.serverQueued) {
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({
              ...m,
              voiceStatus: 'sent',
              delivered: res.delivered ? true : m.delivered,
              ...(res.expiresAt ? { expiresAt: res.expiresAt } : {}),
            }),
            get,
            set
          );
        } else {
          await patchPeerMessages(
            item.peerId,
            (m) => m._id === item.messageId,
            (m) => ({ ...m, voiceStatus: res.error ? 'failed' : 'queued' }),
            get,
            set
          );
          if (!res.error) {
            remaining.push(item);
          }
        }
      }

      if (remaining.length !== outbox.length) {
        await setPendingVoiceOutbox(myId, remaining);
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
    const myId = useAuthStore.getState().authUser?._id;
    if (!myId) return;
    const pending = await consumePendingBackgroundVoices();
    if (!pending || pending.length === 0) return;

    for (const item of pending) {
      await get().ingestNativeBackgroundVoice(item);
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

    bumpPeerMutationEpoch(peerId);

    let list = get().messagesByUser[peerId];
    if ((!list || list.length === 0) && myId) {
      list = (await getCachedMessages<Message>(myId, peerId)) || [];
    }
    const base = list || [];
    const target = base.find((m) => m._id === messageId);
    if (target?.isVoice) {
      deleteLocalVoiceFile(target.voiceUri || messageId);
    }

    const nextList = base.filter((m) => m._id !== messageId);
    if (myId) {
      setCachedMessages(myId, peerId, nextList);
      await removeVoiceOutboxItem(myId, messageId);
      const stickerOutbox = await getPendingStickerOutbox(myId);
      const filteredStickers = stickerOutbox.filter((x) => x.messageId !== messageId);
      if (filteredStickers.length !== stickerOutbox.length) {
        await setPendingStickerOutbox(myId, filteredStickers);
      }
    }

    const latest = getLatestValidMessage(nextList);
    set((state) => ({
      messagesByUser: { ...state.messagesByUser, [peerId]: nextList },
      messages: state.selectedUser?._id === peerId ? nextList : state.messages,
      lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latest, myId),
      editingMessage: state.editingMessage?._id === messageId ? null : state.editingMessage,
      replyingToMessage:
        state.replyingToMessage?._id === messageId ? null : state.replyingToMessage,
    }));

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
      const { selectedUser, unreadCounts } = get();

      if (newMessage.image) {
        prefetchImageUrls([newMessage.image]);
      }

      // Append to peer's cached conversation even if another chat or tab is currently open
      let existingList = get().messagesByUser[peerId];
      if ((!existingList || existingList.length === 0) && myId) {
        existingList = (await getCachedMessages<Message>(myId, peerId)) || [];
      }

      const baseList = existingList || [];
      const matchIdx = baseList.findIndex(
        (m) =>
          m._id === newMessage._id ||
          (newMessage.localId && (m.localId === newMessage.localId || m._id === newMessage.localId))
      );

      let updatedList: Message[];
      if (matchIdx !== -1) {
        const existing = baseList[matchIdx];
        updatedList = baseList.map((m, idx) =>
          idx === matchIdx
            ? { ...newMessage, localId: existing.localId || newMessage.localId, clientCreatedAt: existing.clientCreatedAt }
            : m
        );
      } else {
        const hasRecentDupe = baseList.some(
          (m) =>
            m.senderId?.toString() === senderId &&
            m.text === newMessage.text &&
            Math.abs(new Date(m.createdAt).getTime() - new Date(newMessage.createdAt).getTime()) < 4000
        );
        const liveMessage: Message = { ...newMessage, clientCreatedAt: Date.now() };
        updatedList = hasRecentDupe ? baseList : [...baseList, liveMessage];
      }

      if (myId) {
        setCachedMessages(myId, peerId, updatedList);
      }
      const latestValid = getLatestValidMessage(updatedList);

      if (selectedUser && selectedUser._id.toString() === peerId) {
        set((state) => ({
          messages: updatedList,
          messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
          ...(isFromMe
            ? {}
            : {
                isTyping: false,
                typingUsers: { ...state.typingUsers, [peerId]: false },
              }),
        }));
        if (!isFromMe && newMessage._id) {
          get().markMessageAsRead(selectedUser._id, [newMessage._id]);
        }
      } else if (!isFromMe) {
        const nextUnread = {
          ...unreadCounts,
          [peerId]: (unreadCounts[peerId] || 0) + 1,
        };
        if (myId) setCachedUnreadCounts(myId, nextUnread);
        set((state) => ({
          messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
          unreadCounts: nextUnread,
          typingUsers: { ...state.typingUsers, [peerId]: false },
        }));
      } else {
        set((state) => ({
          messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, peerId, latestValid, myId),
        }));
      }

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
        const { messagesByUser, selectedUser } = get();

        let peerMessages = messagesByUser[rId];
        if ((!peerMessages || peerMessages.length === 0) && myId) {
          peerMessages = (await getCachedMessages<Message>(myId, rId)) || [];
        }

        if (peerMessages && peerMessages.length > 0) {
          const updated = peerMessages.map((msg) =>
            readSet.has(msg._id?.toString()) ? { ...msg, read: true } : msg
          );

          if (myId) setCachedMessages(myId, rId, updated);
          set((state) => {
            const latest = getLatestValidMessage(updated);
            const curLast = state.lastMessageByUser[rId];
            const patchedLast =
              latest ||
              (curLast && readSet.has(curLast._id?.toString()) ? { ...curLast, read: true } : curLast);
            return {
              messagesByUser: { ...state.messagesByUser, [rId]: updated },
              messages: selectedUser?._id?.toString() === rId ? updated : state.messages,
              ...(patchedLast
                ? { lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, rId, patchedLast, myId) }
                : {}),
            };
          });
        } else {
          const curLast = get().lastMessageByUser[rId];
          if (curLast && readSet.has(curLast._id?.toString()) && !curLast.read) {
            set((state) => ({
              lastMessageByUser: withUpdatedLastMessage(
                state.lastMessageByUser,
                rId,
                { ...curLast, read: true },
                myId
              ),
            }));
          }
        }
      }
    );

    socket.on('typing', ({ from }: { from: string }) => {
      if (!from) return;
      const fromId = from.toString();
      clearTypingTimeout(fromId);
      const timer = setTimeout(() => {
        typingTimeoutsByPeer.delete(fromId);
        set((state) => ({
          typingUsers: { ...state.typingUsers, [fromId]: false },
          ...(state.selectedUser?._id === fromId ? { isTyping: false } : {}),
        }));
      }, 6000);
      typingTimeoutsByPeer.set(fromId, timer);

      set((state) => ({
        typingUsers: { ...state.typingUsers, [fromId]: true },
        ...(state.selectedUser?._id === fromId ? { isTyping: true } : {}),
      }));
    });

    socket.on('stopTyping', ({ from }: { from: string }) => {
      if (!from) return;
      const fromId = from.toString();
      clearTypingTimeout(fromId);
      set((state) => ({
        typingUsers: { ...state.typingUsers, [fromId]: false },
        ...(state.selectedUser?._id === fromId ? { isTyping: false } : {}),
      }));
    });

    socket.on('messageDelivered', async ({ messageIds = [] }: { messageIds?: string[] }) => {
      const idSet = new Set(
        (Array.isArray(messageIds) ? messageIds : []).map((id) => id?.toString()).filter(Boolean)
      );
      if (idSet.size === 0) return;

      const myId = useAuthStore.getState().authUser?._id;
      const { messagesByUser, lastMessageByUser, selectedUser } = get();
      const nextByUser: Record<string, Message[]> = {};
      let nextLastByUser = lastMessageByUser;
      let anyChanged = false;
      let lastMapChanged = false;

      for (const [peerId, list] of Object.entries(messagesByUser)) {
        if (!Array.isArray(list)) continue;
        let peerChanged = false;
        const updated = list.map((m) => {
          if (idSet.has(m._id?.toString()) && !m.delivered) {
            peerChanged = true;
            return { ...m, delivered: true };
          }
          return m;
        });
        nextByUser[peerId] = updated;
        if (peerChanged) {
          anyChanged = true;
          if (myId) setCachedMessages(myId, peerId, updated);
        }
      }

      for (const [peerId, lastMsg] of Object.entries(lastMessageByUser)) {
        if (lastMsg && idSet.has(lastMsg._id?.toString()) && !lastMsg.delivered) {
          if (!lastMapChanged) {
            nextLastByUser = { ...lastMessageByUser };
            lastMapChanged = true;
          }
          nextLastByUser[peerId] = { ...lastMsg, delivered: true };
        }
      }

      if (!anyChanged && !lastMapChanged) return;
      if (lastMapChanged && myId) {
        setCachedLastMessages(myId, nextLastByUser);
      }
      set((state) => ({
        messagesByUser: anyChanged ? nextByUser : state.messagesByUser,
        lastMessageByUser: lastMapChanged ? nextLastByUser : state.lastMessageByUser,
        messages:
          anyChanged && selectedUser && nextByUser[selectedUser._id]
            ? nextByUser[selectedUser._id]
            : state.messages.map((m) =>
                idSet.has(m._id?.toString()) ? { ...m, delivered: true } : m
              ),
      }));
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
        if (myId) {
          const outbox = await getPendingStickerOutbox(myId);
          const filtered = outbox.filter((x) => x.peerId.toString() !== pId);
          if (filtered.length !== outbox.length) {
            await setPendingStickerOutbox(myId, filtered);
          }
          const voiceOutbox = await getPendingVoiceOutbox(myId);
          const filteredVoice = voiceOutbox.filter((x) => x.peerId.toString() !== pId);
          if (filteredVoice.length !== voiceOutbox.length) {
            await setPendingVoiceOutbox(myId, filteredVoice);
          }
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

        let existingList = get().messagesByUser[peerId];
        if ((!existingList || existingList.length === 0) && myId) {
          existingList = (await getCachedMessages<Message>(myId, peerId)) || [];
        }
        const baseList = existingList || [];

        const initialMsg: Message = {
          ...rest,
          isSticker: true,
          stickerHash: incoming.stickerHash,
          ...(existingLocalUri ? { stickerUri: existingLocalUri } : {}),
          stickerStatus: alreadyOnDevice ? 'sent' : 'downloading',
          localOnly: true,
          delivered: Boolean(incoming.delivered),
          expiresAt: incoming.expiresAt || null,
          clientCreatedAt: receivedAt,
        };

        let updatedList: Message[];
        const waitingMatchIdx = isRetryPayload
          ? baseList.findIndex(
              (m) => m.stickerHash === incoming.stickerHash && !m.stickerUri
            )
          : baseList.findIndex((m) => m._id === incoming._id);

        if (waitingMatchIdx !== -1) {
          updatedList = baseList.map((m, idx) =>
            idx === waitingMatchIdx
              ? {
                  ...m,
                  ...initialMsg,
                  _id: m._id,
                  stickerUri: existingLocalUri || m.stickerUri,
                  localId: m.localId,
                  clientCreatedAt: m.clientCreatedAt,
                }
              : m
          );
        } else {
          updatedList = [...baseList, initialMsg];
        }

        const { selectedUser, unreadCounts } = get();
        const isViewing = Boolean(selectedUser && selectedUser._id.toString() === peerId);
        const needsCloudFetchFirst =
          !isFromMe && !alreadyOnDevice && !dataBase64 && Boolean(stickerUrl);

        const ackStickerReceipt = () => {
          if (isFromMe) return;
          socket.emit('stickerDelivered', {
            to: senderId,
            messageId: incoming._id,
            stickerHash: incoming.stickerHash,
          });
          const activePeerId = get().selectedUser?._id?.toString();
          if (activePeerId === peerId) {
            get().markMessageAsRead(activePeerId, [incoming._id]);
          }
        };

        const latestValidSticker = getLatestValidMessage(updatedList);

        if (isViewing) {
          set((state) => ({
            messages: updatedList,
            messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
            lastMessageByUser: withUpdatedLastMessage(
              state.lastMessageByUser,
              peerId,
              latestValidSticker,
              myId
            ),
            ...(isFromMe ? {} : { typingUsers: { ...state.typingUsers, [peerId]: false } }),
          }));
          if (!isFromMe && !needsCloudFetchFirst) {
            ackStickerReceipt();
          }
        } else if (!isFromMe) {
          if (!needsCloudFetchFirst) {
            socket.emit('stickerDelivered', {
              to: senderId,
              messageId: incoming._id,
              stickerHash: incoming.stickerHash,
            });
          }
          const nextUnread = {
            ...unreadCounts,
            [peerId]: (unreadCounts[peerId] || 0) + 1,
          };
          if (myId) setCachedUnreadCounts(myId, nextUnread);
          set((state) => ({
            messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
            lastMessageByUser: withUpdatedLastMessage(
              state.lastMessageByUser,
              peerId,
              latestValidSticker,
              myId
            ),
            unreadCounts: nextUnread,
            typingUsers: { ...state.typingUsers, [peerId]: false },
          }));
        } else {
          set((state) => ({
            messagesByUser: { ...state.messagesByUser, [peerId]: updatedList },
            lastMessageByUser: withUpdatedLastMessage(
              state.lastMessageByUser,
              peerId,
              latestValidSticker,
              myId
            ),
          }));
        }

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

        if (alreadyOnDevice) {
          if (!isFromMe) {
            markStickerHashKnownByPeer(peerId, incoming.stickerHash, myId);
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
          if (needsCloudFetchFirst) {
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
      async ({ peerId, messageId }: { peerId: string; messageId: string }) => {
        if (!peerId || !messageId) return;
        const pId = peerId.toString();
        const myId = useAuthStore.getState().authUser?._id;
        bumpPeerMutationEpoch(pId);

        let list = get().messagesByUser[pId];
        if ((!list || list.length === 0) && myId) {
          list = (await getCachedMessages<Message>(myId, pId)) || [];
        }
        const base = list || [];
        const target = base.find((m) => m._id === messageId);
        deleteLocalVoiceFile(target?.voiceUri || messageId);

        const nextList = base.filter((m) => m._id !== messageId);
        if (myId) {
          setCachedMessages(myId, pId, nextList);
          await removeVoiceOutboxItem(myId, messageId);
        }

        const latest = getLatestValidMessage(nextList);
        set((state) => ({
          messagesByUser: { ...state.messagesByUser, [pId]: nextList },
          messages: state.selectedUser?._id === pId ? nextList : state.messages,
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, pId, latest, myId),
        }));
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
      async ({ peerId, messageId }: { peerId: string; messageId: string }) => {
        if (!peerId || !messageId) return;
        const pId = peerId.toString();
        const myId = useAuthStore.getState().authUser?._id;
        bumpPeerMutationEpoch(pId);

        let list = get().messagesByUser[pId];
        if ((!list || list.length === 0) && myId) {
          list = (await getCachedMessages<Message>(myId, pId)) || [];
        }
        const base = list || [];
        const target = base.find((m) => m._id === messageId);
        if (target?.isVoice) {
          deleteLocalVoiceFile(target.voiceUri || messageId);
        }

        const nextList = base.filter((m) => m._id !== messageId);
        if (myId) {
          setCachedMessages(myId, pId, nextList);
          await removeVoiceOutboxItem(myId, messageId);
        }

        const latest = getLatestValidMessage(nextList);
        set((state) => ({
          messagesByUser: { ...state.messagesByUser, [pId]: nextList },
          messages: state.selectedUser?._id === pId ? nextList : state.messages,
          lastMessageByUser: withUpdatedLastMessage(state.lastMessageByUser, pId, latest, myId),
          editingMessage: state.editingMessage?._id === messageId ? null : state.editingMessage,
          replyingToMessage:
            state.replyingToMessage?._id === messageId ? null : state.replyingToMessage,
        }));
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
    socket.off('conversationCleared');
    socket.off('allConversationsCleared');
    socket.off('typing');
    socket.off('stopTyping');
  },

  setSelectedUser: (selectedUser) => {
    const peerId = selectedUser?._id;
    const peerMessages = peerId ? get().messagesByUser[peerId] || [] : [];
    const peerTyping = peerId ? Boolean(get().typingUsers[peerId]) : false;
    set({
      selectedUser,
      isTyping: peerTyping,
      messages: peerMessages,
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
    if (myId) {
      setCachedMessages(myId, userId, []);
      const outbox = await getPendingStickerOutbox(myId);
      const filtered = outbox.filter((x) => x.peerId.toString() !== userId.toString());
      if (filtered.length !== outbox.length) {
        await setPendingStickerOutbox(myId, filtered);
      }
      const voiceOutbox = await getPendingVoiceOutbox(myId);
      const filteredVoice = voiceOutbox.filter((x) => x.peerId.toString() !== userId.toString());
      if (filteredVoice.length !== voiceOutbox.length) {
        await setPendingVoiceOutbox(myId, filteredVoice);
      }
    }

    try {
      await axiosInstance.delete(`/messages/deleteAll/${userId}`);
    } catch {
      await get().getMessages(userId, true);
    }
  },

  fetchUnreadCounts: async () => {
    const myId = useAuthStore.getState().authUser?._id;
    const globalEpochAtStart = globalChatMutationEpoch;
    const peerEpochAtStart = new Map(chatMutationEpochByPeer);

    try {
      const res = await axiosInstance.get('/messages/unreadcounts', {
        params: { includeClears: '1', includeLastMessages: '1' },
      });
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

          const existing = nextLastMessages[peerId];
          if (!existing) {
            nextLastMessages[peerId] = rawServerMsg;
          } else if (existing._id === rawServerMsg._id) {
            nextLastMessages[peerId] = { ...existing, ...rawServerMsg };
          } else if (!existing._id.startsWith('temp_')) {
            if (getMessageTimeMs(rawServerMsg) >= getMessageTimeMs(existing)) {
              nextLastMessages[peerId] = rawServerMsg;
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
        if (myId) {
          setCachedLastMessages(myId, nextLastMessages);
          if (serverPeers) setCachedConversationPeers(myId, mergedPeers);
        }
        return {
          unreadCounts: countMap,
          lastMessageByUser: nextLastMessages,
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
    } catch {
      // Keep cached unread counts & last messages if offline
    }
  },

  markMessageAsRead: async (userId: string, messageIds?: string[]) => {
    if (!userId) return;
    const myId = useAuthStore.getState().authUser?._id;
    const existingList = get().messagesByUser[userId] || [];
    const localUnreadIds = existingList
      .filter((m) => m.senderId === userId && !m.read && !m._id.startsWith('temp_'))
      .map((m) => m._id);

    const mergedIds = Array.from(
      new Set([...(messageIds || []), ...localUnreadIds].filter((id) => id && !id.startsWith('temp_')))
    );

    set((state) => {
      const nextUnread = { ...state.unreadCounts, [userId]: 0 };
      if (myId) setCachedUnreadCounts(myId, nextUnread);

      const list = state.messagesByUser[userId];
      if (!list || list.length === 0) {
        return { unreadCounts: nextUnread };
      }

      const idSet = mergedIds.length > 0 ? new Set(mergedIds) : null;
      let changed = false;
      const updated = list.map((m) => {
        if (m.senderId === userId && !m.read && (!idSet || idSet.has(m._id))) {
          changed = true;
          return { ...m, read: true };
        }
        return m;
      });

      if (changed && myId) {
        setCachedMessages(myId, userId, updated);
      }

      return {
        unreadCounts: nextUnread,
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

    try {
      await axiosInstance.put(`/messages/read/${userId}`);
    } catch {
      // ignore
    }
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
      let changedLast = false;
      let changedPeers = false;
      let changedUnread = false;

      for (const bid of blockedSet) {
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
        ...(selectedBlocked
          ? {
              selectedUser: null,
              messages: [],
              isTyping: false,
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
      isTyping: false,
      editingMessage: null,
      replyingToMessage: null,
    });
  },
}));
