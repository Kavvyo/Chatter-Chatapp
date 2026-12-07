import express from "express";
import { protectRoute } from "../middleware/auth.middleware.js";
import {
  getCallStateHttp,
  getLiveKitToken,
  handleNativeCallSignal,
  initiateCallHttp,
} from "../controllers/livekit.controller.js";

const router = express.Router();

router.get("/token", protectRoute, getLiveKitToken);
router.post("/call", protectRoute, initiateCallHttp);
router.get("/call-state", protectRoute, getCallStateHttp);
router.post("/signal", handleNativeCallSignal);

export default router;

