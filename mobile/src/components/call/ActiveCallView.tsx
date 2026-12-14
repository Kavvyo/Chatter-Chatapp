import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  Keyboard,
  type ScaledSize,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LocalVideoTrack, Track, TrackEvent } from 'livekit-client';
import { isNativeLiveKitAvailable } from '../../lib/livekitAudio';

const NativeVideoTrack: React.ComponentType<any> | null = isNativeLiveKitAvailable()
  ? (() => {
      try {
        return require('@livekit/react-native').VideoTrack || null;
      } catch {
        return null;
      }
    })()
  : null;

const NativeRTCView: React.ComponentType<any> | null = isNativeLiveKitAvailable()
  ? (() => {
      try {
        return require('@livekit/react-native-webrtc').RTCView || null;
      } catch {
        return null;
      }
    })()
  : null;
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
import { useCallStore } from '../../store/useCallStore';
import { isInSystemPictureInPicture, RoundedVideoClipContainer } from '../../lib/callAudio';
import {
  callEngine,
  type CallEngineMediaSnapshot,
  type LiveTrackRef,
} from '../../lib/callEngine';
import {
  NativeTextureVideoView,
  startNativeCallForegroundService,
  stopNativeCallForegroundService,
  subscribeNativePipChanged,
  subscribeNativeScreenState,
  updateNativeCallPipState,
} from '../../lib/callPush';
import Avatar from '../ui/Avatar';
import { SpringPressable } from '../ui/LiquidPrimitives';
import { CallFullScreenBackdrop } from './CallFullScreenBackdrop';

function formatDuration(seconds: number) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

const VIDEO_PIP_W = 122;
const VIDEO_PIP_H = 178;
const VIDEO_PIP_LARGE_W = 184;
const VIDEO_PIP_LARGE_H = 262;
const VOICE_PIP_W = 176;
const VOICE_PIP_H = 68;
const PIP_EDGE = 14;

const CORNER_PIP_W = 88;
const CORNER_PIP_H = 124;
const CORNER_PIP_LARGE_W = 136;
const CORNER_PIP_LARGE_H = 192;
const CORNER_EDGE = 14;
const CORNER_TOP_Y = 44;

type CornerAnchor = 'tl' | 'tr' | 'bl' | 'br';

function getCornerCoords(
  anchor: CornerAnchor,
  controlsShown: boolean,
  win: ScaledSize,
  enlarged = false
) {
  const w = enlarged ? CORNER_PIP_LARGE_W : CORNER_PIP_W;
  const h = enlarged ? CORNER_PIP_LARGE_H : CORNER_PIP_H;
  const leftX = CORNER_EDGE;
  const rightX = Math.max(CORNER_EDGE, win.width - w - CORNER_EDGE);
  const topY = CORNER_TOP_Y;
  const bottomMargin = controlsShown ? 104 : 18;
  const bottomY = Math.max(topY, win.height - h - bottomMargin);

  switch (anchor) {
    case 'tl':
      return { x: leftX, y: topY };
    case 'tr':
      return { x: rightX, y: topY };
    case 'bl':
      return { x: leftX, y: bottomY };
    case 'br':
    default:
      return { x: rightX, y: bottomY };
  }
}

const RoundedPipVideoView: React.FC<{
  trackRef: LiveTrackRef;
  cornerRadius: number;
  mirror: boolean;
  style?: any;
}> = React.memo(({ trackRef, cornerRadius, mirror, style }) => {
  const videoTrack = trackRef.publication.track;

  const [streamUrl, setStreamUrl] = useState<string>(() => {
    const ms = (videoTrack as any)?.mediaStream;
    return typeof ms?.toURL === 'function' ? ms.toURL() || '' : '';
  });

  useEffect(() => {
    const readUrl = (track: Track | null | undefined) => {
      const ms = (track as any)?.mediaStream;
      return typeof ms?.toURL === 'function' ? ms.toURL() || '' : '';
    };
    setStreamUrl(readUrl(videoTrack));
    if (videoTrack instanceof LocalVideoTrack) {
      const onRestarted = (restartedTrack: Track | null) => {
        setStreamUrl(readUrl(restartedTrack));
      };
      videoTrack.on(TrackEvent.Restarted, onRestarted);
      return () => {
        videoTrack.off(TrackEvent.Restarted, onRestarted);
      };
    }
  }, [videoTrack]);

  if (NativeTextureVideoView && streamUrl) {
    return (
      <NativeTextureVideoView
        streamURL={streamUrl}
        mirror={mirror}
        cornerRadius={cornerRadius}
        style={style}
      />
    );
  }

  if (!NativeVideoTrack) return null;

  return (
    <RoundedVideoClipContainer cornerRadius={cornerRadius} style={style}>
      <NativeVideoTrack
        trackRef={trackRef}
        style={styles.videoFill}
        objectFit="cover"
        zOrder={1}
        mirror={mirror}
      />
    </RoundedVideoClipContainer>
  );
});

export const ActiveCallView = () => {
  const insets = useSafeAreaInsets();
  const {
    callActive,
    callType,
    callStatus,
    callDuration,
    callConnectedAtMs,
    facingMode,
    targetUser,
    caller,
    callerName,
    callerAvatar,
    remoteHasVideo,
    remoteVideoMuted,
    remoteAudioMuted,
    isReconnecting,
    localOnHold,
    remoteOnHold,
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
  } = useCallStore();

  const showControlsRef = useRef(true);
  const [media, setMedia] = useState<CallEngineMediaSnapshot>(() => callEngine.getSnapshot());
  const remoteVideoRef = media.remoteVideoRef;
  const localVideoRef = media.localVideoRef;
  const [windowSize, setWindowSize] = useState(() => Dimensions.get('window'));
  const controlsOpacity = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (callActive && !isMinimized) {
      Keyboard.dismiss();
    }
  }, [callActive, isMinimized]);

  const isVoice = callType === 'voice';
  const [isPipEnlarged, setIsPipEnlarged] = useState(false);
  const isPipEnlargedRef = useRef(false);
  const pipShrinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isCornerEnlarged, setIsCornerEnlarged] = useState(false);
  const isCornerEnlargedRef = useRef(false);
  const cornerShrinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const setPipEnlargedState = React.useCallback((enlarged: boolean) => {
    if (pipShrinkTimerRef.current) {
      clearTimeout(pipShrinkTimerRef.current);
      pipShrinkTimerRef.current = null;
    }
    isPipEnlargedRef.current = enlarged;
    setIsPipEnlarged(enlarged);
    if (enlarged) {
      pipShrinkTimerRef.current = setTimeout(() => {
        isPipEnlargedRef.current = false;
        setIsPipEnlarged(false);
        pipShrinkTimerRef.current = null;
      }, 5000);
    }
  }, []);

  const setCornerEnlargedState = React.useCallback((enlarged: boolean) => {
    if (cornerShrinkTimerRef.current) {
      clearTimeout(cornerShrinkTimerRef.current);
      cornerShrinkTimerRef.current = null;
    }
    isCornerEnlargedRef.current = enlarged;
    setIsCornerEnlarged(enlarged);
    if (enlarged) {
      cornerShrinkTimerRef.current = setTimeout(() => {
        isCornerEnlargedRef.current = false;
        setIsCornerEnlarged(false);
        cornerShrinkTimerRef.current = null;
      }, 5000);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (pipShrinkTimerRef.current) clearTimeout(pipShrinkTimerRef.current);
      if (cornerShrinkTimerRef.current) clearTimeout(cornerShrinkTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!isMinimized) {
      setPipEnlargedState(false);
    } else {
      setCornerEnlargedState(false);
    }
  }, [isMinimized, setPipEnlargedState, setCornerEnlargedState]);

  const pipWidth = isVoice ? VOICE_PIP_W : isPipEnlarged ? VIDEO_PIP_LARGE_W : VIDEO_PIP_W;
  const pipHeight = isVoice ? VOICE_PIP_H : isPipEnlarged ? VIDEO_PIP_LARGE_H : VIDEO_PIP_H;
  const pipAnimW = useRef(new Animated.Value(pipWidth)).current;
  const pipAnimH = useRef(new Animated.Value(pipHeight)).current;
  const cornerAnimW = useRef(new Animated.Value(CORNER_PIP_W)).current;
  const cornerAnimH = useRef(new Animated.Value(CORNER_PIP_H)).current;

  // Draggable in-app floating PiP position (remember exact side & Y the user moved it to!)
  const initialX = Math.max(PIP_EDGE, windowSize.width - pipWidth - PIP_EDGE);
  const initialY = 86;
  const pan = useRef(new Animated.ValueXY({ x: initialX, y: initialY })).current;
  const currentPosRef = useRef({ x: initialX, y: initialY });
  const pipSnapLeftRef = useRef(false);
  const pipSavedYRef = useRef(initialY);

  // Draggable 4-corner self/remote preview card inside fullscreen video calls
  const cornerAnchorRef = useRef<CornerAnchor>('br');
  const initialCornerPos = getCornerCoords('br', true, windowSize);
  const cornerPan = useRef(new Animated.ValueXY(initialCornerPos)).current;
  const cornerPosRef = useRef(initialCornerPos);
  const cornerDraggingRef = useRef(false);

  // Observe singleton CallEngine media tracks & adaptive network state (UI never owns Room!)
  useEffect(() => {
    return callEngine.subscribeMedia(setMedia);
  }, []);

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
    const targetX = pipSnapLeftRef.current ? PIP_EDGE : maxX;
    const targetY = Math.max(54, Math.min(maxY, pipSavedYRef.current));
    currentPosRef.current = { x: targetX, y: targetY };
    Animated.parallel([
      Animated.spring(pipAnimW, {
        toValue: pipWidth,
        useNativeDriver: false,
        friction: 8,
        tension: 80,
      }),
      Animated.spring(pipAnimH, {
        toValue: pipHeight,
        useNativeDriver: false,
        friction: 8,
        tension: 80,
      }),
      Animated.spring(pan, {
        toValue: { x: targetX, y: targetY },
        useNativeDriver: false,
        friction: 8,
        tension: 80,
      }),
    ]).start();
  }, [pipWidth, pipHeight, windowSize.width, windowSize.height, isMinimized, pan, pipAnimW, pipAnimH]);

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
            if (!isPipEnlargedRef.current) {
              setPipEnlargedState(true);
            } else {
              setPipEnlargedState(false);
              setMinimized(false);
            }
            return;
          }

          const win = Dimensions.get('window');
          const latestCallType = useCallStore.getState().callType;
          const w =
            latestCallType === 'voice'
              ? VOICE_PIP_W
              : isPipEnlargedRef.current
              ? VIDEO_PIP_LARGE_W
              : VIDEO_PIP_W;
          const h =
            latestCallType === 'voice'
              ? VOICE_PIP_H
              : isPipEnlargedRef.current
              ? VIDEO_PIP_LARGE_H
              : VIDEO_PIP_H;

          const rawX = currentPosRef.current.x + gesture.dx;
          const rawY = currentPosRef.current.y + gesture.dy;

          const snapLeft = rawX + w / 2 < win.width / 2;
          pipSnapLeftRef.current = snapLeft;
          const targetX = snapLeft ? PIP_EDGE : Math.max(PIP_EDGE, win.width - w - PIP_EDGE);
          const minY = 52;
          const maxY = Math.max(minY, win.height - h - 96);
          const targetY = Math.max(minY, Math.min(maxY, rawY));
          pipSavedYRef.current = targetY;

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

  const cornerPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          cornerDraggingRef.current = true;
          cornerPan.setOffset({
            x: cornerPosRef.current.x,
            y: cornerPosRef.current.y,
          });
          cornerPan.setValue({ x: 0, y: 0 });
        },
        onPanResponderMove: Animated.event([null, { dx: cornerPan.x, dy: cornerPan.y }], {
          useNativeDriver: false,
        }),
        onPanResponderRelease: (_, gesture) => {
          cornerDraggingRef.current = false;
          cornerPan.flattenOffset();

          const moved = Math.abs(gesture.dx) > 6 || Math.abs(gesture.dy) > 6;
          if (!moved) {
            if (!isCornerEnlargedRef.current) {
              setCornerEnlargedState(true);
            } else {
              toggleSwap();
              setCornerEnlargedState(true);
            }
            return;
          }

          const win = Dimensions.get('window');
          const cw = isCornerEnlargedRef.current ? CORNER_PIP_LARGE_W : CORNER_PIP_W;
          const ch = isCornerEnlargedRef.current ? CORNER_PIP_LARGE_H : CORNER_PIP_H;
          const rawX = cornerPosRef.current.x + gesture.dx;
          const rawY = cornerPosRef.current.y + gesture.dy;

          const isLeft = rawX + cw / 2 < win.width / 2;
          const isTop = rawY + ch / 2 < win.height / 2;
          const nextAnchor: CornerAnchor = isTop ? (isLeft ? 'tl' : 'tr') : isLeft ? 'bl' : 'br';

          cornerAnchorRef.current = nextAnchor;
          const target = getCornerCoords(
            nextAnchor,
            showControlsRef.current,
            win,
            isCornerEnlargedRef.current
          );
          cornerPosRef.current = target;
          Animated.spring(cornerPan, {
            toValue: target,
            useNativeDriver: false,
            friction: 7,
            tension: 75,
          }).start();
          if (isCornerEnlargedRef.current) {
            setCornerEnlargedState(true);
          }
        },
        onPanResponderTerminate: () => {
          cornerDraggingRef.current = false;
          cornerPan.flattenOffset();
          const target = getCornerCoords(
            cornerAnchorRef.current,
            showControlsRef.current,
            Dimensions.get('window'),
            isCornerEnlargedRef.current
          );
          cornerPosRef.current = target;
          Animated.spring(cornerPan, {
            toValue: target,
            useNativeDriver: false,
            friction: 7,
            tension: 75,
          }).start();
        },
      }),
    [cornerPan, toggleSwap, setCornerEnlargedState]
  );

  // Forward AppState, screen lock/off, and System PiP transitions to singleton CallEngine
  useEffect(() => {
    if (!callActive || Platform.OS === 'web') return;

    const appSub = AppState.addEventListener('change', (nextState) => {
      callEngine.handleAppStateChange(nextState);
    });

    const unsubScreenState =
      Platform.OS === 'android'
        ? subscribeNativeScreenState((isOff) => {
            callEngine.setScreenOff(isOff);
          })
        : () => {};

    return () => {
      appSub.remove();
      unsubScreenState();
    };
  }, [callActive]);

  useEffect(() => {
    if (!callActive || Platform.OS === 'web') return;
    callEngine.handleSystemPipChange(isSystemPip);
  }, [callActive, isSystemPip]);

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

  // Keep draggable corner preview cleanly aligned above/below bottom controls as controls fade
  const previewShowControls =
    (isVoice || !(Boolean(!isVoice && remoteHasVideo && !remoteVideoMuted && remoteVideoRef)) || controlsVisible) &&
    !(isMinimized && !isSystemPip) &&
    !isSystemPip;
  showControlsRef.current = previewShowControls;

  useEffect(() => {
    if (!callActive || cornerDraggingRef.current) return;
    const targetW = isCornerEnlarged ? CORNER_PIP_LARGE_W : CORNER_PIP_W;
    const targetH = isCornerEnlarged ? CORNER_PIP_LARGE_H : CORNER_PIP_H;
    const target = getCornerCoords(
      cornerAnchorRef.current,
      previewShowControls,
      windowSize,
      isCornerEnlarged
    );
    cornerPosRef.current = target;
    Animated.parallel([
      Animated.spring(cornerAnimW, {
        toValue: targetW,
        useNativeDriver: false,
        friction: 8,
        tension: 80,
      }),
      Animated.spring(cornerAnimH, {
        toValue: targetH,
        useNativeDriver: false,
        friction: 8,
        tension: 80,
      }),
      Animated.spring(cornerPan, {
        toValue: target,
        useNativeDriver: false,
        friction: 8,
        tension: 80,
      }),
    ]).start();
  }, [callActive, previewShowControls, windowSize, cornerPan, cornerAnimW, cornerAnimH, isCornerEnlarged]);

  // Only render visible UI when callActive is true (pre-warming happens headlessly in Room ref!)
  if (!callActive) return null;

  const isInAppMinimized = isMinimized && !isSystemPip;
  const participantName = targetUser?.fullName || callerName || 'User';
  const participantAvatar = targetUser?.profilePic || callerAvatar || '';
  const isConnected = callStatus === 'connected';
  const isOnHold = localOnHold || remoteOnHold;

  const hasLiveRemoteVideo = Boolean(!isVoice && remoteHasVideo && !remoteVideoMuted && remoteVideoRef);
  const hasLiveLocalVideo = Boolean(!isCameraOff && localVideoRef);
  const showDialingSelfFullScreen = Boolean(!isVoice && !isConnected && !hasLiveRemoteVideo && !isSystemPip);
  const showInstantPreview = Boolean(
    showDialingSelfFullScreen && !hasLiveLocalVideo && !isCameraOff && media.previewVideoStreamUrl
  );

  // In Android System PiP (video calls only), always show the remote person's video edge-to-edge.
  // While dialing/ringing a video call, show caller's own live camera full-screen (FaceTime/WhatsApp UX)!
  const mainTrackRef = isSystemPip
    ? hasLiveRemoteVideo
      ? remoteVideoRef
      : null
    : showDialingSelfFullScreen && hasLiveLocalVideo
    ? localVideoRef
    : isSwapped
    ? hasLiveLocalVideo
      ? localVideoRef
      : remoteVideoRef
    : hasLiveRemoteVideo
    ? remoteVideoRef
    : null;
  const mainIsLocal = Boolean(mainTrackRef && mainTrackRef === localVideoRef);

  const cornerTrackRef =
    !isInAppMinimized && !isSystemPip && !(showDialingSelfFullScreen && mainIsLocal)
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
  const showFullScreenPhoto = !showMainVideo && !showInstantPreview;
  const showControls = previewShowControls;

  const topSubtitle = isOnHold
    ? 'On hold'
    : isReconnecting
    ? 'Reconnecting...'
    : isConnected
    ? formatDuration(callDuration)
    : callStatus === 'ringing'
    ? 'Ringing...'
    : callStatus === 'calling'
    ? 'Calling...'
    : 'Connecting...';

  // Audio calls use the Return pill in the chat header & chat list instead of a floating PiP card
  if (isVoice && isInAppMinimized) {
    return null;
  }

  const containerStyle = isInAppMinimized
    ? [
        styles.minimizedContainer,
        {
          width: pipAnimW,
          height: pipAnimH,
          borderRadius: isVoice ? 34 : 18,
          transform: pan.getTranslateTransform(),
        },
      ]
    : [
        styles.fullscreenContainer,
        isSystemPip && styles.systemVideoPipFullscreenBg,
      ];

  return (
    <>
      {isInAppMinimized && isPipEnlarged && (
        <Pressable
          style={styles.pipOutsideBackdrop}
          onPress={() => setPipEnlargedState(false)}
        />
      )}
    <Animated.View style={containerStyle} pointerEvents="box-none">
      {!isInAppMinimized && !isSystemPip && <StatusBar style="light" />}

      {/* Layer 0: Full-Screen Profile Image Backdrop (shown on audio calls & before video starts) */}
      {!isInAppMinimized && !isSystemPip && (
        <CallFullScreenBackdrop
          peerId={targetUser?._id || caller}
          avatarUri={participantAvatar}
          name={participantName}
          subtitle={topSubtitle}
          showPhoto={showFullScreenPhoto}
          mutedBadge={isConnected && remoteAudioMuted}
          onHoldBadge={isOnHold}
          connectionQuality={localConnectionQuality}
          headerOpacity={controlsOpacity}
        />
      )}

      {/* Layer 1A: Instant t=0ms Caller Camera Preview while dialing (before LiveKit room finishes connecting!) */}
      {showInstantPreview && !showMainVideo && (
        <View
          style={[
            styles.mainVideoContainer,
            isInAppMinimized && {
              borderRadius: isVoice ? 34 : 18,
              overflow: 'hidden',
            },
          ]}
          pointerEvents="none"
        >
          {NativeTextureVideoView ? (
            <NativeTextureVideoView
              streamURL={media.previewVideoStreamUrl}
              mirror={facingMode === 'user'}
              cornerRadius={isInAppMinimized ? 16.5 : 0}
              style={styles.videoFill}
            />
          ) : NativeRTCView ? (
            <NativeRTCView
              streamURL={media.previewVideoStreamUrl}
              objectFit="cover"
              mirror={facingMode === 'user'}
              style={styles.videoFill}
            />
          ) : null}
        </View>
      )}

      {/* Layer 1B: Native Hardware-Accelerated LiveKit Main Video Surface */}
      {showMainVideo && mainTrackRef && (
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
            if (isCornerEnlargedRef.current) {
              setCornerEnlargedState(false);
              return;
            }
            if (!isVoice && hasLiveRemoteVideo) {
              setControlsVisible(!controlsVisible);
            }
          }}
        >
          {isInAppMinimized ? (
            <RoundedPipVideoView
              trackRef={mainTrackRef}
              cornerRadius={isVoice ? 32.5 : 16.5}
              mirror={mainIsLocal && facingMode === 'user'}
              style={styles.videoFill}
            />
          ) : NativeVideoTrack ? (
            <NativeVideoTrack
              trackRef={mainTrackRef}
              style={styles.videoFill}
              objectFit="cover"
              zOrder={0}
              mirror={mainIsLocal && facingMode === 'user'}
            />
          ) : null}
        </Pressable>
      )}

      {/* Weak-connection audio-only protection pill (when CallEngine pauses video to protect voice!) */}
      {media.videoAutoPausedForNetwork && !isOnHold && !isInAppMinimized && !isSystemPip && (
        <View style={styles.weakNetPillWrapper} pointerEvents="none">
          <View style={styles.weakNetPill}>
            <Text style={styles.weakNetPillText}>Weak connection · Audio only</Text>
          </View>
        </View>
      )}

      {/* Hold indicator banner over active video (fullscreen only) */}
      {showMainVideo && isOnHold && !isInAppMinimized && !isSystemPip && (
        <View style={styles.videoHoldOverlay} pointerEvents="none">
          <View style={styles.videoHoldBadge}>
            <Text style={styles.videoHoldText}>
              {localOnHold ? 'Call on hold' : `${participantName} is on another call`}
            </Text>
          </View>
        </View>
      )}

      {/* Layer 2: Draggable & Tappable Self/Remote Corner Preview Card (TextureView = zero corner bleed) */}
      {cornerTrackRef && (
        <Animated.View
          style={[
            styles.cornerPreviewCard,
            {
              width: cornerAnimW,
              height: cornerAnimH,
              transform: cornerPan.getTranslateTransform(),
            },
          ]}
          {...cornerPanResponder.panHandlers}
        >
          <RoundedPipVideoView
            trackRef={cornerTrackRef}
            cornerRadius={14.5}
            mirror={cornerIsLocal && facingMode === 'user'}
            style={styles.videoFill}
          />
        </Animated.View>
      )}

      {/* SYSTEM-WIDE ANDROID PIP (VIDEO-ONLY) OR IN-APP FLOATING PIP OVERLAY */}
      {isSystemPip ? (
        !showMainVideo ? (
          <View style={styles.videoPipAvatarBg} pointerEvents="none">
            <Avatar uri={participantAvatar} size={56} />
            {isOnHold && (
              <View style={styles.systemPipHoldChip}>
                <Text style={styles.systemPipHoldText}>On hold</Text>
              </View>
            )}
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
                  <View style={[styles.liveGreenDot, isOnHold && styles.holdAmberDot]} />
                  <Text style={[styles.voicePipTimer, isOnHold && styles.voicePipHoldText]}>
                    {isOnHold
                      ? 'On hold'
                      : isConnected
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
              {hasLiveRemoteVideo && hasLiveLocalVideo && localVideoRef && (
                <View style={styles.pipNestedSelfWrap} pointerEvents="none">
                  <RoundedPipVideoView
                    trackRef={localVideoRef}
                    cornerRadius={7}
                    mirror={facingMode === 'user'}
                    style={styles.videoFill}
                  />
                </View>
              )}
              <View style={styles.videoPipTopRow}>
                <TouchableOpacity
                  onPress={() => {
                    setPipEnlargedState(false);
                    setMinimized(false);
                  }}
                  style={styles.miniExpandPill}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Maximize2 size={12} color="#ffffff" />
                </TouchableOpacity>
              </View>
              <View style={styles.videoPipBottomBar}>
                <Text style={styles.videoPipTimer} numberOfLines={1}>
                  {isOnHold
                    ? 'On hold'
                    : isConnected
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
            style={[
              styles.topCornerRow,
              { top: Math.max(insets.top + 8, 22), opacity: controlsOpacity },
            ]}
            pointerEvents={showControls ? 'box-none' : 'none'}
          >
            <SpringPressable
              onPress={() => setMinimized(true)}
              scaleTo={0.9}
              haptic="light"
              accessibilityRole="button"
              accessibilityLabel="Minimize call"
              style={styles.cornerCircleBtn}
            >
              <ChevronDown size={20} color="#ffffff" strokeWidth={2.2} />
            </SpringPressable>

            {!isVoice && !isCameraOff ? (
              <SpringPressable
                onPress={switchCamera}
                scaleTo={0.9}
                haptic="selection"
                accessibilityRole="button"
                accessibilityLabel="Flip camera"
                style={styles.cornerCircleBtn}
              >
                <SwitchCamera size={19} color="#ffffff" strokeWidth={2.1} />
              </SpringPressable>
            ) : (
              <View style={styles.cornerSpacer} />
            )}
          </Animated.View>

          {/* Bottom Controls: 4-Button Pill for Video Calls, 3x2 Frosted Console for Voice Calls */}
          <Animated.View
            style={[
              styles.bottomGridWrapper,
              { paddingBottom: Math.max(insets.bottom, 16) + 14, opacity: controlsOpacity },
            ]}
            pointerEvents={showControls ? 'box-none' : 'none'}
          >
            {isVoice ? (
              <View style={styles.controlsBox}>
                <View style={styles.gridRow}>
                  {/* 1. Speaker */}
                  <View style={styles.gridItem}>
                    <SpringPressable
                      onPress={toggleSpeaker}
                      scaleTo={0.91}
                      haptic="selection"
                      accessibilityRole="button"
                      accessibilityLabel="Toggle speaker"
                      style={[styles.gridCircleBtn, isSpeakerOn && styles.gridCircleActive]}
                    >
                      {isSpeakerOn ? (
                        <Volume2 size={25} color="#0B0D12" strokeWidth={2.2} />
                      ) : (
                        <Volume1 size={25} color="#ffffff" strokeWidth={2.1} />
                      )}
                    </SpringPressable>
                    <Text style={styles.gridLabel}>Speaker</Text>
                  </View>

                  {/* 2. Video Toggle / Upgrade */}
                  <View style={styles.gridItem}>
                    <SpringPressable
                      onPress={toggleCamera}
                      scaleTo={0.91}
                      haptic="selection"
                      accessibilityRole="button"
                      accessibilityLabel="Toggle video"
                      style={[styles.gridCircleBtn, !isCameraOff && styles.gridCircleActive]}
                    >
                      {isCameraOff ? (
                        <VideoOff size={24} color="#ffffff" strokeWidth={2.1} />
                      ) : (
                        <Video size={24} color="#0B0D12" strokeWidth={2.2} />
                      )}
                    </SpringPressable>
                    <Text style={styles.gridLabel}>Video</Text>
                  </View>

                  {/* 3. Mute */}
                  <View style={styles.gridItem}>
                    <SpringPressable
                      onPress={toggleMic}
                      scaleTo={0.91}
                      haptic="selection"
                      accessibilityRole="button"
                      accessibilityLabel="Toggle mute"
                      style={[styles.gridCircleBtn, isMicMuted && styles.gridCircleActive]}
                    >
                      {isMicMuted ? (
                        <MicOff size={24} color="#0B0D12" strokeWidth={2.2} />
                      ) : (
                        <Mic size={24} color="#ffffff" strokeWidth={2.1} />
                      )}
                    </SpringPressable>
                    <Text style={styles.gridLabel}>Mute</Text>
                  </View>

                  {/* 4. Red End Call */}
                  <View style={styles.gridItem}>
                    <SpringPressable
                      onPress={() => leaveCall(true)}
                      scaleTo={0.9}
                      haptic="medium"
                      accessibilityRole="button"
                      accessibilityLabel="End call"
                      style={[styles.gridCircleBtn, styles.endCircleBtn]}
                    >
                      <PhoneOff size={25} color="#ffffff" strokeWidth={2.2} />
                    </SpringPressable>
                    <Text style={styles.gridLabel}>End</Text>
                  </View>
                </View>
              </View>
            ) : (
              /* Clean 4-Button Frosted Liquid Glass Video Pill */
              <View style={styles.videoPillDock}>
                <SpringPressable
                  onPress={toggleCamera}
                  scaleTo={0.9}
                  haptic="selection"
                  accessibilityRole="button"
                  accessibilityLabel="Toggle camera"
                  style={[styles.pillCircleBtn, isCameraOff && styles.pillCircleActive]}
                >
                  {isCameraOff ? (
                    <VideoOff size={24} color="#0B0D12" strokeWidth={2.2} />
                  ) : (
                    <Video size={24} color="#ffffff" strokeWidth={2.1} />
                  )}
                </SpringPressable>

                <SpringPressable
                  onPress={toggleSpeaker}
                  scaleTo={0.9}
                  haptic="selection"
                  accessibilityRole="button"
                  accessibilityLabel="Toggle speaker"
                  style={[styles.pillCircleBtn, isSpeakerOn && styles.pillCircleActive]}
                >
                  {isSpeakerOn ? (
                    <Volume2 size={24} color="#0B0D12" strokeWidth={2.2} />
                  ) : (
                    <Volume1 size={24} color="#ffffff" strokeWidth={2.1} />
                  )}
                </SpringPressable>

                <SpringPressable
                  onPress={toggleMic}
                  scaleTo={0.9}
                  haptic="selection"
                  accessibilityRole="button"
                  accessibilityLabel="Toggle mute"
                  style={[styles.pillCircleBtn, isMicMuted && styles.pillCircleActive]}
                >
                  {isMicMuted ? (
                    <MicOff size={24} color="#0B0D12" strokeWidth={2.2} />
                  ) : (
                    <Mic size={24} color="#ffffff" strokeWidth={2.1} />
                  )}
                </SpringPressable>

                <SpringPressable
                  onPress={() => leaveCall(true)}
                  scaleTo={0.9}
                  haptic="medium"
                  accessibilityRole="button"
                  accessibilityLabel="End call"
                  style={[styles.pillCircleBtn, styles.pillEndBtn]}
                >
                  <PhoneOff size={24} color="#ffffff" strokeWidth={2.2} />
                </SpringPressable>
              </View>
            )}
          </Animated.View>
        </>
      )}
    </Animated.View>
    </>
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
    backgroundColor: '#0B0D12',
  },
  systemVideoPipFullscreenBg: {
    backgroundColor: '#0B0D12',
  },
  minimizedContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    zIndex: 999,
    backgroundColor: '#12151C',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
    boxShadow: '0 10px 28px rgba(0, 0, 0, 0.45)',
    overflow: 'hidden',
  },
  mainVideoContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: '#0B0D12',
    zIndex: 4,
  },
  videoFill: {
    flex: 1,
    width: '100%',
    height: '100%',
  },
  cornerPreviewCard: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: CORNER_PIP_W,
    height: CORNER_PIP_H,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#12151C',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.24)',
    zIndex: 20,
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.42)',
  },
  pipOutsideBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 998,
    backgroundColor: 'transparent',
  },
  pipNestedSelfWrap: {
    position: 'absolute',
    right: 6,
    bottom: 6,
    width: '30%',
    height: '34%',
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: '#12151C',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.28)',
    zIndex: 12,
  },
  videoHoldOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoHoldBadge: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: 'rgba(17, 24, 39, 0.78)',
    borderWidth: 1,
    borderColor: 'rgba(251, 191, 36, 0.45)',
  },
  videoHoldText: {
    color: '#fef3c7',
    fontSize: 13,
    fontWeight: '600',
  },
  weakNetPillWrapper: {
    position: 'absolute',
    top: 158,
    left: 0,
    right: 0,
    zIndex: 15,
    alignItems: 'center',
  },
  weakNetPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: 'rgba(17, 24, 39, 0.78)',
    borderWidth: 1,
    borderColor: 'rgba(251, 191, 36, 0.42)',
  },
  weakNetPillText: {
    color: '#fde68a',
    fontSize: 12,
    fontWeight: '600',
  },
  systemPipHoldChip: {
    marginTop: 8,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: 'rgba(245, 158, 11, 0.28)',
  },
  systemPipHoldText: {
    color: '#fef3c7',
    fontSize: 10,
    fontWeight: '600',
  },
  holdAmberDot: {
    backgroundColor: '#f59e0b',
  },
  voicePipHoldText: {
    color: '#fbbf24',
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
    paddingHorizontal: 11,
    gap: 9,
    backgroundColor: 'rgba(16, 19, 25, 0.92)',
  },
  voicePipInfo: {
    flex: 1,
    minWidth: 0,
  },
  voicePipName: {
    color: '#F3F4F6',
    fontSize: 12.5,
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
    backgroundColor: '#34D399',
  },
  voicePipTimer: {
    color: '#34D399',
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  miniEndBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: '#FF3B30',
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
    backgroundColor: '#12151C',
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
    backgroundColor: 'rgba(16, 19, 25, 0.65)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  videoPipBottomBar: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 9,
    backgroundColor: 'rgba(16, 19, 25, 0.68)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
  },
  videoPipTimer: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  topCornerRow: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 25,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cornerCircleBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: 'rgba(16, 19, 25, 0.58)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    boxShadow: '0 4px 14px rgba(0, 0, 0, 0.28)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  cornerSpacer: {
    width: 42,
    height: 42,
  },
  bottomGridWrapper: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    zIndex: 25,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  controlsBox: {
    width: '100%',
    maxWidth: 356,
    borderRadius: 32,
    backgroundColor: 'rgba(16, 19, 25, 0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    paddingHorizontal: 12,
    paddingVertical: 16,
    alignItems: 'center',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.42)',
  },
  gridRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    width: '100%',
  },
  gridItem: {
    flex: 1,
    alignItems: 'center',
    gap: 7,
  },
  gridCircleBtn: {
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  gridCircleActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  gridCircleDisabled: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderColor: 'rgba(255, 255, 255, 0.06)',
  },
  endCircleBtn: {
    backgroundColor: '#FF3B30',
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
  gridLabel: {
    color: 'rgba(255, 255, 255, 0.94)',
    fontSize: 12.5,
    fontWeight: '600',
    textAlign: 'center',
  },
  gridLabelDisabled: {
    color: 'rgba(255, 255, 255, 0.4)',
  },
  videoPillDock: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(16, 19, 25, 0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.15)',
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 10,
    gap: 14,
    boxShadow: '0 10px 28px rgba(0, 0, 0, 0.42)',
  },
  pillCircleBtn: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  pillCircleActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  pillEndBtn: {
    backgroundColor: '#FF3B30',
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
});
