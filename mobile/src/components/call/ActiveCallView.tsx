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
  type ScaledSize,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { LocalVideoTrack, Track, TrackEvent } from 'livekit-client';
import { VideoTrack } from '@livekit/react-native';
import { RTCView } from '@livekit/react-native-webrtc';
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
import { CallFullScreenBackdrop } from './CallFullScreenBackdrop';

function formatDuration(seconds: number) {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

const VIDEO_PIP_W = 122;
const VIDEO_PIP_H = 178;
const VOICE_PIP_W = 176;
const VOICE_PIP_H = 68;
const PIP_EDGE = 14;

const CORNER_PIP_W = 108;
const CORNER_PIP_H = 156;
const CORNER_EDGE = 16;
const CORNER_TOP_Y = 112;

type CornerAnchor = 'tl' | 'tr' | 'bl' | 'br';

function getCornerCoords(anchor: CornerAnchor, controlsShown: boolean, win: ScaledSize) {
  const leftX = CORNER_EDGE;
  const rightX = Math.max(CORNER_EDGE, win.width - CORNER_PIP_W - CORNER_EDGE);
  const topY = CORNER_TOP_Y;
  const bottomMargin = controlsShown ? 132 : 34;
  const bottomY = Math.max(topY, win.height - CORNER_PIP_H - bottomMargin);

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
}> = ({ trackRef, cornerRadius, mirror, style }) => {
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

  return (
    <RoundedVideoClipContainer cornerRadius={cornerRadius} style={style}>
      <VideoTrack
        trackRef={trackRef}
        style={styles.videoFill}
        objectFit="cover"
        zOrder={1}
        mirror={mirror}
      />
    </RoundedVideoClipContainer>
  );
};

export const ActiveCallView = () => {
  const {
    callActive,
    callType,
    callStatus,
    callDuration,
    callConnectedAtMs,
    facingMode,
    targetUser,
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

  const isVoice = callType === 'voice';
  const pipWidth = isVoice ? VOICE_PIP_W : VIDEO_PIP_W;
  const pipHeight = isVoice ? VOICE_PIP_H : VIDEO_PIP_H;

  // Draggable in-app floating PiP position
  const initialX = Math.max(PIP_EDGE, windowSize.width - pipWidth - PIP_EDGE);
  const initialY = 86;
  const pan = useRef(new Animated.ValueXY({ x: initialX, y: initialY })).current;
  const currentPosRef = useRef({ x: initialX, y: initialY });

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
            toggleSwap();
            return;
          }

          const win = Dimensions.get('window');
          const rawX = cornerPosRef.current.x + gesture.dx;
          const rawY = cornerPosRef.current.y + gesture.dy;

          const isLeft = rawX + CORNER_PIP_W / 2 < win.width / 2;
          const isTop = rawY + CORNER_PIP_H / 2 < win.height / 2;
          const nextAnchor: CornerAnchor = isTop ? (isLeft ? 'tl' : 'tr') : isLeft ? 'bl' : 'br';

          cornerAnchorRef.current = nextAnchor;
          const target = getCornerCoords(nextAnchor, showControlsRef.current, win);
          cornerPosRef.current = target;
          Animated.spring(cornerPan, {
            toValue: target,
            useNativeDriver: false,
            friction: 7,
            tension: 75,
          }).start();
        },
        onPanResponderTerminate: () => {
          cornerDraggingRef.current = false;
          cornerPan.flattenOffset();
          const target = getCornerCoords(
            cornerAnchorRef.current,
            showControlsRef.current,
            Dimensions.get('window')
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
    [cornerPan, toggleSwap]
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
    const target = getCornerCoords(cornerAnchorRef.current, previewShowControls, windowSize);
    cornerPosRef.current = target;
    Animated.spring(cornerPan, {
      toValue: target,
      useNativeDriver: false,
      friction: 8,
      tension: 80,
    }).start();
  }, [callActive, previewShowControls, windowSize, cornerPan]);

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
        isSystemPip && styles.systemVideoPipFullscreenBg,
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
          ) : (
            <RTCView
              streamURL={media.previewVideoStreamUrl}
              objectFit="cover"
              mirror={facingMode === 'user'}
              style={styles.videoFill}
            />
          )}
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
          ) : (
            <VideoTrack
              trackRef={mainTrackRef}
              style={styles.videoFill}
              objectFit="cover"
              zOrder={0}
              mirror={mainIsLocal && facingMode === 'user'}
            />
          )}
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
            { transform: cornerPan.getTranslateTransform() },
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
              <View style={styles.videoPipTopRow}>
                <View style={styles.miniExpandPill}>
                  <Maximize2 size={12} color="#ffffff" />
                </View>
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
  systemVideoPipFullscreenBg: {
    backgroundColor: '#0b141a',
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
    top: 0,
    left: 0,
    width: CORNER_PIP_W,
    height: CORNER_PIP_H,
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
