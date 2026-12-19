import express from "express";
import { protectRoute } from "../middleware/auth.middleware.js";
import ClientLog from "../models/clientLog.model.js";
import { BoundedTtlCache } from "../lib/lruCache.js";

const router = express.Router();

const ALLOWED_TRIGGERS = new Set(["daily_workmanager", "call_failure", "js_error", "manual"]);
const MAX_ENTRIES_PER_UPLOAD = 350;
const MAX_ENTRY_LEN = 320;
const MAX_PAYLOAD_BYTES = 128 * 1024; // 128 KB hard cap
const MAX_UPLOADS_PER_DAY_PER_USER = 12;

// Track per-user 24h upload count in a bounded in-memory cache
const userUploadRateCache = new BoundedTtlCache({
  maxSize: 5000,
  ttlMs: 24 * 60 * 60 * 1000,
});

// Defensive scrubber so tokens/cookies/emails never accidentally land in logs
const SENSITIVE_PATTERN =
  /(Bearer\s+[A-Za-z0-9._-]+|jwt=[^;\s]+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gi;

function sanitizeEntry(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(SENSITIVE_PATTERN, "[REDACTED]")
    .trim()
    .slice(0, MAX_ENTRY_LEN);
}

router.post("/logs", protectRoute, async (req, res) => {
  try {
    const userId = req.user?._id?.toString();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const rawBytes = Buffer.byteLength(JSON.stringify(req.body || {}), "utf8");
    if (rawBytes > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({ message: "Diagnostic log payload too large" });
    }

    const currentCount = Number(userUploadRateCache.get(userId) || 0);
    if (currentCount >= MAX_UPLOADS_PER_DAY_PER_USER) {
      return res.status(429).json({ message: "Daily diagnostic upload limit reached" });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const trigger = ALLOWED_TRIGGERS.has(body.trigger) ? body.trigger : "daily_workmanager";
    const rawEntries = Array.isArray(body.entries) ? body.entries : [];
    const entries = rawEntries
      .slice(-MAX_ENTRIES_PER_UPLOAD)
      .map(sanitizeEntry)
      .filter(Boolean);

    if (entries.length === 0) {
      return res.status(200).json({ ok: true, skipped: true });
    }

    const doc = await ClientLog.create({
      userId: req.user._id,
      trigger,
      appVersion: typeof body.appVersion === "string" ? body.appVersion.slice(0, 32) : "",
      platform: typeof body.platform === "string" ? body.platform.slice(0, 24) : "android",
      osVersion: typeof body.osVersion === "string" ? body.osVersion.slice(0, 48) : "",
      deviceModel: typeof body.deviceModel === "string" ? body.deviceModel.slice(0, 96) : "",
      reason: typeof body.reason === "string" ? sanitizeEntry(body.reason).slice(0, 120) : "",
      entries,
    });

    userUploadRateCache.set(userId, currentCount + 1);
    return res.status(201).json({ ok: true, id: doc._id, count: entries.length });
  } catch (error) {
    console.error("[diagnostics] Failed to store client logs:", error?.message || error);
    return res.status(500).json({ message: "Failed to store diagnostic logs" });
  }
});

router.get("/logs", protectRoute, async (req, res) => {
  try {
    const userId = req.user?._id;
    const { id } = req.query;

    if (id && typeof id === "string") {
      const item = await ClientLog.findOne({ _id: id, userId }).lean();
      if (!item) {
        return res.status(404).json({ message: "Log entry not found" });
      }
      return res.status(200).json(item);
    }

    const logs = await ClientLog.find({ userId })
      .sort({ createdAt: -1 })
      .limit(20)
      .select("trigger appVersion platform osVersion deviceModel reason createdAt entries")
      .lean();

    const summaries = logs.map((l) => ({
      _id: l._id,
      trigger: l.trigger,
      appVersion: l.appVersion,
      platform: l.platform,
      osVersion: l.osVersion,
      deviceModel: l.deviceModel,
      reason: l.reason,
      entryCount: Array.isArray(l.entries) ? l.entries.length : 0,
      createdAt: l.createdAt,
    }));

    return res.status(200).json({ logs: summaries });
  } catch (error) {
    console.error("[diagnostics] Failed to fetch client logs:", error?.message || error);
    return res.status(500).json({ message: "Failed to fetch diagnostic logs" });
  }
});

export default router;
