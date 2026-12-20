import './lib/nodeCompat.js';
import 'dotenv/config';
import express from 'express';
import cookieparser from 'cookie-parser';
import cors from 'cors';
import morgan from "morgan";

import path from 'path';

import mongoose from 'mongoose';
import Message from './models/message.model.js';
import { connectDB } from './lib/db.js';
import authRoutes from './routes/auth.route.js';
import messageRoutes from './routes/message.route.js';
import friendsRoute from './routes/friends.route.js';
import livekitRoutes from './routes/livekit.route.js';
import appRoutes from './routes/app.route.js';
import diagnosticsRoutes from './routes/diagnostics.route.js';
import { app, io, isAllowedOrigin, server } from './lib/socket.js';


const PORT = process.env.PORT || 5001;

const __dirname = path.resolve();

app.use(express.json({ limit: '10mb' }));
app.use(cookieparser());

app.use(cors({
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    return callback(new Error('CORS origin not allowed: ' + origin), false);
  },
  credentials: true,
}));

app.use(morgan(":method :url :status :response-time ms"));


app.get('/health', (_req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  res.status(dbReady ? 200 : 503).json({
    ok: dbReady,
    dbState: mongoose.connection.readyState,
    uptimeSec: Math.round(process.uptime()),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/friends', friendsRoute);
app.use('/api/livekit', livekitRoutes);
app.use('/api/app', appRoutes);
app.use('/api/diagnostics', diagnosticsRoutes);

// Return JSON 404 for unknown /api/* routes instead of serving SPA index.html
app.use('/api', (_req, res) => {
  res.status(404).json({ message: 'API route not found' });
});

if (process.env.NODE_ENV === "production") {
  app.use(express.static(path.join(__dirname, "../frontend/dist")));

  app.get("*path", (req, res) => {
    res.sendFile(path.join(__dirname, "../frontend", "dist", "index.html"));
  });
}

// Global JSON error handler (catches CORS / body-parser / unexpected middleware errors)
app.use((err, _req, res, _next) => {
  const status = err?.status || err?.statusCode || 500;
  const message = status >= 500 ? 'Internal Server Error' : err?.message || 'Bad Request';
  if (status >= 500) {
    console.error('Unhandled Express error:', err?.message || err);
  }
  res.status(status).json({ message });
});


async function bootstrap() {
  try {
    await connectDB();
    // One-time non-blocking cleanup of any legacy empty callLog stubs created by earlier Mongoose defaults
    Message.updateMany(
      { callLog: { $exists: true }, 'callLog.status': { $exists: false } },
      { $unset: { callLog: '' } }
    ).catch(() => {});
    server.listen(PORT, () => {
      console.log('Server running on port:' + PORT);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

let isShuttingDown = false;
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);
  const forceExit = setTimeout(() => {
    console.warn('Graceful shutdown timed out; forcing exit.');
    process.exit(1);
  }, 10_000);
  forceExit.unref();
  try {
    await new Promise((resolve) => io.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    await mongoose.connection.close();
  } catch {
    // ignore shutdown cleanup errors
  } finally {
    clearTimeout(forceExit);
    process.exit(0);
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

bootstrap();
