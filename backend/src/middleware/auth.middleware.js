import jwt from 'jsonwebtoken';
import User from '../models/user.model.js';

const AUTH_USER_CACHE_TTL_MS = 60 * 1000;
const AUTH_USER_CACHE_MAX = 5000;
const authUserCache = new Map(); // userId -> { user, expiresAtMs }

export function invalidateAuthUserCache(userId) {
    if (!userId) return;
    authUserCache.delete(userId.toString());
}

export function setAuthUserCache(userDoc) {
    if (!userDoc?._id) return;
    const uid = userDoc._id.toString();
    if (authUserCache.size >= AUTH_USER_CACHE_MAX && !authUserCache.has(uid)) {
        const oldestKey = authUserCache.keys().next().value;
        if (oldestKey) authUserCache.delete(oldestKey);
    }
    const clean = { ...userDoc, id: uid };
    delete clean.password;
    authUserCache.set(uid, {
        user: clean,
        expiresAtMs: Date.now() + AUTH_USER_CACHE_TTL_MS,
    });
}

export function extractJwtFromRequest(req) {
    const authHeader = req?.headers?.authorization;
    const bearerToken =
        typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
            ? authHeader.slice(7).trim()
            : null;
    return req?.cookies?.jwt || bearerToken || null;
}

export const protectRoute = async (req, res, next) => {
    try {
        const token = extractJwtFromRequest(req);
        if (!token) {
            return res.status(401).json({ message: "Unauthorized access - No token provided" });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, process.env.JWT_SECRET);
        } catch {
            return res.status(401).json({ message: "Unauthorized access - Invalid or expired token" });
        }
        if (!decoded?.userId) {
            return res.status(401).json({ message: "Unauthorized access - Invalid Token" });
        }

        const uid = decoded.userId.toString();
        const forceFresh = Boolean(req.originalUrl && req.originalUrl.startsWith('/api/auth/check'));
        const cached = !forceFresh ? authUserCache.get(uid) : null;
        if (cached && cached.expiresAtMs > Date.now()) {
            req.user = cached.user;
            return next();
        }

        const user = await User.findById(uid).select('-password').lean();
        if (!user) {
            authUserCache.delete(uid);
            return res.status(401).json({ message: "Unauthorized access - User not found" });
        }

        // Preserve Mongoose virtual `.id` for controllers reading `req.user.id`
        user.id = user._id.toString();
        setAuthUserCache(user);
        req.user = user;
        next();
    } catch (error) {
        console.log('Error in protectRoute middleware: ', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};
