import bcrypt from 'bcryptjs';
import User from '../models/user.model.js';
import cloudinary from '../lib/cloudinary.js'
import { genrateToken } from '../lib/utils.js';
import { sendEmail } from '../lib/sendEmail.js'
import { cacheUserPrivacy, sanitizeUserForPeer } from '../lib/privacy.js';
import { getBlockedPeerIdsForUser } from '../lib/block.helper.js';
import { io, broadcastOnlineUsers, invalidateCallTargetCache } from '../lib/socket.js';
import { invalidateAuthUserCache } from '../middleware/auth.middleware.js';

export const signup = async (req, res) => {
    const {fullName, email, password} = req.body;
    try {
        if(!fullName || !email ||!password){
            return res.status(400).json({message: "All fileds are required"});
        }

        if(password.length < 6){
            return res.status(400).json({message: "Password must be at least 6 characters"});
        }

        const user = await User.findOne({email})
        if(user) return res.status(400).json({message: "Email already exists"});

        const salt = await bcrypt.genSalt(10);
        const hashPassword = await bcrypt.hash(password, salt);

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const hashedOtp = await bcrypt.hash(otp, 10);

        const newUser= new User({
            fullName,
            email,
            password: hashPassword,
            otp: hashedOtp,
            otpExpires: new Date(Date.now() + 1 * 60 * 1000),
            isVerified: false
        });

        if(newUser){
            await sendEmail(email, otp);
            genrateToken(newUser._id, res);
            await newUser.save();

            res.status(201).json({
                _id: newUser._id,
                fullName: newUser.fullName,
                email: newUser.email,
                profilePic: newUser.profilePic,
            })
        }
        else{
            res.status(400).json({message: "Invalid user data"})
        }
        
    } catch (error) {
        console.log('Error signup controller', error.message);
        res.status(500).json({message: 'Internal Server Error'});
    }
};

export const login = async (req, res) => {
    const {email, password} = req.body;
    try {
        const user = await User.findOne({email});
        if (!user) return res.status(400).json({message: "Invalid credentials"});     

        const isPasswordCorrect = await bcrypt.compare(password, user.password);
        if(!isPasswordCorrect) return res.status(400).json({message: "Invalid credentials"});

        genrateToken(user._id, res);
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
        })
    } catch (error) {
        console.log('Error login controller', error.message);
        res.status(500).json({message: 'Internal Server Error'})
    }
};

export const logout = (req, res) => {
    try {
        res.cookie("jwt", "", {maxAge:0});
        res.status(200).json({message: "Logged out successfully!"})

    } catch (error) {
        console.log('Error logout controller', error.message);
        res.status(500).json({message: 'Internal Server Error'})
    }
};

export const updateProfile = async(req, res) => {
    try {
        const {profilePic} = req.body;

        const userId = req.user._id;
        if(!profilePic) return res.status(400).json({message: "Profile picture is required"});

        const uploadResponse = await cloudinary.uploader.upload(profilePic);
        const updatedUser = await User.findByIdAndUpdate(userId, {profilePic: uploadResponse.secure_url}, {new: true});
        invalidateAuthUserCache(userId);
        res.status(200).json({updatedUser});

    } catch (error) {
        console.log('Error in update profile', error.message);
        res.status(500).json({message: 'Internal Server Error'})
    }
};

export const checkAuth = async (req, res) => {
    try {
        const selfPayload = sanitizeUserForPeer(req.user, { isSelf: true });
        selfPayload.blockedPeerIds = Array.from(await getBlockedPeerIdsForUser(req.user._id));
        res.status(200).json(selfPayload);
    } catch (error) {
        console.log('Error in checkAuth', error.message);
        res.status(500).json({message: 'Internal Server Error'})
    }
};

export const verifyOtp = async (req, res) => {
    const { email, otp } = req.body;
  
    try {
      const user = await User.findOne({ email });
      if (!user) return res.status(404).json({ message: 'User not found' });
  
      if (user.isVerified) return res.status(400).json({ message: 'User already verified' });
  
      const isOtpValid = await bcrypt.compare(otp, user.otp);
      const isExpired = user.otpExpires < Date.now();
  
      if (!isOtpValid || isExpired) {
        return res.status(400).json({ message: 'Invalid or expired OTP' });
      }
  
      user.isVerified = true;
      user.otp = undefined;
      user.otpExpires = undefined;
      await user.save();
  
      res.status(200).json({ message: 'Email verified. You can now log in.' });
    } catch (error) {
      console.log('Error verifying OTP', error.message);
      res.status(500).json({ message: 'Internal Server Error' });
    }
};

export const resendOtp = async (req, res) => {
    try {
        const { email } = req.body;
        
        const user = await User.findOne({ email });
        if (!user) {
            return res.status(404).json({ message: "User not found" });
        }
        if (user.isVerified) {
            return res.status(400).json({ message: "User already verified" });
        }
        const newOtp = Math.floor(100000 + Math.random() * 900000).toString();
        const hashedNewOtp = await bcrypt.hash(newOtp, 10);

        user.otp = hashedNewOtp;
        user.otpExpires = new Date(Date.now() + 1 * 60 * 1000); 
        await user.save();

        await sendEmail(email, newOtp);

        res.status(200).json({ message: "A new OTP has been sent to your email." });

    } catch (error) {
        console.error('Error in resendOtp:', error);
        res.status(500).json({ message: "Internal Server Error" });
    }
};

export const updateFullname = async(req, res) => {
    try {
        const {fullName} = req.body;
        const userId = req.user._id;

        if(!fullName) return res.status(400).json({message: "Full Name is required"});

        const updatedUser = await User.findByIdAndUpdate(userId, {fullName: fullName}, {new: true});
        invalidateAuthUserCache(userId);
        res.status(200).json({updatedUser});

    } catch (error) {
        console.log('Error in update full name', error.message);
        res.status(500).json({message: 'Internal Server Error'})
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
  