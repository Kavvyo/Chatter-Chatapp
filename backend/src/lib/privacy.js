import User from "../models/user.model.js";

// In-memory privacy cache avoids DB queries on frequent Socket.IO online broadcasts
const privacyCache = new Map();

export function cacheUserPrivacy(userDoc) {
  if (!userDoc?._id) return null;
  const uid = userDoc._id.toString();
  const entry = {
    screenshotPrivacy: userDoc.screenshotPrivacy !== false,
    hideActiveStatus: Boolean(userDoc.hideActiveStatus),
    hideLastSeen: Boolean(userDoc.hideLastSeen),
    isPublic: userDoc.isPublic !== false,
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
    };
  }
  const uid = userId.toString();
  const cached = privacyCache.get(uid);
  if (cached) return cached;

  try {
    const doc = await User.findById(uid)
      .select("screenshotPrivacy hideActiveStatus hideLastSeen isPublic")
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
  };
}

export function sanitizeUserForPeer(userDoc) {
  if (!userDoc) return null;
  const plain = typeof userDoc.toObject === "function" ? userDoc.toObject() : { ...userDoc };
  cacheUserPrivacy(plain);

  delete plain.password;
  delete plain.otp;
  delete plain.otpExpires;
  delete plain.expoPushToken;

  if (plain.hideLastSeen) {
    plain.lastSeen = null;
  }
  plain.screenshotPrivacy = plain.screenshotPrivacy !== false;
  plain.hideActiveStatus = Boolean(plain.hideActiveStatus);
  plain.hideLastSeen = Boolean(plain.hideLastSeen);
  plain.isPublic = plain.isPublic !== false;
  return plain;
}

export function filterVisibleOnlineUserIds(userSocketsMap) {
  const visible = [];
  for (const [uid, sockets] of userSocketsMap.entries()) {
    if (!sockets || sockets.size === 0) continue;
    const priv = privacyCache.get(uid);
    if (priv?.hideActiveStatus) continue;
    visible.push(uid);
  }
  return visible;
}
