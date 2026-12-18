import User from "../models/user.model.js";
import { BoundedTtlCache } from "./lruCache.js";

// Bounded in-memory privacy cache avoids DB queries on frequent Socket.IO online broadcasts
const privacyCache = new BoundedTtlCache({ maxSize: 5000, ttlMs: 10 * 60 * 1000 });

export function cacheUserPrivacy(userDoc) {
  if (!userDoc?._id) return null;
  const uid = userDoc._id.toString();
  const entry = {
    screenshotPrivacy: userDoc.screenshotPrivacy !== false,
    hideActiveStatus: Boolean(userDoc.hideActiveStatus),
    hideLastSeen: Boolean(userDoc.hideLastSeen),
    isPublic: userDoc.isPublic !== false,
    hideEmail: Boolean(userDoc.hideEmail),
    muteAllNotifications: Boolean(userDoc.muteAllNotifications),
  };
  privacyCache.set(uid, entry);
  return entry;
}

export async function getUserPrivacy(userId) {
  if (!userId) {
    return {
      screenshotPrivacy: true,
      hideActiveStatus: false,
      hideLastSeen: false,
      isPublic: true,
      hideEmail: false,
      muteAllNotifications: false,
    };
  }
  const uid = userId.toString();
  const cached = privacyCache.get(uid);
  if (cached) return cached;

  try {
    const doc = await User.findById(uid)
      .select("screenshotPrivacy hideActiveStatus hideLastSeen isPublic hideEmail muteAllNotifications")
      .lean();
    if (doc) return cacheUserPrivacy(doc);
  } catch {
    // fallback defaults
  }

  return {
    screenshotPrivacy: true,
    hideActiveStatus: false,
    hideLastSeen: false,
    isPublic: true,
    hideEmail: false,
    muteAllNotifications: false,
  };
}

export function sanitizeUserForPeer(userDoc, { isSelf = false } = {}) {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === "function" ? userDoc.toObject() : { ...userDoc };
  cacheUserPrivacy(plain);

  delete plain.password;
  delete plain.otp;
  delete plain.otpExpires;
  delete plain.expoPushToken;
  delete plain.fcmToken;
  delete plain.blockedUsers;

  if (!isSelf && plain.hideLastSeen) {
    plain.lastSeen = null;
  }
  if (!isSelf && plain.hideEmail) {
    plain.email = "";
  }
  if (!isSelf) {
    delete plain.muteAllNotifications;
  } else {
    plain.muteAllNotifications = Boolean(plain.muteAllNotifications);
  }

  plain.screenshotPrivacy = plain.screenshotPrivacy !== false;
  plain.hideActiveStatus = Boolean(plain.hideActiveStatus);
  plain.hideLastSeen = Boolean(plain.hideLastSeen);
  plain.isPublic = plain.isPublic !== false;
  plain.hideEmail = Boolean(plain.hideEmail);
  return plain;
}

export function filterVisibleOnlineUserIds(userSocketsMap) {
  const visible = [];
  for (const [uid, sockets] of userSocketsMap.entries()) {
    if (!sockets || sockets.size === 0) continue;
    // Only show a user as "Active now" if at least one connected socket is actively in the foreground
    // (excludes locked phones, Recents-backgrounded mobile apps, and hidden browser tabs).
    let hasForegroundSocket = false;
    for (const meta of sockets.values()) {
      if (meta?.foreground !== false) {
        hasForegroundSocket = true;
        break;
      }
    }
    if (!hasForegroundSocket) continue;
    const priv = privacyCache.get(uid);
    if (priv?.hideActiveStatus) continue;
    visible.push(uid);
  }
  return visible;
}
