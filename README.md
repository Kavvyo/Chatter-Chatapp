# Chatter

**Chatter** is a full-stack, cross-platform real-time messaging and voice/video calling application built with **Node.js / Express / Socket.IO / MongoDB**, a **React + Vite Web Client**, and a **React Native (Expo) + Native Kotlin Android App** powered by **LiveKit**.

---

## Features

### Real-Time & Offline-First Messaging
- **Private Messaging & Durable Outbox:** Optimistic per-chat FIFO send queue with automatic retry, delivery receipts (`sent` / `delivered` / `read`), quoted replies, message editing, and swipe-to-reply.
- **Disappearing Messages:** Per-conversation timers (`Off`, `1 hr`, `5 hrs`, `24 hrs`) automatically pruned across devices and server.
- **Voice Messages:** Native Android `.m4a` recording with live amplitude waveform, variable playback speed, and background FCM download.
- **WhatsApp Sticker Pack Support:** Import `.wastickers` / `.zip` / `.webp` packs via system share or intent and send animated/static stickers with peer relay.
- **Image Sharing:** Fast image preview & Cloudinary-backed media delivery.
- **Live Presence & Activity:** Real-time online status, `typing...`, and `recording audio...` indicators.

### Pure Native Low-Latency Voice & Video Calling (LiveKit)
- **Pure Native Android Call Engine (`io.livekit:livekit-android`):**
  - Pre-connects LiveKit in pure Kotlin while the phone is ringing — even when the app was **completely killed** — with zero React Native / Hermes cold-start delay.
  - Uses LiveKit **`singlePeerConnection`** mode with regional edge pre-caching and automatic **TURN/TLS relay** fallback for restrictive mobile carrier CGNAT networks.
  - Low-latency media pipeline: **Opus Speech** (`24 kbps`, `dtx: false`, `red: false`) and GPU-backed **H.264 Constrained Baseline** (`enableH264HighProfile = false`) with `MAINTAIN_FRAMERATE`.
- **Native Call UI & System PiP:**
  - Full-screen lock-screen `IncomingCallActivity` + Android `CallStyle` notifications.
  - Pure native `ActiveCallActivity` with `TextureViewRenderer`, draggable 4-corner rounded self-view PiP (tap to swap), native Android **System Picture-in-Picture** with Mute & End Call actions, Bluetooth/Headset/Speaker routing (`AudioSwitchHandler`), and voice earpiece proximity screen-off.
- **Cross-Platform Web Calling:** Full voice & video calling support in the browser via `livekit-client`.

### Privacy & Security (Android)
- **Global Screen Protection:** Enforces `FLAG_SECURE` and disables Recents thumbnails across the app and call screens.
- **Biometric Lock:** Hardware fingerprint/biometric lock overlay on launch and resume.
- **PIN-Protected Hidden Chats:** Conceal conversations from the chat list and reveal them via a PIN typed into the Chats search bar.
- **Launcher Disguise Presets:** Switchable app icon & identity (**Chatter**, **Notes Vault** disguised as a working Notes app, **Calculator**, and **Study**).
- **Auto-Clear on Close:** Optional local & server chat wipe when exiting the app.

### UI, Themes & OTA Updates
- **Curated Themes & Adaptive Auto Mode:** System Auto (`Alabaster Light` / `Obsidian Dark`) plus multiple curated light and dark palettes with glassy chat bubbles and 60/120fps native-driver animations.
- **Friends & Safety:** Email OTP verification, friend requests, friend search, and mutual user blocking.
- **In-App APK Updater:** Checks GitHub Releases (or server env overrides) to notify users and install new Android APK builds.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Backend** | Node.js 24, Express 5, MongoDB (Mongoose), Socket.IO, LiveKit Server SDK, Firebase Admin (FCM), Cloudinary, Nodemailer |
| **Web Client** | React 19, Vite 6, Tailwind CSS, DaisyUI, Zustand, Socket.IO Client, `livekit-client` |
| **Mobile App** | React Native 0.88, Expo SDK 58, Expo Router, Zustand, Socket.IO Client, `expo-image`, `react-native-screens` (`enableFreeze`) |
| **Native Android** | Kotlin, `io.livekit:livekit-android:2.31.0`, Firebase Cloud Messaging (`ChatterFirebaseMessagingService`), `CallForegroundService`, `IncomingCallActivity`, `ActiveCallActivity`, Custom Expo Config Plugins |

---

## Project Structure

```text
Chatter/
├── backend/
│   ├── src/
│   │   ├── controllers/        # Auth, messages, friends, LiveKit tokens/signals, app updates
│   │   ├── lib/                # Socket.IO server, FCM push notifications, Cloudinary, caches
│   │   ├── middleware/         # JWT auth middleware
│   │   ├── models/             # User, Message, FriendRequest, PendingSticker, PendingVoice
│   │   ├── routes/             # Express API routes
│   │   └── index.js            # Entry point (serves API + built frontend in production)
│   └── package.json
├── frontend/                   # React + Vite web client
│   ├── src/
│   │   ├── components/         # Chat UI, VideoCall, IncomingCallModal, Stickers, Settings
│   │   ├── pages/              # Home, Login, SignUp, Verify, Friends, Profile, Settings
│   │   └── store/              # Zustand stores (auth, chat, call, friends, theme)
│   └── package.json
├── mobile/                     # Expo / React Native + Native Kotlin Android app
│   ├── src/
│   │   ├── app/                # Expo Router screens ((auth), (tabs), chat/[id], settings/*)
│   │   ├── components/         # Chat bubbles, Voice notes, Stickers, LiquidPrimitives, Notes Vault
│   │   ├── constants/          # Curated Light & Dark theme tokens
│   │   ├── lib/                # Call bridge, audio/haptics, offline storage, notifications
│   │   └── store/              # Zustand stores (auth, chat, call, friends, privacy, stickers, theme, update)
│   ├── plugins/
│   │   ├── withCallSupport.js  # Expo config plugin wiring LiveKit Android SDK, Manifest & Kotlin sources
│   │   ├── withStickerSupport.js
│   │   ├── withAppLauncherAliases.js
│   │   └── native-android/     # NativeLiveKitEngine.kt, ActiveCallActivity.kt, IncomingCallActivity.kt,
│   │                           # ChatterFirebaseMessagingService.kt, CallForegroundService.kt, CallPushBridge.kt, ...
│   ├── modules/call-audio/     # Native Expo module for haptics, biometrics, voice recording & audio routing
│   ├── app.json
│   └── package.json
└── package.json                # Root monorepo build/start scripts for deployment
```

---

## Getting Started

### Prerequisites
- **Node.js** `24.x` (or `20+`)
- **MongoDB** (local instance or MongoDB Atlas)
- **LiveKit Cloud** (or self-hosted LiveKit server) for voice & video calls
- **Firebase project** (`google-services.json` + service account) for Android FCM push notifications
- **Cloudinary** account for image uploads
- **Android Studio / JDK 17** (or **EAS Build**) for compiling the Android app

### 1. Clone the Repository
```bash
git clone https://github.com/Kavvyo/Chatter-Chatapp.git
cd Chatter-Chatapp
```

### 2. Backend Setup
```bash
cd backend
npm install
# Create backend/.env using the Environment Variables section below
npm run dev
```

### 3. Web Frontend Setup
```bash
cd frontend
npm install
npm run dev
```

### 4. Mobile App Setup (Android)
```bash
cd mobile
npm install
# Place your Firebase google-services.json in mobile/google-services.json
npx expo start
```

For production Android builds (recommended for full 60/120fps Hermes performance and native LiveKit calling):
```bash
cd mobile
npx eas build -p android --profile production
```

### Production Build & Start (Monorepo Root)
```bash
npm run build
npm run start
```

---

## Environment Variables (`backend/.env`)

```env
# Server
PORT=5000
NODE_ENV=production
CLIENT_URL=https://your-domain.com
REQUIRE_SOCKET_JWT=true

# MongoDB
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>/chatter

# Auth
JWT_SECRET=your_jwt_secret

# LiveKit (Voice & Video Calling)
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_livekit_api_key
LIVEKIT_API_SECRET=your_livekit_api_secret

# Firebase Cloud Messaging (Android Push & Killed-App Calls)
# Provide either the full JSON string OR individual fields:
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}
# FIREBASE_PROJECT_ID=...
# FIREBASE_CLIENT_EMAIL=...
# FIREBASE_PRIVATE_KEY=...

# Cloudinary (Image Uploads)
CLOUDINARY_CLOUDNAME=your_cloud_name
CLOUDINARY_APIKEY=your_api_key
CLOUDINARY_SECRET=your_api_secret

# Email (OTP Verification via Nodemailer)
EMAIL_USER=your_email@example.com
EMAIL_PASS=your_app_password

# In-App Android APK Updater (Optional — GitHub Releases or Manual Override)
GITHUB_REPO=Kavvyo/Chatter-Chatapp
GITHUB_TOKEN=ghp_your_token_if_private_repo
# APP_LATEST_VERSION=2.0.0
# APP_LATEST_VERSION_CODE=20
# APP_MIN_VERSION=1.0.0
# APP_APK_URL=https://...
# APP_RELEASE_NOTES=Bug fixes and improvements
# APP_FORCE_UPDATE=false
```

---

## Deployment Notes

- **Railway Backend:** The root `package.json` builds both `backend` and `frontend` (`npm run build`) and starts the unified Express + Socket.IO server (`npm run start`). Choose the Railway region closest to your users (e.g., **Southeast Asia — Singapore / `asia-southeast1`**) for minimal call signaling latency.
- **GitHub Releases APK Updates:** Upload release APKs to GitHub Releases on your configured `GITHUB_REPO`. If the repository is private, set `GITHUB_TOKEN` on the backend so `GET /api/app/latest` can read release metadata cleanly.

---

## License

MIT © 2025–2026 Kavindu
