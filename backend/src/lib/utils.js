import jwt from 'jsonwebtoken';

const JWT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days sliding session for mobile reliability

export function getJwtCookieOptions() {
    const isProd = process.env.NODE_ENV !== "development";
    return {
        maxAge: JWT_MAX_AGE_MS,
        httpOnly: true,
        sameSite: isProd ? "none" : "lax",
        secure: isProd,
    };
}

export const genrateToken = (userId, res) => {
    const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: "30d" });

    if (res && typeof res.cookie === "function") {
        res.cookie("jwt", token, getJwtCookieOptions());
    }

    return token;
};