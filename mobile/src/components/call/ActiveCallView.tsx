import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  Platform,
  PanResponder,
  Animated,
  Dimensions,
  BackHandler,
  AppState,
  type ScaledSize,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import {
  AudioPresets,
  ConnectionQuality,
  ConnectionState,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  VideoPresets,
  createLocalTracks,
  type LocalTrack,
  type Participant,
  type RemoteParticipant,
  type TrackPublication,
} from 'livekit-client';
import { VideoTrack } from '@livekit/react-native';
import {
  ChevronDown,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  PhoneOff,
  SwitchCamera,
  Video,
  VideoOff,
  Volume1,
  Volume2,
} from 'lucide-react-native';
import { useCallStore, type BridgeCommand } from '../../store/useCallStore';
import { useToastStore } from '../../store/useToastStore';
import { isInSystemPictureInPicture } from '../../lib/callAudio';
import {
  ensureLiveKitGlobals,
  isNativeLiveKitAvailable,
  setLiveKitSpeakerphoneOn,
  startLiveKitCallAudio,
} from '../../lib/livekitAudio';
import {
  startNativeCallForegroundService,
  stopNativeCallForegroundService,
  subscribeNativePipChanged,
  updateNativeCallPipState,
} from '../../lib/callPush';
import Avatar from '../ui/Avatar';
import { CallFullScreenBackdrop } from './CallFullScreenBackdrop';

interface LiveTrackRef {
  participant: Participant;
  publication: TrackPublication;
  source: Track.Source;
}

function formatDuration(seconds: number) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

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

function createCallRoom(): Room {
  return new Room({
    adaptiveStream: { pixelDensity: 'screen' },
    dynacast: true,
    stopLocalTrackOnUnpublish: true,
    audioCaptureDefaults: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    videoCaptureDefaults: {
      facingMode: 'user',
      resolution: VideoPresets.h540.resolution,
      frameRate: 24,
    },
    publishDefaults: {
      dtx: true,
      red: true,
      audioPreset: {
        maxBitrate: AudioPresets.speech.maxBitrate,
        priority: 'high',
      },
      simulcast: true,
      videoCodec: 'h264',
      backupCodec: true,
      degradationPreference: 'maintain-framerate',
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
      videoEncoding: {
        maxBitrate: 900_000,
        maxFramerate: 24,
        priority: 'low',
      },
    },
  });
}

const VIDEO_PIP_W = 122;
const VIDEO_PIP_H = 178;
const VOICE_PIP_W = 176;
const VOICE_PIP_H = 68;
const PIP_EDGE = 14;

export const ActiveCallView = () => {
  const {
    callActive,
    receivingCall,
    callType,
    callStatus,
    callDuration,
    callConnectedAtMs,
    roomName,
    preparedToken,
    preparedUrl,
    facingMode,
    targetUser,
    callerName,
    callerAvatar,
    remoteHasVideo,
    remoteVideoMuted,
    remoteAudioMuted,
    isReconnecting,
    localConnectionQuality,
    isMicMuted,
    isCameraOff,
    isSpeakerOn,
    isMinimized,
    isSystemPip,
    isSwapped,
    controlsVisible,
    toggleMic,
    toggleCamera,
    toggleSpeaker,
    toggleSwap,
    setMinimized,
    setSystemPip,
    setControlsVisible,
    switchCamera,
    leaveCall,
    syncDurationNow,
    registerBridgeCommandHandler,
    handleBridgeEvent,
  } = useCallStore();

  const roomRef = useRef<Room | null>(null);
  const pendingTracksRef = useRef<LocalTrack[]>([]);
  const prewarmedKeyRef = useRef<string | null>(null);
  const connectedSessionRef = useRef<string | null>(null);
  const userInitiatedDisconnectRef = useRef(false);
  const micRecoveringRef = useRef(false);
  const lastMicRecoveryAtRef = useRef(0);
  const localMicEndedUnsubRef = useRef<(() => void) | null>(null);
  const cameraBootstrappingRef = useRef(false);

  const [remoteVideoRef, setRemoteVideoRef] = useState<LiveTrackRef | null>(null);
  const [localVideoRef, setLocalVideoRef] = useState<LiveTrackRef | null>(null);
  const [windowSize, setWindowSize] = useState(() => Dimensions.get('window'));
  const controlsOpacity = useRef(new Animated.Value(1)).current;

  const isVoice = callType === 'voice';
  const pipWidth = isVoice ? VOICE_PIP_W : VIDEO_PIP_W;
  const pipHeight = isVoice ? VOICE_PIP_H : VIDEO_PIP_H;

  // Draggable in-app floating PiP position
  const initialX = Math.max(PIP_EDGE, windowSize.width - pipWidth - PIP_EDGE);
  const initialY = 86;
  const pan = useRef(new Animated.ValueXY({ x: initialX, y: initialY })).current;
  const currentPosRef = useRef({ x: initialX, y: initialY });

  const detachMicWatcher = useCallback(() => {
    try {
      localMicEndedUnsubRef.current?.();
    } catch {
      // ignore
    }
    localMicEndedUnsubRef.current = null;
  }, []);

  const teardownRoom = useCallback(() => {
    detachMicWatcher();
    cameraBootstrappingRef.current = false;
    if (pendingTracksRef.current.length > 0) {
      for (const track of pendingTracksRef.current) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      pendingTracksRef.current = [];
    }
    const room = roomRef.current;
    roomRef.current = null;
    prewarmedKeyRef.current = null;
    connectedSessionRef.current = null;
    setRemoteVideoRef(null);
    setLocalVideoRef(null);

    if (room) {
      userInitiatedDisconnectRef.current = true;
      try {
        room.removeAllListeners();
        room.disconnect(true).catch(() => {});
      } catch {
        // ignore teardown errors
      }
    }
  }, [detachMicWatcher]);

  const recoverLocalMicrophone = useCallback(
    async (room: Room, reason: string) => {
      if (micRecoveringRef.current) return;
      const store = useCallStore.getState();
      if (!store.callActive || store.isMicMuted) return;
      if (room.state !== ConnectionState.Connected) return;

      const now = Date.now();
      if (now - lastMicRecoveryAtRef.current < 3000) return;

      const micPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      const mediaTrack = micPub?.track?.mediaStreamTrack;
      const trackEnded = mediaTrack?.readyState === 'ended';
      const needsRecovery = !micPub || !micPub.track || micPub.isMuted || trackEnded;
      if (!needsRecovery) return;

      micRecoveringRef.current = true;
      lastMicRecoveryAtRef.current = now;
      console.log(`[LiveKit] Recovering local mic (${reason})`);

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
        console.warn('[LiveKit] Mic recovery attempt failed:', err);
      } finally {
        micRecoveringRef.current = false;
      }
    },
    []
  );

  const syncRoomMedia = useCallback(
    (room: Room) => {
      if (roomRef.current !== room) return;

      // 1. Local camera + mic state
      const localCamPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
      const localCamActive = Boolean(localCamPub?.track && !localCamPub.isMuted);
      if (localCamActive && localCamPub) {
        setLocalVideoRef({
          participant: room.localParticipant,
          publication: localCamPub,
          source: Track.Source.Camera,
        });
      } else {
        setLocalVideoRef(null);
      }

      const localMicPub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
      const localMicActive = Boolean(localMicPub?.track && !localMicPub.isMuted);

      // Attach ended listener on active local microphone track so OS interruptions self-heal immediately
      detachMicWatcher();
      const localMicTrack = localMicPub?.track;
      if (localMicTrack instanceof LocalAudioTrack) {
        const onEnded = () => {
          recoverLocalMicrophone(room, 'track_ended').catch(() => {});
        };
        localMicTrack.on(TrackEvent.Ended, onEnded);
        localMicEndedUnsubRef.current = () => {
          localMicTrack.off(TrackEvent.Ended, onEnded);
        };
      }

      // Never overwrite user's desired isMicMuted state from transient track states,
      // and never overwrite isCameraOff while initial video-call camera capture/publish is bootstrapping!
      const liveStore = useCallStore.getState();
      handleBridgeEvent({
        type: 'LOCAL_MEDIA_STATE',
        cameraOff: cameraBootstrappingRef.current ? liveStore.isCameraOff : !localCamActive,
        micMuted: liveStore.isMicMuted,
        hasAudio: localMicActive,
      });

      // 2. Remote participant video + audio state (1:1 call)
      let firstRemote: RemoteParticipant | null = null;
      for (const participant of room.remoteParticipants.values()) {
        firstRemote = participant;
        break;
      }

      if (!firstRemote) {
        setRemoteVideoRef(null);
        handleBridgeEvent({ type: 'REMOTE_VIDEO_STATE', hasVideo: false, muted: true });
        handleBridgeEvent({ type: 'REMOTE_AUDIO_STATE', muted: false });
        return;
      }

      const remoteCamPub = firstRemote.getTrackPublication(Track.Source.Camera);
      const hasRemoteCam = Boolean(remoteCamPub?.track);
      const remoteCamMuted = !hasRemoteCam || Boolean(remoteCamPub?.isMuted);

      if (hasRemoteCam && !remoteCamMuted && remoteCamPub) {
        setRemoteVideoRef({
          participant: firstRemote,
          publication: remoteCamPub,
          source: Track.Source.Camera,
        });
      } else {
        setRemoteVideoRef(null);
      }

      handleBridgeEvent({
        type: 'REMOTE_VIDEO_STATE',
        hasVideo: hasRemoteCam,
        muted: remoteCamMuted,
      });

      const remoteMicPub = firstRemote.getTrackPublication(Track.Source.Microphone);
      const remoteMicMuted = Boolean(remoteMicPub ? remoteMicPub.isMuted : false);
      handleBridgeEvent({
        type: 'REMOTE_AUDIO_STATE',
        muted: remoteMicMuted,
      });
    },
    [detachMicWatcher, handleBridgeEvent, recoverLocalMicrophone]
  );

  useEffect(() => {
    const sub = Dimensions.addEventListener('change', ({ window }: { window: ScaledSize }) => {
      setWindowSize(window);
      setSystemPip(isInSystemPictureInPicture());
    });
    return () => sub.remove();
  }, [setSystemPip]);

  useEffect(() => {
    const maxX = Math.max(PIP_EDGE, windowSize.width - pipWidth - PIP_EDGE);
    const maxY = Math.max(54, windowSize.height - pipHeight - 96);
    const clampedX = currentPosRef.current.x < windowSize.width / 2 ? PIP_EDGE : maxX;
    const clampedY = Math.max(54, Math.min(maxY, currentPosRef.current.y));
    currentPosRef.current = { x: clampedX, y: clampedY };
    pan.setValue({ x: clampedX, y: clampedY });
  }, [pipWidth, pipHeight, windowSize.width, windowSize.height, isMinimized, pan]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          pan.setOffset({
            x: currentPosRef.current.x,
            y: currentPosRef.current.y,
          });
          pan.setValue({ x: 0, y: 0 });
        },
        onPanResponderMove: Animated.event([null, { dx: pan.x, dy: pan.y }], {
          useNativeDriver: false,
        }),
        onPanResponderRelease: (_, gesture) => {
          pan.flattenOffset();

          const moved = Math.abs(gesture.dx) > 6 || Math.abs(gesture.dy) > 6;
          if (!moved) {
            setMinimized(false);
            return;
          }

          const win = Dimensions.get('window');
          const latestCallType = useCallStore.getState().callType;
          const w = latestCallType === 'voice' ? VOICE_PIP_W : VIDEO_PIP_W;
          const h = latestCallType === 'voice' ? VOICE_PIP_H : VIDEO_PIP_H;

          const rawX = currentPosRef.current.x + gesture.dx;
          const rawY = currentPosRef.current.y + gesture.dy;

          const snapLeft = rawX + w / 2 < win.width / 2;
          const targetX = snapLeft ? PIP_EDGE : Math.max(PIP_EDGE, win.width - w - PIP_EDGE);
          const minY = 52;
          const maxY = Math.max(minY, win.height - h - 96);
          const targetY = Math.max(minY, Math.min(maxY, rawY));

          currentPosRef.current = { x: targetX, y: targetY };
          Animated.spring(pan, {
            toValue: { x: targetX, y: targetY },
            useNativeDriver: false,
            friction: 7,
            tension: 70,
          }).start();
        },
      }),
    [pan, setMinimized]
  );

  const shouldKeepEngineAlive = Platform.OS !== 'web' && (callActive || receivingCall);

  // Register imperative native LiveKit command handler for mute, camera, flip & disconnect
  useEffect(() => {
    if (!shouldKeepEngineAlive) {
      teardownRoom();
      registerBridgeCommandHandler(null);
      return;
    }

    const dispatch = (cmd: BridgeCommand) => {
      const room = roomRef.current;

      switch (cmd.type) {
        case 'SET_MIC': {
          if (!room || room.state !== ConnectionState.Connected) return;
          room.localParticipant
            .setMicrophoneEnabled(!cmd.muted, {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            })
            .then(() => {
              syncRoomMedia(room);
            })
            .catch((err) => {
              console.warn('[LiveKit] Failed to toggle mic:', err);
            });
          break;
        }
        case 'SET_CAMERA': {
          if (!room || room.state !== ConnectionState.Connected) return;
          const currentFacing = useCallStore.getState().facingMode;
          room.localParticipant
            .setCameraEnabled(
              cmd.enabled,
              cmd.enabled
                ? {
                    facingMode: currentFacing,
                    resolution: VideoPresets.h540.resolution,
                    frameRate: 24,
                  }
                : undefined
            )
            .then(() => {
              syncRoomMedia(room);
            })
            .catch((err) => {
              console.warn('[LiveKit] Failed to toggle camera:', err);
            });
          break;
        }
        case 'SWITCH_CAMERA': {
          if (!room || room.state !== ConnectionState.Connected) return;
          const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
          const camTrack = camPub?.track;
          const switchPromise =
            camTrack instanceof LocalVideoTrack
              ? camTrack.restartTrack({
                  facingMode: cmd.facingMode,
                  resolution: VideoPresets.h540.resolution,
                  frameRate: 24,
                })
              : room.localParticipant.setCameraEnabled(true, {
                  facingMode: cmd.facingMode,
                  resolution: VideoPresets.h540.resolution,
                  frameRate: 24,
                });

          switchPromise
            .then(() => {
              syncRoomMedia(room);
            })
            .catch((err) => {
              console.warn('[LiveKit] Failed to switch camera:', err);
            });
          break;
        }
        case 'DISCONNECT': {
          teardownRoom();
          break;
        }
        case 'SET_SWAPPED':
        case 'SET_MINIMIZED':
        case 'SET_CONTROLS_VISIBLE':
          // Handled directly by React Native state in native LiveKit mode
          break;
      }
    };

    registerBridgeCommandHandler(dispatch);

    return () => {
      registerBridgeCommandHandler(null);
      teardownRoom();
    };
  }, [shouldKeepEngineAlive, registerBridgeCommandHandler, syncRoomMedia, teardownRoom]);

  // Pre-warm LiveKit DNS, TLS & signaling socket while phone rings so Accept connects instantly
  useEffect(() => {
    if (
      Platform.OS === 'web' ||
      callActive ||
      !receivingCall ||
      !preparedUrl ||
      !preparedToken ||
      !isNativeLiveKitAvailable()
    ) {
      return;
    }

    ensureLiveKitGlobals();
    const key = `${preparedUrl}:${preparedToken}`;
    if (prewarmedKeyRef.current === key && roomRef.current) {
      return;
    }

    if (!roomRef.current) {
      roomRef.current = createCallRoom();
    }
    prewarmedKeyRef.current = key;
    roomRef.current.prepareConnection(preparedUrl, preparedToken).catch(() => {});
  }, [callActive, receivingCall, preparedUrl, preparedToken]);

  // Connect native LiveKit room & publish local tracks once callActive + credentials are ready
  useEffect(() => {
    if (
      Platform.OS === 'web' ||
      !callActive ||
      !roomName ||
      !preparedToken ||
      !preparedUrl
    ) {
      return;
    }

    if (!isNativeLiveKitAvailable()) {
      useToastStore.getState().showToast('Native call module unavailable in this build', 'error');
      return;
    }

    const sessionKey = `${roomName}:${preparedToken}`;
    if (connectedSessionRef.current === sessionKey && roomRef.current) {
      return;
    }

    ensureLiveKitGlobals();
    connectedSessionRef.current = sessionKey;
    userInitiatedDisconnectRef.current = false;

    const canReusePrewarmed =
      roomRef.current &&
      prewarmedKeyRef.current === `${preparedUrl}:${preparedToken}` &&
      roomRef.current.state === ConnectionState.Disconnected;

    let room: Room;
    if (canReusePrewarmed && roomRef.current) {
      room = roomRef.current;
      room.removeAllListeners();
    } else {
      teardownRoom();
      connectedSessionRef.current = sessionKey;
      userInitiatedDisconnectRef.current = false;
      room = createCallRoom();
      roomRef.current = room;
    }

    let cancelled = false;
    let localAudioSettled = useCallStore.getState().isMicMuted;
    let remoteMediaReady = false;
    let connectedNotified = false;
    let mutedFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const notifyConnectedOnce = (identity: string, name?: string) => {
      if (connectedNotified || cancelled || roomRef.current !== room) return;
      connectedNotified = true;
      if (mutedFallbackTimer) {
        clearTimeout(mutedFallbackTimer);
        mutedFallbackTimer = null;
      }
      handleBridgeEvent({
        type: 'PARTICIPANT_CONNECTED',
        identity,
        name,
      });
    };

    const checkMediaReady = () => {
      if (connectedNotified || cancelled || roomRef.current !== room) return;
      const firstRemote = Array.from(room.remoteParticipants.values())[0];
      if (!firstRemote) return;

      if (remoteMediaReady || localAudioSettled) {
        notifyConnectedOnce(firstRemote.identity, firstRemote.name);
        return;
      }
      if (!mutedFallbackTimer) {
        mutedFallbackTimer = setTimeout(() => {
          const remoteNow = Array.from(room.remoteParticipants.values())[0];
          if (remoteNow && !connectedNotified && !cancelled && roomRef.current === room) {
            notifyConnectedOnce(remoteNow.identity, remoteNow.name);
          }
        }, 180);
      }
    };

    const onParticipantConnected = () => {
      syncRoomMedia(room);
      checkMediaReady();
    };

    const onParticipantDisconnected = (participant: RemoteParticipant) => {
      syncRoomMedia(room);
      if (room.remoteParticipants.size === 0) {
        handleBridgeEvent({
          type: 'PARTICIPANT_DISCONNECTED',
          identity: participant.identity,
        });
      }
    };

    const onDisconnected = () => {
      if (mutedFallbackTimer) {
        clearTimeout(mutedFallbackTimer);
        mutedFallbackTimer = null;
      }
      if (userInitiatedDisconnectRef.current) return;
      handleBridgeEvent({ type: 'ROOM_DISCONNECTED' });
    };

    const onTrackSubscribed = () => {
      remoteMediaReady = true;
      syncRoomMedia(room);
      checkMediaReady();
    };

    const onMediaChanged = () => {
      syncRoomMedia(room);
    };

    const onLocalTrackUnpublished = (publication: TrackPublication) => {
      syncRoomMedia(room);
      if (
        !userInitiatedDisconnectRef.current &&
        publication.source === Track.Source.Microphone &&
        !useCallStore.getState().isMicMuted
      ) {
        recoverLocalMicrophone(room, 'local_unpublished').catch(() => {});
      }
    };

    const onConnectionQualityChanged = (quality: ConnectionQuality, participant: Participant) => {
      if (participant.isLocal) {
        handleBridgeEvent({
          type: 'LOCAL_CONNECTION_QUALITY',
          quality: mapConnectionQuality(quality),
        });
      }
    };

    const onReconnecting = () => {
      handleBridgeEvent({ type: 'RECONNECTING' });
    };

    const onReconnected = () => {
      handleBridgeEvent({ type: 'RECONNECTED' });
      syncRoomMedia(room);
      recoverLocalMicrophone(room, 'room_reconnected').catch(() => {});
      setLiveKitSpeakerphoneOn(useCallStore.getState().isSpeakerOn).catch(() => {});
    };

    room
      .on(RoomEvent.ParticipantConnected, onParticipantConnected)
      .on(RoomEvent.ParticipantDisconnected, onParticipantDisconnected)
      .on(RoomEvent.Disconnected, onDisconnected)
      .on(RoomEvent.TrackSubscribed, onTrackSubscribed)
      .on(RoomEvent.TrackUnsubscribed, onMediaChanged)
      .on(RoomEvent.TrackPublished, onMediaChanged)
      .on(RoomEvent.TrackUnpublished, onMediaChanged)
      .on(RoomEvent.LocalTrackPublished, onMediaChanged)
      .on(RoomEvent.LocalTrackUnpublished, onLocalTrackUnpublished)
      .on(RoomEvent.TrackMuted, onMediaChanged)
      .on(RoomEvent.TrackUnmuted, onMediaChanged)
      .on(RoomEvent.TrackStreamStateChanged, onMediaChanged)
      .on(RoomEvent.ConnectionQualityChanged, onConnectionQualityChanged)
      .on(RoomEvent.Reconnecting, onReconnecting)
      .on(RoomEvent.Reconnected, onReconnected);

    const startSession = async () => {
      try {
        const latest = useCallStore.getState();
        const wantInitialCamera = latest.callType === 'video' && !latest.isCameraOff;
        cameraBootstrappingRef.current = wantInitialCamera;

        // Ensure communication AudioSession is warming in parallel WITHOUT blocking room.connect/publishTrack
        startLiveKitCallAudio(
          latest.isSpeakerOn,
          latest.callType === 'voice' && !latest.isSpeakerOn && !latest.isMinimized && !latest.isSystemPip
        ).catch(() => {});

        // Capture mic & camera CONCURRENTLY with LiveKit WARP ICE/DTLS connect
        // so tracks publish at 0ms the instant room.connect() finishes (zero serial hardware stall!).
        const micCapturePromise: Promise<LocalAudioTrack | null> = latest.isMicMuted
          ? Promise.resolve(null)
          : createLocalTracks({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
              video: false,
            })
              .then((tracks) => {
                const audioTrack =
                  (tracks.find((t) => t.kind === Track.Kind.Audio) as LocalAudioTrack | undefined) || null;
                if (audioTrack) {
                  if (cancelled || roomRef.current !== room) {
                    audioTrack.stop();
                    return null;
                  }
                  pendingTracksRef.current.push(audioTrack);
                }
                return audioTrack;
              })
              .catch(() => null);

        const camCapturePromise: Promise<LocalVideoTrack | null> = wantInitialCamera
          ? createLocalTracks({
              audio: false,
              video: {
                facingMode: latest.facingMode,
                resolution: VideoPresets.h540.resolution,
                frameRate: 24,
              },
            })
              .then((tracks) => {
                const videoTrack =
                  (tracks.find((t) => t.kind === Track.Kind.Video) as LocalVideoTrack | undefined) || null;
                if (videoTrack) {
                  if (cancelled || roomRef.current !== room) {
                    videoTrack.stop();
                    return null;
                  }
                  pendingTracksRef.current.push(videoTrack);
                }
                return videoTrack;
              })
              .catch(() => null)
          : Promise.resolve(null);

        const [, micTrack] = await Promise.all([
          room.connect(preparedUrl, preparedToken, {
            autoSubscribe: true,
            rtcConfig: {
              iceCandidatePoolSize: 6,
            },
          }),
          micCapturePromise,
        ]);

        if (cancelled || roomRef.current !== room) {
          cameraBootstrappingRef.current = false;
          if (micTrack) micTrack.stop();
          return;
        }

        handleBridgeEvent({ type: 'CONNECTED' });

        // Check immediately if caller is already in the room with live tracks so timer starts at 0ms
        for (const remote of room.remoteParticipants.values()) {
          for (const pub of remote.trackPublications.values()) {
            if (pub.isSubscribed && pub.track) {
              remoteMediaReady = true;
              break;
            }
          }
          if (remoteMediaReady) break;
        }
        if (room.remoteParticipants.size > 0) {
          syncRoomMedia(room);
          checkMediaReady();
        }

        // Publish pre-captured microphone track AND camera track IN PARALLEL (eliminates serial 2nd SDP RTT!)
        const micPublishPromise = (async () => {
          const postConnectState = useCallStore.getState();
          if (!postConnectState.isMicMuted) {
            if (micTrack) {
              await room.localParticipant.publishTrack(micTrack, {
                source: Track.Source.Microphone,
                dtx: true,
                red: true,
                audioPreset: {
                  maxBitrate: AudioPresets.speech.maxBitrate,
                  priority: 'high',
                },
              });
              pendingTracksRef.current = pendingTracksRef.current.filter((t) => t !== micTrack);
            } else {
              await room.localParticipant.setMicrophoneEnabled(true, {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              });
            }
          } else if (micTrack) {
            micTrack.stop();
            pendingTracksRef.current = pendingTracksRef.current.filter((t) => t !== micTrack);
          }
          localAudioSettled = true;
          if (!cancelled && roomRef.current === room) {
            syncRoomMedia(room);
            checkMediaReady();
          }
        })();

        if (wantInitialCamera) {
          camCapturePromise
            .then(async (camTrack) => {
              if (cancelled || roomRef.current !== room) {
                if (camTrack) camTrack.stop();
                return;
              }
              const camState = useCallStore.getState();
              if (camState.callType === 'video' && !camState.isCameraOff) {
                if (camTrack) {
                  await room.localParticipant.publishTrack(camTrack, {
                    source: Track.Source.Camera,
                    simulcast: true,
                    videoCodec: 'h264',
                    backupCodec: true,
                    degradationPreference: 'maintain-framerate',
                    videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
                    videoEncoding: {
                      maxBitrate: 900_000,
                      maxFramerate: 24,
                      priority: 'low',
                    },
                  });
                  pendingTracksRef.current = pendingTracksRef.current.filter((t) => t !== camTrack);
                } else {
                  await room.localParticipant.setCameraEnabled(true, {
                    facingMode: camState.facingMode,
                    resolution: VideoPresets.h540.resolution,
                    frameRate: 24,
                  });
                }
              } else if (camTrack) {
                camTrack.stop();
                pendingTracksRef.current = pendingTracksRef.current.filter((t) => t !== camTrack);
              }
            })
            .catch((camErr) => {
              console.warn('[LiveKit] Camera publish failed, continuing with audio:', camErr);
            })
            .finally(() => {
              cameraBootstrappingRef.current = false;
              if (!cancelled && roomRef.current === room) {
                syncRoomMedia(room);
              }
            });
        }

        await micPublishPromise;
      } catch (err: any) {
        cameraBootstrappingRef.current = false;
        if (cancelled || userInitiatedDisconnectRef.current) return;
        console.warn('[LiveKit] Failed to connect native room:', err);
        handleBridgeEvent({
          type: 'ERROR',
          message: err?.message || 'Could not connect to call',
        });
      }
    };

    startSession();

    return () => {
      cancelled = true;
      if (mutedFallbackTimer) {
        clearTimeout(mutedFallbackTimer);
        mutedFallbackTimer = null;
      }
    };
  }, [
    callActive,
    roomName,
    preparedToken,
    preparedUrl,
    handleBridgeEvent,
    recoverLocalMicrophone,
    syncRoomMedia,
    teardownRoom,
  ]);

  // Periodic lightweight mic health check + AppState resume drift-free timer & mic verification
  useEffect(() => {
    if (!callActive || Platform.OS === 'web') return;

    const healthTimer = setInterval(() => {
      const room = roomRef.current;
      if (room && room.state === ConnectionState.Connected) {
        recoverLocalMicrophone(room, 'periodic_check').catch(() => {});
      }
      syncDurationNow();
    }, 10_000);

    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        syncDurationNow();
        const room = roomRef.current;
        if (room && room.state === ConnectionState.Connected) {
          recoverLocalMicrophone(room, 'app_resume').catch(() => {});
        }
      }
    });

    return () => {
      clearInterval(healthTimer);
      appSub.remove();
    };
  }, [callActive, recoverLocalMicrophone, syncDurationNow]);

  // Keep Android CallForegroundService (CallStyle notification + WakeLock + WifiLock) synced
  useEffect(() => {
    if (Platform.OS !== 'android') return;

    if (!callActive) {
      stopNativeCallForegroundService();
      return;
    }

    const displayName = targetUser?.fullName || callerName || 'Chatter Call';
    startNativeCallForegroundService({
      callerName: displayName,
      callType,
      callStatus,
      isMicMuted,
      hasCamera: !isCameraOff,
      connectedAtMs: callConnectedAtMs || 0,
    });
  }, [callActive, targetUser?.fullName, callerName, callType, callStatus, isMicMuted, isCameraOff, callConnectedAtMs]);

  // Android Hardware Back minimizes fullscreen call into floating In-App PiP
  useEffect(() => {
    if (!callActive || isMinimized || Platform.OS !== 'android') return;

    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setMinimized(true);
      return true;
    });

    return () => sub.remove();
  }, [callActive, isMinimized, setMinimized]);

  // Keep native Android Picture-in-Picture auto-enter, aspect ratio, & RemoteActions synced
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    updateNativeCallPipState({
      active: callActive,
      callType,
      isMicMuted,
      isCameraOff,
    });
    return () => {
      if (!useCallStore.getState().callActive) {
        updateNativeCallPipState({
          active: false,
          callType: 'video',
          isMicMuted: false,
          isCameraOff: false,
        });
      }
    };
  }, [callActive, callType, isMicMuted, isCameraOff]);

  // Listen directly to Android MainActivity onPictureInPictureModeChanged + AppState fallback
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    setSystemPip(isInSystemPictureInPicture());
    const unsubPip = subscribeNativePipChanged((inPip) => {
      setSystemPip(inPip);
    });
    const appSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        setSystemPip(isInSystemPictureInPicture());
      }
    });
    return () => {
      unsubPip();
      appSub.remove();
      setSystemPip(false);
    };
  }, [setSystemPip]);

  // Auto-hide controls after 4.5s ONLY when live remote video is visible
  useEffect(() => {
    Animated.timing(controlsOpacity, {
      toValue: controlsVisible ? 1 : 0,
      duration: 200,
      useNativeDriver: true,
    }).start();

    if (!callActive || isVoice || callStatus !== 'connected' || isMinimized || isSystemPip || !controlsVisible) {
      return;
    }

    const timer = setTimeout(() => {
      setControlsVisible(false);
    }, 4500);

    return () => clearTimeout(timer);
  }, [controlsVisible, callActive, isVoice, callStatus, isMinimized, isSystemPip, controlsOpacity, setControlsVisible]);

  // Only render visible UI when callActive is true (pre-warming happens headlessly in Room ref!)
  if (!callActive) return null;

  const isInAppMinimized = isMinimized && !isSystemPip;
  const participantName = targetUser?.fullName || callerName || 'User';
  const participantAvatar = targetUser?.profilePic || callerAvatar || '';
  const isConnected = callStatus === 'connected';

  const hasLiveRemoteVideo = Boolean(!isVoice && remoteHasVideo && !remoteVideoMuted && remoteVideoRef);
  const hasLiveLocalVideo = Boolean(!isCameraOff && localVideoRef);

  const mainTrackRef = isSwapped
    ? hasLiveLocalVideo
      ? localVideoRef
      : remoteVideoRef
    : hasLiveRemoteVideo
    ? remoteVideoRef
    : null;
  const mainIsLocal = Boolean(mainTrackRef && mainTrackRef === localVideoRef);

  const cornerTrackRef =
    !isInAppMinimized && !isSystemPip
      ? isSwapped
        ? hasLiveRemoteVideo
          ? remoteVideoRef
          : null
        : hasLiveLocalVideo
        ? localVideoRef
        : null
      : null;
  const cornerIsLocal = Boolean(cornerTrackRef && cornerTrackRef === localVideoRef);

  const showMainVideo = Boolean(mainTrackRef);
  const showFullScreenPhoto = !showMainVideo;
  const showControls = (isVoice || !hasLiveRemoteVideo || controlsVisible) && !isInAppMinimized && !isSystemPip;

  const topSubtitle = isReconnecting
    ? 'Reconnecting...'
    : isConnected
    ? formatDuration(callDuration)
    : callStatus === 'ringing'
    ? 'Ringing...'
    : callStatus === 'calling'
    ? 'Calling...'
    : 'Connecting...';

  const containerStyle = isInAppMinimized
    ? [
        styles.minimizedContainer,
        {
          width: pipWidth,
          height: pipHeight,
          borderRadius: isVoice ? 34 : 18,
          transform: pan.getTranslateTransform(),
        },
      ]
    : [
        styles.fullscreenContainer,
        isSystemPip && isVoice && styles.systemVoiceFullscreenBg,
      ];

  return (
    <Animated.View style={containerStyle} pointerEvents="box-none">
      {!isInAppMinimized && !isSystemPip && <StatusBar style="light" />}

      {/* Layer 0: Full-Screen Profile Image Backdrop (shown on audio calls & before video starts) */}
      {!isInAppMinimized && !isSystemPip && (
        <CallFullScreenBackdrop
          avatarUri={participantAvatar}
          name={participantName}
          subtitle={topSubtitle}
          showPhoto={showFullScreenPhoto}
          mutedBadge={isConnected && remoteAudioMuted}
          connectionQuality={localConnectionQuality}
          headerOpacity={controlsOpacity}
        />
      )}

      {/* Layer 1: Native Hardware-Accelerated LiveKit Main Video Surface */}
      {showMainVideo && mainTrackRef && !(isSystemPip && isVoice) && (
        <Pressable
          style={[
            styles.mainVideoContainer,
            isInAppMinimized && {
              borderRadius: isVoice ? 34 : 18,
              overflow: 'hidden',
            },
          ]}
          disabled={isInAppMinimized || isSystemPip}
          onPress={() => {
            if (!isVoice && hasLiveRemoteVideo) {
              setControlsVisible(!controlsVisible);
            }
          }}
        >
          <VideoTrack
            trackRef={mainTrackRef}
            style={styles.videoFill}
            objectFit="cover"
            zOrder={isInAppMinimized ? 1 : 0}
            mirror={mainIsLocal && facingMode === 'user'}
          />
        </Pressable>
      )}

      {/* Layer 2: Tappable Self/Remote Corner Preview Card (fullscreen video calls only) */}
      {cornerTrackRef && (
        <TouchableOpacity
          activeOpacity={0.9}
          onPress={toggleSwap}
          style={[
            styles.cornerPreviewCard,
            { bottom: showControls ? 132 : 34 },
          ]}
        >
          <VideoTrack
            trackRef={cornerTrackRef}
            style={styles.videoFill}
            objectFit="cover"
            zOrder={1}
            mirror={cornerIsLocal && facingMode === 'user'}
          />
        </TouchableOpacity>
      )}

      {/* SYSTEM-WIDE ANDROID PIP OR IN-APP FLOATING PIP OVERLAY */}
      {isSystemPip ? (
        isVoice ? (
          <View style={styles.systemVoicePipCard}>
            <Avatar uri={participantAvatar} size={42} />
            <View style={styles.systemVoicePipInfo}>
              <Text style={styles.systemVoicePipName} numberOfLines={1}>
                {participantName}
              </Text>
              <View style={styles.voicePipTimerRow}>
                <View style={styles.liveGreenDot} />
                <Text style={styles.systemVoicePipTimer} numberOfLines={1}>
                  {isConnected
                    ? formatDuration(callDuration)
                    : callStatus === 'ringing'
                    ? 'Ringing'
                    : 'Calling'}
                </Text>
              </View>
            </View>
          </View>
        ) : !showMainVideo ? (
          <View style={styles.videoPipAvatarBg} pointerEvents="none">
            <Avatar uri={participantAvatar} size={56} />
          </View>
        ) : null
      ) : isInAppMinimized ? (
        <View style={styles.pipTouchLayer} {...panResponder.panHandlers}>
          {isVoice ? (
            <View style={styles.voicePipCard}>
              <Avatar uri={participantAvatar} size={42} />
              <View style={styles.voicePipInfo}>
                <Text style={styles.voicePipName} numberOfLines={1}>
                  {participantName}
                </Text>
                <View style={styles.voicePipTimerRow}>
                  <View style={styles.liveGreenDot} />
                  <Text style={styles.voicePipTimer}>
                    {isConnected
                      ? formatDuration(callDuration)
                      : callStatus === 'ringing'
                      ? 'Ringing...'
                      : callStatus === 'calling'
                      ? 'Calling...'
                      : 'Connecting...'}
                  </Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={() => leaveCall(true)}
                style={styles.miniEndBtn}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <PhoneOff size={15} color="#ffffff" />
              </TouchableOpacity>
            </View>
          ) : (
            <View style={styles.videoPipOverlay}>
              {!showMainVideo && (
                <View style={styles.videoPipAvatarBg}>
                  <Avatar uri={participantAvatar} size={52} />
                </View>
              )}
              <View style={styles.videoPipTopRow}>
                <View style={styles.miniExpandPill}>
                  <Maximize2 size={12} color="#ffffff" />
                </View>
              </View>
              <View style={styles.videoPipBottomBar}>
                <Text style={styles.videoPipTimer} numberOfLines={1}>
                  {isConnected
                    ? formatDuration(callDuration)
                    : callStatus === 'ringing'
                    ? 'Ringing...'
                    : callStatus === 'calling'
                    ? 'Calling...'
                    : 'Connecting...'}
                </Text>
              </View>
            </View>
          )}
        </View>
      ) : (
        /* FULLSCREEN CALL OVERLAY */
        <>
          {/* Minimal Top Corner Utilities */}
          <Animated.View
            style={[styles.topCornerRow, { opacity: controlsOpacity }]}
            pointerEvents={showControls ? 'box-none' : 'none'}
          >
            <TouchableOpacity
              onPress={() => setMinimized(true)}
              style={styles.cornerCircleBtn}
              activeOpacity={0.8}
            >
              <ChevronDown size={20} color="#ffffff" />
            </TouchableOpacity>

            {!isVoice && !isCameraOff ? (
              <TouchableOpacity
                onPress={switchCamera}
                style={styles.cornerCircleBtn}
                activeOpacity={0.8}
              >
                <SwitchCamera size={19} color="#ffffff" />
              </TouchableOpacity>
            ) : (
              <View style={styles.cornerSpacer} />
            )}
          </Animated.View>

          {/* Bottom Controls: 4-Button Pill for Video Calls, 3x2 Dark Box for Voice Calls */}
          <Animated.View
            style={[styles.bottomGridWrapper, { opacity: controlsOpacity }]}
            pointerEvents={showControls ? 'box-none' : 'none'}
          >
            {isVoice ? (
              <View style={styles.controlsBox}>
                <View style={styles.gridRow}>
                  {/* 1. Speaker */}
                  <View style={styles.gridItem}>
                    <TouchableOpacity
                      onPress={toggleSpeaker}
                      style={[styles.gridCircleBtn, isSpeakerOn && styles.gridCircleActive]}
                      activeOpacity={0.8}
                    >
                      {isSpeakerOn ? (
                        <Volume2 size={26} color="#111827" />
                      ) : (
                        <Volume1 size={26} color="#ffffff" />
                      )}
                    </TouchableOpacity>
                    <Text style={styles.gridLabel}>Speaker</Text>
                  </View>

                  {/* 2. Video Toggle / Upgrade */}
                  <View style={styles.gridItem}>
                    <TouchableOpacity
                      onPress={toggleCamera}
                      style={[styles.gridCircleBtn, !isCameraOff && styles.gridCircleActive]}
                      activeOpacity={0.8}
                    >
                      {isCameraOff ? (
                        <VideoOff size={25} color="#ffffff" />
                      ) : (
                        <Video size={25} color="#111827" />
                      )}
                    </TouchableOpacity>
                    <Text style={styles.gridLabel}>Video</Text>
                  </View>

                  {/* 3. Mute */}
                  <View style={styles.gridItem}>
                    <TouchableOpacity
                      onPress={toggleMic}
                      style={[styles.gridCircleBtn, isMicMuted && styles.gridCircleActive]}
                      activeOpacity={0.8}
                    >
                      {isMicMuted ? (
                        <MicOff size={25} color="#111827" />
                      ) : (
                        <Mic size={25} color="#ffffff" />
                      )}
                    </TouchableOpacity>
                    <Text style={styles.gridLabel}>Mute</Text>
                  </View>
                </View>

                <View style={styles.gridRow}>
                  {/* 4. Minimize to Chat (In-App Floating PiP) */}
                  <View style={styles.gridItem}>
                    <TouchableOpacity
                      onPress={() => setMinimized(true)}
                      style={styles.gridCircleBtn}
                      activeOpacity={0.8}
                    >
                      <MessageSquare size={24} color="#ffffff" />
                    </TouchableOpacity>
                    <Text style={styles.gridLabel}>Chat</Text>
                  </View>

                  {/* 5. Center Red End Call */}
                  <View style={styles.gridItem}>
                    <TouchableOpacity
                      onPress={() => leaveCall(true)}
                      style={[styles.gridCircleBtn, styles.endCircleBtn]}
                      activeOpacity={0.85}
                    >
                      <PhoneOff size={26} color="#ffffff" />
                    </TouchableOpacity>
                    <Text style={styles.gridLabel}>End</Text>
                  </View>

                  {/* 6. Flip Camera (enabled when camera active) */}
                  <View style={styles.gridItem}>
                    <TouchableOpacity
                      onPress={switchCamera}
                      disabled={isCameraOff}
                      style={[styles.gridCircleBtn, isCameraOff && styles.gridCircleDisabled]}
                      activeOpacity={0.8}
                    >
                      <SwitchCamera
                        size={24}
                        color={isCameraOff ? 'rgba(255,255,255,0.4)' : '#ffffff'}
                      />
                    </TouchableOpacity>
                    <Text style={[styles.gridLabel, isCameraOff && styles.gridLabelDisabled]}>
                      Flip
                    </Text>
                  </View>
                </View>
              </View>
            ) : (
              /* Clean 4-Button Video Call Pill */
              <View style={styles.videoPillDock}>
                <TouchableOpacity
                  onPress={toggleCamera}
                  style={[styles.pillCircleBtn, isCameraOff && styles.pillCircleActive]}
                  activeOpacity={0.8}
                >
                  {isCameraOff ? (
                    <VideoOff size={25} color="#111827" />
                  ) : (
                    <Video size={25} color="#ffffff" />
                  )}
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={toggleSpeaker}
                  style={[styles.pillCircleBtn, isSpeakerOn && styles.pillCircleActive]}
                  activeOpacity={0.8}
                >
                  {isSpeakerOn ? (
                    <Volume2 size={25} color="#111827" />
                  ) : (
                    <Volume1 size={25} color="#ffffff" />
                  )}
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={toggleMic}
                  style={[styles.pillCircleBtn, isMicMuted && styles.pillCircleActive]}
                  activeOpacity={0.8}
                >
                  {isMicMuted ? (
                    <MicOff size={25} color="#111827" />
                  ) : (
                    <Mic size={25} color="#ffffff" />
                  )}
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => leaveCall(true)}
                  style={[styles.pillCircleBtn, styles.pillEndBtn]}
                  activeOpacity={0.85}
                >
                  <PhoneOff size={25} color="#ffffff" />
                </TouchableOpacity>
              </View>
            )}
          </Animated.View>
        </>
      )}
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  fullscreenContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 999,
    backgroundColor: '#111827',
  },
  systemVoiceFullscreenBg: {
    backgroundColor: '#1f2c34',
  },
  minimizedContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 999,
    backgroundColor: '#182229',
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.22)',
    elevation: 24,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.45,
    shadowRadius: 16,
    overflow: 'hidden',
  },
  mainVideoContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#0b141a',
    zIndex: 4,
  },
  videoFill: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  cornerPreviewCard: {
    position: 'absolute',
    right: 16,
    width: 108,
    height: 156,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#182229',
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.28)',
    zIndex: 20,
    elevation: 14,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.4,
    shadowRadius: 12,
  },
  pipTouchLayer: {
    flex: 1,
    width: '100%',
    height: '100%',
    zIndex: 10,
    elevation: 10,
  },
  voicePipCard: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    gap: 8,
    backgroundColor: '#1f2c34',
  },
  voicePipInfo: {
    flex: 1,
    minWidth: 0,
  },
  voicePipName: {
    color: '#e9edef',
    fontSize: 12,
    fontWeight: '700',
  },
  voicePipTimerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 2,
  },
  liveGreenDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: '#00a884',
  },
  voicePipTimer: {
    color: '#00a884',
    fontSize: 11,
    fontWeight: '600',
  },
  systemVoicePipCard: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    gap: 9,
    backgroundColor: '#1f2c34',
    zIndex: 12,
  },
  systemVoicePipInfo: {
    flex: 1,
    minWidth: 0,
  },
  systemVoicePipName: {
    color: '#e9edef',
    fontSize: 13,
    fontWeight: '700',
  },
  systemVoicePipTimer: {
    color: '#00a884',
    fontSize: 11.5,
    fontWeight: '600',
  },
  miniEndBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#ef4444',
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoPipOverlay: {
    flex: 1,
    justifyContent: 'space-between',
    padding: 8,
  },
  videoPipAvatarBg: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#182229',
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoPipTopRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  miniExpandPill: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoPipBottomBar: {
    alignSelf: 'flex-start',
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 8,
    backgroundColor: 'rgba(0,0,0,0.6)',
  },
  videoPipTimer: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '600',
  },
  topCornerRow: {
    position: 'absolute',
    top: 48,
    left: 18,
    right: 18,
    zIndex: 25,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cornerCircleBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  cornerSpacer: {
    width: 38,
    height: 38,
  },
  bottomGridWrapper: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 25,
    paddingBottom: 32,
    paddingHorizontal: 10,
    alignItems: 'center',
  },
  controlsBox: {
    width: '100%',
    maxWidth: 348,
    borderRadius: 32,
    backgroundColor: 'rgba(10, 14, 20, 0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    paddingHorizontal: 14,
    paddingVertical: 20,
    gap: 18,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
    elevation: 16,
  },
  gridRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    width: '100%',
  },
  gridItem: {
    alignItems: 'center',
    width: 82,
    gap: 7,
  },
  gridCircleBtn: {
    width: 66,
    height: 66,
    borderRadius: 33,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  gridCircleActive: {
    backgroundColor: '#ffffff',
  },
  gridCircleDisabled: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
  },
  endCircleBtn: {
    backgroundColor: '#ff3b30',
  },
  gridLabel: {
    color: '#ffffff',
    fontSize: 12.5,
    fontWeight: '500',
    textAlign: 'center',
    textShadowColor: 'rgba(0, 0, 0, 0.45)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },
  gridLabelDisabled: {
    color: 'rgba(255, 255, 255, 0.45)',
  },
  videoPillDock: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#161618',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 18,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.45,
    shadowRadius: 18,
    elevation: 18,
  },
  pillCircleBtn: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: '#3f3f46',
    justifyContent: 'center',
    alignItems: 'center',
  },
  pillCircleActive: {
    backgroundColor: '#ffffff',
  },
  pillEndBtn: {
    backgroundColor: '#ef1c43',
  },
});
