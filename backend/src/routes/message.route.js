import express from 'express';
import { protectRoute } from '../middleware/auth.middleware.js';
import { deleteAllMessages, deleteAllUserConversations, getConversations, getDisappearingSetting, getMessages, getUserForSidebar, markMessagesAsRead, sendMessages, sendStickerHttp, setDisappearingSetting, unreadCounts } from '../controllers/message.controller.js';

const router = express.Router();

router.get("/users", protectRoute, getUserForSidebar);
router.get("/conversations", protectRoute, getConversations);
router.get("/unreadcounts", protectRoute, unreadCounts);
router.get("/disappearing/:id", protectRoute, getDisappearingSetting);
router.get("/:id", protectRoute, getMessages);

router.post('/send/:id', protectRoute, sendMessages);
router.post('/sticker/:id', protectRoute, sendStickerHttp);
router.post('/clear-all', protectRoute, deleteAllUserConversations);

router.put('/read/:id', protectRoute, markMessagesAsRead);
router.put('/disappearing/:id', protectRoute, setDisappearingSetting);

router.delete('/clear-all', protectRoute, deleteAllUserConversations);
router.delete('/deleteAll/:id', protectRoute, deleteAllMessages);

export default router;