import mongoose from "mongoose";
import User from "../models/user.model.js";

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
 * Queries indexed `blockedUsers` directly so manual MongoDB edits take effect immediately.
 */
export async function getBlockedPeerIdsForUser(userId) {
  const blocked = new Set();
  if (!userId) return blocked;
  const uid = userId.toString();
  const variants = toIdVariants(uid);
  if (variants.length === 0) return blocked;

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
  } catch (err) {
    console.warn("Failed to resolve blocked peers:", err?.message || err);
  }

  return blocked;
}

/**
 * Returns true if either user has blocked the other.
 */
export async function isBlockedBetween(userA, userB) {
  if (!userA || !userB) return false;
  const aStr = userA.toString();
  const bStr = userB.toString();
  if (!aStr || !bStr || aStr === bStr) return false;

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
    return Boolean(found);
  } catch (err) {
    console.warn("Failed to check block state:", err?.message || err);
    return false;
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
