import jwt from "jsonwebtoken";
import { AccessToken } from "livekit-server-sdk";
import { extractJwtFromRequest } from "../middleware/auth.middleware.js";
import {
  canUserAccessCallRoom,
  generateRegionPrewarmToken,
  getCallSessionState,
  handleCallSignalAction,
  initiateCallSession,
} from "../lib/socket.js";

export const getLiveKitPrewarm = async (req, res) => {
  try {
    const userId = req.user?._id?.toString();
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized" });
    }
    const prewarm = await generateRegionPrewarmToken(userId);
    if (!prewarm) {
      return res.status(500).json({ message: "LiveKit credentials are not configured on the server" });
    }
    return res.status(200).json({
      url: prewarm.url,
      token: prewarm.token,
      region: process.env.RAILWAY_REPLICA_REGION || null,
    });
  } catch (error) {
    console.error("Error generating LiveKit prewarm token:", error?.message || error);
    return res.status(500).json({ message: "Failed to generate prewarm config" });
  }
};

export const getLiveKitToken = async (req, res) => {
  try {
    const { roomName } = req.query;

    if (!roomName || typeof roomName !== "string") {
      return res.status(400).json({ message: "roomName is required" });
    }

    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    const livekitUrl = process.env.LIVEKIT_URL;

    if (!apiKey || !apiSecret || !livekitUrl) {
      return res.status(500).json({ message: "LiveKit credentials are not configured on the server" });
    }

    const user = req.user;
    const identity = user._id.toString();
    const participantName = user.fullName || "User";

    if (!canUserAccessCallRoom(roomName, identity)) {
      return res.status(403).json({ message: "Forbidden: not a participant in this call room" });
    }

    const at = new AccessToken(apiKey, apiSecret, {
      identity,
      name: participantName,
      ttl: "2h",
    });

    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const token = await at.toJwt();

    return res.status(200).json({
      token,
      url: livekitUrl,
      roomName,
    });
  } catch (error) {
    console.error("Error generating LiveKit token:", error);
    return res.status(500).json({ message: "Failed to generate LiveKit token" });
  }
};

export const handleNativeCallSignal = async (req, res) => {
  try {
    const { action, signalToken, callerId, roomName } = req.body || {};
    if (
      action !== "accept" &&
      action !== "decline" &&
      action !== "busy" &&
      action !== "ringing" &&
      action !== "end" &&
      action !== "hold" &&
      action !== "unhold"
    ) {
      return res.status(400).json({ ok: false, message: "Invalid call signal action" });
    }

    const secret = process.env.JWT_SECRET;
    let resolvedCallerId = callerId ? callerId.toString() : "";
    let resolvedActorId = "";
    let resolvedRoomName = roomName ? roomName.toString().trim() : "";

    if (typeof signalToken === "string" && signalToken.trim() && secret) {
      try {
        const decoded = jwt.verify(signalToken.trim(), secret);
        if (decoded && decoded.type === "call_signal" && decoded.callerId && decoded.calleeId) {
          resolvedCallerId = String(decoded.callerId);
          resolvedActorId = String(decoded.calleeId);
          // Signed JWT roomName is authoritative — never let untrusted body override it!
          if (decoded.roomName) {
            resolvedRoomName = String(decoded.roomName);
          }
        }
      } catch {
        // Fall through to cookie / Bearer auth check below if signalToken expired/invalid
      }
    }

    if (!resolvedActorId) {
      const authJwt = extractJwtFromRequest(req);
      if (!authJwt || !secret) {
        return res.status(401).json({ ok: false, message: "Unauthorized call signal" });
      }
      try {
        const decodedAuth = jwt.verify(authJwt, secret);
        if (!decodedAuth?.userId) {
          return res.status(401).json({ ok: false, message: "Invalid auth token" });
        }
        resolvedActorId = String(decodedAuth.userId);
      } catch {
        return res.status(401).json({ ok: false, message: "Invalid auth token" });
      }
    }

    if (!resolvedActorId || (!resolvedRoomName && !resolvedCallerId)) {
      return res.status(400).json({ ok: false, message: "Missing actor or room/caller id" });
    }

    const result = handleCallSignalAction({
      callerId: resolvedCallerId,
      calleeId: resolvedActorId,
      actorId: resolvedActorId,
      roomName: resolvedRoomName,
      action,
      fromHttpSignal: true,
    });

    return res.status(200).json({
      ok: Boolean(result?.ok),
      ended: Boolean(result?.ended),
    });
  } catch (error) {
    console.error("Error handling native call signal:", error?.message || error);
    return res.status(500).json({ ok: false, message: "Internal Server Error" });
  }
};

export const initiateCallHttp = async (req, res) => {
  try {
    const { userToCall, roomName, callType, receiverName, name, avatar } = req.body || {};
    if (!userToCall || !roomName) {
      return res.status(400).json({ ok: false, reason: "invalid", message: "userToCall and roomName are required" });
    }
    const caller = req.user;
    const result = await initiateCallSession({
      callerId: caller._id.toString(),
      targetId: userToCall.toString(),
      roomName: roomName.toString(),
      name: name || caller.fullName || "User",
      avatar: avatar !== undefined ? avatar : (caller.profilePic || ""),
      callType: callType === "voice" || callType === "audio" ? "voice" : "video",
      receiverName: receiverName || "User",
      callerSocket: null,
    });
    return res.status(200).json(result);
  } catch (error) {
    console.error("Error initiating call over HTTP:", error?.message || error);
    return res.status(500).json({ ok: false, reason: "error", message: "Call setup failed" });
  }
};

export const getCallStateHttp = async (req, res) => {
  try {
    const { roomName } = req.query;
    if (!roomName || typeof roomName !== "string") {
      return res.status(400).json({ exists: false, active: false, answered: false, ringing: false });
    }
    const state = getCallSessionState({
      roomName,
      userId: req.user._id.toString(),
    });
    return res.status(200).json(state);
  } catch {
    return res.status(500).json({ exists: false, active: false, answered: false, ringing: false });
  }
};
