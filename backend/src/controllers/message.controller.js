import User from "../models/user.model.js";
import Message from '../models/message.model.js'
import cloudinary from "../lib/cloudinary.js";
import { getReciverSocketId, io } from "../lib/socket.js";
import Friendship from "../models/friendships.model.js";
import mongoose from "mongoose";
import { checkAreFriends } from "../lib/friendshipCache.js";
import {
    buildMessagePayload,
    persistMessageInBackground,
    markConversationReadFast,
    markMessagesDelivered,
    purgeExpiredMessagesNow,
    getDisappearDurationMs,
    setDisappearCache,
    cancelPendingForConversation,
    cancelPendingForUser,
    getPendingMessagesForUser,
} from "../lib/messageService.js";
import ConversationClear, { getConversationPairKey } from "../models/conversationClear.model.js";
import ConversationSetting, { ALLOWED_DISAPPEAR_DURATIONS_MS } from "../models/conversationSetting.model.js";
import {
    cleanupPendingStickersForPair,
    cleanupPendingStickersForUser,
    getLatestPendingStickersForUser,
    relayOrQueueSticker,
} from "../lib/stickerRelay.js";
import { sendNewMessagePush } from "../lib/pushNotifications.js";
import { getUserPrivacy, sanitizeUserForPeer } from "../lib/privacy.js";

export const getUserForSidebar = async (req, res) => {
    try {
        const loggedInUserId = req.user._id;
        const filterdUsers = await User.find({
            _id: { $ne: loggedInUserId },
            isPublic: { $ne: false },
        }).select("-password");
        res.status(200).json(filterdUsers.map(sanitizeUserForPeer));
    } catch (error) {
        console.log('Error in getUserForSidebar: ', error.message);
        res.status(500).json({message: 'Internal Server Error'});
    }
}

export const getMessages = async (req, res) => {
    try {
        const { id: userToChatId } = req.params;
        const { after, before, limit } = req.query;
        const myId = req.user._id;
        const now = new Date();

        // Background delivery confirmation + expired purge
        markMessagesDelivered(myId, io, userToChatId);
        purgeExpiredMessagesNow();

        const baseFilter = {
            $or: [
                { senderId: myId, receiverId: userToChatId },
                { senderId: userToChatId, receiverId: myId },
            ],
            $and: [
                {
                    $or: [
                        { expiresAt: null },
                        { expiresAt: { $exists: false } },
                        { expiresAt: { $gt: now } },
                    ],
                },
            ],
        };

        // Incremental delta sync: fetch only messages created after a cursor timestamp
        if (typeof after === "string" && after.trim()) {
            const afterDate = new Date(after);
            if (!Number.isNaN(afterDate.getTime())) {
                if (req.query.syncMeta === "1") {
                    const pairKey = getConversationPairKey(myId, userToChatId);
                    const [deltaMessages, clearDoc, serverCount, disappearAfterMs, peerPrivacy] = await Promise.all([
                        Message.find({
                            ...baseFilter,
                            createdAt: { $gt: afterDate },
                        }).sort({ createdAt: 1 }),
                        ConversationClear.findOne({ participantsKey: pairKey })
                            .select("clearedAt")
                            .lean(),
                        Message.countDocuments(baseFilter),
                        getDisappearDurationMs(myId, userToChatId),
                        getUserPrivacy(userToChatId),
                    ]);

                    return res.status(200).json({
                        messages: deltaMessages,
                        clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                        serverCount,
                        disappearAfterMs,
                        peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                        serverNow: new Date().toISOString(),
                    });
                }

                const deltaMessages = await Message.find({
                    ...baseFilter,
                    createdAt: { $gt: afterDate },
                }).sort({ createdAt: 1 });
                return res.status(200).json(deltaMessages);
            }
        }

        // Paginated older slice or initial recent page
        const parsedLimit = Number.parseInt(limit, 10);
        if (!Number.isNaN(parsedLimit) && parsedLimit > 0) {
            const safeLimit = Math.min(parsedLimit, 200);
            const queryFilter = { ...baseFilter };

            if (typeof before === "string" && before.trim()) {
                const beforeDate = new Date(before);
                if (!Number.isNaN(beforeDate.getTime())) {
                    queryFilter.createdAt = { $lt: beforeDate };
                }
            }

            if (req.query.syncMeta === "1" && !before) {
                const pairKey = getConversationPairKey(myId, userToChatId);
                const [recentDesc, clearDoc, disappearAfterMs, peerPrivacy] = await Promise.all([
                    Message.find(queryFilter).sort({ createdAt: -1 }).limit(safeLimit),
                    ConversationClear.findOne({ participantsKey: pairKey })
                        .select("clearedAt")
                        .lean(),
                    getDisappearDurationMs(myId, userToChatId),
                    getUserPrivacy(userToChatId),
                ]);

                return res.status(200).json({
                    messages: recentDesc.reverse(),
                    clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                    disappearAfterMs,
                    peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                    serverNow: new Date().toISOString(),
                });
            }

            const recentDesc = await Message.find(queryFilter)
                .sort({ createdAt: -1 })
                .limit(safeLimit);

            return res.status(200).json(recentDesc.reverse());
        }

        if (req.query.syncMeta === "1") {
            const pairKey = getConversationPairKey(myId, userToChatId);
            const [messages, clearDoc, disappearAfterMs, peerPrivacy] = await Promise.all([
                Message.find(baseFilter).sort({ createdAt: 1 }),
                ConversationClear.findOne({ participantsKey: pairKey })
                    .select("clearedAt")
                    .lean(),
                getDisappearDurationMs(myId, userToChatId),
                getUserPrivacy(userToChatId),
            ]);
            return res.status(200).json({
                messages,
                clearedAt: clearDoc?.clearedAt ? clearDoc.clearedAt.toISOString() : null,
                disappearAfterMs,
                peerScreenshotPrivacy: peerPrivacy.screenshotPrivacy !== false,
                serverNow: new Date().toISOString(),
            });
        }

        // Default unpaginated response (100% backward compatible with Web client)
        const messages = await Message.find(baseFilter).sort({ createdAt: 1 });
        res.status(200).json(messages);
    } catch (error) {
        console.log('Error in Getmessages: ', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
}

export const sendMessages = async (req, res) => {
    try {
        const {text, image} = req.body;
        const {id: receiverId} = req.params;
        const senderId = req.user._id;

        const areFriends = await checkAreFriends(senderId, receiverId);
        if (!areFriends) {
            return res.status(403).json({ message: "You must be friends to send a message." });
        }

        let imageUrl;
        if(image){
            const uploadResponse = await cloudinary.uploader.upload(image);
            imageUrl = uploadResponse.secure_url;
        }

        const reciverSocketId = getReciverSocketId(receiverId);
        const isTargetOnline = Boolean(reciverSocketId);
        const disappearAfterMs = await getDisappearDurationMs(senderId, receiverId);
        const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

        const { doc, wire } = buildMessagePayload({
            senderId,
            receiverId,
            text,
            imageUrl,
            delivered: isTargetOnline,
            expiresAt,
        });

        // Relay over Socket.IO and respond immediately, persisting asynchronously to MongoDB
        if (isTargetOnline) {
            io.to(reciverSocketId).emit("newMessage", wire);
        } else if (req.user) {
            User.findById(receiverId)
                .select("expoPushToken muteAllNotifications")
                .lean()
                .then((target) => {
                    if (target?.expoPushToken && !target?.muteAllNotifications) {
                        sendNewMessagePush({
                            expoPushToken: target.expoPushToken,
                            senderId,
                            senderName: req.user.fullName || "New message",
                            senderAvatar: req.user.profilePic || "",
                            messageId: wire._id,
                            text: text || "",
                            hasImage: Boolean(imageUrl),
                        });
                    }
                })
                .catch(() => {});
        }

        res.status(200).json(wire);
        persistMessageInBackground(doc);
        
    } catch (error) {
        console.log('Error in sendMessages ', error.message);
        res.status(500).json({message: 'Internal Server Error'});
    }
}

export const sendStickerHttp = async (req, res) => {
    try {
        const senderId = req.user._id;
        const { id: targetId } = req.params;
        const {
            messageId,
            stickerHash,
            isAnimated,
            width,
            height,
            dataBase64,
            createdAt,
        } = req.body || {};

        const isTargetOnline = Boolean(getReciverSocketId(targetId));
        const disappearAfterMs = await getDisappearDurationMs(senderId, targetId);
        const expiresAt = disappearAfterMs > 0 ? new Date(Date.now() + disappearAfterMs) : null;

        const result = await relayOrQueueSticker({
            senderId,
            targetId,
            messageId,
            stickerHash,
            isAnimated,
            width,
            height,
            dataBase64,
            createdAt,
            expiresAt,
            io,
            isTargetOnline,
        });

        if (result?.ok && !isTargetOnline && req.user) {
            User.findById(targetId)
                .select("expoPushToken muteAllNotifications")
                .lean()
                .then((target) => {
                    if (target?.expoPushToken && !target?.muteAllNotifications) {
                        sendNewMessagePush({
                            expoPushToken: target.expoPushToken,
                            senderId,
                            senderName: req.user.fullName || "New sticker",
                            senderAvatar: req.user.profilePic || "",
                            messageId: result.messageId,
                            isSticker: true,
                        });
                    }
                })
                .catch(() => {});
        }

        return res.status(result.status || 200).json(result);
    } catch (error) {
        console.log("Error in sendStickerHttp:", error.message);
        return res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

export const deleteAllMessages = async (req, res) => {
    try {
        const {id: receiverId} = req.params;
        const myId = req.user._id;
        const clearedAt = new Date();
        const clearedAtIso = clearedAt.toISOString();
        const pairKey = getConversationPairKey(myId, receiverId);

        const inFlightIds = cancelPendingForConversation(myId, receiverId);

        const [deleted] = await Promise.all([
            Message.deleteMany({
                $or:[
                    {senderId: myId, receiverId: receiverId},
                    {senderId: receiverId, receiverId: myId}
                ]
            }),
            cleanupPendingStickersForPair(myId, receiverId),
            ConversationClear.findOneAndUpdate(
                { participantsKey: pairKey },
                {
                    $set: {
                        participants: [myId, receiverId],
                        clearedAt,
                        clearedBy: myId,
                    },
                },
                { upsert: true, new: true }
            ),
        ]);

        if (!deleted) {
            return res.status(404).json({ message: "Masseges alredy deleted" });
        }

        // Sweep any in-flight write-behind creates that had already reached MongoDB
        if (inFlightIds.length > 0) {
            setTimeout(() => {
                Message.deleteMany({ _id: { $in: inFlightIds } }).catch(() => {});
            }, 500);
        }

        // Immediately sync clear across both users' connected mobile and web clients
        io.to(receiverId.toString()).emit("conversationCleared", {
            peerId: myId.toString(),
            clearedBy: myId.toString(),
            clearedAt: clearedAtIso,
        });
        io.to(myId.toString()).emit("conversationCleared", {
            peerId: receiverId.toString(),
            clearedBy: myId.toString(),
            clearedAt: clearedAtIso,
        });

        res.status(200).json({ message: "conversation Deleted", clearedAt: clearedAtIso });
    } catch (error) {
        console.log("Error conversation deletation:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
}

export const deleteAllUserConversations = async (req, res) => {
    try {
        const myId = req.user._id;
        const myIdStr = myId.toString();
        const rawBefore = req.query?.before || req.body?.before;
        const parsedBefore = rawBefore ? new Date(rawBefore) : null;
        const beforeDate =
            parsedBefore && !Number.isNaN(parsedBefore.getTime()) ? parsedBefore : null;

        const now = new Date();
        const clearedAt =
            beforeDate && beforeDate.getTime() < now.getTime() ? beforeDate : now;
        const clearedAtIso = clearedAt.toISOString();

        const msgFilter = {
            $or: [{ senderId: myId }, { receiverId: myId }],
            ...(beforeDate ? { createdAt: { $lte: beforeDate } } : {}),
        };

        const inFlightIds = cancelPendingForUser(myId);

        const [msgPeers, friendships, stickerPeers] = await Promise.all([
            Message.find(msgFilter).select("senderId receiverId").lean(),
            Friendship.find({
                $or: [{ requester: myId }, { recipient: myId }],
                status: "accepted",
            })
                .select("requester recipient")
                .lean(),
            cleanupPendingStickersForUser(myId, beforeDate),
        ]);

        const peerIdSet = new Set();
        for (const m of msgPeers) {
            const s = m.senderId?.toString();
            const r = m.receiverId?.toString();
            if (s && s !== myIdStr) peerIdSet.add(s);
            if (r && r !== myIdStr) peerIdSet.add(r);
        }
        for (const f of friendships) {
            const reqId = f.requester?.toString();
            const recId = f.recipient?.toString();
            if (reqId && reqId !== myIdStr) peerIdSet.add(reqId);
            if (recId && recId !== myIdStr) peerIdSet.add(recId);
        }
        for (const sp of stickerPeers) {
            if (sp && sp !== myIdStr) peerIdSet.add(sp);
        }

        const peerIds = Array.from(peerIdSet);

        await Promise.all([
            Message.deleteMany(msgFilter),
            ...peerIds.map((peerId) => {
                const pairKey = getConversationPairKey(myId, peerId);
                return ConversationClear.findOneAndUpdate(
                    { participantsKey: pairKey },
                    {
                        $set: {
                            participants: [myId, peerId],
                            clearedBy: myId,
                        },
                        $max: { clearedAt },
                    },
                    { upsert: true, new: true }
                );
            }),
        ]);

        if (inFlightIds.length > 0) {
            setTimeout(() => {
                Message.deleteMany({ _id: { $in: inFlightIds } }).catch(() => {});
            }, 500);
        }

        for (const peerId of peerIds) {
            io.to(peerId).emit("conversationCleared", {
                peerId: myIdStr,
                clearedBy: myIdStr,
                clearedAt: clearedAtIso,
            });
        }
        io.to(myIdStr).emit("allConversationsCleared", {
            clearedAt: clearedAtIso,
            peerIds,
        });

        res.status(200).json({ ok: true, clearedAt: clearedAtIso, clearedPeers: peerIds.length });
    } catch (error) {
        console.log("Error clearing all user conversations:", error.message);
        res.status(500).json({ ok: false, message: "Internal Server Error" });
    }
};

function toSummaryMessage(doc) {
    if (!doc) return null;
    const senderId = doc.senderId?.toString();
    const receiverId = doc.receiverId?.toString();
    if (!senderId || !receiverId) return null;
    return {
        _id: doc._id?.toString(),
        senderId,
        receiverId,
        ...(doc.text !== undefined ? { text: doc.text } : {}),
        ...(doc.image !== undefined ? { image: doc.image } : {}),
        ...(doc.isSticker ? { isSticker: true } : {}),
        ...(doc.stickerHash ? { stickerHash: doc.stickerHash } : {}),
        ...(doc.isAnimated !== undefined ? { isAnimated: Boolean(doc.isAnimated) } : {}),
        delivered: Boolean(doc.delivered),
        read: Boolean(doc.read),
        expiresAt: doc.expiresAt ? new Date(doc.expiresAt).toISOString() : null,
        createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
    };
}

async function buildConversationSummaries(userId, clearDocs, now = new Date()) {
    const myIdStr = userId.toString();
    const clearCutoffByPeer = {};
    for (const doc of clearDocs || []) {
        const peer = doc.participants?.find((p) => p.toString() !== myIdStr);
        if (peer && doc.clearedAt) {
            clearCutoffByPeer[peer.toString()] = new Date(doc.clearedAt).getTime() || 0;
        }
    }

    const notExpiredFilter = {
        $or: [
            { expiresAt: null },
            { expiresAt: { $exists: false } },
            { expiresAt: { $gt: now } },
        ],
    };

    const [latestDbPerPeer, pendingStickersByPeer] = await Promise.all([
        Message.aggregate([
            {
                $match: {
                    $and: [
                        { $or: [{ senderId: userId }, { receiverId: userId }] },
                        notExpiredFilter,
                    ],
                },
            },
            { $sort: { createdAt: -1, _id: -1 } },
            {
                $group: {
                    _id: {
                        $cond: [{ $eq: ["$senderId", userId] }, "$receiverId", "$senderId"],
                    },
                    lastMessage: { $first: "$$ROOT" },
                },
            },
        ]),
        getLatestPendingStickersForUser(userId, now),
    ]);

    const lastMessages = {};
    const considerCandidate = (peerId, rawMsg) => {
        if (!peerId || peerId === myIdStr) return;
        const formatted = toSummaryMessage(rawMsg);
        if (!formatted) return;

        const msgTs = new Date(formatted.createdAt).getTime() || 0;
        const clearCutoff = clearCutoffByPeer[peerId] || 0;
        if (clearCutoff > 0 && msgTs <= clearCutoff) return;

        const prev = lastMessages[peerId];
        const prevTs = prev ? new Date(prev.createdAt).getTime() || 0 : -1;
        if (msgTs >= prevTs) {
            lastMessages[peerId] = formatted;
        }
    };

    for (const entry of latestDbPerPeer) {
        const peerId = entry._id?.toString();
        considerCandidate(peerId, entry.lastMessage);
    }

    for (const [peerId, stickerMsg] of Object.entries(pendingStickersByPeer || {})) {
        considerCandidate(peerId, stickerMsg);
    }

    for (const pendingMsg of getPendingMessagesForUser(userId, now)) {
        const peerId = pendingMsg.senderId === myIdStr ? pendingMsg.receiverId : pendingMsg.senderId;
        considerCandidate(peerId, pendingMsg);
    }

    const validPeerIds = Object.keys(lastMessages).filter((id) => mongoose.Types.ObjectId.isValid(id));
    const peerDocs =
        validPeerIds.length > 0
            ? await User.find({ _id: { $in: validPeerIds } }).select("-password").lean()
            : [];

    const peers = {};
    for (const doc of peerDocs) {
        const sanitized = sanitizeUserForPeer(doc);
        if (sanitized?._id) {
            peers[sanitized._id.toString()] = sanitized;
        }
    }

    for (const pid of Object.keys(lastMessages)) {
        if (!peers[pid]) {
            delete lastMessages[pid];
        }
    }

    return { lastMessages, peers };
}

export const getConversations = async (req, res) => {
    const userId = new mongoose.Types.ObjectId(req.user.id);
    const now = new Date();

    try {
        markMessagesDelivered(req.user._id, io);
        purgeExpiredMessagesNow();

        const clearDocs = await ConversationClear.find({ participants: userId })
            .select("participants clearedAt")
            .lean();
        const { lastMessages, peers } = await buildConversationSummaries(userId, clearDocs, now);

        res.status(200).json({
            lastMessages,
            peers,
            serverNow: new Date().toISOString(),
        });
    } catch (error) {
        console.log("Error in getConversations:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const unreadCounts = async (req, res) => {

    const userId = new mongoose.Types.ObjectId(req.user.id);
    const now = new Date();

    try {
        markMessagesDelivered(req.user._id, io);
        purgeExpiredMessagesNow();

        const unreadFilter = {
            receiverId: userId,
            read: false,
            $or: [
                { expiresAt: null },
                { expiresAt: { $exists: false } },
                { expiresAt: { $gt: now } },
            ],
        };

        if (req.query.includeClears === "1") {
            const myIdStr = req.user.id.toString();
            const includeLastMessages = req.query.includeLastMessages === "1";
            const [counts, clearDocs, settingDocs] = await Promise.all([
                Message.aggregate([
                    { $match: unreadFilter },
                    { $group: { _id: "$senderId", count: { $sum: 1 } } }
                ]),
                ConversationClear.find({ participants: userId })
                    .select("participants clearedAt")
                    .lean(),
                ConversationSetting.find({ participants: userId })
                    .select("participants disappearAfterMs")
                    .lean(),
            ]);

            const clears = {};
            for (const doc of clearDocs) {
                const peer = doc.participants.find((p) => p.toString() !== myIdStr);
                if (peer && doc.clearedAt) {
                    clears[peer.toString()] = doc.clearedAt.toISOString();
                }
            }

            const disappears = {};
            for (const doc of settingDocs) {
                const peer = doc.participants.find((p) => p.toString() !== myIdStr);
                if (peer) {
                    disappears[peer.toString()] = Number(doc.disappearAfterMs) || 0;
                }
            }

            let summaryPayload = {};
            if (includeLastMessages) {
                summaryPayload = await buildConversationSummaries(userId, clearDocs, now);
            }

            return res.json({
                counts,
                clears,
                disappears,
                ...summaryPayload,
                serverNow: new Date().toISOString(),
            });
        }

        const unreadCounts = await Message.aggregate([
            { $match: unreadFilter },
            { $group: { _id: "$senderId", count: { $sum: 1 } } }
        ]);

        res.json(unreadCounts);

    } catch (error) {
        console.log("Error in Unreads counts:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }

}

export const getDisappearingSetting = async (req, res) => {
    try {
        const myId = req.user._id;
        const { id: peerId } = req.params;
        const disappearAfterMs = await getDisappearDurationMs(myId, peerId);
        res.status(200).json({ disappearAfterMs });
    } catch (error) {
        console.error("Error getting disappearing setting:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const setDisappearingSetting = async (req, res) => {
    try {
        const myId = req.user._id;
        const { id: peerId } = req.params;
        const { durationMs, durationHours } = req.body || {};

        const resolvedMs =
            typeof durationMs === "number"
                ? durationMs
                : typeof durationHours === "number"
                ? durationHours * 60 * 60 * 1000
                : NaN;

        if (!ALLOWED_DISAPPEAR_DURATIONS_MS.has(resolvedMs)) {
            return res.status(400).json({ message: "Invalid disappearing duration (use Off, 1hr, 5hrs, or 24hrs)" });
        }

        const areFriends = await checkAreFriends(myId, peerId);
        if (!areFriends) {
            return res.status(403).json({ message: "You must be friends to update disappearing messages" });
        }

        const pairKey = getConversationPairKey(myId, peerId);
        await ConversationSetting.findOneAndUpdate(
            { participantsKey: pairKey },
            {
                $set: {
                    participants: [myId, peerId],
                    disappearAfterMs: resolvedMs,
                    updatedBy: myId,
                },
            },
            { upsert: true, new: true }
        );

        setDisappearCache(myId, peerId, resolvedMs);

        const updatedAt = new Date().toISOString();
        io.to(peerId.toString()).emit("disappearingUpdated", {
            peerId: myId.toString(),
            disappearAfterMs: resolvedMs,
            updatedBy: myId.toString(),
            updatedAt,
        });
        io.to(myId.toString()).emit("disappearingUpdated", {
            peerId: peerId.toString(),
            disappearAfterMs: resolvedMs,
            updatedBy: myId.toString(),
            updatedAt,
        });

        res.status(200).json({ disappearAfterMs: resolvedMs, updatedAt });
    } catch (error) {
        console.error("Error setting disappearing messages:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const markMessagesAsRead = async (req, res) => {
    try {
        const receiverId = req.user._id;
        const senderId = req.params.id;

        await markConversationReadFast(senderId, receiverId, io);

        res.status(200).json({ message: "Messages marked as read" });
    } catch (error) {
        console.error("Error marking messages as read:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

