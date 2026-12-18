import { AppState, Platform } from 'react-native';
import {
  ConnectionQuality,
  ConnectionState,
  LocalAudioTrack,
  LocalVideoTrack,
  RemoteAudioTrack,
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  VideoPresets,
  createLocalTracks,
  type LocalTrack,
  type Participant,
  type RemoteParticipant,
  type RemoteTrackPublication,
  type TrackPublication,
} from 'livekit-client';
import {
  ensureLiveKitGlobals,
  isNativeLiveKitAvailable,
  setLiveKitSpeakerphoneOn,
  startLiveKitCallAudio,
} from './livekitAudio';
import {
  getNativeCachedRegionalUrl,
  getNativeNetworkTransport,
  waitForCallForegroundServiceReady,
  type NativeNetworkChangeEvent,
  type NativeNetworkTransport,
} from './callPush';
import { playReconnectTone, stopCallSounds, stopReconnectTone } from './sound';
import { useCallStore } from '../store/useCallStore';
import { useToastStore } from '../store/useToastStore';

export interface LiveTrackRef {
  participant: Participant;
  publication: TrackPublication;
  source: Track.Source;
}

export type CallEnginePhase =
  | 'idle'
  | 'preconnecting'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export interface CallEngineMediaSnapshot {
  localVideoRef: LiveTrackRef | null;
  remoteVideoRef: LiveTrackRef | null;
  /** Instant t=0ms local camera MediaStream URL before LiveKit room connects */
  previewVideoStreamUrl: string;
  networkTransport: NativeNetworkTransport;
  networkDegraded: boolean;
  videoAutoPausedForNetwork: boolean;
}

type MediaListener = (snapshot: CallEngineMediaSnapshot) => void;

interface RegionalCacheEntry {
  resolvedUrl: string;
  transport: NativeNetworkTransport;
  cachedAt: number;
}

const REGIONAL_CACHE_TTL_MS = 15 * 60 * 1000;
const ZERO_DOWNTIME_RECONNECT_WINDOW_MS = 35_000;

function mapConnectionQuality(q: ConnectionQuality): string {
  switch (q) {
    case ConnectionQuality.Excellent:
      return 'excellent';
    case ConnectionQuality.Good:
      return 'good';
    case ConnectionQuality.Poor:
      return 'poor';
    case ConnectionQuality.Lost:
      return 'lost';
    default:
      return 'unknown';
  }
}

function readTrackStreamUrl(track: Track | null | undefined): string {
  const ms = (track as any)?.mediaStream;
  if (ms && typeof ms.toURL === 'function') {
    const u = ms.toURL();
    return typeof u === 'string' ? u : '';
  }
  return '';
}

function getVideoProfile(transport: NativeNetworkTransport) {
  // Single adaptive 360p H.264 stream (no dual-encode simulcast in 1-to-1 calls)
  if (transport === 'wifi') {
    return {
      resolution: VideoPresets.h360.resolution,
      maxBitrate: 550_000,
      maxFramerate: 24,
    };
  }
  return {
    resolution: VideoPresets.h360.resolution,
    maxBitrate: 350_000,
    maxFramerate: 20,
  };
}

function createCallRoom(transport: NativeNetworkTransport): Room {
  const videoProfile = getVideoProfile(transport);
  return new Room({
    // Disable adaptiveStream/dynacast in 1-on-1 calls so SFU never pauses the sole video layer
    adaptiveStream: false,
    dynacast: false,
    stopLocalTrackOnUnpublish: true,
    audioCaptureDefaults: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
    },
    videoCaptureDefaults: {
      facingMode: 'user',
      resolution: videoProfile.resolution,
      frameRate: videoProfile.maxFramerate,
    },
    publishDefaults: {
      // Industry 32kbps mono Opus + RFC 2198 RED redundancy (crisp speech without 48k+RED jitter bloat)
      dtx: false,
      red: true,
      audioPreset: {
        maxBitrate: 32_000,
        priority: 'high',
      },
      simulcast: false,
      videoSimulcastLayers: [],
      videoCodec: 'vp8',
      backupCodec: false,
      degradationPreference: 'balanced',
      videoEncoding: {
        maxBitrate: videoProfile.maxBitrate,
        maxFramerate: videoProfile.maxFramerate,
        priority: 'low',
      },
    },
  });
}

/**
 * Singleton CallEngine Finite State Machine (completely outside React UI lifecycle).
 *
 * Mirrors WhatsApp / Signal RingRTC architecture:
 * - Monotonic `sessionGen` counter guarantees stale async callbacks from an older call can NEVER touch a new call.
 * - UI (`ActiveCallView`) is a pure observer; re-renders, PiP layout changes, or route shifts never tear down the Room.
 * - Instant t=0ms local camera preview reused seamlessly when publishing to LiveKit.
 * - LiveKit regional URL caching eliminates ~200-350ms cold `/settings/regions` round-trips.
 * - Audio-first dynamic video bitrate ladder (540p Wi-Fi / 360p 4G -> 160kbps constrained -> auto-pause video on severe loss).
 * - Continuous 2.5s outbound + inbound RTP `getStats()` self-healer + 35s zero-downtime network-handoff reconnect loop.
 */
class CallEngine {
  private sessionGen = 0;
  private phase: CallEnginePhase = 'idle';
  private room: Room | null = null;
  private pendingTracks: LocalTrack[] = [];
  private previewVideoTrack: LocalVideoTrack | null = null;
  private previewCapturePromise: Promise<LocalVideoTrack | null> | null = null;

  private preConnectedKey: string | null = null;
  private preConnectPromise: Promise<Room | null> | null = null;
  private preConnectCancelUnsub: (() => void) | null = null;

  private activeSessionKey: string | null = null;
  private activeRoomUrl: string | null = null;
  private activeRoomToken: string | null = null;

  private userInitiatedDisconnect = false;
  private hasConnectedCurrent = false;
  private connectedNotified = false;
  private cameraBootstrapping = false;
  private cameraAutoPausedForPrivacy = false;
  private videoAutoPausedForNetwork = false;
  private screenOff = false;
  private networkDegraded = false;
  private networkTransport: NativeNetworkTransport = 'unknown';
  private currentVideoTier: 0 | 1 | 2 = 0;
  private lastQuality: ConnectionQuality = ConnectionQuality.Unknown;

  // Reconnect & network handoff coordination
  private isZeroDowntimeRejoining = false;
  private networkAvailableResolver: (() => void) | null = null;

  // Mic & RTP health tracking
  private micRecovering = false;
  private lastMicRecoveryAt = 0;
  private localMicEndedUnsub: (() => void) | null = null;
  private outboundAudioHealCount = 0;
  private inboundAudioHealCount = 0;
  private lastOutboundAudioBytes = -1;
  private frozenOutboundTicks = 0;
  private lastInboundAudioPackets = -1;
  private frozenInboundTicks = 0;
  private badNetworkTicks = 0;
  private goodNetworkTicks = 0;

  // Timers scoped to current sessionGen
  private emptyRoomWatchdog: ReturnType<typeof setTimeout> | null = null;
  private mediaReadyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private rtpLoopTimer: ReturnType<typeof setInterval> | null = null;
  private subSweepTimers: ReturnType<typeof setTimeout>[] = [];

  // Regional URL cache (raw livekit URL -> fastest edge URL)
  private regionalCache = new Map<string, RegionalCacheEntry>();
  private regionPrewarmHandler: (() => void) | null = null;
  private lastNetworkRewarmAt = 0;

  setRegionPrewarmHandler(handler: (() => void) | null): void {
    this.regionPrewarmHandler = handler;
  }

  // Reactive UI media state
  private localVideoRef: LiveTrackRef | null = null;
  private remoteVideoRef: LiveTrackRef | null = null;
  private listeners = new Set<MediaListener>();

  getSnapshot(): CallEngineMediaSnapshot {
    return {
      localVideoRef: this.localVideoRef,
      remoteVideoRef: this.remoteVideoRef,
      previewVideoStreamUrl: this.previewVideoTrack ? readTrackStreamUrl(this.previewVideoTrack) : '',
      networkTransport: this.networkTransport,
      networkDegraded: this.networkDegraded,
      videoAutoPausedForNetwork: this.videoAutoPausedForNetwork,
    };
  }

  subscribeMedia(listener: MediaListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // ignore listener errors
      }
    }
  }

  setScreenOff(isOff: boolean): void {
    this.screenOff = isOff;
    if (isOff) {
      this.pauseCameraForPrivacy();
    } else {
      this.resumeCameraIfAutoPaused();
    }
  }

  handleAppStateChange(nextState: string): void {
    if (nextState === 'active') {
      useCallStore.getState().syncDurationNow();
      if (this.room && this.room.state === ConnectionState.Connected) {
        this.recoverLocalMicrophone(this.room, 'app_resume').catch(() => {});
      }
      this.resumeCameraIfAutoPaused();
    } else {
      this.pauseCameraForPrivacy();
    }
  }

  handleSystemPipChange(inPip: boolean): void {
    if (inPip) {
      this.pauseCameraForPrivacy();
    } else {
      this.resumeCameraIfAutoPaused();
    }
  }

  /**
   * Proactively warms LiveKit Cloud DNS/TLS (and regional edge discovery when token is available).
   */
  prewarmLiveKitRegion(rawUrl: string, token?: string | null): void {
    const clean = rawUrl?.trim();
    if (!clean) return;
    const httpBase = clean
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/+$/, '');
    if (!httpBase.startsWith('http')) return;

    fetch(httpBase, { method: 'HEAD' }).catch(() => {});

    if (token && /\.livekit\.cloud$/i.test(httpBase.replace(/^https?:\/\//i, '').split('/')[0] || '')) {
      this.fetchAndCacheRegionalUrl(clean, token).catch(() => {});
    }
  }

  private async fetchAndCacheRegionalUrl(rawUrl: string, token: string): Promise<string | null> {
    const httpBase = rawUrl
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/+$/, '');
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(`${httpBase}/settings/regions`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      clearTimeout(t);
      if (!res.ok) return null;
      const data: any = await res.json();
      const firstUrl = Array.isArray(data?.regions) && data.regions[0]?.url ? String(data.regions[0].url) : '';
      if (firstUrl && (firstUrl.startsWith('wss://') || firstUrl.startsWith('https://'))) {
        const wsUrl = firstUrl.replace(/^https:\/\//i, 'wss://');
        const cleanKey = rawUrl.trim().replace(/\/+$/, '');
        this.regionalCache.set(cleanKey, {
          resolvedUrl: wsUrl,
          transport: this.networkTransport,
          cachedAt: Date.now(),
        });
        return wsUrl;
      }
    } catch {
      // ignore — caller falls back cleanly to rawUrl
    }
    return null;
  }

  private getCachedRegionalUrl(rawUrl: string): string | null {
    const cleanKey = rawUrl.trim().replace(/\/+$/, '');
    const entry = this.regionalCache.get(cleanKey) || this.regionalCache.get(rawUrl);
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > REGIONAL_CACHE_TTL_MS) {
      this.regionalCache.delete(cleanKey);
      this.regionalCache.delete(rawUrl);
      return null;
    }
    if (
      entry.transport !== 'unknown' &&
      this.networkTransport !== 'unknown' &&
      entry.transport !== this.networkTransport
    ) {
      return null;
    }
    return entry.resolvedUrl;
  }

  private async resolveCachedRegionalUrl(rawUrl: string): Promise<string | null> {
    const jsCached = this.getCachedRegionalUrl(rawUrl);
    if (jsCached) return jsCached;
    if (Platform.OS !== 'android') return null;
    const nativeCached = await getNativeCachedRegionalUrl(rawUrl).catch(() => '');
    if (nativeCached && (nativeCached.startsWith('wss://') || nativeCached.startsWith('https://'))) {
      const wsUrl = nativeCached.replace(/^https:\/\//i, 'wss://');
      const cleanKey = rawUrl.trim().replace(/\/+$/, '');
      this.regionalCache.set(cleanKey, {
        resolvedUrl: wsUrl,
        transport: this.networkTransport,
        cachedAt: Date.now(),
      });
      return wsUrl;
    }
    return null;
  }

  private buildConnectOptions(
    autoSubscribe: boolean,
    forceRelay = false,
    fastTimeouts = true
  ) {
    return {
      autoSubscribe,
      peerConnectionTimeout: fastTimeouts ? 7500 : 12000,
      websocketTimeout: fastTimeouts ? 7000 : 12000,
      rtcConfig: {
        iceCandidatePoolSize: 10,
        bundlePolicy: 'max-bundle' as const,
        rtcpMuxPolicy: 'require' as const,
        ...(forceRelay ? { iceTransportPolicy: 'relay' as const } : {}),
      },
    };
  }

  /**
   * Establishes the LiveKit Publisher PeerConnection (ICE + CGNAT/TURN + DTLS) WHILE RINGING
   * without opening the microphone or sending any media/audio to the caller.
   * When the user taps Accept, publishing mic audio reuses the already-connected Publisher PC (~1 RTT!).
   */
  private prewarmPublisherConnection(room: Room, gen: number): void {
    if (gen !== this.sessionGen || this.room !== room) return;
    if (room.state !== ConnectionState.Connected) return;
    try {
      const engine: any = (room as any).engine;
      if (typeof engine?.ensurePublisherConnected === 'function') {
        // DataChannelKind.RELIABLE === 0: creates publisher data channel & runs full ICE+DTLS negotiation
        engine.ensurePublisherConnected(0).catch(() => {});
        return;
      }
      const selfId = room.localParticipant?.identity;
      if (selfId) {
        room.localParticipant
          .publishData(new Uint8Array([0]), {
            reliable: true,
            destinationIdentities: [selfId],
            topic: '__chatter_prewarm__',
          })
          .catch(() => {});
      }
    } catch {
      // ignore — publishTrack will negotiate normally on Accept
    }
  }

  /**
   * Starts the caller's local camera immediately at t=0ms when tapping Video Call
   * (before POST /api/livekit/call or LiveKit room.connect finishes), just like FaceTime/WhatsApp.
   * The exact same LocalVideoTrack is reused when publishing to the room (zero flicker/re-open).
   */
  startOutgoingLocalPreview(facingMode: 'user' | 'environment' = 'user'): void {
    if (Platform.OS === 'web' || !isNativeLiveKitAvailable()) return;
    if (this.previewVideoTrack || this.previewCapturePromise) return;
    ensureLiveKitGlobals();
    const gen = this.sessionGen;
    const captureTransport = this.networkTransport;

    let promise: Promise<LocalVideoTrack | null> | null = null;
    promise = (async (): Promise<LocalVideoTrack | null> => {
      try {
        const transport =
          captureTransport === 'unknown'
            ? await getNativeNetworkTransport().catch(() => 'unknown' as NativeNetworkTransport)
            : captureTransport;
        this.networkTransport = transport;
        const profile = getVideoProfile(transport);
        const tracks = await createLocalTracks({
          audio: false,
          video: {
            facingMode,
            resolution: profile.resolution,
            frameRate: profile.maxFramerate,
          },
        });
        const videoTrack =
          (tracks.find((t) => t.kind === Track.Kind.Video) as LocalVideoTrack | undefined) || null;
        if (!videoTrack) return null;
        const live = useCallStore.getState();
        const privacyBlocked =
          this.screenOff ||
          AppState.currentState !== 'active' ||
          live.isSystemPip ||
          live.localOnHold ||
          live.isCameraOff ||
          !live.callActive ||
          live.callType !== 'video';
        if (gen !== this.sessionGen || privacyBlocked) {
          videoTrack.stop();
          return null;
        }
        this.previewVideoTrack = videoTrack;
        this.pendingTracks.push(videoTrack);
        this.emitSnapshot();
        return videoTrack;
      } catch {
        return null;
      } finally {
        if (this.previewCapturePromise === promise) {
          this.previewCapturePromise = null;
        }
      }
    })();

    this.previewCapturePromise = promise;
  }

  /**
   * Signal RingRTC-style silent pre-connect WHILE RINGING:
   * Completes DNS, TLS, WebSocket Join, ICE/TURN, and DTLS BEFORE the user taps Answer.
   * autoSubscribe is FALSE (zero caller audio leaks) and mic/camera are NOT opened.
   */
  prewarmIncoming(roomName: string, url: string, token: string): void {
    if (Platform.OS === 'web' || !isNativeLiveKitAvailable()) return;
    if (!roomName || !url || !token) return;
    if (useCallStore.getState().callActive) return;

    const preKey = `${roomName}:${token}`;
    if (this.preConnectedKey === preKey && this.room) return;

    ensureLiveKitGlobals();
    if (this.room && this.preConnectedKey !== preKey) {
      this.teardown();
    }

    this.sessionGen += 1;
    const gen = this.sessionGen;
    this.phase = 'preconnecting';
    this.userInitiatedDisconnect = false;

    const room = createCallRoom(this.networkTransport);
    this.room = room;
    this.preConnectedKey = preKey;

    const onPreConnectCallerLeft = () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      const live = useCallStore.getState();
      if (!live.callActive && room.remoteParticipants.size === 0) {
        live.handleRemoteCallCancelled(roomName);
      }
    };
    room.on(RoomEvent.ParticipantDisconnected, onPreConnectCallerLeft);
    this.preConnectCancelUnsub = () => {
      room.off(RoomEvent.ParticipantDisconnected, onPreConnectCallerLeft);
    };

    const connectPromise = (async (): Promise<Room | null> => {
      try {
        const [cachedEdge, detectedTransport] = await Promise.all([
          this.resolveCachedRegionalUrl(url),
          this.networkTransport === 'unknown'
            ? getNativeNetworkTransport().catch(() => 'unknown' as NativeNetworkTransport)
            : Promise.resolve(this.networkTransport),
        ]);
        if (gen !== this.sessionGen || this.room !== room) return null;
        this.networkTransport = detectedTransport;
        const connectUrl = cachedEdge || url;

        try {
          await room.connect(connectUrl, token, this.buildConnectOptions(false, false, true));
        } catch {
          if (gen !== this.sessionGen || this.room !== room) return null;
          if (connectUrl !== url) {
            this.regionalCache.delete(url.trim().replace(/\/+$/, ''));
          }
          // On cellular CGNAT/UDP-blocked carriers, immediately retry with TURN/TLS relay while still ringing!
          const useRelayFallback = this.networkTransport === 'cellular';
          if (connectUrl !== url || useRelayFallback) {
            await room.connect(url, token, this.buildConnectOptions(false, useRelayFallback, true));
          } else {
            return null;
          }
        }

        if (gen === this.sessionGen && this.room === room) {
          this.fetchAndCacheRegionalUrl(url, token).catch(() => {});
          // Pre-establish Publisher PC (ICE + TURN + DTLS) right now while ringing (zero mic access!)
          this.prewarmPublisherConnection(room, gen);
          return room;
        }
        return null;
      } catch {
        return null;
      }
    })();

    this.preConnectPromise = connectPromise;
  }

  /**
   * Promotes a pre-connected room (0ms) or connects a fresh LiveKit room with 3-attempt retry,
   * ordered FGS + AudioSession startup, adaptive video profile, and continuous RTP self-healing.
   */
  activateCall(roomName: string, url: string, token: string): void {
    if (Platform.OS === 'web') return;
    if (!roomName || !url || !token) return;

    if (!isNativeLiveKitAvailable()) {
      useToastStore.getState().showToast('Native call module unavailable in this build', 'error');
      return;
    }

    const sessionKey = `${roomName}:${token}`;
    if (this.activeSessionKey === sessionKey && this.room) {
      return;
    }

    ensureLiveKitGlobals();
    const canPromote = Boolean(this.room) && this.preConnectedKey === sessionKey;

    let room: Room;
    let inFlightPreConnect: Promise<Room | null> | null = null;

    if (canPromote && this.room) {
      room = this.room;
      inFlightPreConnect = this.preConnectPromise;
      try {
        this.preConnectCancelUnsub?.();
      } catch {
        // ignore
      }
      this.preConnectCancelUnsub = null;
      this.sessionGen += 1;
    } else {
      // Preserve any instant local camera preview captured at t=0ms for this outgoing call!
      const preservedPreview = this.previewVideoTrack;
      const preservedPreviewPromise = this.previewCapturePromise;
      this.previewVideoTrack = null;
      this.previewCapturePromise = null;
      if (preservedPreview) {
        this.pendingTracks = this.pendingTracks.filter((t) => t !== preservedPreview);
      }

      this.teardown(false);
      this.previewVideoTrack = preservedPreview;
      this.previewCapturePromise = preservedPreviewPromise;
      if (preservedPreview) {
        this.pendingTracks.push(preservedPreview);
      }

      room = createCallRoom(this.networkTransport);
      this.room = room;
    }

    const gen = this.sessionGen;
    this.activeSessionKey = sessionKey;
    this.activeRoomUrl = url;
    this.activeRoomToken = token;
    this.phase = 'connecting';
    this.userInitiatedDisconnect = false;
    this.hasConnectedCurrent = false;
    this.connectedNotified = false;
    this.isZeroDowntimeRejoining = false;
    this.outboundAudioHealCount = 0;
    this.inboundAudioHealCount = 0;
    this.lastOutboundAudioBytes = -1;
    this.frozenOutboundTicks = 0;
    this.lastInboundAudioPackets = -1;
    this.frozenInboundTicks = 0;
    this.badNetworkTicks = 0;
    this.goodNetworkTicks = 0;
    this.currentVideoTier = 0;
    this.networkDegraded = false;
    this.videoAutoPausedForNetwork = false;

    this.attachRoomListeners(room, gen);
    this.runConnectPipeline(room, gen, url, token, inFlightPreConnect).catch(() => {});
  }

  /**
   * Called when `callAccepted` arrives for a caller whose callee was already silently pre-connected.
   */
  onCallerCallAccepted(): void {
    if (Platform.OS === 'web') return;
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    this.subscribeAllRemoteTracks(room);
    this.syncRoomMedia(room);
    this.checkMediaReady(room, this.sessionGen);
  }

  /**
   * Proactive Android ConnectivityManager.NetworkCallback handler (<20ms on Wi-Fi <-> 4G/5G switch).
   */
  handleNetworkChange(event: NativeNetworkChangeEvent): void {
    const prevTransport = this.networkTransport;
    this.networkTransport = event.transport;

    if (event.available && this.networkAvailableResolver) {
      const wake = this.networkAvailableResolver;
      this.networkAvailableResolver = null;
      wake();
    }

    if (event.switched && prevTransport !== event.transport) {
      // Clear cached regional edge so next lookup re-selects optimal edge for new ISP/carrier
      this.regionalCache.clear();
      this.emitSnapshot();
      const now = Date.now();
      if (
        event.available &&
        !useCallStore.getState().callActive &&
        this.regionPrewarmHandler &&
        now - this.lastNetworkRewarmAt > 5000
      ) {
        this.lastNetworkRewarmAt = now;
        try {
          this.regionPrewarmHandler();
        } catch {
          // ignore
        }
      }
    }

    const live = useCallStore.getState();
    if (!live.callActive || !this.room) return;

    if (!event.available) {
      // Network physically lost (e.g. Wi-Fi dropped or elevator) -> enter zero-downtime reconnecting state!
      this.phase = 'reconnecting';
      playReconnectTone();
      live.handleBridgeEvent({ type: 'RECONNECTING' });
      return;
    }

    if (event.switched) {
      // Immediately adapt video bitrate budget to the new transport (Wi-Fi vs Cellular)
      this.applyAdaptiveVideoTier(this.currentVideoTier).catch(() => {});

      // Proactively kick ICE / room reconnection if LiveKit isn't already smoothly connected on the new network!
      const gen = this.sessionGen;
      const room = this.room;
      setTimeout(() => {
        if (gen !== this.sessionGen || this.room !== room) return;
        if (!useCallStore.getState().callActive) return;
        if (room.state === ConnectionState.Disconnected) {
          this.attemptZeroDowntimeRejoin(room, gen);
        } else if (room.state === ConnectionState.Connected) {
          // Force a quick ICE restart if LiveKit's internal engine supports it so media moves to new IP immediately
          try {
            const engine: any = (room as any).engine;
            if (typeof engine?.restartConnection === 'function') {
              engine.restartConnection();
            }
          } catch {
            // ignore
          }
          this.subscribeAllRemoteTracks(room);
        }
      }, 150);
    }
  }

  setMic(muted: boolean): void {
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    room.localParticipant
      .setMicrophoneEnabled(!muted, {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      })
      .then(async () => {
        // Hard-enforce mute/unmute on all local audio publications so mute never lags
        room.localParticipant.audioTrackPublications.forEach((pub) => {
          try {
            if (muted) {
              pub.mute?.();
            } else {
              pub.unmute?.();
            }
            const mst = (pub.track as any)?.mediaStreamTrack;
            if (mst) mst.enabled = !muted;
          } catch {
            // ignore
          }
        });
        this.syncRoomMedia(room);
      })
      .catch((err) => console.warn('[CallEngine] Failed to toggle mic:', err));
  }

  /**
   * Mutes/unmutes all remote audio playout during an external cellular/VoIP hold so
   * Chatter audio never streams simultaneously with another call.
   */
  setRemoteAudioPausedForHold(paused: boolean): void {
    const room = this.room;
    if (!room) return;
    try {
      room.remoteParticipants.forEach((participant) => {
        participant.audioTrackPublications.forEach((pub) => {
          try {
            if (typeof (pub as any).setSubscribed === 'function') {
              (pub as any).setSubscribed(!paused);
            }
            const track: any = pub.track;
            if (track && typeof track.setVolume === 'function') {
              track.setVolume(paused ? 0 : 1);
            }
          } catch {
            // ignore
          }
        });
      });
    } catch {
      // ignore
    }
  }

  setCamera(enabled: boolean): void {
    if (!enabled) {
      this.cameraAutoPausedForPrivacy = false;
      this.videoAutoPausedForNetwork = false;
      this.stopPreviewTrack();
    } else if (
      this.screenOff ||
      AppState.currentState !== 'active' ||
      useCallStore.getState().isSystemPip
    ) {
      this.cameraAutoPausedForPrivacy = true;
      return;
    }

    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    const facing = useCallStore.getState().facingMode;
    const profile = getVideoProfile(this.networkTransport);
    room.localParticipant
      .setCameraEnabled(
        enabled,
        enabled
          ? {
              facingMode: facing,
              resolution: profile.resolution,
              frameRate: profile.maxFramerate,
            }
          : undefined
      )
      .then(() => {
        this.videoAutoPausedForNetwork = false;
        this.syncRoomMedia(room);
        this.emitSnapshot();
      })
      .catch((err) => console.warn('[CallEngine] Failed to toggle camera:', err));
  }

  switchCamera(facingMode: 'user' | 'environment'): void {
    const profile = getVideoProfile(this.networkTransport);
    if (this.previewVideoTrack && (!this.room || this.room.state !== ConnectionState.Connected)) {
      this.previewVideoTrack
        .restartTrack({
          facingMode,
          resolution: profile.resolution,
          frameRate: profile.maxFramerate,
        })
        .then(() => this.emitSnapshot())
        .catch(() => {});
      return;
    }

    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    const camTrack = camPub?.track;
    const switchPromise =
      camTrack instanceof LocalVideoTrack
        ? camTrack.restartTrack({
            facingMode,
            resolution: profile.resolution,
            frameRate: profile.maxFramerate,
          })
        : room.localParticipant.setCameraEnabled(true, {
            facingMode,
            resolution: profile.resolution,
            frameRate: profile.maxFramerate,
          });

    switchPromise
      .then(() => this.syncRoomMedia(room))
      .catch((err) => console.warn('[CallEngine] Failed to switch camera:', err));
  }

  pauseCameraForPrivacy(): void {
    const live = useCallStore.getState();
    if (!live.callActive || live.callType !== 'video') return;

    if (!live.isCameraOff) {
      this.cameraAutoPausedForPrivacy = true;
    }

    this.stopPreviewTrack();

    if (this.pendingTracks.length > 0) {
      const remaining: LocalTrack[] = [];
      for (const track of this.pendingTracks) {
        if (track.kind === Track.Kind.Video) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        } else {
          remaining.push(track);
        }
      }
      this.pendingTracks = remaining;
    }

    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;

    const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    if (camPub?.track && !camPub.isMuted) {
      room.localParticipant
        .setCameraEnabled(false)
        .then(() => this.syncRoomMedia(room))
        .catch(() => {});
    } else if (!live.isCameraOff) {
      room.localParticipant.setCameraEnabled(false).catch(() => {});
    }
  }

  resumeCameraIfAutoPaused(): void {
    if (!this.cameraAutoPausedForPrivacy) return;
    if (this.screenOff || AppState.currentState !== 'active') return;

    const live = useCallStore.getState();
    if (
      !live.callActive ||
      live.callType !== 'video' ||
      live.isCameraOff ||
      live.localOnHold ||
      live.isSystemPip ||
      this.videoAutoPausedForNetwork
    ) {
      return;
    }

    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;

    this.cameraAutoPausedForPrivacy = false;
    const profile = getVideoProfile(this.networkTransport);
    room.localParticipant
      .setCameraEnabled(true, {
        facingMode: live.facingMode,
        resolution: profile.resolution,
        frameRate: profile.maxFramerate,
      })
      .then(() => this.syncRoomMedia(room))
      .catch((err) => console.warn('[CallEngine] Failed to auto-resume camera:', err));
  }

  teardown(resetPreview = true): void {
    this.sessionGen += 1;
    this.phase = 'idle';
    this.userInitiatedDisconnect = true;
    this.hasConnectedCurrent = false;
    this.connectedNotified = false;
    this.isZeroDowntimeRejoining = false;
    this.cameraBootstrapping = false;
    this.cameraAutoPausedForPrivacy = false;
    this.videoAutoPausedForNetwork = false;
    this.networkDegraded = false;
    this.currentVideoTier = 0;

    if (this.networkAvailableResolver) {
      const wake = this.networkAvailableResolver;
      this.networkAvailableResolver = null;
      wake();
    }

    stopReconnectTone();
    this.clearTimers();
    this.detachMicWatcher();

    if (resetPreview) {
      this.stopPreviewTrack();
    }

    if (this.pendingTracks.length > 0) {
      for (const track of this.pendingTracks) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.pendingTracks = [];
    }

    try {
      this.preConnectCancelUnsub?.();
    } catch {
      // ignore
    }
    this.preConnectCancelUnsub = null;
    this.preConnectedKey = null;
    this.preConnectPromise = null;
    this.activeSessionKey = null;
    this.activeRoomUrl = null;
    this.activeRoomToken = null;

    const oldRoom = this.room;
    this.room = null;
    this.localVideoRef = null;
    this.remoteVideoRef = null;
    this.emitSnapshot();

    if (oldRoom) {
      try {
        oldRoom.removeAllListeners();
        oldRoom.disconnect(true).catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  private stopPreviewTrack(): void {
    const pt = this.previewVideoTrack;
    this.previewVideoTrack = null;
    if (pt) {
      this.pendingTracks = this.pendingTracks.filter((t) => t !== pt);
      try {
        pt.stop();
      } catch {
        // ignore
      }
      this.emitSnapshot();
    }
  }

  private detachMicWatcher(): void {
    try {
      this.localMicEndedUnsub?.();
    } catch {
      // ignore
    }
    this.localMicEndedUnsub = null;
  }

  private clearTimers(): void {
    if (this.emptyRoomWatchdog) {
      clearTimeout(this.emptyRoomWatchdog);
      this.emptyRoomWatchdog = null;
    }
    if (this.mediaReadyFallbackTimer) {
      clearTimeout(this.mediaReadyFallbackTimer);
      this.mediaReadyFallbackTimer = null;
    }
    if (this.rtpLoopTimer) {
      clearInterval(this.rtpLoopTimer);
      this.rtpLoopTimer = null;
    }
    while (this.subSweepTimers.length > 0) {
      const t = this.subSweepTimers.pop();
      if (t) clearTimeout(t);
    }
  }

  private attachRoomListeners(room: Room, gen: number): void {
    const onParticipantConnected = () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      this.subscribeAllRemoteTracks(room);
      this.syncRoomMedia(room);
      this.checkMediaReady(room, gen);
    };

    const onParticipantDisconnected = (participant: RemoteParticipant) => {
      if (gen !== this.sessionGen || this.room !== room) return;
      this.syncRoomMedia(room);
      if (room.remoteParticipants.size === 0) {
        const live = useCallStore.getState();
        if (live.isCaller && !live.callAccepted) return;
        live.handleBridgeEvent({
          type: 'PARTICIPANT_DISCONNECTED',
          identity: participant.identity,
        });
      }
    };

    const onDisconnected = () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      if (this.userInitiatedDisconnect || !this.hasConnectedCurrent) return;
      if (!useCallStore.getState().callActive) return;
      this.attemptZeroDowntimeRejoin(room, gen);
    };

    const onTrackPublished = (publication: TrackPublication) => {
      if (gen !== this.sessionGen || this.room !== room) return;
      const remotePub = publication as RemoteTrackPublication;
      if (
        useCallStore.getState().callActive &&
        !remotePub.isSubscribed &&
        typeof remotePub.setSubscribed === 'function'
      ) {
        try {
          remotePub.setSubscribed(true);
        } catch {
          // ignore
        }
      }
      this.syncRoomMedia(room);
    };

    const onTrackSubscribed = (_track: any, publication: RemoteTrackPublication) => {
      if (gen !== this.sessionGen || this.room !== room) return;
      const live = useCallStore.getState();
      if (live.localOnHold && publication?.source === Track.Source.Microphone) {
        this.setRemoteAudioPausedForHold(true);
      }
      // If caller missed Socket.IO `callAccepted`, an unmuted remote audio track proves callee
      // answered (prewarm never publishes audio!) -> stop ringback & mark accepted immediately!
      if (
        live.isCaller &&
        !live.callAccepted &&
        publication?.source === Track.Source.Microphone &&
        !publication.isMuted
      ) {
        stopCallSounds();
        if (live.callTimeoutId) clearTimeout(live.callTimeoutId);
        useCallStore.setState({
          callAccepted: true,
          callTimeoutId: null,
        });
      }
      this.syncRoomMedia(room);
      this.checkMediaReady(room, gen);
    };

    const onDataReceived = (payload: Uint8Array, _participant?: RemoteParticipant, _kind?: any, topic?: string) => {
      if (gen !== this.sessionGen || this.room !== room) return;
      if (topic === 'chatter.call.end') {
        useCallStore.getState().leaveCall(false);
        return;
      }
      if (topic !== 'chatter.call.hold') return;
      try {
        const text = typeof TextDecoder !== 'undefined'
          ? new TextDecoder().decode(payload)
          : String.fromCharCode(...Array.from(payload));
        const parsed = JSON.parse(text);
        if (typeof parsed?.onHold === 'boolean') {
          useCallStore.setState({ remoteOnHold: parsed.onHold });
        }
      } catch {
        // ignore malformed hold payload
      }
    };

    const onMediaChanged = () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      this.syncRoomMedia(room);
    };

    const onLocalTrackUnpublished = (publication: TrackPublication) => {
      if (gen !== this.sessionGen || this.room !== room) return;
      this.syncRoomMedia(room);
      if (
        !this.userInitiatedDisconnect &&
        publication.source === Track.Source.Microphone &&
        !useCallStore.getState().isMicMuted
      ) {
        this.recoverLocalMicrophone(room, 'local_unpublished').catch(() => {});
      }
    };

    const onConnectionQualityChanged = (quality: ConnectionQuality, participant: Participant) => {
      if (gen !== this.sessionGen || this.room !== room) return;
      if (participant.isLocal) {
        this.lastQuality = quality;
        useCallStore.getState().handleBridgeEvent({
          type: 'LOCAL_CONNECTION_QUALITY',
          quality: mapConnectionQuality(quality),
        });
      }
    };

    const onReconnecting = () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      this.phase = 'reconnecting';
      playReconnectTone();
      useCallStore.getState().handleBridgeEvent({ type: 'RECONNECTING' });
    };

    const onReconnected = () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      this.phase = 'connected';
      stopReconnectTone();
      useCallStore.getState().handleBridgeEvent({ type: 'RECONNECTED' });
      this.subscribeAllRemoteTracks(room);
      this.syncRoomMedia(room);
      this.recoverLocalMicrophone(room, 'room_reconnected').catch(() => {});
      setLiveKitSpeakerphoneOn(useCallStore.getState().isSpeakerOn).catch(() => {});
    };

    room
      .on(RoomEvent.ParticipantConnected, onParticipantConnected)
      .on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected)
      .on(RoomEvent.Disconnected, onDisconnected)
      .on(RoomEvent.TrackSubscribed, onTrackSubscribed)
      .on(RoomEvent.TrackUnsubscribed, onMediaChanged)
      .on(RoomEvent.TrackPublished, onTrackPublished)
      .on(RoomEvent.TrackUnpublished, onMediaChanged)
      .on(RoomEvent.LocalTrackPublished, onMediaChanged)
      .on(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished)
      .on(RoomEvent.TrackMuted, onMediaChanged)
      .on(RoomEvent.TrackUnmuted, onMediaChanged)
      .on(RoomEvent.TrackStreamStateChanged, onMediaChanged)
      .on(RoomEvent.ConnectionQualityChanged, onConnectionQualityChanged)
      .on(RoomEvent.DataReceived, onDataReceived)
      .on(RoomEvent.Reconnecting, onReconnecting)
      .on(RoomEvent.Reconnected, onReconnected);
  }

  private async runConnectPipeline(
    room: Room,
    gen: number,
    rawUrl: string,
    token: string,
    inFlightPreConnect: Promise<Room | null> | null
  ): Promise<void> {
    try {
      const latest = useCallStore.getState();
      const wantInitialCamera = latest.callType === 'video' && !latest.isCameraOff;
      this.cameraBootstrapping = wantInitialCamera;

      // Refresh current network transport in parallel so video profile matches Wi-Fi vs Cellular
      const transportPromise = getNativeNetworkTransport()
        .then((t) => {
          if (gen === this.sessionGen) {
            this.networkTransport = t;
          }
          return t;
        })
        .catch(() => this.networkTransport);

      // 1. Ordered Android 14/15 FGS MICROPHONE + AudioSwitch MODE_IN_COMMUNICATION bring-up.
      // Incoming Accept already promotes FGS natively at t=0ms (resolving in ~1-5ms), and outgoing
      // calls pre-start both FGS & AudioSession in callUser(), so keep cap tight at 220ms.
      const audioSessionReady = Promise.race([
        Promise.all([
          Platform.OS === 'android'
            ? waitForCallForegroundServiceReady(180)
            : Promise.resolve(true),
          startLiveKitCallAudio(
            latest.isSpeakerOn,
            latest.callType === 'voice' && !latest.isSpeakerOn && !latest.isMinimized && !latest.isSystemPip
          ).catch(() => {}),
        ]).then(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 220)),
      ]);

      // 2. Connect LiveKit room (0ms if pre-connected, native/JS cached regional URL fast-path,
      // and rapid cellular TURN/TLS relay fallback on attempt 2/3!)
      const ensureRoomConnected = (async () => {
        const isConnectedNow = () => (room.state as ConnectionState) === ConnectionState.Connected;
        if (isConnectedNow()) return;

        if (inFlightPreConnect) {
          await inFlightPreConnect.catch(() => null);
          if (gen !== this.sessionGen || this.room !== room) return;
          if (isConnectedNow()) return;
        }

        const [cachedEdge, detectedTransport] = await Promise.all([
          this.resolveCachedRegionalUrl(rawUrl),
          transportPromise,
        ]);
        const isCellular = detectedTransport === 'cellular';
        const cleanRawKey = rawUrl.trim().replace(/\/+$/, '');
        const attempts = cachedEdge
          ? [
              { url: cachedEdge, delay: 0, isCached: true, forceRelay: false, fast: true },
              { url: rawUrl, delay: 200, isCached: false, forceRelay: isCellular, fast: true },
              { url: rawUrl, delay: 900, isCached: false, forceRelay: true, fast: false },
            ]
          : [
              { url: rawUrl, delay: 0, isCached: false, forceRelay: false, fast: true },
              { url: rawUrl, delay: 250, isCached: false, forceRelay: isCellular, fast: true },
              { url: rawUrl, delay: 950, isCached: false, forceRelay: true, fast: false },
            ];

        let lastErr: any = null;
        for (let i = 0; i < attempts.length; i++) {
          if (gen !== this.sessionGen || this.room !== room || !useCallStore.getState().callActive) {
            return;
          }
          if (attempts[i].delay > 0) {
            await new Promise((r) => setTimeout(r, attempts[i].delay));
            if (gen !== this.sessionGen || this.room !== room || !useCallStore.getState().callActive) {
              return;
            }
          }
          try {
            await room.connect(
              attempts[i].url,
              token,
              this.buildConnectOptions(true, attempts[i].forceRelay, attempts[i].fast)
            );
            // Warm regional edge cache in background for instant future calls
            this.fetchAndCacheRegionalUrl(rawUrl, token).catch(() => {});
            return;
          } catch (err) {
            lastErr = err;
            if (attempts[i].isCached) {
              this.regionalCache.delete(cleanRawKey);
            }
            console.warn(`[CallEngine] Connect attempt ${i + 1}/${attempts.length} failed:`, err);
          }
        }
        throw lastErr || new Error('Could not connect to call');
      })();

      // 3. Start mic capture AFTER FGS + AudioSwitch settle (parallel with room connect!)
      const micCapturePromise: Promise<LocalAudioTrack | null> = latest.isMicMuted
        ? Promise.resolve(null)
        : audioSessionReady.then(() =>
            gen !== this.sessionGen || this.room !== room
              ? null
              : createLocalTracks({
                  audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 1,
                  },
                  video: false,
                })
                  .then((tracks) => {
                    const audioTrack =
                      (tracks.find((t) => t.kind === Track.Kind.Audio) as LocalAudioTrack | undefined) || null;
                    if (audioTrack) {
                      if (gen !== this.sessionGen || this.room !== room) {
                        audioTrack.stop();
                        return null;
                      }
                      this.pendingTracks.push(audioTrack);
                    }
                    return audioTrack;
                  })
                  .catch(() => null)
          );

      // Reuse already-warmed t=0ms outgoing preview camera track if present (zero double-open!)
      const camCapturePromise: Promise<LocalVideoTrack | null> = wantInitialCamera
        ? (async () => {
            if (this.previewVideoTrack) {
              return this.previewVideoTrack;
            }
            if (this.previewCapturePromise) {
              const warmed = await this.previewCapturePromise.catch(() => null);
              if (warmed && gen === this.sessionGen && this.room === room) {
                return warmed;
              }
            }
            const transport = await transportPromise;
            if (gen !== this.sessionGen || this.room !== room) return null;
            const profile = getVideoProfile(transport);
            try {
              const tracks = await createLocalTracks({
                audio: false,
                video: {
                  facingMode: latest.facingMode,
                  resolution: profile.resolution,
                  frameRate: profile.maxFramerate,
                },
              });
              const videoTrack =
                (tracks.find((t) => t.kind === Track.Kind.Video) as LocalVideoTrack | undefined) || null;
              if (videoTrack) {
                if (gen !== this.sessionGen || this.room !== room) {
                  videoTrack.stop();
                  return null;
                }
                this.pendingTracks.push(videoTrack);
              }
              return videoTrack;
            } catch {
              return null;
            }
          })()
        : Promise.resolve(null);

      await ensureRoomConnected;
      if (gen !== this.sessionGen || this.room !== room) {
        this.cameraBootstrapping = false;
        micCapturePromise.then((t) => t?.stop()).catch(() => {});
        camCapturePromise.then((t) => {
          if (t && t !== this.previewVideoTrack) t.stop();
        }).catch(() => {});
        return;
      }

      this.hasConnectedCurrent = true;
      this.phase = 'connected';
      stopReconnectTone();
      useCallStore.getState().handleBridgeEvent({ type: 'CONNECTED' });

      // Subscribe immediately + post-promotion safety sweeps
      this.subscribeAllRemoteTracks(room);
      this.subSweepTimers.push(
        setTimeout(() => {
          if (gen === this.sessionGen && this.room === room) {
            this.subscribeAllRemoteTracks(room);
            this.syncRoomMedia(room);
            this.checkMediaReady(room, gen);
          }
        }, 400),
        setTimeout(() => {
          if (gen === this.sessionGen && this.room === room) {
            this.subscribeAllRemoteTracks(room);
            this.syncRoomMedia(room);
            this.checkMediaReady(room, gen);
          }
        }, 1400)
      );

      if (room.remoteParticipants.size > 0) {
        this.syncRoomMedia(room);
        this.checkMediaReady(room, gen);
      } else if (!useCallStore.getState().isCaller) {
        this.emptyRoomWatchdog = setTimeout(() => {
          if (gen !== this.sessionGen || this.room !== room) return;
          const live = useCallStore.getState();
          if (
            live.callActive &&
            !live.isCaller &&
            live.callStatus !== 'connected' &&
            room.remoteParticipants.size === 0
          ) {
            useToastStore.getState().showToast('Call ended', 'info');
            live.leaveCall(false);
          }
        }, 20_000);
      }

      // Publish audio FIRST with highest priority
      const micPublishPromise = micCapturePromise.then(async (micTrack) => {
        if (gen !== this.sessionGen || this.room !== room) {
          if (micTrack) micTrack.stop();
          return;
        }
        const postState = useCallStore.getState();
        if (!postState.isMicMuted) {
          if (micTrack) {
            await room.localParticipant.publishTrack(micTrack, {
              source: Track.Source.Microphone,
              dtx: false,
              red: true,
              audioPreset: {
                maxBitrate: 48_000,
                priority: 'high',
              },
            });
            this.pendingTracks = this.pendingTracks.filter((t) => t !== micTrack);
          } else {
            await room.localParticipant.setMicrophoneEnabled(true, {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: 1,
            });
          }
        } else if (micTrack) {
          micTrack.stop();
          this.pendingTracks = this.pendingTracks.filter((t) => t !== micTrack);
        }
        if (gen === this.sessionGen && this.room === room) {
          this.syncRoomMedia(room);
          this.checkMediaReady(room, gen);
          this.startQualityAndRtpLoop(room, gen);
        }
      });

      if (wantInitialCamera) {
        camCapturePromise
          .then(async (camTrack) => {
            if (gen !== this.sessionGen || this.room !== room) {
              if (camTrack) camTrack.stop();
              return;
            }
            const camState = useCallStore.getState();
            const isPrivacyBlocked =
              this.screenOff ||
              AppState.currentState !== 'active' ||
              camState.isSystemPip ||
              camState.localOnHold;
            const profile = getVideoProfile(this.networkTransport);

            if (camState.callType === 'video' && !camState.isCameraOff && !isPrivacyBlocked) {
              if (camTrack) {
                await room.localParticipant.publishTrack(camTrack, {
                  source: Track.Source.Camera,
                  simulcast: false,
                  videoSimulcastLayers: [],
                  videoCodec: 'vp8',
                  backupCodec: false,
                  degradationPreference: 'balanced',
                  videoEncoding: {
                    maxBitrate: profile.maxBitrate,
                    maxFramerate: profile.maxFramerate,
                    priority: 'low',
                  },
                });
                if (this.previewVideoTrack === camTrack) {
                  this.previewVideoTrack = null;
                }
                this.pendingTracks = this.pendingTracks.filter((t) => t !== camTrack);
              } else {
                await room.localParticipant.setCameraEnabled(true, {
                  facingMode: camState.facingMode,
                  resolution: profile.resolution,
                  frameRate: profile.maxFramerate,
                });
              }
            } else {
              if (camState.callType === 'video' && !camState.isCameraOff && isPrivacyBlocked) {
                this.cameraAutoPausedForPrivacy = true;
              }
              if (camTrack) {
                if (this.previewVideoTrack === camTrack) {
                  this.previewVideoTrack = null;
                }
                camTrack.stop();
                this.pendingTracks = this.pendingTracks.filter((t) => t !== camTrack);
              }
            }
          })
          .catch((camErr) => {
            console.warn('[CallEngine] Camera publish failed, continuing with audio:', camErr);
          })
          .finally(() => {
            this.cameraBootstrapping = false;
            if (gen === this.sessionGen && this.room === room) {
              this.syncRoomMedia(room);
              this.emitSnapshot();
            }
          });
      }

      await micPublishPromise;
    } catch (err: any) {
      this.cameraBootstrapping = false;
      if (gen !== this.sessionGen || this.userInitiatedDisconnect) return;
      console.warn('[CallEngine] Failed to connect room after retries:', err);
      useCallStore.getState().handleBridgeEvent({
        type: 'ERROR',
        message: err?.message || 'Could not connect to call',
      });
      if (useCallStore.getState().callActive) {
        useCallStore.getState().leaveCall(true);
      }
    }
  }

  /**
   * 35-second "Zero-Downtime" reconnect loop:
   * Survives Wi-Fi <-> 4G handoffs, tunnels, and brief signal cutouts without ending the call,
   * waking immediately the instant Android ConnectivityManager signals a live network!
   */
  private async attemptZeroDowntimeRejoin(room: Room, gen: number): Promise<void> {
    if (this.isZeroDowntimeRejoining) return;
    const rawUrl = this.activeRoomUrl;
    const token = this.activeRoomToken;
    if (!rawUrl || !token) {
      useCallStore.getState().handleBridgeEvent({ type: 'ROOM_DISCONNECTED' });
      return;
    }

    this.isZeroDowntimeRejoining = true;
    this.phase = 'reconnecting';
    playReconnectTone();
    useCallStore.getState().handleBridgeEvent({ type: 'RECONNECTING' });

    const deadlineMs = Date.now() + ZERO_DOWNTIME_RECONNECT_WINDOW_MS;
    const delays = [500, 1200, 2000, 3000, 4000, 5000];
    let attempt = 0;

    try {
      while (Date.now() < deadlineMs) {
        if (gen !== this.sessionGen || this.userInitiatedDisconnect || this.room !== room) return;
        if (!useCallStore.getState().callActive) return;

        const waitMs = delays[Math.min(attempt, delays.length - 1)];
        attempt += 1;

        // Wait either for backoff OR instant wakeup when ConnectivityManager reports a fresh network!
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            if (this.networkAvailableResolver === done) {
              this.networkAvailableResolver = null;
            }
            resolve();
          }, waitMs);
          const done = () => {
            clearTimeout(t);
            resolve();
          };
          this.networkAvailableResolver = done;
        });

        if (gen !== this.sessionGen || this.userInitiatedDisconnect || this.room !== room) return;
        if (!useCallStore.getState().callActive) return;

        if ((room.state as ConnectionState) === ConnectionState.Connected) {
          this.phase = 'connected';
          stopReconnectTone();
          useCallStore.getState().handleBridgeEvent({ type: 'RECONNECTED' });
          this.subscribeAllRemoteTracks(room);
          this.syncRoomMedia(room);
          return;
        }

        try {
          await room.connect(rawUrl, token, {
            autoSubscribe: true,
            rtcConfig: { iceCandidatePoolSize: 6 },
          });
          if (gen !== this.sessionGen || this.room !== room) return;
          this.phase = 'connected';
          stopReconnectTone();
          useCallStore.getState().handleBridgeEvent({ type: 'RECONNECTED' });
          this.subscribeAllRemoteTracks(room);
          this.syncRoomMedia(room);
          const live = useCallStore.getState();
          await startLiveKitCallAudio(
            live.isSpeakerOn,
            live.callType === 'voice' && !live.isSpeakerOn && !live.isMinimized && !live.isSystemPip,
            true
          ).catch(() => {});
          await this.recoverLocalMicrophone(room, 'zero_downtime_rejoin').catch(() => {});
          return;
        } catch {
          // Keep trying until 35s window expires
        }
      }

      if (gen === this.sessionGen && !this.userInitiatedDisconnect && useCallStore.getState().callActive) {
        stopReconnectTone();
        useCallStore.getState().handleBridgeEvent({ type: 'ROOM_DISCONNECTED' });
      }
    } finally {
      this.isZeroDowntimeRejoining = false;
    }
  }

  /**
   * Continuous 2.5s Audio-First Adaptive Media + Outbound/Inbound RTP Self-Healer.
   */
  private startQualityAndRtpLoop(room: Room, gen: number): void {
    if (this.rtpLoopTimer) {
      clearInterval(this.rtpLoopTimer);
      this.rtpLoopTimer = null;
    }

    let prevInboundLost = -1;
    let prevInboundRecv = -1;

    this.rtpLoopTimer = setInterval(async () => {
      if (gen !== this.sessionGen || this.room !== room) return;
      if (room.state !== ConnectionState.Connected) return;
      const live = useCallStore.getState();
      if (!live.callActive) return;

      useCallStore.getState().syncDurationNow();

      // A. Periodic mic track-ended health check
      if (!live.isMicMuted && !live.localOnHold) {
        this.recoverLocalMicrophone(room, 'periodic_rtp_check').catch(() => {});
      }

      // B. Outbound audio RTP check (self-heals Android 14/15 silenced AudioRecord!)
      if (!live.isMicMuted && !live.localOnHold && this.outboundAudioHealCount < 2) {
        const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
        const micTrack = micPub?.track;
        if (micTrack instanceof LocalAudioTrack) {
          try {
            const statsFn = (micTrack as any).getRTCStatsReport;
            if (typeof statsFn === 'function') {
              const report: any = await statsFn.call(micTrack);
              let found = false;
              let bytesSent = 0;
              if (report && typeof report.forEach === 'function') {
                report.forEach((entry: any) => {
                  if (
                    entry &&
                    entry.type === 'outbound-rtp' &&
                    (entry.kind === 'audio' || entry.mediaType === 'audio')
                  ) {
                    found = true;
                    bytesSent += Number(entry.bytesSent) || 0;
                  }
                });
              }
              if (found) {
                if (bytesSent === 0 || bytesSent === this.lastOutboundAudioBytes) {
                  this.frozenOutboundTicks += 1;
                } else {
                  this.frozenOutboundTicks = 0;
                }
                this.lastOutboundAudioBytes = bytesSent;

                if (
                  (bytesSent === 0 && this.frozenOutboundTicks >= 2) ||
                  this.frozenOutboundTicks >= 3
                ) {
                  this.frozenOutboundTicks = 0;
                  this.outboundAudioHealCount += 1;
                  console.warn('[CallEngine] Outbound audio RTP stalled — self-healing AudioSession + mic');
                  await startLiveKitCallAudio(
                    live.isSpeakerOn,
                    live.callType === 'voice' && !live.isSpeakerOn && !live.isMinimized && !live.isSystemPip,
                    true
                  ).catch(() => {});
                  await micTrack.restartTrack({
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 1,
                  });
                  await setLiveKitSpeakerphoneOn(useCallStore.getState().isSpeakerOn).catch(() => {});
                }
              }
            }
          } catch {
            // ignore unsupported stats
          }
        }
      }

      // C. Inbound audio RTP check + packet loss measurement for Audio-First Video Scaling
      let audioLossRatio = 0;
      const firstRemote = Array.from(room.remoteParticipants.values())[0];
      if (firstRemote) {
        const remoteAudioPub = firstRemote.getTrackPublication(Track.Source.Microphone) as
          | RemoteTrackPublication
          | undefined;
        const remoteAudioTrack = remoteAudioPub?.track;
        if (remoteAudioTrack instanceof RemoteAudioTrack) {
          try {
            const statsFn = (remoteAudioTrack as any).getRTCStatsReport;
            if (typeof statsFn === 'function') {
              const report: any = await statsFn.call(remoteAudioTrack);
              let found = false;
              let packetsRecv = 0;
              let packetsLost = 0;
              if (report && typeof report.forEach === 'function') {
                report.forEach((entry: any) => {
                  if (
                    entry &&
                    entry.type === 'inbound-rtp' &&
                    (entry.kind === 'audio' || entry.mediaType === 'audio')
                  ) {
                    found = true;
                    packetsRecv += Number(entry.packetsReceived) || 0;
                    packetsLost += Number(entry.packetsLost) || 0;
                  }
                });
              }
              if (found) {
                if (prevInboundRecv >= 0) {
                  const dRecv = Math.max(0, packetsRecv - prevInboundRecv);
                  const dLost = Math.max(0, packetsLost - prevInboundLost);
                  if (dRecv + dLost > 0) {
                    audioLossRatio = dLost / (dRecv + dLost);
                  }
                }
                prevInboundRecv = packetsRecv;
                prevInboundLost = packetsLost;

                if (!live.remoteAudioMuted && !live.remoteOnHold && !live.localOnHold) {
                  if (packetsRecv === this.lastInboundAudioPackets) {
                    this.frozenInboundTicks += 1;
                  } else {
                    this.frozenInboundTicks = 0;
                  }
                  this.lastInboundAudioPackets = packetsRecv;

                  // Require 4 consecutive stalled ticks (10s) before kicking ICE so remote silence/DTX
                  // on older clients never triggers false ICE restarts mid-conversation.
                  if (
                    this.frozenInboundTicks >= 4 &&
                    (packetsRecv === 0 || this.lastQuality === ConnectionQuality.Lost || this.lastQuality === ConnectionQuality.Poor) &&
                    this.inboundAudioHealCount < 2
                  ) {
                    this.frozenInboundTicks = 0;
                    this.inboundAudioHealCount += 1;
                    console.warn('[CallEngine] Inbound audio RTP frozen — resubscribing & kicking ICE');
                    this.subscribeAllRemoteTracks(room);
                    try {
                      const engine: any = (room as any).engine;
                      if (typeof engine?.restartConnection === 'function') {
                        engine.restartConnection();
                      }
                    } catch {
                      // ignore
                    }
                  }
                } else {
                  this.frozenInboundTicks = 0;
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }

      // D. Audio-First Video Degradation Ladder (protects voice clarity on weak/congested 4G!)
      if (live.callType === 'video' && !live.isCameraOff && !live.localOnHold && !this.cameraAutoPausedForPrivacy) {
        const isSevere = this.lastQuality === ConnectionQuality.Lost || audioLossRatio > 0.14;
        const isPoor = this.lastQuality === ConnectionQuality.Poor || audioLossRatio > 0.05;
        const isHealthy =
          (this.lastQuality === ConnectionQuality.Excellent ||
            this.lastQuality === ConnectionQuality.Good ||
            this.lastQuality === ConnectionQuality.Unknown) &&
          audioLossRatio < 0.03;

        if (isSevere) {
          this.badNetworkTicks += 1;
          this.goodNetworkTicks = 0;
          if (this.badNetworkTicks >= 2 && this.currentVideoTier < 2) {
            await this.applyAdaptiveVideoTier(2);
          } else if (this.currentVideoTier < 1) {
            await this.applyAdaptiveVideoTier(1);
          }
        } else if (isPoor) {
          this.badNetworkTicks = 0;
          this.goodNetworkTicks = 0;
          if (this.currentVideoTier === 0) {
            await this.applyAdaptiveVideoTier(1);
          }
        } else if (isHealthy) {
          this.badNetworkTicks = 0;
          this.goodNetworkTicks += 1;
          if (this.goodNetworkTicks >= 2 && this.currentVideoTier > 0) {
            this.goodNetworkTicks = 0;
            await this.applyAdaptiveVideoTier(this.currentVideoTier === 2 ? 1 : 0);
          }
        }
      }
    }, 2500);
  }

  private async applyAdaptiveVideoTier(tier: 0 | 1 | 2): Promise<void> {
    const room = this.room;
    if (!room || room.state !== ConnectionState.Connected) return;
    const live = useCallStore.getState();

    this.currentVideoTier = tier;
    this.networkDegraded = tier > 0;

    if (tier === 2) {
      // Severe congestion -> pause outgoing video so voice stays clear!
      if (!this.videoAutoPausedForNetwork && !live.isCameraOff) {
        this.videoAutoPausedForNetwork = true;
        await room.localParticipant.setCameraEnabled(false).catch(() => {});
        this.syncRoomMedia(room);
      }
      this.emitSnapshot();
      return;
    }

    // Recovering from Tier 2 -> re-enable camera if user didn't manually turn it off & not privacy-blocked
    if (this.videoAutoPausedForNetwork) {
      this.videoAutoPausedForNetwork = false;
      if (
        !live.isCameraOff &&
        !live.localOnHold &&
        !this.cameraAutoPausedForPrivacy &&
        !this.screenOff &&
        AppState.currentState === 'active' &&
        !live.isSystemPip
      ) {
        const profile = getVideoProfile(this.networkTransport);
        await room.localParticipant
          .setCameraEnabled(true, {
            facingMode: live.facingMode,
            resolution: profile.resolution,
            frameRate: profile.maxFramerate,
          })
          .catch(() => {});
        this.syncRoomMedia(room);
      }
    }

    // Apply RTCRtpSender encoding constraints for Tier 0 (full) vs Tier 1 (constrained 160kbps/15fps/half-res)
    try {
      const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
      const sender: any = (camPub?.track as any)?.sender;
      if (sender && typeof sender.getParameters === 'function' && typeof sender.setParameters === 'function') {
        const params = sender.getParameters();
        if (Array.isArray(params?.encodings) && params.encodings.length > 0) {
          const baseProfile = getVideoProfile(this.networkTransport);
          const isSimulcast = params.encodings.length > 1;
          for (const enc of params.encodings) {
            const isLowerLayer = isSimulcast && (Number(enc.scaleResolutionDownBy) || 1) > 1;
            if (tier === 1) {
              enc.maxBitrate = 160_000;
              enc.maxFramerate = 15;
              if (!isSimulcast) {
                enc.scaleResolutionDownBy = 2;
              }
            } else if (!isLowerLayer) {
              enc.maxBitrate = baseProfile.maxBitrate;
              enc.maxFramerate = baseProfile.maxFramerate;
              if (!isSimulcast) {
                enc.scaleResolutionDownBy = 1;
              }
            }
          }
          await sender.setParameters(params);
        }
      }
    } catch {
      // Safe no-op on WebRTC builds that disallow dynamic setParameters
    }

    this.emitSnapshot();
  }

  private subscribeAllRemoteTracks(room: Room): void {
    if (!useCallStore.getState().callActive) return;
    for (const remote of room.remoteParticipants.values()) {
      for (const pub of remote.trackPublications.values()) {
        const remotePub = pub as RemoteTrackPublication;
        if (!remotePub.isSubscribed && typeof remotePub.setSubscribed === 'function') {
          try {
            remotePub.setSubscribed(true);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private notifyConnectedOnce(room: Room, gen: number, identity: string, name?: string): void {
    if (this.connectedNotified || gen !== this.sessionGen || this.room !== room) return;
    const live = useCallStore.getState();
    if (live.isCaller && !live.callAccepted) return;

    if (this.emptyRoomWatchdog) {
      clearTimeout(this.emptyRoomWatchdog);
      this.emptyRoomWatchdog = null;
    }
    if (this.mediaReadyFallbackTimer) {
      clearTimeout(this.mediaReadyFallbackTimer);
      this.mediaReadyFallbackTimer = null;
    }
    if (live.callStatus === 'connected') {
      this.connectedNotified = true;
      return;
    }
    this.connectedNotified = true;
    live.handleBridgeEvent({
      type: 'PARTICIPANT_CONNECTED',
      identity,
      name,
    });
  }

  private checkMediaReady(room: Room, gen: number): void {
    if (this.connectedNotified || gen !== this.sessionGen || this.room !== room) return;
    const live = useCallStore.getState();
    if (live.isCaller && !live.callAccepted) return;
    const firstRemote = Array.from(room.remoteParticipants.values())[0];
    if (!firstRemote) return;

    const remoteAudioPub = firstRemote.getTrackPublication(Track.Source.Microphone) as
      | RemoteTrackPublication
      | undefined;
    if (remoteAudioPub?.isSubscribed && remoteAudioPub?.track) {
      this.notifyConnectedOnce(room, gen, firstRemote.identity, firstRemote.name);
      return;
    }

    this.subscribeAllRemoteTracks(room);
    if (!this.mediaReadyFallbackTimer) {
      this.mediaReadyFallbackTimer = setTimeout(() => {
        this.mediaReadyFallbackTimer = null;
        if (this.connectedNotified || gen !== this.sessionGen || this.room !== room) return;
        const cur = useCallStore.getState();
        if (cur.isCaller && !cur.callAccepted) return;
        const peer = Array.from(room.remoteParticipants.values())[0];
        if (peer) {
          this.notifyConnectedOnce(room, gen, peer.identity, peer.name);
        }
      }, 850);
    }
  }

  private async recoverLocalMicrophone(room: Room, reason: string): Promise<void> {
    if (this.micRecovering) return;
    const store = useCallStore.getState();
    if (!store.callActive || store.isMicMuted || store.localOnHold) return;
    if (room.state !== ConnectionState.Connected) return;

    const now = Date.now();
    if (now - this.lastMicRecoveryAt < 3000) return;

    const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const mediaTrack = micPub?.track?.mediaStreamTrack;
    const trackEnded = mediaTrack?.readyState === 'ended';
    const needsRecovery = !micPub || !micPub.track || micPub.isMuted || trackEnded;
    if (!needsRecovery) return;

    this.micRecovering = true;
    this.lastMicRecoveryAt = now;
    console.log(`[CallEngine] Recovering local mic (${reason})`);

    try {
      if (micPub?.track instanceof LocalAudioTrack && !trackEnded) {
        await micPub.track.restartTrack({
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        });
      } else {
        await room.localParticipant.setMicrophoneEnabled(false).catch(() => {});
        await room.localParticipant.setMicrophoneEnabled(true, {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        });
      }
      await setLiveKitSpeakerphoneOn(useCallStore.getState().isSpeakerOn);
    } catch (err) {
      console.warn('[CallEngine] Mic recovery failed:', err);
    } finally {
      this.micRecovering = false;
    }
  }

  private syncRoomMedia(room: Room): void {
    if (this.room !== room) return;

    const localCamPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    const localCamActive = Boolean(localCamPub?.track && !localCamPub.isMuted);
    this.localVideoRef =
      localCamActive && localCamPub
        ? {
            participant: room.localParticipant,
            publication: localCamPub,
            source: Track.Source.Camera,
          }
        : null;

    const localMicPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
    const localMicActive = Boolean(localMicPub?.track && !localMicPub.isMuted);

    this.detachMicWatcher();
    const localMicTrack = localMicPub?.track;
    if (localMicTrack instanceof LocalAudioTrack) {
      const onEnded = () => {
        this.recoverLocalMicrophone(room, 'track_ended').catch(() => {});
      };
      localMicTrack.on(TrackEvent.Ended, onEnded);
      this.localMicEndedUnsub = () => {
        localMicTrack.off(TrackEvent.Ended, onEnded);
      };
    }

    const liveStore = useCallStore.getState();
    liveStore.handleBridgeEvent({
      type: 'LOCAL_MEDIA_STATE',
      cameraOff:
        this.cameraBootstrapping || this.cameraAutoPausedForPrivacy || this.videoAutoPausedForNetwork
          ? liveStore.isCameraOff
          : !localCamActive,
      micMuted: liveStore.isMicMuted,
      hasAudio: localMicActive,
    });

    let firstRemote: RemoteParticipant | null = null;
    for (const participant of room.remoteParticipants.values()) {
      firstRemote = participant;
      break;
    }

    if (!firstRemote) {
      this.remoteVideoRef = null;
      this.emitSnapshot();
      liveStore.handleBridgeEvent({ type: 'REMOTE_VIDEO_STATE', hasVideo: false, muted: true });
      liveStore.handleBridgeEvent({ type: 'REMOTE_AUDIO_STATE', muted: false });
      return;
    }

    const remoteCamPub = firstRemote.getTrackPublication(Track.Source.Camera);
    const hasRemoteCam = Boolean(remoteCamPub?.track);
    const remoteCamMuted = !hasRemoteCam || Boolean(remoteCamPub?.isMuted);

    this.remoteVideoRef =
      hasRemoteCam && !remoteCamMuted && remoteCamPub
        ? {
            participant: firstRemote,
            publication: remoteCamPub,
            source: Track.Source.Camera,
          }
        : null;

    this.emitSnapshot();

    liveStore.handleBridgeEvent({
      type: 'REMOTE_VIDEO_STATE',
      hasVideo: hasRemoteCam,
      muted: remoteCamMuted,
    });

    const remoteMicPub = firstRemote.getTrackPublication(Track.Source.Microphone);
    const remoteMicMuted = Boolean(remoteMicPub ? remoteMicPub.isMuted : false);
    liveStore.handleBridgeEvent({
      type: 'REMOTE_AUDIO_STATE',
      muted: remoteMicMuted,
    });
  }
}

export const callEngine = new CallEngine();
