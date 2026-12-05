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
      const res = await expoPushClient.post(EXPO_PUSH_URL, payload);
      const rawData = res?.data?.data;
      const tickets = Array.isArray(rawData) ? rawData : rawData ? [rawData] : [];
      let hadFatalTicketError = false;
      for (const ticket of tickets) {
        if (ticket?.status === "error") {
          hadFatalTicketError = true;
          const errCode = ticket?.details?.error || "UnknownError";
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
  image,
  hasImage,
  isSticker,
  seq,
  createdAt,
  expiresAt,
  replyTo,
}) {
  if (!isValidExpoToken(expoPushToken)) return false;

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

  // WhatsApp-style high-priority data-only FCM push:
  // Wakes ChatterFirebaseMessagingService even when the app is completely killed,
  // stores the message directly onto device storage, ACKs double ticks (✓✓) to sender,
  // and posts a native Android MessagingStyle notification.
  const payload = {
    to: expoPushToken,
    priority: "high",
    ttl: 60 * 60 * 24 * 7,
    _contentAvailable: true,
    data: {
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
    },
  };

  try {
    return await postExpoPush(payload, 1);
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
    return await postExpoPush(payload, 1);
  } catch (error) {
    console.warn("Failed to dispatch voice message push notification:", error?.message || error);
    return false;
  }
}
