import jwt from 'jsonwebtoken';
import User from '../models/user.model.js';

export const protectRoute = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        const bearerToken =
            typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
                ? authHeader.slice(7).trim()
                : null;
        const token = req.cookies?.jwt || bearerToken;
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

        const user = await User.findById(decoded.userId).select('-password').lean();
        if (!user) return res.status(404).json({ message: "User not found" });

        // Preserve Mongoose virtual `.id` for controllers reading `req.user.id`
        user.id = user._id.toString();
        req.user = user;
        next();
    } catch (error) {
        console.log('Error in protectRoute middleware: ', error.message);
        res.status(500).json({ message: 'Internal Server Error' });
    }
};
