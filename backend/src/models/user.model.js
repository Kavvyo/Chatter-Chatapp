import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
    {
        fullName: {
            type: String,
            required: true
        },
        email: {
            type: String,
            lowercase: true,
            required: true,
            unique: true
        },
        password: {
            type: String,
            required: true,
            minlength: 6
        },
        profilePic: {
            type: String,
            default: ""
        },
        isVerified: {
            type: Boolean,
            required: true,
            default: false,
        },
        otpExpires: Date,
        otp: String,
        expoPushToken: {
            type: String,
            default: "",
        },
        fcmToken: {
            type: String,
            default: "",
        },
        lastSeen: {
            type: Date,
            default: null,
        },
        screenshotPrivacy: {
            type: Boolean,
            default: true,
        },
        hideActiveStatus: {
            type: Boolean,
            default: false,
        },
        hideLastSeen: {
            type: Boolean,
            default: false,
        },
        isPublic: {
            type: Boolean,
            default: true,
        },
        hideEmail: {
            type: Boolean,
            default: false,
        },
        muteAllNotifications: {
            type: Boolean,
            default: false,
        },
        blockedUsers: {
            type: [
                {
                    type: mongoose.Schema.Types.ObjectId,
                    ref: "User",
                },
            ],
            default: [],
            index: true,
        },
    },
    { timestamps: true }
);

userSchema.index({ fcmToken: 1 }, { sparse: true });
userSchema.index({ expoPushToken: 1 }, { sparse: true });

const User = mongoose.model("User", userSchema);

export default User;