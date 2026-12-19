import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { Image as ExpoImage } from 'expo-image';

const AUTH_USER_CACHE_KEY = 'chatter_cached_auth_user';
const MAX_CACHED_MESSAGES_PER_CHAT = 80;
const WRITE_COALESCE_MS = 160;

const isSSR = Platform.OS === 'web' && typeof window === 'undefined';

// Per-key serialized & coalesced write engine so bursty message/receipt updates
// trigger a single off-frame JSON.stringify + AsyncStorage write in strict order.
const pendingWriteValues = new Map<string, unknown>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const keyWriteChains = new Map<string, Promise<void>>();

function enqueueSerializedOp(key: string, op: () => Promise<void>): Promise<void> {
  const prev = keyWriteChains.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(op)
    .catch(() => {});
  keyWriteChains.set(key, next);
  next.finally(() => {
    if (keyWriteChains.get(key) === next) {
      keyWriteChains.delete(key);
    }
  });
  return next;
}

async function readJson<T>(key: string): Promise<T | null> {
  if (isSSR) return null;
  if (pendingWriteValues.has(key)) {
    return pendingWriteValues.get(key) as T;
  }
  try {
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeJsonImmediate(key: string, value: unknown): Promise<void> {
  if (isSSR) return;
  const existingTimer = writeTimers.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer);
    writeTimers.delete(key);
  }
  pendingWriteValues.delete(key);
  await enqueueSerializedOp(key, async () => {
    try {
      await AsyncStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota or serialization issues cleanly
    }
  });
}

function writeJsonCoalesced(key: string, value: unknown): Promise<void> {
  if (isSSR) return Promise.resolve();
  pendingWriteValues.set(key, value);
  const existingTimer = writeTimers.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      writeTimers.delete(key);
      const latest = pendingWriteValues.get(key);
      pendingWriteValues.delete(key);
      if (latest === undefined) {
        resolve();
        return;
      }
      enqueueSerializedOp(key, async () => {
        try {
          await AsyncStorage.setItem(key, JSON.stringify(latest));
        } catch {
          // ignore
        }
      }).finally(resolve);
    }, WRITE_COALESCE_MS);
    writeTimers.set(key, timer);
  });
}

export function cancelPendingWritesForPrefix(prefix: string): void {
  for (const [key, timer] of writeTimers.entries()) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer);
      writeTimers.delete(key);
      pendingWriteValues.delete(key);
    }
  }
}

async function drainKeyChainsForPrefix(prefix: string): Promise<void> {
  const inflight: Promise<void>[] = [];
  for (const [key, chain] of keyWriteChains.entries()) {
    if (key.startsWith(prefix)) {
      inflight.push(chain);
    }
  }
  if (inflight.length > 0) {
    await Promise.allSettled(inflight);
  }
}

function userPrefix(userId: string): string {
  return `chatter_cache_${userId}_`;
}

export async function getCachedAuthUser<T>(): Promise<T | null> {
  return readJson<T>(AUTH_USER_CACHE_KEY);
}

export async function setCachedAuthUser(user: unknown): Promise<void> {
  await writeJsonImmediate(AUTH_USER_CACHE_KEY, user);
}

export async function clearCachedAuthUser(): Promise<void> {
  if (isSSR) return;
  cancelPendingWritesForPrefix(AUTH_USER_CACHE_KEY);
  await enqueueSerializedOp(AUTH_USER_CACHE_KEY, async () => {
    try {
      await AsyncStorage.removeItem(AUTH_USER_CACHE_KEY);
    } catch {
      // ignore
    }
  });
}

export async function getCachedFriends<T>(userId: string): Promise<T[] | null> {
  return readJson<T[]>(`${userPrefix(userId)}friends`);
}

export async function setCachedFriends<T>(userId: string, friends: T[]): Promise<void> {
  await writeJsonCoalesced(`${userPrefix(userId)}friends`, friends);
}

export async function getCachedUsers<T>(userId: string): Promise<T[] | null> {
  return readJson<T[]>(`${userPrefix(userId)}users`);
}

export async function setCachedUsers<T>(userId: string, users: T[]): Promise<void> {
  await writeJsonCoalesced(`${userPrefix(userId)}users`, users);
}

export async function getCachedPendingRequests<T>(userId: string): Promise<T[] | null> {
  return readJson<T[]>(`${userPrefix(userId)}pending_reqs`);
}

export async function setCachedPendingRequests<T>(userId: string, requests: T[]): Promise<void> {
  await writeJsonCoalesced(`${userPrefix(userId)}pending_reqs`, requests);
}

export async function getCachedUnreadCounts(userId: string): Promise<Record<string, number> | null> {
  return readJson<Record<string, number>>(`${userPrefix(userId)}unread`);
}

export async function setCachedUnreadCounts(
  userId: string,
  counts: Record<string, number>,
  immediate = false
): Promise<void> {
  const key = `${userPrefix(userId)}unread`;
  if (immediate) {
    await writeJsonImmediate(key, counts);
  } else {
    await writeJsonCoalesced(key, counts);
  }
}

export async function getCachedLastMessages<T>(userId: string): Promise<Record<string, T> | null> {
  return readJson<Record<string, T>>(`${userPrefix(userId)}last_messages`);
}

export async function setCachedLastMessages<
  T extends { _id?: string; localId?: string; stickerUri?: string }
>(
  userId: string,
  lastMessages: Record<string, T>,
  immediate = false
): Promise<void> {
  const cleanMap: Record<string, Omit<T, 'localId'>> = {};
  for (const [peerId, msg] of Object.entries(lastMessages || {})) {
    if (!msg || (msg._id && msg._id.startsWith('temp_'))) continue;
    const { localId: _l, ...rest } = msg;
    if (typeof rest.stickerUri === 'string' && rest.stickerUri.startsWith('data:')) {
      delete (rest as { stickerUri?: string }).stickerUri;
    }
    cleanMap[peerId] = rest;
  }
  const key = `${userPrefix(userId)}last_messages`;
  if (immediate) {
    await writeJsonImmediate(key, cleanMap);
  } else {
    await writeJsonCoalesced(key, cleanMap);
  }
}

export async function getCachedConversationPeers<T>(userId: string): Promise<Record<string, T> | null> {
  return readJson<Record<string, T>>(`${userPrefix(userId)}conversation_peers`);
}

export async function setCachedConversationPeers<T>(
  userId: string,
  peers: Record<string, T>,
  immediate = false
): Promise<void> {
  const key = `${userPrefix(userId)}conversation_peers`;
  if (immediate) {
    await writeJsonImmediate(key, peers);
  } else {
    await writeJsonCoalesced(key, peers);
  }
}

export async function getAllCachedMessagesByPeer<T>(userId: string): Promise<Record<string, T[]>> {
  if (isSSR || !userId) return {};
  try {
    const keys = await AsyncStorage.getAllKeys();
    const chatPrefix = `${userPrefix(userId)}chat_`;
    const chatKeys = keys.filter((k) => k.startsWith(chatPrefix));
    if (chatKeys.length === 0) return {};

    const pairs = await AsyncStorage.multiGet(chatKeys);
    const result: Record<string, T[]> = {};
    for (const [key, raw] of pairs) {
      if (!raw) continue;
      const peerId = key.slice(chatPrefix.length);
      if (!peerId) continue;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          result[peerId] = parsed as T[];
        }
      } catch {
        // Ignore malformed cache entry
      }
    }
    return result;
  } catch {
    return {};
  }
}

export interface PendingMessageOutboxItem {
  localId: string;
  peerId: string;
  text?: string;
  localImageUri?: string;
  uploadedImageUrl?: string;
  image?: string;
  replyTo?: {
    messageId: string;
    senderId: string;
    senderName?: string;
    text?: string;
    hasImage?: boolean;
    isSticker?: boolean;
    isVoice?: boolean;
    voiceDurationMs?: number;
  } | null;
  createdAt: string;
  expiresAt?: string | null;
  status: 'queued' | 'failed';
  errorMessage?: string;
  attempts: number;
}

export async function getPendingMessageOutbox(
  userId: string
): Promise<PendingMessageOutboxItem[]> {
  return (await readJson<PendingMessageOutboxItem[]>(`${userPrefix(userId)}message_outbox`)) || [];
}

export async function setPendingMessageOutbox(
  userId: string,
  items: PendingMessageOutboxItem[]
): Promise<void> {
  await writeJsonImmediate(`${userPrefix(userId)}message_outbox`, items.slice(-100));
}

export async function upsertPendingMessageOutboxItem(
  userId: string,
  item: PendingMessageOutboxItem
): Promise<void> {
  const key = `${userPrefix(userId)}message_outbox`;
  await enqueueSerializedOp(key, async () => {
    try {
      const raw = await AsyncStorage.getItem(key);
      const list: PendingMessageOutboxItem[] = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(list) ? list.filter((x) => x.localId !== item.localId) : [];
      next.push(item);
      await AsyncStorage.setItem(key, JSON.stringify(next.slice(-100)));
    } catch {
      // ignore
    }
  });
}

export async function removePendingMessageOutboxItem(
  userId: string,
  localId: string
): Promise<void> {
  const key = `${userPrefix(userId)}message_outbox`;
  await enqueueSerializedOp(key, async () => {
    try {
      const raw = await AsyncStorage.getItem(key);
      if (!raw) return;
      const list: PendingMessageOutboxItem[] = JSON.parse(raw);
      if (!Array.isArray(list)) return;
      const next = list.filter((x) => x.localId !== localId);
      if (next.length !== list.length) {
        await AsyncStorage.setItem(key, JSON.stringify(next));
      }
    } catch {
      // ignore
    }
  });
}

export async function removePendingOutboxItemsForPeer(
  userId: string,
  peerId: string
): Promise<void> {
  if (isSSR || !userId || !peerId) return;
  const pid = String(peerId);
  const outboxKeys = [
    `${userPrefix(userId)}message_outbox`,
    `${userPrefix(userId)}sticker_outbox`,
    `${userPrefix(userId)}voice_outbox`,
  ];
  await Promise.all(
    outboxKeys.map((key) =>
      enqueueSerializedOp(key, async () => {
        try {
          const raw = await AsyncStorage.getItem(key);
          if (!raw) return;
          const list = JSON.parse(raw);
          if (!Array.isArray(list)) return;
          const next = list.filter((item: any) => String(item?.peerId || '') !== pid);
          if (next.length !== list.length) {
            await AsyncStorage.setItem(key, JSON.stringify(next));
          }
        } catch {
          // ignore
        }
      })
    )
  );
}

export interface PendingStickerOutboxItem {
  messageId: string;
  peerId: string;
  stickerHash: string;
  stickerUri?: string;
  isAnimated?: boolean;
  replyTo?: PendingMessageOutboxItem['replyTo'];
  createdAt: string;
  status?: 'queued' | 'failed';
  errorMessage?: string;
  attempts?: number;
}

export async function getPendingStickerOutbox(
  userId: string
): Promise<PendingStickerOutboxItem[]> {
  return (await readJson<PendingStickerOutboxItem[]>(`${userPrefix(userId)}sticker_outbox`)) || [];
}

export async function setPendingStickerOutbox(
  userId: string,
  items: PendingStickerOutboxItem[]
): Promise<void> {
  await writeJsonImmediate(`${userPrefix(userId)}sticker_outbox`, items.slice(-60));
}

export async function upsertPendingStickerOutboxItem(
  userId: string,
  item: PendingStickerOutboxItem
): Promise<void> {
  const key = `${userPrefix(userId)}sticker_outbox`;
  await enqueueSerializedOp(key, async () => {
    try {
      const raw = await AsyncStorage.getItem(key);
      const list: PendingStickerOutboxItem[] = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(list) ? list.filter((x) => x.messageId !== item.messageId) : [];
      next.push(item);
      await AsyncStorage.setItem(key, JSON.stringify(next.slice(-60)));
    } catch {
      // ignore
    }
  });
}

export async function removePendingStickerOutboxItem(
  userId: string,
  messageId: string
): Promise<void> {
  const key = `${userPrefix(userId)}sticker_outbox`;
  await enqueueSerializedOp(key, async () => {
    try {
      const raw = await AsyncStorage.getItem(key);
      if (!raw) return;
      const list: PendingStickerOutboxItem[] = JSON.parse(raw);
      if (!Array.isArray(list)) return;
      const next = list.filter((x) => x.messageId !== messageId);
      if (next.length !== list.length) {
        await AsyncStorage.setItem(key, JSON.stringify(next));
      }
    } catch {
      // ignore
    }
  });
}

export interface PendingVoiceOutboxItem {
  messageId: string;
  peerId: string;
  voiceUri: string;
  durationMs: number;
  waveform: number[];
  mimeType?: string;
  replyTo?: PendingMessageOutboxItem['replyTo'];
  createdAt: string;
  status?: 'queued' | 'failed';
  errorMessage?: string;
  attempts?: number;
}

export async function getPendingVoiceOutbox(
  userId: string
): Promise<PendingVoiceOutboxItem[]> {
  return (await readJson<PendingVoiceOutboxItem[]>(`${userPrefix(userId)}voice_outbox`)) || [];
}

export async function setPendingVoiceOutbox(
  userId: string,
  items: PendingVoiceOutboxItem[]
): Promise<void> {
  await writeJsonImmediate(`${userPrefix(userId)}voice_outbox`, items.slice(-60));
}

export async function upsertPendingVoiceOutboxItem(
  userId: string,
  item: PendingVoiceOutboxItem
): Promise<void> {
  const key = `${userPrefix(userId)}voice_outbox`;
  await enqueueSerializedOp(key, async () => {
    try {
      const raw = await AsyncStorage.getItem(key);
      const list: PendingVoiceOutboxItem[] = raw ? JSON.parse(raw) : [];
      const next = Array.isArray(list) ? list.filter((x) => x.messageId !== item.messageId) : [];
      next.push(item);
      await AsyncStorage.setItem(key, JSON.stringify(next.slice(-60)));
    } catch {
      // ignore
    }
  });
}

export async function removePendingVoiceOutboxItem(
  userId: string,
  messageId: string
): Promise<void> {
  const key = `${userPrefix(userId)}voice_outbox`;
  await enqueueSerializedOp(key, async () => {
    try {
      const raw = await AsyncStorage.getItem(key);
      if (!raw) return;
      const list: PendingVoiceOutboxItem[] = JSON.parse(raw);
      if (!Array.isArray(list)) return;
      const next = list.filter((x) => x.messageId !== messageId);
      if (next.length !== list.length) {
        await AsyncStorage.setItem(key, JSON.stringify(next));
      }
    } catch {
      // ignore
    }
  });
}

export async function getCachedMessages<T>(userId: string, peerId: string): Promise<T[] | null> {
  return readJson<T[]>(`${userPrefix(userId)}chat_${peerId}`);
}

export async function setCachedMessages<
  T extends { _id?: string; localId?: string; clientCreatedAt?: number; stickerUri?: string }
>(
  userId: string,
  peerId: string,
  messages: T[],
  immediate = false
): Promise<void> {
  // Persist confirmed (non-optimistic) recent slice capped to keep disk reads fast;
  // optimistic/queued/failed messages live in the durable message_outbox.
  const clean = messages
    .filter((m) => !m._id || !m._id.startsWith('temp_'))
    .slice(-MAX_CACHED_MESSAGES_PER_CHAT)
    .map(({ localId: _l, clientCreatedAt: _c, ...rest }) => {
      if (typeof rest.stickerUri === 'string' && rest.stickerUri.startsWith('data:')) {
        const { stickerUri: _dropDataUri, ...withoutDataUri } = rest;
        return withoutDataUri;
      }
      return rest;
    });
  const key = `${userPrefix(userId)}chat_${peerId}`;
  if (immediate) {
    await writeJsonImmediate(key, clean);
  } else {
    await writeJsonCoalesced(key, clean);
  }
}

export async function clearUserDataCaches(userId: string): Promise<void> {
  if (isSSR) return;
  const prefix = userPrefix(userId);
  cancelPendingWritesForPrefix(prefix);
  await drainKeyChainsForPrefix(prefix);
  try {
    const keys = await AsyncStorage.getAllKeys();
    const matching = keys.filter((k) => k.startsWith(prefix));
    if (matching.length > 0) {
      await AsyncStorage.multiRemove(matching);
    }
  } catch {
    // ignore
  }
}

export async function clearAllChatDataCaches(
  userId: string,
  beforeIso?: string | null
): Promise<void> {
  if (isSSR || !userId) return;
  const prefix = userPrefix(userId);
  cancelPendingWritesForPrefix(prefix);
  await drainKeyChainsForPrefix(prefix);
  try {
    const keys = await AsyncStorage.getAllKeys();
    const chatPrefix = `${prefix}chat_`;
    const beforeMs = beforeIso ? new Date(beforeIso).getTime() : NaN;
    const hasCutoff = !Number.isNaN(beforeMs);

    const keysToRemove = keys.filter(
      (k) =>
        k === `${prefix}unread` ||
        k === `${prefix}message_outbox` ||
        k === `${prefix}sticker_outbox` ||
        k === `${prefix}voice_outbox` ||
        (!hasCutoff && k === `${prefix}last_messages`) ||
        (!hasCutoff && k === `${prefix}conversation_peers`) ||
        (!hasCutoff && k.startsWith(chatPrefix))
    );

    if (keysToRemove.length > 0) {
      await AsyncStorage.multiRemove(keysToRemove);
    }

    if (hasCutoff) {
      const lastMsgKey = `${prefix}last_messages`;
      try {
        const rawLast = await AsyncStorage.getItem(lastMsgKey);
        if (rawLast) {
          const parsed = JSON.parse(rawLast) as Record<string, { createdAt?: string; clientCreatedAt?: number }>;
          if (parsed && typeof parsed === 'object') {
            const keptMap: Record<string, unknown> = {};
            for (const [pid, msg] of Object.entries(parsed)) {
              const t = msg?.clientCreatedAt || new Date(msg?.createdAt || 0).getTime();
              if (!Number.isNaN(t) && t > beforeMs) {
                keptMap[pid] = msg;
              }
            }
            if (Object.keys(keptMap).length === 0) {
              await AsyncStorage.removeItem(lastMsgKey);
            } else {
              await AsyncStorage.setItem(lastMsgKey, JSON.stringify(keptMap));
            }
          }
        }
      } catch {
        await AsyncStorage.removeItem(lastMsgKey).catch(() => {});
      }

      const chatKeys = keys.filter((k) => k.startsWith(chatPrefix));
      for (const ck of chatKeys) {
        try {
          const raw = await AsyncStorage.getItem(ck);
          if (!raw) continue;
          const list = JSON.parse(raw) as Array<{ createdAt?: string; clientCreatedAt?: number }>;
          if (!Array.isArray(list)) {
            await AsyncStorage.removeItem(ck);
            continue;
          }
          const kept = list.filter((m) => {
            const t = m.clientCreatedAt || new Date(m.createdAt || 0).getTime();
            return !Number.isNaN(t) && t > beforeMs;
          });
          if (kept.length === 0) {
            await AsyncStorage.removeItem(ck);
          } else if (kept.length !== list.length) {
            await AsyncStorage.setItem(ck, JSON.stringify(kept));
          }
        } catch {
          await AsyncStorage.removeItem(ck).catch(() => {});
        }
      }
    }
  } catch {
    // ignore
  }
}

export async function getKnownStickerHashesMap(
  userId: string
): Promise<Record<string, string[]>> {
  return (await readJson<Record<string, string[]>>(`${userPrefix(userId)}known_stickers`)) || {};
}

export async function setKnownStickerHashesMap(
  userId: string,
  map: Record<string, string[]>
): Promise<void> {
  await writeJsonCoalesced(`${userPrefix(userId)}known_stickers`, map);
}

const prefetchedUrls = new Set<string>();
const pendingPrefetchQueue: string[] = [];
let prefetchDrainTimer: ReturnType<typeof setTimeout> | null = null;
const PREFETCH_BATCH_SIZE = 8;
const PREFETCH_DEFER_MS = 1200;

function schedulePrefetchDrain(): void {
  if (prefetchDrainTimer || pendingPrefetchQueue.length === 0) return;
  prefetchDrainTimer = setTimeout(() => {
    prefetchDrainTimer = null;
    if (pendingPrefetchQueue.length === 0) return;
    const batch = pendingPrefetchQueue.splice(0, PREFETCH_BATCH_SIZE);
    try {
      ExpoImage.prefetch(batch, 'memory-disk')
        .catch(() => {})
        .finally(() => {
          if (pendingPrefetchQueue.length > 0) {
            schedulePrefetchDrain();
          }
        });
    } catch {
      // ignore
    }
  }, PREFETCH_DEFER_MS);
}

/**
 * Warms remote Cloudinary avatars and chat photo URLs into expo-image's
 * memory-disk cache in small deferred batches so startup & 2G connections
 * never get saturated by simultaneous image downloads.
 */
export function prefetchImageUrls(urls: (string | null | undefined)[]): void {
  if (Platform.OS === 'web') return;
  let added = 0;

  for (const raw of urls) {
    if (!raw || typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('http') || prefetchedUrls.has(trimmed)) continue;
    prefetchedUrls.add(trimmed);
    pendingPrefetchQueue.push(trimmed);
    added++;
  }

  if (added > 0) {
    schedulePrefetchDrain();
  }
}

/**
 * Prefetches a single remote URL and resolves once cached (or after timeoutMs)
 * so local optimistic photo URIs swap seamlessly with zero visual reload flash.
 */
export async function prefetchImageUrlWithTimeout(
  url: string | null | undefined,
  timeoutMs = 1500
): Promise<void> {
  if (Platform.OS === 'web' || !url || !url.startsWith('http')) return;
  prefetchedUrls.add(url);
  try {
    await Promise.race([
      ExpoImage.prefetch([url], 'memory-disk').catch(() => false),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    // ignore
  }
}
