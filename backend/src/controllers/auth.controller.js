import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import User from '../models/user.model.js';
import cloudinary, { isValidImageDataUri } from '../lib/cloudinary.js';
import { genrateToken, getJwtCookieOptions } from '../lib/utils.js';
import { sendEmail } from '../lib/sendEmail.js';
import { cacheUserPrivacy, sanitizeUserForPeer } from '../lib/privacy.js';
import { getBlockedPeerIdsForUser } from '../lib/block.helper.js';
import { io, broadcastOnlineUsers, invalidateCallTargetCache } from '../lib/socket.js';
import { extractJwtFromRequest, invalidateAuthUserCache } from '../middleware/auth.middleware.js';

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes for reliable mobile email delivery

function normalizeEmail(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().toLowerCase();
}

function generateNumericOtp() {
    return crypto.randomInt(100000, 1000000).toString();
}

export const signup = async (req, res) => {
    const rawFullName = req.body?.fullName;
    const rawEmail = req.body?.email;
    const rawPassword = req.body?.password;
    try {
        if (
            typeof rawFullName !== 'string' ||
            typeof rawEmail !== 'string' ||
            typeof rawPassword !== 'string'
        ) {
            return res.status(400).json({ message: "All fields are required" });
        }
        const fullName = rawFullName.trim();
        const email = normalizeEmail(rawEmail);
        const password = rawPassword;

        if (!fullName || !email || !password) {
            return res.status(400).json({ message: "All fields are required" });
        }
        if (fullName.length > 80) {
            return res.status(400).json({ message: "Full name is too long" });
        }
        if (password.length < 6) {
            return res.status(400).json({ message: "Password must be at least 6 characters" });
        }

        const existing = await User.findOne({ email }).select('_id').lean();
        if (existing) return res.status(400).json({ message: "Email already exists" });

        const salt = await bcrypt.genSalt(10);
        const hashPassword = await bcrypt.hash(password, salt);

        const otp = generateNumericOtp();
        const hashedOtp = await bcrypt.hash(otp, 10);

        const newUser = new User({
            fullName,
            email,
            password: hashPassword,
            otp: hashedOtp,
            otpExpires: new Date(Date.now() + OTP_TTL_MS),
            isVerified: false,
        });

        // Persist user BEFORE sending email or issuing token (prevents orphan tokens on E11000)
        await newUser.save();
        try {
            await sendEmail(email, otp);
        } catch (emailErr) {
            console.warn('Signup OTP email failed:', emailErr?.message || emailErr);
        }
        const token = genrateToken(newUser._id, res);

        res.status(201).json({
            _id: newUser._id,
            fullName: newUser.fullName,
            email: newUser.email,
            profilePic: newUser.profilePic,
            isVerified: false,
            token,
        });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(400).json({ message: "Email already exists" });
        }
        console.log('Error signup controller', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const login = async (req, res) => {
    const rawEmail = req.body?.email;
    const rawPassword = req.body?.password;
    try {
        if (typeof rawEmail !== 'string' || typeof rawPassword !== 'string') {
            return res.status(400).json({ message: "Invalid credentials" });
        }
        const email = normalizeEmail(rawEmail);
        if (!email || !rawPassword) {
            return res.status(400).json({ message: "Invalid credentials" });
        }

        const user = await User.findOne({ email });
        if (!user) return res.status(400).json({ message: "Invalid credentials" });

        const isPasswordCorrect = await bcrypt.compare(rawPassword, user.password);
        if (!isPasswordCorrect) return res.status(400).json({ message: "Invalid credentials" });

        const token = genrateToken(user._id, res);
        const blockedPeerIds = Array.from(await getBlockedPeerIdsForUser(user._id));

        res.status(200).json({
            _id: user._id,
            fullName: user.fullName,
            email: user.email,
            isVerified: user.isVerified,
            profilePic: user.profilePic,
            screenshotPrivacy: user.screenshotPrivacy !== false,
            hideActiveStatus: Boolean(user.hideActiveStatus),
            hideLastSeen: Boolean(user.hideLastSeen),
            isPublic: user.isPublic !== false,
            hideEmail: Boolean(user.hideEmail),
            muteAllNotifications: Boolean(user.muteAllNotifications),
            blockedPeerIds,
            token,
        });
    } catch (error) {
        console.log('Error login controller', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const logout = async (req, res) => {
    try {
        const token = extractJwtFromRequest(req);
        if (token) {
            try {
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                const uid = decoded?.userId?.toString();
                if (uid) {
                    await User.updateOne(
                        { _id: uid },
                        { $set: { fcmToken: "", expoPushToken: "" } }
                    ).catch(() => {});
                    invalidateCallTargetCache(uid);
                    invalidateAuthUserCache(uid);
                    try {
                        io.in(uid).disconnectSockets(true);
                    } catch {
                        // ignore
                    }
                }
            } catch {
                // Expired/invalid token during logout is fine — still clear cookie
            }
        }

        res.cookie("jwt", "", { ...getJwtCookieOptions(), maxAge: 0 });
        res.status(200).json({ message: "Logged out successfully!" });
    } catch (error) {
        console.log('Error logout controller', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const updateProfile = async (req, res) => {
    try {
        const { profilePic } = req.body || {};

        const userId = req.user._id;
        if (!profilePic || !isValidImageDataUri(profilePic)) {
            return res.status(400).json({ message: "Valid image data URI is required" });
        }

        const uploadResponse = await cloudinary.uploader.upload(profilePic, {
            folder: 'chatter/avatars',
            resource_type: 'image',
            timeout: 25000,
        });
        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { profilePic: uploadResponse.secure_url },
            { new: true }
        ).select('-password');
        invalidateAuthUserCache(userId);
        invalidateCallTargetCache(userId);
        res.status(200).json({ updatedUser: sanitizeUserForPeer(updatedUser, { isSelf: true }) });
    } catch (error) {
        console.log('Error in update profile', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const checkAuth = async (req, res) => {
    try {
        // Sliding token refresh keeps active mobile sessions alive seamlessly
        const token = genrateToken(req.user._id, res);
        const selfPayload = sanitizeUserForPeer(req.user, { isSelf: true });
        selfPayload.blockedPeerIds = Array.from(await getBlockedPeerIdsForUser(req.user._id));
        selfPayload.token = token;
        res.status(200).json(selfPayload);
    } catch (error) {
        console.log('Error in checkAuth', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const verifyOtp = async (req, res) => {
    const rawEmail = req.body?.email;
    const rawOtp = req.body?.otp;

    try {
        if (typeof rawEmail !== 'string' || typeof rawOtp !== 'string') {
            return res.status(400).json({ message: 'Email and OTP are required' });
        }
        const email = normalizeEmail(rawEmail);
        const otp = rawOtp.trim();
        if (!email || !otp) {
            return res.status(400).json({ message: 'Email and OTP are required' });
        }

        const user = await User.findOne({ email });
        if (!user) return res.status(404).json({ message: 'User not found' });

        if (user.isVerified) return res.status(400).json({ message: 'User already verified' });
        if (!user.otp || !user.otpExpires) {
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        const isExpired = new Date(user.otpExpires).getTime() < Date.now();
        const isOtpValid = !isExpired && (await bcrypt.compare(otp, user.otp));

        if (!isOtpValid || isExpired) {
            return res.status(400).json({ message: 'Invalid or expired OTP' });
        }

        user.isVerified = true;
        user.otp = undefined;
        user.otpExpires = undefined;
        await user.save();
        invalidateAuthUserCache(user._id);

        res.status(200).json({ message: 'Email verified. You can now log in.' });
    } catch (error) {
        console.log('Error verifying OTP', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const resendOtp = async (req, res) => {
    try {
        const rawEmail = req.body?.email;
        if (typeof rawEmail !== 'string') {
            return res.status(400).json({ message: "Email is required" });
        }
        const email = normalizeEmail(rawEmail);
        if (!email) {
            return res.status(400).json({ message: "Email is required" });
        }

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }
        if (user.isVerified) {
            return res.status(400).json({ message: "User already verified" });
        }
        const newOtp = generateNumericOtp();
        const hashedNewOtp = await bcrypt.hash(newOtp, 10);

        user.otp = hashedNewOtp;
        user.otpExpires = new Date(Date.now() + OTP_TTL_MS);
        await user.save();

        await sendEmail(email, newOtp);

        res.status(200).json({ message: "A new OTP has been sent to your email." });
    } catch (error) {
        console.error('Error in resendOtp:', error);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const updateFullname = async (req, res) => {
    try {
        const rawFullName = req.body?.fullName;
        const userId = req.user._id;

        if (typeof rawFullName !== 'string' || !rawFullName.trim()) {
            return res.status(400).json({ message: "Full Name is required" });
        }
        const fullName = rawFullName.trim().slice(0, 80);

        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { fullName },
            { new: true }
        ).select('-password');
        invalidateAuthUserCache(userId);
        invalidateCallTargetCache(userId);
        res.status(200).json({ updatedUser: sanitizeUserForPeer(updatedUser, { isSelf: true }) });
    } catch (error) {
        console.log('Error in update full name', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const savePushToken = async (req, res) => {
    try {
        const { expoPushToken, fcmToken } = req.body || {};
        const userId = req.user._id;
        const update = {};

        if (expoPushToken !== undefined) {
            const cleanExpo = typeof expoPushToken === "string" ? expoPushToken.trim() : "";
            if (
                cleanExpo &&
                !cleanExpo.startsWith("ExponentPushToken[") &&
                !cleanExpo.startsWith("ExpoPushToken[")
            ) {
                return res.status(400).json({ message: "Invalid Expo push token format" });
            }
            update.expoPushToken = cleanExpo;
        }

        if (fcmToken !== undefined) {
            const cleanFcm = typeof fcmToken === "string" ? fcmToken.trim() : "";
            if (cleanFcm && cleanFcm.length > 512) {
                return res.status(400).json({ message: "Invalid FCM push token format" });
            }
            update.fcmToken = cleanFcm;
        }

        if (Object.keys(update).length > 0) {
            // Deduplicate device push tokens across accounts so logging into a different account
            // on the same phone never routes incoming calls/messages to the previous user.
            if (update.fcmToken) {
                const dupFcmUsers = await User.find(
                    { _id: { $ne: userId }, fcmToken: update.fcmToken },
                    { _id: 1 }
                ).lean().catch(() => []);
                if (dupFcmUsers.length > 0) {
                    await User.updateMany(
                        { _id: { $ne: userId }, fcmToken: update.fcmToken },
                        { $set: { fcmToken: "" } }
                    ).catch(() => {});
                    for (const u of dupFcmUsers) {
                        invalidateCallTargetCache(u._id);
                        invalidateAuthUserCache(u._id);
                    }
                }
            }
            if (update.expoPushToken) {
                const dupExpoUsers = await User.find(
                    { _id: { $ne: userId }, expoPushToken: update.expoPushToken },
                    { _id: 1 }
                ).lean().catch(() => []);
                if (dupExpoUsers.length > 0) {
                    await User.updateMany(
                        { _id: { $ne: userId }, expoPushToken: update.expoPushToken },
                        { $set: { expoPushToken: "" } }
                    ).catch(() => {});
                    for (const u of dupExpoUsers) {
                        invalidateCallTargetCache(u._id);
                        invalidateAuthUserCache(u._id);
                    }
                }
            }
            await User.findByIdAndUpdate(userId, { $set: update });
            invalidateCallTargetCache(userId);
            invalidateAuthUserCache(userId);
        }
        res.status(200).json({ ok: true });
    } catch (error) {
        console.log("Error in savePushToken", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const updatePrivacy = async (req, res) => {
    try {
        const userId = req.user._id;
        const {
            screenshotPrivacy,
            hideActiveStatus,
            hideLastSeen,
            isPublic,
            hideEmail,
            muteAllNotifications,
        } = req.body || {};

        const update = {};
        if (typeof screenshotPrivacy === "boolean") update.screenshotPrivacy = screenshotPrivacy;
        if (typeof hideActiveStatus === "boolean") update.hideActiveStatus = hideActiveStatus;
        if (typeof hideLastSeen === "boolean") update.hideLastSeen = hideLastSeen;
        if (typeof isPublic === "boolean") update.isPublic = isPublic;
        if (typeof hideEmail === "boolean") update.hideEmail = hideEmail;
        if (typeof muteAllNotifications === "boolean") {
            update.muteAllNotifications = muteAllNotifications;
        }

        if (Object.keys(update).length === 0) {
            return res.status(400).json({ message: "No valid privacy settings provided" });
        }

        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { $set: update },
            { new: true }
        ).select("-password");

        if (!updatedUser) {
            return res.status(404).json({ message: "User not found" });
        }

        cacheUserPrivacy(updatedUser);
        invalidateCallTargetCache(userId);
        invalidateAuthUserCache(userId);

        // Broadcast public-facing peer privacy updates without exposing notification prefs or hidden fields
        const hasPeerFacingChange =
            typeof screenshotPrivacy === "boolean" ||
            typeof hideActiveStatus === "boolean" ||
            typeof hideLastSeen === "boolean" ||
            typeof isPublic === "boolean" ||
            typeof hideEmail === "boolean";

        if (hasPeerFacingChange) {
            io.emit("userPrivacyUpdated", {
                userId: updatedUser._id.toString(),
                screenshotPrivacy: updatedUser.screenshotPrivacy !== false,
                hideActiveStatus: Boolean(updatedUser.hideActiveStatus),
                hideLastSeen: Boolean(updatedUser.hideLastSeen),
                isPublic: updatedUser.isPublic !== false,
                hideEmail: Boolean(updatedUser.hideEmail),
                lastSeen: updatedUser.hideLastSeen ? null : updatedUser.lastSeen,
            });
            broadcastOnlineUsers();
        }

        res.status(200).json({ updatedUser: sanitizeUserForPeer(updatedUser, { isSelf: true }) });
    } catch (error) {
        console.log("Error in updatePrivacy", error.message);
        res.status(500).json({ message: "Internal Server Error" });
    }
};
  