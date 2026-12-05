import mongoose from "mongoose";
import { broadcastOnlineUsers, getReciverSocketId, io } from "../lib/socket.js";
import Friendship from "../models/friendships.model.js";
import User from "../models/user.model.js";
import { setFriendshipCache, invalidateFriendshipCache } from "../lib/friendshipCache.js";
import { sanitizeUserForPeer } from "../lib/privacy.js";
import { cleanupPendingStickersForPair } from "../lib/stickerRelay.js";
import { cleanupPendingVoicesForPair } from "../lib/voiceRelay.js";
import { getBlockedPeerIdsForUser, invalidateBlockCache, isBlockedBetween } from "../lib/block.helper.js";
import { invalidateAuthUserCache } from "../middleware/auth.middleware.js";

export const getFriends = async (req, res) => {
    try {
        const myId = req.user._id;
        const [friendships, blockedSet] = await Promise.all([
            Friendship.find({
                $or: [
                    { requester: myId },
                    { recipient: myId }
                ],
                status: "accepted"
            })
                .populate("requester", "-password")
                .populate("recipient", "-password")
                .lean(),
            getBlockedPeerIdsForUser(myId),
        ]);

        const friends = friendships
            .map((friendship) => {
                if (!friendship.requester || !friendship.recipient) return null;
                const friend = friendship.requester._id.toString() === myId.toString()
                    ? friendship.recipient
                    : friendship.requester;
                if (!friend?._id || blockedSet.has(friend._id.toString())) return null;
                setFriendshipCache(myId, friend._id, true);
                return sanitizeUserForPeer(friend);
            })
            .filter(Boolean);

        res.status(200).json(friends);

    } catch (error) {
        console.log('Error in get friends ', error.message);
        res.status(500).json({message: 'Internal Server Error'});
    }
};

export const sendFriendReqest = async (req, res) => {
     try {
        const {id: recipientId} = req.params;
        const requesterId = req.user._id;

        if (requesterId.toString() === recipientId) {
            return res.status(400).json({ message: "You cannot send a request to yourself." });
        }

        if (await isBlockedBetween(requesterId, recipientId)) {
            return res.status(403).json({ message: "User not found" });
        }

        const existing = await Friendship.findOne({
            $or: [
              { requester: requesterId, recipient: recipientId },
              { requester: recipientId, recipient: requesterId }
            ]
          });
          
        if (existing) {
            return res.status(400).json({ message: "Friend request already sent" });
        }
    
        const newFriendship = new Friendship({
            requester: requesterId,
            recipient: recipientId,
            status: 'pending' 
        });
          
    
        await newFriendship.save();
    
        const reciverSocketId = getReciverSocketId(recipientId);
        if(reciverSocketId){
            await newFriendship.populate("requester", "-password");
            await newFriendship.populate("recipient", "-password");
            const payload = newFriendship.toObject();
            payload.requester = sanitizeUserForPeer(payload.requester);
            payload.recipient = sanitizeUserForPeer(payload.recipient);

            io.to(reciverSocketId).emit("newFriendship", payload); 
        }
    
        res.status(200).json(newFriendship);
            
    } catch (error) {
        console.log('Error in sendMessages ', error.message);
        res.status(500).json({message: 'Internal Server Error'});
    }
};

export const acceptFriendRequest = async (req, res) => {
    try {
        const {id: requesterId } = req.params;
        const recipientId = req.user._id;

        if (await isBlockedBetween(requesterId, recipientId)) {
            return res.status(404).json({ message: "Friend request not found." });
        }
  
        const friendship = await Friendship.findOneAndUpdate(
                        { requester: requesterId, recipient: recipientId, status: "pending" },
                        { status: "accepted" },
                        { new: true }
        );
  
        if (!friendship) return res.status(404).json({ message: "Friend request not found." });
        setFriendshipCache(requesterId, recipientId, true);
        res.status(200).json(friendship);

        const requesterSocketId = getReciverSocketId(requesterId);
        if(requesterSocketId){
            await friendship.populate("recipient", "-password");
            const payload = friendship.toObject();
            payload.recipient = sanitizeUserForPeer(payload.recipient);
            io.to(requesterSocketId).emit("acceptedFriendship", payload); 
        }

    } catch (error) {
        console.log('Error in acceptFriendRequest', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const getIncomingRequests = async (req, res) => {
    try {
        const myId = req.user._id;

        const [requests, blockedSet] = await Promise.all([
            Friendship.find({
                recipient: myId,
                status: "pending"
            }).populate("requester", "-password"),
            getBlockedPeerIdsForUser(myId),
        ]);
        const sanitized = requests
            .filter((r) => r.requester?._id && !blockedSet.has(r.requester._id.toString()))
            .map((r) => {
                const obj = r.toObject();
                obj.requester = sanitizeUserForPeer(obj.requester);
                return obj;
            });
        res.status(200).json(sanitized);
        
    } catch (error) {
        console.log('Error in getIncomingFriendRequests:', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }

};

export const cancelRequest = async (req, res) => {
    try {
        const {id: requesterId } = req.params;
        const recipientId = req.user._id;

        if (await isBlockedBetween(requesterId, recipientId)) {
            return res.status(404).json({ message: "Friend request not found." });
        }

        const deleted = await Friendship.findOneAndDelete({
            requester: requesterId,
            recipient: recipientId,
            status: "pending"
        });

        if (!deleted) {
            return res.status(404).json({ message: "No pending request found" });
        }

        res.status(200).json({ message: "Friend request canceled" });
    } catch (error) {
        console.log("Error canceling request:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
}

export const unfriendUser = async (req, res) => {
    try {
        const {id: requesterId } = req.params;
        const recipientId = req.user._id;

        if (await isBlockedBetween(requesterId, recipientId)) {
            return res.status(404).json({ message: "Friend request not found." });
        }

        const deleted = await Friendship.findOneAndDelete({
            $or:[
                {requester: requesterId, recipient: recipientId, status: "accepted"},
                {requester: recipientId, recipient: requesterId, status: "accepted"},
            ]
        });

        if (!deleted) {
            return res.status(404).json({ message: "User is already unfriended" });
        }
        invalidateFriendshipCache(requesterId, recipientId);
        cleanupPendingStickersForPair(requesterId, recipientId);
        cleanupPendingVoicesForPair(requesterId, recipientId);

        const requesterSocketId = getReciverSocketId(requesterId);
        if(requesterSocketId){
            io.to(requesterSocketId).emit("unfriendNotify"); 
        }

        res.status(200).json({ message: "User Unfriend succuess" });
    } catch (error) {
        console.log("Error unfried user:", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
}

export const blockUser = async (req, res) => {
    try {
        const myId = req.user._id;
        const { id: targetId } = req.params;
        if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ message: "Invalid user ID" });
        }
        if (myId.toString() === targetId.toString()) {
            return res.status(400).json({ message: "You cannot block yourself" });
        }

        await User.findByIdAndUpdate(myId, {
            $addToSet: { blockedUsers: new mongoose.Types.ObjectId(targetId) },
        });
        invalidateBlockCache(myId, targetId);
        invalidateAuthUserCache(myId);

        const myIdStr = myId.toString();
        const targetIdStr = targetId.toString();
        io.to(myIdStr).emit("userBlocked", { peerId: targetIdStr });
        io.to(targetIdStr).emit("userBlocked", { peerId: myIdStr });
        broadcastOnlineUsers();

        return res.status(200).json({ ok: true, blockedUserId: targetIdStr });
    } catch (error) {
        console.log("Error in blockUser:", error.message);
        return res.status(500).json({ message: "Internal Server Error" });
    }
};

export const unblockUser = async (req, res) => {
    try {
        const myId = req.user._id;
        const { id: targetId } = req.params;
        if (!targetId || !mongoose.Types.ObjectId.isValid(targetId)) {
            return res.status(400).json({ message: "Invalid user ID" });
        }

        await User.findByIdAndUpdate(myId, {
            $pull: { blockedUsers: { $in: [new mongoose.Types.ObjectId(targetId), targetId.toString()] } },
        });
        invalidateBlockCache(myId, targetId);
        invalidateAuthUserCache(myId);

        const myIdStr = myId.toString();
        const targetIdStr = targetId.toString();
        const stillBlocked = await isBlockedBetween(myIdStr, targetIdStr);
        if (!stillBlocked) {
            io.to(myIdStr).emit("userUnblocked", { peerId: targetIdStr });
            io.to(targetIdStr).emit("userUnblocked", { peerId: myIdStr });
        }
        broadcastOnlineUsers();

        return res.status(200).json({ ok: true, unblockedUserId: targetIdStr });
    } catch (error) {
        console.log("Error in unblockUser:", error.message);
        return res.status(500).json({ message: "Internal Server Error" });
    }
};

export const getBlockedUsers = async (req, res) => {
    try {
        const doc = await User.findById(req.user._id).select("blockedUsers").lean();
        const blockedUsers = Array.isArray(doc?.blockedUsers)
            ? doc.blockedUsers.map((id) => id.toString())
            : [];
        return res.status(200).json({ blockedUsers });
    } catch (error) {
        console.log("Error in getBlockedUsers:", error.message);
        return res.status(500).json({ message: "Internal Server Error" });
    }
};


  