import express from 'express';
import { protectRoute } from '../middleware/auth.middleware.js';
import {
  acceptFriendRequest,
  blockUser,
  cancelRequest,
  getBlockedUsers,
  getFriends,
  getIncomingRequests,
  sendFriendReqest,
  unblockUser,
  unfriendUser,
} from '../controllers/friendship.controller.js';

const router = express.Router();

router.get("/getfriends", protectRoute, getFriends);
router.get("/pendingReqs", protectRoute, getIncomingRequests);
router.get("/blocked", protectRoute, getBlockedUsers);
router.post("/request/:id", protectRoute, sendFriendReqest);
router.post("/accept/:id", protectRoute, acceptFriendRequest);
router.post("/block/:id", protectRoute, blockUser);

router.delete("/cancel/:id", protectRoute, cancelRequest);
router.delete("/unfriend/:id", protectRoute, unfriendUser);
router.delete("/block/:id", protectRoute, unblockUser);

export default router;