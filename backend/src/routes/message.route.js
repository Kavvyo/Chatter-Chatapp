import express from 'express';
import { protectRoute } from '../middleware/auth.middleware.js';
import {
  ackMessagesDeliveredHttp,
  ackPendingVoiceHttp,
  deleteAllMessages,
  deleteAllUserConversations,
  deleteSingleMessage,
  deleteVoiceMessageHttp,
  downloadPendingVoice,
  editMessage,
  getConversations,
  getDisappearingSetting,
  getLinkPreview,
  getMessages,
  getUserForSidebar,
  markMessagesAsRead,
  sendMessages,
  sendStickerHttp,
  sendVoiceHttp,
  setDisappearingSetting,
  unreadCounts,
  uploadChatImageHttp,
} from '../controllers/message.controller.js';

const router = express.Router();

const rawImageBodyParser = express.raw({
  type: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'application/octet-stream'],
  limit: '15mb',
});

router.get("/users", protectRoute, getUserForSidebar);
router.get("/conversations", protectRoute, getConversations);
router.get("/unreadcounts", protectRoute, unreadCounts);
router.get("/disappearing/:id", protectRoute, getDisappearingSetting);
router.get("/voice/:messageId", protectRoute, downloadPendingVoice);
router.get("/link-preview", protectRoute, getLinkPreview);
router.get("/:id", protectRoute, getMessages);

router.post('/upload-image', protectRoute, rawImageBodyParser, uploadChatImageHttp);
router.post('/ack-delivered', protectRoute, ackMessagesDeliveredHttp);
router.post('/send/:id', protectRoute, sendMessages);
router.post('/sticker/:id', protectRoute, sendStickerHttp);
router.post('/voice/:messageId/ack', protectRoute, ackPendingVoiceHttp);
router.post('/voice/:id', protectRoute, sendVoiceHttp);
router.post('/clear-all', protectRoute, deleteAllUserConversations);

router.put('/read/:id', protectRoute, markMessagesAsRead);
router.put('/disappearing/:id', protectRoute, setDisappearingSetting);
router.put('/edit/:messageId', protectRoute, editMessage);

router.delete('/voice/:messageId', protectRoute, deleteVoiceMessageHttp);
router.delete('/item/:messageId', protectRoute, deleteSingleMessage);
router.delete('/clear-all', protectRoute, deleteAllUserConversations);
router.delete('/deleteAll/:id', protectRoute, deleteAllMessages);

export default router;