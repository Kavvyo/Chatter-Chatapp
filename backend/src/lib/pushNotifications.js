import axios from "axios";
import crypto from "crypto";
import https from "https";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 24 });
const expoPushClient = axios.create({
  httpsAgent: keepAliveAgent,
  timeout: 4500,
  headers: {
    Accept: "application/json",
    "Accept-Encoding": "gzip, deflate",
    "Content-Type": "application/json",
  },
});
const fcmHttpClient = axios.create({
  httpsAgent: keepAliveAgent,
  timeout: 3500,
  headers: {
    Accept: "application/json",
    "Content-Type": "application/json",
  },
});

let cachedServiceAccount = null;
let cachedFcmAccessToken = "";
let cachedFcmAccessTokenExpMs = 0;
let fcmTokenRefreshInFlight = null;

function loadFirebaseServiceAccount() {
  if (cachedServiceAccount) return cachedServiceAccount;
  try {
    const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
    if (rawJson) {
      const jsonText = rawJson.startsWith("{")
        ? rawJson
        : Buffer.from(rawJson, "base64").toString("utf8");
      const parsed = JSON.parse(jsonText);
      if (parsed?.project_id && parsed?.client_email && parsed?.private_key) {
        cachedServiceAccount = {
          projectId: String(parsed.project_id),
          clientEmail: String(parsed.client_email),
          privateKey: String(parsed.private_key).replace(/\\n/g, "\n"),
        };
        return cachedServiceAccount;
      }
    }
    const projectId = (process.env.FIREBASE_PROJECT_ID || "").trim();
    const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || "").trim();
    const privateKey = (process.env.FIREBASE_PRIVATE_KEY || "").trim().replace(/\\n/g, "\n");
    if (projectId && clientEmail && privateKey) {
      cachedServiceAccount = { projectId, clientEmail, privateKey };
      return cachedServiceAccount;
    }
  } catch (err) {
    console.warn("[Push] Invalid Firebase service account config, falling back to Expo Push:", err?.message || err);
  }
  return null;
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getFcmAccessToken({ forceRefresh = false } = {}) {
  const sa = loadFirebaseServiceAccount();
  if (!sa) return null;

  const nowMs = Date.now();
  if (!forceRefresh && cachedFcmAccessToken && nowMs < cachedFcmAccessTokenExpMs - 120_000) {
    return { token: cachedFcmAccessToken, projectId: sa.projectId };
  }
  if (fcmTokenRefreshInFlight) {
    return fcmTokenRefreshInFlight;
  }

  fcmTokenRefreshInFlight = (async () => {
    try {
      const iat = Math.floor(Date.now() / 1000);
      const exp = iat + 3600;
      const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
      const claim = base64UrlEncode(
        JSON.stringify({
          iss: sa.clientEmail,
          scope: FCM_SCOPE,
          aud: GOOGLE_OAUTH_TOKEN_URL,
          iat,
          exp,
        })
      );
      const unsigned = `${header}.${claim}`;
      const signer = crypto.createSign("RSA-SHA256");
      signer.update(unsigned);
      signer.end();
      const signature = base64UrlEncode(signer.sign(sa.privateKey));
      const assertion = `${unsigned}.${signature}`;

      const form = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString();

      const res = await fcmHttpClient.post(GOOGLE_OAUTH_TOKEN_URL, form, {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });

      const accessToken = res?.data?.access_token;
      const expiresIn = Number(res?.data?.expires_in) || 3500;
      if (accessToken) {
        cachedFcmAccessToken = accessToken;
        cachedFcmAccessTokenExpMs = Date.now() + expiresIn * 1000;
        return { token: accessToken, projectId: sa.projectId };
      }
      return null;
    } catch (err) {
      console.warn("[Push] Direct FCM OAuth2 token fetch failed:", err?.message || err);
      return null;
    } finally {
      fcmTokenRefreshInFlight = null;
    }
  })();

  return fcmTokenRefreshInFlight;
}

// Proactively warm Google OAuth2 access token shortly after boot & refresh every 45 min
// so incoming call pushes NEVER wait 300-500ms on a cold/expired OAuth2 round-trip.
const warmFcmTimer = setTimeout(() => {
  if (loadFirebaseServiceAccount()) {
    getFcmAccessToken().catch(() => {});
  }
}, 2000);
if (typeof warmFcmTimer.unref === "function") warmFcmTimer.unref();

const refreshFcmInterval = setInterval(() => {
  if (loadFirebaseServiceAccount()) {
    // Refresh proactively WITHOUT wiping cachedFcmAccessTokenExpMs first,
    // so a transient OAuth2 hiccup keeps using the valid remaining token window.
    getFcmAccessToken({ forceRefresh: true }).catch(() => {});
  }
}, 45 * 60 * 1000);
if (typeof refreshFcmInterval.unref === "function") refreshFcmInterval.unref();

function isValidExpoToken(token) {
  return (
    typeof token === "string" &&
    (token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken["))
  );
}

function isValidFcmToken(token) {
  return (
    typeof token === "string" &&
    token.trim().length >= 32 &&
    !token.startsWith("ExponentPushToken[") &&
    !token.startsWith("ExpoPushToken[")
  );
}

function truncateUtf8(str, maxBytes) {
  if (!str || maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let end = str.length;
  // Binary search UTF-16 code unit cut that fits within maxBytes UTF-8
  let lo = 0;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return str.slice(0, lo);
}

/**
 * Ensures FCM data payload stays safely under Google's strict 4096-byte UTF-8 limit
 * (especially for Sinhala/Emoji/CJK messages or incoming calls carrying two JWTs).
 */
function fitFcmDataBudget(rawMap, maxBytes = 3800) {
  const map = stringifyDataMap(rawMap);
  const measure = () => Buffer.byteLength(JSON.stringify(map), "utf8");
  if (measure() <= maxBytes) return map;

  // Progressively trim non-essential/large fields while keeping signaling tokens & IDs intact
  const trimOrder = [
    ["replyTo", 0],
    ["senderAvatar", 0],
    ["avatar", 0],
    ["previewBody", 140],
    ["text", 900],
    ["text", 300],
    ["text", 0],
  ];
  for (const [field, limit] of trimOrder) {
    if (measure() <= maxBytes) break;
    if (!map[field]) continue;
    if (limit === 0) {
      delete map[field];
      if (field === "text") map.truncated = "true";
    } else {
      const next = truncateUtf8(map[field], limit);
      if (next.length < map[field].length) {
        map[field] = next;
        if (field === "text") map.truncated = "true";
      }
    }
  }
  return map;
}

function stringifyDataMap(data = {}) {
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === "string" ? v : String(v);
  }
  return out;
}

/**
 * Sends a direct FCM HTTP v1 message straight from Railway (Singapore) to Google FCM,
 * eliminating the ~500-1200ms US Expo Push proxy detour.
 */
async function postDirectFcm({
  fcmToken,
  data,
  priority = "HIGH",
  ttlSeconds = 45,
  notification = null,
  channelId = "",
  retries = 1,
  onInvalidToken = null,
}) {
  if (!isValidFcmToken(fcmToken)) return false;

  const message = {
    token: fcmToken.trim(),
    data: fitFcmDataBudget(data),
    android: {
      priority,
      ttl: `${Math.max(1, Math.round(ttlSeconds))}s`,
      direct_boot_ok: true,
      ...(notification
        ? {
            notification: {
              ...(channelId ? { channel_id: channelId } : {}),
              sound: "default",
            },
          }
        : {}),
    },
    ...(notification ? { notification } : {}),
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    const auth = await getFcmAccessToken();
    if (!auth) return false;
    try {
      await fcmHttpClient.post(
        `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`,
        { message },
        { headers: { Authorization: `Bearer ${auth.token}` } }
      );
      return true;
    } catch (err) {
      const status = err?.response?.status;
      const errObj = err?.response?.data?.error;
      const details = Array.isArray(errObj?.details) ? errObj.details : [];
      const fcmErrorCode = details.find((d) => d?.errorCode)?.errorCode || errObj?.status || "";
      const isUnregistered =
        status === 404 ||
        fcmErrorCode === "UNREGISTERED" ||
        fcmErrorCode === "NOT_FOUND" ||
        String(errObj?.message || "").includes("Requested entity was not found");

      if (isUnregistered) {
        if (typeof onInvalidToken === "function") {
          try {
            onInvalidToken();
          } catch {
            // ignore
          }
        }
        console.warn("[Push] Direct FCM token unregistered, falling back to Expo Push");
        return false;
      }

      if (status === 401 && cachedFcmAccessToken === auth.token) {
        cachedFcmAccessToken = "";
        cachedFcmAccessTokenExpMs = 0;
      }

      const retryable = !status || status === 401 || status === 429 || status >= 500;
      if (attempt < retries && retryable) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }

      console.warn(
        "[Push] Direct FCM send failed, falling back to Expo Push:",
        errObj?.message || err?.message || err
      );
      return false;
    }
  }
  return false;
}

async function postExpoPush(payload, retries = 0, { onInvalidExpoToken = null } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const safePayload = payload?.data ? { ...payload, data: fitFcmDataBudget(payload.data) } : payload;
      const res = await expoPushClient.post(EXPO_PUSH_URL, safePayload);
      const rawData = res?.data?.data;
      const tickets = Array.isArray(rawData) ? rawData : rawData ? [rawData] : [];
      let hadFatalTicketError = false;
      for (const ticket of tickets) {
        if (ticket?.status === "error") {
          hadFatalTicketError = true;
          const errCode = ticket?.details?.error || "UnknownError";
          if (errCode === "DeviceNotRegistered" && typeof onInvalidExpoToken === "function") {
            try {
              onInvalidExpoToken();
            } catch {
              // ignore
            }
          }
          console.warn(
            `[Push] Expo ticket error (${errCode}) for ${payload?.data?.type || "push"}:`,
            ticket?.message || "No details"
          );
        }
      }
      return !hadFatalTicketError;
    } catch (error) {
      const status = error?.response?.status;
      const retryable = !status || status >= 500 || status === 429;
      if (attempt < retries && retryable) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  return false;
}

export async function sendIncomingCallPush({
  expoPushToken,
  fcmToken = "",
  roomName,
  callerId,
  callerName,
  callerAvatar,
  callType,
  receiverToken,
  livekitUrl,
  callerScreenshotPrivacy = true,
  signalToken = "",
  onInvalidToken = null,
  onInvalidExpoToken = null,
}) {
  const data = {
    type: "incoming_call",
    roomName,
    from: callerId,
    name: callerName || "Incoming Caller",
    avatar: callerAvatar || "",
    callType: callType || "video",
    token: receiverToken || "",
    url: livekitUrl || "",
    callerScreenshotPrivacy: callerScreenshotPrivacy ? "true" : "false",
    ...(signalToken ? { signalToken } : {}),
    sentAt: String(Date.now()),
  };

  // Fast path: Direct FCM HTTP v1 (skips US Expo Push relay hop, retries transient failures once)
  if (isValidFcmToken(fcmToken)) {
    const sentDirect = await postDirectFcm({
      fcmToken,
      data,
      priority: "HIGH",
      ttlSeconds: 45,
      retries: 1,
      onInvalidToken,
    });
    if (sentDirect) return true;
  }

  if (!isValidExpoToken(expoPushToken)) return false;

  // Fallback: Expo Push proxy (works out-of-the-box without Firebase service account or on older APKs)
  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 45,
    _contentAvailable: true,
    data,
  };

  try {
    return await postExpoPush(payload, 1, { onInvalidExpoToken });
  } catch (error) {
    console.warn("Failed to dispatch incoming call push notification:", error.message);
    return false;
  }
}

export async function sendCallCancelledPush({
  expoPushToken,
  fcmToken = "",
  callerId,
  roomName,
  type = "call_cancelled",
  onInvalidToken = null,
  onInvalidExpoToken = null,
}) {
  const data = {
    type: type === "call_ended" ? "call_ended" : "call_cancelled",
    roomName,
    from: callerId,
    sentAt: String(Date.now()),
  };

  // Cancel TTL (90s) MUST exceed incoming_call TTL (45s) so a cancel never expires before the invite
  if (isValidFcmToken(fcmToken)) {
    const sentDirect = await postDirectFcm({
      fcmToken,
      data,
      priority: "HIGH",
      ttlSeconds: 90,
      onInvalidToken,
    });
    if (sentDirect) return true;
  }

  if (!isValidExpoToken(expoPushToken)) return false;

  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 90,
    _contentAvailable: true,
    data,
  };

  try {
    return await postExpoPush(payload, 1, { onInvalidExpoToken });
  } catch {
    return false;
  }
}

export async function sendMissedCallPush({
  expoPushToken,
  fcmToken = "",
  callerId,
  callerName,
  callType,
  roomName,
  onInvalidToken = null,
  onInvalidExpoToken = null,
}) {
  const data = {
    type: "missed_call",
    roomName,
    from: callerId,
    senderId: callerId,
    callerName: callerName || "Missed Call",
    callType: callType || "video",
  };

  if (isValidFcmToken(fcmToken)) {
    const sentDirect = await postDirectFcm({
      fcmToken,
      data,
      priority: "HIGH",
      ttlSeconds: 86400,
      onInvalidToken,
    });
    if (sentDirect) return true;
  }

  if (!isValidExpoToken(expoPushToken)) return false;

  // Send data-only push (same pattern as sendNewMessagePush) so Android always wakes
  // ChatterFirebaseMessagingService and respects Notes disguise / mute preferences instead
  // of Android OS rendering a raw "Missed voice/video call" notification directly.
  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 86400,
    _contentAvailable: true,
    data,
  };

  try {
    return await postExpoPush(payload, 1, { onInvalidExpoToken });
  } catch {
    return false;
  }
}

export async function sendNewMessagePush({
  expoPushToken,
  fcmToken = "",
  senderId,
  senderName,
  senderAvatar,
  messageId,
  text,
  image,
  hasImage,
  isSticker,
  seq,
  createdAt,
  expiresAt,
  replyTo,
  priority = "HIGH",
  onInvalidToken = null,
  onInvalidExpoToken = null,
}) {
  if (!isValidFcmToken(fcmToken) && !isValidExpoToken(expoPushToken)) return false;

  const rawText = typeof text === "string" ? text.trim() : "";
  const isTruncated = rawText.length > 1200;
  const compactText = isTruncated ? rawText.slice(0, 1200) : rawText;
  const imageUrl = typeof image === "string" ? image.trim() : "";

  const previewBody = isSticker
    ? "Sent you a sticker"
    : hasImage || imageUrl
    ? compactText
      ? `Photo: ${compactText.slice(0, 90)}`
      : "Sent you a photo"
    : compactText.slice(0, 120) || "Sent a message";

  let replyJson = "";
  if (replyTo && typeof replyTo === "object" && replyTo.messageId) {
    try {
      replyJson = JSON.stringify({
        messageId: String(replyTo.messageId),
        senderId: replyTo.senderId ? String(replyTo.senderId) : "",
        ...(replyTo.senderName ? { senderName: String(replyTo.senderName).slice(0, 60) } : {}),
        ...(replyTo.text ? { text: String(replyTo.text).slice(0, 140) } : {}),
        ...(replyTo.hasImage ? { hasImage: true } : {}),
        ...(replyTo.isSticker ? { isSticker: true } : {}),
        ...(replyTo.isVoice ? { isVoice: true } : {}),
      });
    } catch {
      replyJson = "";
    }
  }

  const data = {
    type: "new_message",
    senderId: senderId?.toString() || "",
    senderName: senderName || "New message",
    senderAvatar: senderAvatar || "",
    messageId: messageId?.toString() || "",
    text: compactText,
    previewBody,
    ...(imageUrl ? { image: imageUrl } : {}),
    hasImage: hasImage || Boolean(imageUrl) ? "true" : "false",
    isSticker: isSticker ? "true" : "false",
    ...(isTruncated ? { truncated: "true" } : {}),
    ...(typeof seq === "number" && seq > 0 ? { seq: String(seq) } : {}),
    createdAt: createdAt ? String(createdAt) : new Date().toISOString(),
    ...(expiresAt ? { expiresAt: String(expiresAt) } : {}),
    ...(replyJson ? { replyTo: replyJson } : {}),
    sentAt: String(Date.now()),
  };

  const fcmPriority = priority === "NORMAL" ? "NORMAL" : "HIGH";
  if (isValidFcmToken(fcmToken)) {
    const sentDirect = await postDirectFcm({
      fcmToken,
      data,
      priority: fcmPriority,
      ttlSeconds: 60 * 60 * 24 * 7,
      onInvalidToken,
    });
    if (sentDirect) return true;
  }

  if (!isValidExpoToken(expoPushToken)) return false;

  const payload = {
    to: expoPushToken,
    priority: fcmPriority === "NORMAL" ? "normal" : "high",
    ttl: 60 * 60 * 24 * 7,
    _contentAvailable: true,
    data,
  };

  try {
    return await postExpoPush(payload, 1, { onInvalidExpoToken });
  } catch (error) {
    console.warn("Failed to dispatch message push notification:", error?.message || error);
    return false;
  }
}

/**
 * Data-only high-priority push for offline voice messages so Android wakes
 * ChatterFirebaseMessagingService in the background, downloads the .m4a directly
 * to device storage, ACKs the backend (deleting cloud copy), and posts a local notification.
 */
export async function sendVoiceMessagePush({
  expoPushToken,
  fcmToken = "",
  senderId,
  senderName,
  senderAvatar,
  messageId,
  durationMs = 0,
  waveform = [],
  mimeType = "audio/mp4",
  createdAt = "",
  expiresAt = "",
  priority = "HIGH",
  onInvalidToken = null,
  onInvalidExpoToken = null,
}) {
  if (!isValidFcmToken(fcmToken) && !isValidExpoToken(expoPushToken)) return false;

  const waveformCompact = Array.isArray(waveform)
    ? JSON.stringify(waveform.slice(0, 64))
    : "[]";

  const data = {
    type: "voice_message",
    senderId: senderId?.toString() || "",
    senderName: senderName || "Chatter User",
    senderAvatar: senderAvatar || "",
    messageId: messageId?.toString() || "",
    durationMs: String(Math.max(0, Math.round(Number(durationMs) || 0))),
    waveform: waveformCompact,
    mimeType: mimeType || "audio/mp4",
    createdAt: createdAt || new Date().toISOString(),
    ...(expiresAt ? { expiresAt: String(expiresAt) } : {}),
    sentAt: String(Date.now()),
  };

  const fcmPriority = priority === "NORMAL" ? "NORMAL" : "HIGH";
  if (isValidFcmToken(fcmToken)) {
    const sentDirect = await postDirectFcm({
      fcmToken,
      data,
      priority: fcmPriority,
      ttlSeconds: 60 * 60 * 24 * 3,
      onInvalidToken,
    });
    if (sentDirect) return true;
  }

  if (!isValidExpoToken(expoPushToken)) return false;

  const payload = {
    to: expoPushToken,
    priority: fcmPriority === "NORMAL" ? "normal" : "high",
    ttl: 60 * 60 * 24 * 3, // Match 3-day cloud retention
    _contentAvailable: true,
    data,
  };

  try {
    return await postExpoPush(payload, 1, { onInvalidExpoToken });
  } catch (error) {
    console.warn("Failed to dispatch voice message push notification:", error?.message || error);
    return false;
  }
}
