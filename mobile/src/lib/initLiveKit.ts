import { isNativeCallEngineAvailable } from './callPush';
import { ensureLiveKitGlobals } from './livekitAudio';

// On Android builds with our Pure Native Kotlin LiveKit engine (`NativeLiveKitEngine`),
// `MainApplication.onCreate()` already initializes `io.livekit:livekit-android` (`LiveKit.init()`).
// Skipping eager `@livekit/react-native-webrtc` (`WebRTCModule`) initialization here prevents
// racing `PeerConnectionFactory.initialize()` twice in the same process and avoids spawning an
// orphaned duplicate PeerConnectionFactory + JavaAudioDeviceModule (saving ~15MB RAM & ~150ms boot).
// On iOS / Expo Go / fallback builds, register JS WebRTC globals immediately as before.
if (!isNativeCallEngineAvailable) {
  ensureLiveKitGlobals();
}
