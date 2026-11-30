import express from "express";
import { getLatestAppRelease } from "../controllers/app.controller.js";

const router = express.Router();

router.get("/latest", getLatestAppRelease);

export default router;
