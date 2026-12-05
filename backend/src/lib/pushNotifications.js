import axios from "axios";
import https from "https";

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 20 });
const expoPushClient = axios.create({
  httpsAgent: keepAliveAgent,
  timeout: 4500,
  headers: {
    Accept: "application/json",
    "Accept-Encoding": "gzip, deflate",
    "Content-Type": "application/json",
  },
});

function isValidExpoToken(token) {
  return (
    typeof token === "string" &&
    (token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken["))
  );
}

async function postExpoPush(payload, retries = 0) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await expoPushClient.post(EXPO_PUSH_URL, payload);
      return true;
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
  roomName,
  callerId,
  callerName,
  callerAvatar,
  callType,
  receiverToken,
  livekitUrl,
  callerScreenshotPrivacy = true,
  signalToken = "",
}) {
  if (!isValidExpoToken(expoPushToken)) return false;

  // Data-only high-priority payload ensures Android wakes ChatterFirebaseMessagingService
  // directly even when killed/backgrounded instead of showing a passive OS banner.
  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 45,
    _contentAvailable: true,
    data: {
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
    },
  };

  try {
    await postExpoPush(payload, 1);
    return true;
  } catch (error) {
    console.warn("Failed to dispatch incoming call push notification:", error.message);
    return false;
  }
}

export async function sendCallCancelledPush({
  expoPushToken,
  callerId,
  roomName,
}) {
  if (!isValidExpoToken(expoPushToken)) return false;

  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 30,
    _contentAvailable: true,
    data: {
      type: "call_cancelled",
      roomName,
      from: callerId,
      sentAt: String(Date.now()),
    },
  };

  try {
    await postExpoPush(payload, 1);
    return true;
  } catch {
    return false;
  }
}

export async function sendMissedCallPush({
  expoPushToken,
  callerId,
  callerName,
  callType,
  roomName,
}) {
  if (!isValidExpoToken(expoPushToken)) return false;

  const payload = {
    to: expoPushToken,
    sound: "default",
    priority: "normal",
    channelId: "missed_calls",
    title: callerName || "Missed Call",
    body: callType === "voice" ? "Missed voice call" : "Missed video call",
    data: {
      type: "missed_call",
      roomName,
      from: callerId,
      senderId: callerId,
      callType: callType || "video",
    },
  };

  try {
    await postExpoPush(payload, 1);
    return true;
  } catch {
    return false;
  }
}

export async function sendNewMessagePush({
  expoPushToken,
  senderId,
  senderName,
  senderAvatar,
  messageId,
  text,
  hasImage,
  isSticker,
}) {
  if (!isValidExpoToken(expoPushToken)) return false;

  const trimmed = typeof text === "string" ? text.trim() : "";
  const previewBody = isSticker
    ? "Sent you a sticker"
    : hasImage
    ? trimmed
      ? `Photo: ${trimmed.slice(0, 90)}`
      : "Sent you a photo"
    : trimmed.slice(0, 120) || "Sent a message";

  const payload = {
    to: expoPushToken,
    sound: "default",
    priority: "high",
    channelId: "chat_messages",
    title: senderName || "New message",
    body: previewBody,
    data: {
      type: "new_message",
      senderId: senderId?.toString() || "",
      senderName: senderName || "Chatter User",
      senderAvatar: senderAvatar || "",
      messageId: messageId?.toString() || "",
      sentAt: Date.now(),
    },
  };

  try {
    await expoPushClient.post(EXPO_PUSH_URL, payload);
    return true;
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
  senderId,
  senderName,
  senderAvatar,
  messageId,
  durationMs = 0,
  waveform = [],
  mimeType = "audio/mp4",
  createdAt = "",
  expiresAt = "",
}) {
  if (!isValidExpoToken(expoPushToken)) return false;

  const waveformCompact = Array.isArray(waveform)
    ? JSON.stringify(waveform.slice(0, 64))
    : "[]";

  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 60 * 60 * 24 * 3, // Match 3-day cloud retention
    _contentAvailable: true,
    data: {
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
    },
  };

  try {
    await expoPushClient.post(EXPO_PUSH_URL, payload);
    return true;
  } catch (error) {
    console.warn("Failed to dispatch voice message push notification:", error?.message || error);
    return false;
  }
}
