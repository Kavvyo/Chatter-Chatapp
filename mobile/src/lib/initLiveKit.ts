import { ensureLiveKitGlobals } from './livekitAudio';

// Runs as the very first side-effect import in _layout.tsx so WebRTC globals
// (RTCPeerConnection, navigator.mediaDevices, LiveKitReactNativeGlobal, URL, streams)
// are registered before any livekit-client or @livekit/react-native module evaluates.
ensureLiveKitGlobals();
