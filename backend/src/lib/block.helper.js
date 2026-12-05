import mongoose from "mongoose";
import User from "../models/user.model.js";

// Short-TTL in-memory cache so hot-path sendMessage / typing / presence broadcasts
// avoid hitting MongoDB on every single event while still honoring direct DB edits within ~30s.
const BLOCK_CACHE_TTL_MS = 120 * 1000;
const BLOCK_CACHE_MAX_ENTRIES = 5000;
const userBlockedPeersCache = new Map(); // userId -> { set: Set<string>, expiresAtMs: number }
const pairBlockedCache = new Map(); // `${minId}:${maxId}` -> { blocked: boolean, expiresAtMs: number }

function makePairKey(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function pruneMapIfNeeded(map) {
  if (map.size <= BLOCK_CACHE_MAX_ENTRIES) return;
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (v.expiresAtMs <= now) map.delete(k);
  }
  if (map.size > BLOCK_CACHE_MAX_ENTRIES) {
    // Evict oldest ~20%
    let drop = Math.ceil(map.size * 0.2);
    for (const k of map.keys()) {
      map.delete(k);
      if (--drop <= 0) break;
    }
  }
}

export function invalidateBlockCache(userA, userB) {
  if (userA) userBlockedPeersCache.delete(userA.toString());
  if (userB) userBlockedPeersCache.delete(userB.toString());
  if (userA && userB) {
    pairBlockedCache.delete(makePairKey(userA.toString(), userB.toString()));
  } else if (userA || userB) {
    const uid = (userA || userB).toString();
    for (const k of pairBlockedCache.keys()) {
      if (k.startsWith(`${uid}:`) || k.endsWith(`:${uid}`)) {
        pairBlockedCache.delete(k);
      }
    }
  }
}

function toIdVariants(id) {
  if (!id) return [];
  const str = id.toString().trim();
  if (!str) return [];
  if (mongoose.Types.ObjectId.isValid(str)) {
    return [new mongoose.Types.ObjectId(str), str];
  }
  return [str];
}

/**
 * Returns a Set of peer userId strings that are mutually blocked with `userId`
 * (either `userId` has them in `blockedUsers` OR they have `userId` in `blockedUsers`).
 * Uses a 30s cache to keep hot-path presence/messaging fast while picking up DB edits quickly.
 */
export async function getBlockedPeerIdsForUser(userId, { bypassCache = false } = {}) {
  const blocked = new Set();
  if (!userId) return blocked;
  const uid = userId.toString();
  const variants = toIdVariants(uid);
  if (variants.length === 0) return blocked;

  const now = Date.now();
  const cached = userBlockedPeersCache.get(uid);
  if (!bypassCache && cached && cached.expiresAtMs > now) {
    return new Set(cached.set);
  }

  try {
    const [selfDoc, blockedByDocs] = await Promise.all([
      mongoose.Types.ObjectId.isValid(uid)
        ? User.findById(uid).select("blockedUsers").lean()
        : Promise.resolve(null),
      User.find({ blockedUsers: { $in: variants } })
        .select("_id")
        .lean(),
    ]);

    if (Array.isArray(selfDoc?.blockedUsers)) {
      for (const rawId of selfDoc.blockedUsers) {
        const s = rawId?.toString();
        if (s && s !== uid) blocked.add(s);
      }
    }

    for (const doc of blockedByDocs || []) {
      const s = doc?._id?.toString();
      if (s && s !== uid) blocked.add(s);
    }

    pruneMapIfNeeded(userBlockedPeersCache);
    userBlockedPeersCache.set(uid, {
      set: new Set(blocked),
      expiresAtMs: now + BLOCK_CACHE_TTL_MS,
    });
  } catch (err) {
    console.warn("Failed to resolve blocked peers:", err?.message || err);
    if (cached) return new Set(cached.set);
  }

  return blocked;
}

/**
 * Returns true if either user has blocked the other.
 */
export async function isBlockedBetween(userA, userB, { bypassCache = false } = {}) {
  if (!userA || !userB) return false;
  const aStr = userA.toString();
  const bStr = userB.toString();
  if (!aStr || !bStr || aStr === bStr) return false;

  const now = Date.now();
  const key = makePairKey(aStr, bStr);
  const cachedPair = pairBlockedCache.get(key);
  if (!bypassCache && cachedPair && cachedPair.expiresAtMs > now) {
    return cachedPair.blocked;
  }

  // Fast path: if either user's full blocked-set cache is warm, answer in O(1) without DB hit
  if (!bypassCache) {
    const cachedA = userBlockedPeersCache.get(aStr);
    if (cachedA && cachedA.expiresAtMs > now) {
      const result = cachedA.set.has(bStr);
      pruneMapIfNeeded(pairBlockedCache);
      pairBlockedCache.set(key, { blocked: result, expiresAtMs: Math.min(cachedA.expiresAtMs, now + BLOCK_CACHE_TTL_MS) });
      return result;
    }
    const cachedB = userBlockedPeersCache.get(bStr);
    if (cachedB && cachedB.expiresAtMs > now) {
      const result = cachedB.set.has(aStr);
      pruneMapIfNeeded(pairBlockedCache);
      pairBlockedCache.set(key, { blocked: result, expiresAtMs: Math.min(cachedB.expiresAtMs, now + BLOCK_CACHE_TTL_MS) });
      return result;
    }
  }

  const aVariants = toIdVariants(aStr);
  const bVariants = toIdVariants(bStr);

  try {
    const clauses = [];
    if (mongoose.Types.ObjectId.isValid(aStr)) {
      clauses.push({ _id: aStr, blockedUsers: { $in: bVariants } });
    }
    if (mongoose.Types.ObjectId.isValid(bStr)) {
      clauses.push({ _id: bStr, blockedUsers: { $in: aVariants } });
    }
    if (clauses.length === 0) return false;

    const found = await User.exists({ $or: clauses });
    const blocked = Boolean(found);
    pruneMapIfNeeded(pairBlockedCache);
    pairBlockedCache.set(key, { blocked, expiresAtMs: now + BLOCK_CACHE_TTL_MS });
    return blocked;
  } catch (err) {
    console.warn("Failed to check block state:", err?.message || err);
    return cachedPair ? cachedPair.blocked : false;
  }
}

/**
 * Converts a Set<string> of blocked IDs into an array of valid ObjectIds for MongoDB $nin queries.
 */
export function toObjectIdList(idSetOrArray) {
  const out = [];
  for (const raw of idSetOrArray || []) {
    const s = raw?.toString();
    if (s && mongoose.Types.ObjectId.isValid(s)) {
      out.push(new mongoose.Types.ObjectId(s));
    }
  }
  return out;
}
