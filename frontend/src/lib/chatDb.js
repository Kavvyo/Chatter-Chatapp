const DB_NAME = "chatter_messages_db";
const DB_VERSION = 2;
const STORE_CHATS = "chats";
const STORE_OUTBOX = "outbox";
const STORE_VOICES = "voices";
const MAX_CACHED_PER_CHAT = 150;
const MAX_LOCAL_VOICES_PER_CHAT = 60;

let dbPromise = null;

function isIndexedDbAvailable() {
  return typeof window !== "undefined" && typeof window.indexedDB !== "undefined";
}

function openChatDb() {
  if (!isIndexedDbAvailable()) return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_CHATS)) {
          db.createObjectStore(STORE_CHATS, { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          const outboxStore = db.createObjectStore(STORE_OUTBOX, { keyPath: "localId" });
          outboxStore.createIndex("byUser", "userId", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_VOICES)) {
          const voiceStore = db.createObjectStore(STORE_VOICES, { keyPath: "messageId" });
          voiceStore.createIndex("byChat", "chatKey", { unique: false });
          voiceStore.createIndex("byUser", "userId", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
}

function chatKey(userId, peerId) {
  return `${userId}:${peerId}`;
}

export async function getCachedChatMessages(userId, peerId) {
  if (!userId || !peerId) return [];
  const db = await openChatDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHATS, "readonly");
      const req = tx.objectStore(STORE_CHATS).get(chatKey(userId, peerId));
      req.onsuccess = () => {
        const list = req.result?.messages;
        resolve(Array.isArray(list) ? list : []);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

// Coalesced per-chat IndexedDB writes so bursts don't thrash transactions
const pendingChatWrites = new Map();
const chatWriteTimers = new Map();

export function saveCachedChatMessages(userId, peerId, messages) {
  if (!userId || !peerId || !Array.isArray(messages)) return;
  const key = chatKey(userId, peerId);
  const confirmed = messages
    .filter((m) => m && m._id && !m._id.toString().startsWith("temp_") && !m.localOnly)
    .slice(-MAX_CACHED_PER_CHAT)
    .map((m) => {
      const rest = { ...m };
      delete rest.clientCreatedAt;
      return rest;
    });

  pendingChatWrites.set(key, { key, userId: userId.toString(), peerId: peerId.toString(), messages: confirmed });
  if (chatWriteTimers.has(key)) {
    clearTimeout(chatWriteTimers.get(key));
  }
  const timer = setTimeout(async () => {
    chatWriteTimers.delete(key);
    const payload = pendingChatWrites.get(key);
    pendingChatWrites.delete(key);
    if (!payload) return;
    const db = await openChatDb();
    if (!db) return;
    try {
      const tx = db.transaction(STORE_CHATS, "readwrite");
      tx.objectStore(STORE_CHATS).put(payload);
    } catch {
      // ignore quota/private-mode errors
    }
  }, 150);
  chatWriteTimers.set(key, timer);
}

export async function clearCachedChatMessages(userId, peerId) {
  if (!userId || !peerId) return;
  const key = chatKey(userId, peerId);
  if (chatWriteTimers.has(key)) {
    clearTimeout(chatWriteTimers.get(key));
    chatWriteTimers.delete(key);
    pendingChatWrites.delete(key);
  }
  const db = await openChatDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_CHATS, "readwrite");
      tx.objectStore(STORE_CHATS).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function getUserOutbox(userId) {
  if (!userId) return [];
  const db = await openChatDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, "readonly");
      const idx = tx.objectStore(STORE_OUTBOX).index("byUser");
      const req = idx.getAll(userId.toString());
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        resolve(rows);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

// Serialize IndexedDB outbox mutations so fire-and-forget upsert always commits strictly before remove
let outboxOpChain = Promise.resolve();
function enqueueOutboxOp(op) {
  const next = outboxOpChain.catch(() => {}).then(op).catch(() => {});
  outboxOpChain = next;
  return next;
}

export function upsertOutboxItem(item) {
  if (!item?.localId || !item?.userId) return Promise.resolve();
  return enqueueOutboxOp(async () => {
    const db = await openChatDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_OUTBOX, "readwrite");
        tx.objectStore(STORE_OUTBOX).put({
          ...item,
          userId: item.userId.toString(),
          peerId: item.peerId.toString(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  });
}

export function removeOutboxItem(localId) {
  if (!localId) return Promise.resolve();
  return enqueueOutboxOp(async () => {
    const db = await openChatDb();
    if (!db) return;
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_OUTBOX, "readwrite");
        tx.objectStore(STORE_OUTBOX).delete(localId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  });
}

export async function clearPeerOutbox(userId, peerId) {
  if (!userId || !peerId) return;
  const rows = await getUserOutbox(userId);
  const pStr = peerId.toString();
  const toDelete = rows.filter((r) => r.peerId === pStr).map((r) => r.localId);
  if (toDelete.length === 0) return;
  const db = await openChatDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, "readwrite");
      const store = tx.objectStore(STORE_OUTBOX);
      for (const id of toDelete) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllUserChatDb(userId) {
  if (!userId) return;
  const uid = userId.toString();
  for (const [k, timer] of chatWriteTimers.entries()) {
    if (k.startsWith(`${uid}:`)) {
      clearTimeout(timer);
      chatWriteTimers.delete(k);
      pendingChatWrites.delete(k);
    }
  }
  const db = await openChatDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const storeNames = db.objectStoreNames.contains(STORE_VOICES)
        ? [STORE_CHATS, STORE_OUTBOX, STORE_VOICES]
        : [STORE_CHATS, STORE_OUTBOX];
      const tx = db.transaction(storeNames, "readwrite");
      const chatStore = tx.objectStore(STORE_CHATS);
      const chatCursor = chatStore.openCursor();
      chatCursor.onsuccess = () => {
        const cursor = chatCursor.result;
        if (!cursor) return;
        if (typeof cursor.key === "string" && cursor.key.startsWith(`${uid}:`)) {
          cursor.delete();
        }
        cursor.continue();
      };

      const outboxStore = tx.objectStore(STORE_OUTBOX);
      const outboxIdx = outboxStore.index("byUser");
      const outboxCursor = outboxIdx.openCursor(uid);
      outboxCursor.onsuccess = () => {
        const cursor = outboxCursor.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };

      if (db.objectStoreNames.contains(STORE_VOICES)) {
        const voiceStore = tx.objectStore(STORE_VOICES);
        const voiceIdx = voiceStore.index("byUser");
        const voiceCursor = voiceIdx.openCursor(uid);
        voiceCursor.onsuccess = () => {
          const cursor = voiceCursor.result;
          if (!cursor) return;
          cursor.delete();
          cursor.continue();
        };
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// Local Web Voice Message Storage (persisted in IndexedDB, playable via Blob object URLs)
const voiceBlobUrlCache = new Map(); // messageId -> objectURL

function base64ToBlob(dataBase64, mimeType = "audio/mp4") {
  if (!dataBase64 || typeof dataBase64 !== "string") return null;
  try {
    const cleaned = dataBase64.includes(",") ? dataBase64.split(",").pop() : dataBase64;
    const binary = window.atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType || "audio/mp4" });
  } catch {
    return null;
  }
}

export function dataUrlToBlob(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return null;
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) return null;
  const header = dataUrl.slice(5, commaIdx);
  const mime = header.split(";")[0] || "image/jpeg";
  return base64ToBlob(dataUrl.slice(commaIdx + 1), mime);
}

function getOrCreateVoiceUrl(messageId, blob, fallbackDataUrl) {
  if (voiceBlobUrlCache.has(messageId)) {
    return voiceBlobUrlCache.get(messageId);
  }
  if (blob instanceof Blob && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    const url = URL.createObjectURL(blob);
    voiceBlobUrlCache.set(messageId, url);
    return url;
  }
  return fallbackDataUrl || null;
}

export async function saveLocalVoiceMessage(userId, peerId, voicePayload) {
  if (!userId || !peerId || !voicePayload?._id) return null;
  const messageId = voicePayload._id.toString();
  const mimeType = voicePayload.mimeType || "audio/mp4";
  const blob =
    voicePayload.blob instanceof Blob
      ? voicePayload.blob
      : voicePayload.dataBase64
      ? base64ToBlob(voicePayload.dataBase64, mimeType)
      : null;
  const fallbackDataUrl =
    !blob && voicePayload.dataBase64
      ? `data:${mimeType};base64,${
          voicePayload.dataBase64.includes(",")
            ? voicePayload.dataBase64.split(",").pop()
            : voicePayload.dataBase64
        }`
      : voicePayload.voiceUri || null;

  const voiceUri = getOrCreateVoiceUrl(messageId, blob, fallbackDataUrl);

  const record = {
    messageId,
    chatKey: chatKey(userId.toString(), peerId.toString()),
    userId: userId.toString(),
    peerId: peerId.toString(),
    senderId: voicePayload.senderId?.toString(),
    receiverId: voicePayload.receiverId?.toString(),
    voiceDurationMs: Math.max(0, Math.round(Number(voicePayload.voiceDurationMs || voicePayload.durationMs) || 0)),
    voiceWaveform: Array.isArray(voicePayload.voiceWaveform || voicePayload.waveform)
      ? voicePayload.voiceWaveform || voicePayload.waveform
      : [],
    mimeType,
    ...(blob ? { blob } : {}),
    ...(fallbackDataUrl && !blob ? { fallbackDataUrl } : {}),
    ...(voicePayload.replyTo?.messageId ? { replyTo: voicePayload.replyTo } : {}),
    delivered: Boolean(voicePayload.delivered),
    read: Boolean(voicePayload.read),
    expiresAt: voicePayload.expiresAt || null,
    createdAt: voicePayload.createdAt || new Date().toISOString(),
  };

  const db = await openChatDb();
  if (db && db.objectStoreNames.contains(STORE_VOICES)) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(STORE_VOICES, "readwrite");
        tx.objectStore(STORE_VOICES).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  return voiceUri;
}

export async function getLocalVoiceMessages(userId, peerId) {
  if (!userId || !peerId) return [];
  const db = await openChatDb();
  if (!db || !db.objectStoreNames.contains(STORE_VOICES)) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_VOICES, "readonly");
      const idx = tx.objectStore(STORE_VOICES).index("byChat");
      const req = idx.getAll(chatKey(userId.toString(), peerId.toString()));
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        rows.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        const hydrated = rows.slice(-MAX_LOCAL_VOICES_PER_CHAT).map((r) => ({
          _id: r.messageId,
          senderId: r.senderId,
          receiverId: r.receiverId,
          isVoice: true,
          voiceUri: getOrCreateVoiceUrl(r.messageId, r.blob, r.fallbackDataUrl),
          voiceDurationMs: r.voiceDurationMs || 0,
          voiceWaveform: Array.isArray(r.voiceWaveform) ? r.voiceWaveform : [],
          mimeType: r.mimeType || "audio/mp4",
          ...(r.replyTo?.messageId ? { replyTo: r.replyTo } : {}),
          voiceStatus: "sent",
          localOnly: true,
          delivered: Boolean(r.delivered),
          read: Boolean(r.read),
          expiresAt: r.expiresAt || null,
          createdAt: r.createdAt,
        }));
        resolve(hydrated);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

export async function deleteLocalVoiceMessage(messageId) {
  if (!messageId) return;
  const id = messageId.toString();
  const cachedUrl = voiceBlobUrlCache.get(id);
  if (cachedUrl) {
    try {
      URL.revokeObjectURL(cachedUrl);
    } catch {
      // ignore
    }
    voiceBlobUrlCache.delete(id);
  }
  const db = await openChatDb();
  if (!db || !db.objectStoreNames.contains(STORE_VOICES)) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_VOICES, "readwrite");
      tx.objectStore(STORE_VOICES).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearLocalVoiceMessages(userId, peerId) {
  if (!userId || !peerId) return;
  const db = await openChatDb();
  if (!db || !db.objectStoreNames.contains(STORE_VOICES)) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_VOICES, "readwrite");
      const idx = tx.objectStore(STORE_VOICES).index("byChat");
      const req = idx.openCursor(chatKey(userId.toString(), peerId.toString()));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const id = cursor.value?.messageId;
        if (id && voiceBlobUrlCache.has(id)) {
          try {
            URL.revokeObjectURL(voiceBlobUrlCache.get(id));
          } catch {
            // ignore
          }
          voiceBlobUrlCache.delete(id);
        }
        cursor.delete();
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function pruneLocalVoiceMessagesBefore(userId, peerId, cutoffMs) {
  if (!userId || !peerId || Number.isNaN(cutoffMs)) return;
  const db = await openChatDb();
  if (!db || !db.objectStoreNames.contains(STORE_VOICES)) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_VOICES, "readwrite");
      const idx = tx.objectStore(STORE_VOICES).index("byChat");
      const req = idx.openCursor(chatKey(userId.toString(), peerId.toString()));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const ts = new Date(cursor.value?.createdAt || 0).getTime();
        if (!Number.isNaN(ts) && ts <= cutoffMs) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

// Cross-tab synchronization via BroadcastChannel (keeps unread badges & deletes synced across open tabs)
let channel = null;
const TAB_ID = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

function getBroadcastChannel() {
  if (typeof window === "undefined" || typeof window.BroadcastChannel === "undefined") {
    return null;
  }
  if (!channel) {
    try {
      channel = new window.BroadcastChannel("chatter_chat_sync");
    } catch {
      channel = null;
    }
  }
  return channel;
}

export function postCrossTabEvent(type, payload) {
  const ch = getBroadcastChannel();
  if (!ch) return;
  try {
    ch.postMessage({ sourceTab: TAB_ID, type, payload });
  } catch {
    // ignore
  }
}

export function subscribeCrossTabEvents(handler) {
  const ch = getBroadcastChannel();
  if (!ch) return () => {};
  const listener = (evt) => {
    const data = evt?.data;
    if (!data || data.sourceTab === TAB_ID) return;
    handler(data.type, data.payload);
  };
  ch.addEventListener("message", listener);
  return () => ch.removeEventListener("message", listener);
}

/**
 * Preloads a remote image URL into browser memory cache before swapping out a local data: URI
 * so sent photos transition without flashing or causing layout shift.
 */
export function preloadRemoteImage(url, timeoutMs = 1800) {
  if (typeof window === "undefined" || !url || !url.startsWith("http")) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    const img = new window.Image();
    img.onload = () => {
      clearTimeout(timer);
      done();
    };
    img.onerror = () => {
      clearTimeout(timer);
      done();
    };
    img.src = url;
  });
}
