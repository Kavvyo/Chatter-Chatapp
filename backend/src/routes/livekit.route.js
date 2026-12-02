import express from "express";
import { protectRoute } from "../middleware/auth.middleware.js";
import { getLiveKitToken, handleNativeCallSignal } from "../controllers/livekit.controller.js";

const router = express.Router();

router.get("/token", protectRoute, getLiveKitToken);
router.post("/signal", handleNativeCallSignal);

export default router;

