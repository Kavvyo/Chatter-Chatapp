import express from 'express';
import { signup, login, logout, updateProfile, checkAuth, verifyOtp, resendOtp, updateFullname, savePushToken, updatePrivacy } from '../controllers/auth.controller.js';
import { protectRoute } from '../middleware/auth.middleware.js';

const router = express.Router();

router.post('/signup', signup);
router.post('/login', login);
router.post('/logout', logout);
router.post('/verify', verifyOtp);
router.post('/resend-otp', resendOtp);

router.put('/update-profile', protectRoute, updateProfile);
router.put('/update-fullname', protectRoute, updateFullname);
router.put('/push-token', protectRoute, savePushToken);
router.put('/privacy', protectRoute, updatePrivacy);
router.get('/check', protectRoute, checkAuth);

export default router;
