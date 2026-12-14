import { AppState, Keyboard, Linking, Platform } from 'react-native';
import { create } from 'zustand';
import { Socket } from 'socket.io-client';
import { useAuthStore } from './useAuthStore';
import { useToastStore } from './useToastStore';
import { playRingtone, playOutgoingRingback, playEndCallTone, stopCallSounds, stopReconnectTone } from '../lib/sound';
import { callEngine } from '../lib/callEngine';
import { hasCallPermissions, requestCallPermissions, type CallPermissionResult } from '../lib/permissions';
import { axiosInstance } from '../lib/axios';
import { setProximityEnabled } from '../lib/callAudio';
import {
  cancelPendingStopLiveKitCallAudio,
  scheduleStopLiveKitCallAudio,
  startLiveKitCallAudio,
  setLiveKitSpeakerphoneOn,
  stopLiveKitCallAudio,
} from '../lib/livekitAudio';
import {
  areNotificationsMuted,
  presentIncomingCallLocalNotification,
  dismissIncomingCallNotifications,
  shouldDisguiseCallsAsNotes,
} from '../lib/notifications';
import { isChatterForegroundVisible } from './usePrivacyStore';
import {
  acceptNativeIncomingCall,
  endNativeCall,
  handleNativeCallHandledElsewhere,
  handleNativeRemoteCancelled,
  isNativeCallEngineAvailable,
  prewarmNativeIncomingCall,
  reopenNativeCallUi,
  setNativeCallCredentials,
  setNativeCallStatus,
  setNativeRemoteCallHold,
  showNativeIncomingCallUi,
  startNativeCallForegroundService,
  startNativeOutgoingCall,
  stopNativeCallForegroundService,
  toggleNativeCallMic,
  updateNativeCallPipState,
  type NativeCallStateEvent,
} from '../lib/callPush';
import type { ConnectionQualityLevel } from '../components/call/SignalBars';

export type CallEngineEvent =
  | { type: 'CONNECTED' }
  | { type: 'RECONNECTING' }
  | { type: 'RECONNECTED' }
  | { type: 'PARTICIPANT_CONNECTED'; identity: string; name?: string }
  | { type: 'PARTICIPANT_DISCONNECTED'; identity: string }
  | { type: 'ROOM_DISCONNECTED'; reason?: string }
  | { type: 'LOCAL_MEDIA_STATE'; cameraOff: boolean; micMuted: boolean; hasAudio?: boolean; facingMode?: 'user' | 'environment' }
  | { type: 'REMOTE_VIDEO_STATE'; hasVideo: boolean; muted: boolean }
  | { type: 'REMOTE_AUDIO_STATE'; muted: boolean }
  | { type: 'AUDIO_PLAYBACK_BLOCKED'; blocked: boolean }
  | { type: 'LOCAL_CONNECTION_QUALITY'; quality: string }
  | { type: 'SWAP_CHANGED'; isSwapped: boolean }
  | { type: 'TOGGLE_CONTROLS' }
  | { type: 'ERROR'; message: string }
  | { type: 'LOG'; level: 'info' | 'warn' | 'error'; message: string };

export interface CallTargetUser {
  _id: string;
  fullName: string;
  profilePic?: string;
  screenshotPrivacy?: boolean;
}

export type BridgeCommand =
  | { type: 'SET_MIC'; muted: boolean }
  | { type: 'SET_CAMERA'; enabled: boolean }
  | { type: 'SWITCH_CAMERA'; facingMode: 'user' | 'environment' }
  | { type: 'SET_SWAPPED'; swapped: boolean }
  | { type: 'SET_MINIMIZED'; minimized: boolean }
  | { type: 'SET_CONTROLS_VISIBLE'; visible: boolean }
  | { type: 'DISCONNECT' };

function showPermissionAlert(perm: CallPermissionResult, actionLabel: string) {
  const buttons: { text: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void }[] = [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Open Settings',
      style: 'default',
      onPress: () => {
        Linking.openSettings().catch(() => {});
      },
    },
  ];

  useToastStore.getState().showAlert(
    'Permission Required',
    `${perm.missing.join(' and ')} permission is required to ${actionLabel}. Please allow it in App Settings.`,
    perm.neverAskAgain ? buttons : [{ text: 'OK', style: 'default' }]
  );
}

export interface PreConnectCallInfo {
  roomName: string;
  url: string;
  token: string;
  callType: 'voice' | 'video';
}

interface CallState {
  roomName: string | null;
  preparedToken: string | null;
  preparedUrl: string | null;
  pendingSignalToken: string | null;
  preConnectCall: PreConnectCallInfo | null;
  remoteHasVideo: boolean;
  remoteVideoMuted: boolean;
  remoteAudioMuted: boolean;
  audioBlocked: boolean;
  isReconnecting: boolean;
  localOnHold: boolean;
  remoteOnHold: boolean;
  preHoldMicMuted: boolean;
  preHoldCameraOff: boolean;
  localConnectionQuality: ConnectionQualityLevel;
  receivingCall: boolean;
  caller: string | null;
  callerName: string;
  callerAvatar: string;
  callAccepted: boolean;
  callEnded: boolean;
  callActive: boolean;
  nativeCallActive: boolean;
  callType: 'voice' | 'video';
  targetUser: CallTargetUser | null;
  isCaller: boolean;
  isMicMuted: boolean;
  isCameraOff: boolean;
  isSpeakerOn: boolean;
  isMinimized: boolean;
  isSystemPip: boolean;
  isSwapped: boolean;
  controlsVisible: boolean;
  facingMode: 'user' | 'environment';
  callStatus: 'idle' | 'calling' | 'ringing' | 'connecting' | 'connected' | 'ended';
  callDuration: number;
  callConnectedAtMs: number | null;
  callTimeoutId: any;
  timerIntervalId: any;
  pendingDecline: { callerId: string; roomName: string | null } | null;
  bridgeCommandHandler: ((cmd: BridgeCommand) => void) | null;

  initializeSocketListeners: (socketInstance?: Socket | null) => void;
  uninitializeSocketListeners: () => void;
  reconcileActiveCallOnSocketReconnect: () => Promise<void>;
  startDurationTimer: () => void;
  syncDurationNow: () => void;
  registerBridgeCommandHandler: (handler: ((cmd: BridgeCommand) => void) | null) => void;
  handleBridgeEvent: (msg: CallEngineEvent) => void;
  resolveCallCredentials: (
    roomName: string,
    tokenOverride?: string | null,
    urlOverride?: string | null
  ) => Promise<{ token: string; url: string } | null>;
  callUser: (userToCall: CallTargetUser, type?: 'voice' | 'video') => Promise<void>;
  prewarmIncomingCall: (data: any) => void;
  clearPreConnectCall: (roomName?: string | null) => void;
  handleRemoteCallCancelled: (roomName?: string | null, forceIfConnecting?: boolean) => void;
  syncNativeCallState: (event: NativeCallStateEvent) => void;
  handleNativeCallEnded: (event: { roomName: string; peerId: string; notifyRemote: boolean; reason: string }) => void;
  receivePushCall: (data: any, autoAccept?: boolean) => Promise<void>;
  answerCall: () => Promise<void>;
  rejectCall: (callerIdOverride?: string | null, roomNameOverride?: string | null) => void;
  leaveCall: (emitEvent?: boolean) => void;
  toggleMic: () => Promise<void>;
  toggleCamera: () => Promise<void>;
  toggleSpeaker: () => void;
  toggleSwap: () => void;
  setMinimized: (minimized: boolean) => void;
  setSystemPip: (inPip: boolean) => void;
  setControlsVisible: (visible: boolean) => void;
  setLocalCallHold: (onHold: boolean) => void;
  returnToActiveCall: () => void;
  switchCamera: () => Promise<void>;
}

const grantedCallPermCache = {
  voice: false,
  video: false,
};

let preConnectExpiryTimer: ReturnType<typeof setTimeout> | null = null;

function warmCallPermissionCache(callType: 'voice' | 'video') {
  if (Platform.OS !== 'android') return;
  if (grantedCallPermCache[callType]) return;
  hasCallPermissions(callType)
    .then((granted) => {
      if (granted) {
        grantedCallPermCache.voice = true;
        if (callType === 'video') grantedCallPermCache.video = true;
      }
    })
    .catch(() => {});
}

export const useCallStore = create<CallState>((set, get) => ({
  roomName: null,
  preparedToken: null,
  preparedUrl: null,
  pendingSignalToken: null,
  preConnectCall: null,
  remoteHasVideo: false,
  remoteVideoMuted: false,
  remoteAudioMuted: false,
  audioBlocked: false,
  isReconnecting: false,
  localOnHold: false,
  remoteOnHold: false,
  preHoldMicMuted: false,
  preHoldCameraOff: false,
  localConnectionQuality: 'unknown',
  receivingCall: false,
  caller: null,
  callerName: '',
  callerAvatar: '',
  callAccepted: false,
  callEnded: false,
  callActive: false,
  nativeCallActive: false,
  callType: 'video',
  targetUser: null,
  isCaller: false,
  isMicMuted: false,
  isCameraOff: false,
  isSpeakerOn: true,
  isMinimized: false,
  isSystemPip: false,
  isSwapped: false,
  controlsVisible: true,
  facingMode: 'user',
  callStatus: 'idle',
  callDuration: 0,
  callConnectedAtMs: null,
  callTimeoutId: null,
  timerIntervalId: null,
  pendingDecline: null,
  bridgeCommandHandler: null,

  registerBridgeCommandHandler: (handler) => {
    set({ bridgeCommandHandler: handler });
  },

  handleBridgeEvent: (msg) => {
    switch (msg.type) {
      case 'RECONNECTING': {
        if (get().callActive) {
          set({ isReconnecting: true, localConnectionQuality: 'poor' });
        }
        break;
      }

      case 'RECONNECTED': {
        stopReconnectTone();
        if (get().callActive) {
          set({ isReconnecting: false });
        }
        break;
      }

      case 'PARTICIPANT_CONNECTED': {
        if (!get().callActive) return;
        if (get().callStatus === 'connected') return;
        stopCallSounds();
        const {
          callTimeoutId,
          isSpeakerOn,
          callType,
          isMinimized,
          isSystemPip,
          callConnectedAtMs,
          targetUser,
          callerName,
          isMicMuted,
          isCameraOff,
        } = get();
        if (callTimeoutId) clearTimeout(callTimeoutId);
        const connectedAt = callConnectedAtMs || Date.now();
        setProximityEnabled(callType === 'voice' && !isSpeakerOn && !isMinimized && !isSystemPip);
        set({
          callStatus: 'connected',
          callAccepted: true,
          callConnectedAtMs: connectedAt,
          callTimeoutId: null,
        });
        if (Platform.OS === 'android') {
          startNativeCallForegroundService({
            callerName: targetUser?.fullName || callerName || 'Chatter Call',
            callType,
            callStatus: 'connected',
            isMicMuted,
            hasCamera: !isCameraOff,
            connectedAtMs: connectedAt,
          });
        }
        get().startDurationTimer();
        break;
      }

      case 'PARTICIPANT_DISCONNECTED': {
        if (get().callActive) {
          get().leaveCall(false);
          useToastStore.getState().showToast('Call ended', 'info');
        }
        break;
      }

      case 'ROOM_DISCONNECTED': {
        if (get().callActive) {
          get().leaveCall(true);
        }
        break;
      }

      case 'SWAP_CHANGED': {
        set({ isSwapped: msg.isSwapped });
        break;
      }

      case 'TOGGLE_CONTROLS': {
        set((state) => {
          const next = !state.controlsVisible;
          state.bridgeCommandHandler?.({ type: 'SET_CONTROLS_VISIBLE', visible: next });
          return { controlsVisible: next };
        });
        break;
      }

      case 'LOCAL_MEDIA_STATE': {
        const updates: Partial<CallState> = {};
        if (typeof msg.cameraOff === 'boolean') updates.isCameraOff = msg.cameraOff;
        if (typeof msg.micMuted === 'boolean') updates.isMicMuted = msg.micMuted;
        if (msg.facingMode) updates.facingMode = msg.facingMode;
        if (Object.keys(updates).length > 0) {
          set(updates);
        }
        break;
      }

      case 'REMOTE_VIDEO_STATE': {
        set((state) => {
          const upgradingToVideo = msg.hasVideo && !msg.muted && state.callType === 'voice';
          if (upgradingToVideo) {
            setLiveKitSpeakerphoneOn(true).catch(() => {});
            setProximityEnabled(false);
          }
          return {
            remoteHasVideo: msg.hasVideo,
            remoteVideoMuted: msg.muted,
            callType: msg.hasVideo && !msg.muted ? 'video' : state.callType,
            isSpeakerOn: upgradingToVideo ? true : state.isSpeakerOn,
          };
        });
        break;
      }

      case 'REMOTE_AUDIO_STATE': {
        set({ remoteAudioMuted: msg.muted });
        break;
      }

      case 'AUDIO_PLAYBACK_BLOCKED': {
        set({ audioBlocked: msg.blocked });
        break;
      }

      case 'LOCAL_CONNECTION_QUALITY': {
        const q = String(msg.quality || 'unknown').toLowerCase();
        const normalized: ConnectionQualityLevel =
          q === 'excellent' || q === 'good' || q === 'poor' || q === 'lost' ? q : 'unknown';
        set({ localConnectionQuality: normalized });
        break;
      }

      case 'ERROR': {
        if (msg.message) {
          useToastStore.getState().showToast(msg.message, 'error');
        }
        break;
      }

      case 'LOG': {
        console.log(`[CallBridge:${msg.level}]`, msg.message);
        break;
      }

      default:
        break;
    }
  },

  initializeSocketListeners: (socketInstance) => {
    const socket = socketInstance || useAuthStore.getState().socket;
    if (!socket) return;

    socket.off('incomingCall');
    socket.off('callRinging');
    socket.off('callAccepted');
    socket.off('callEnded');
    socket.off('callRejected');
    socket.off('userBusy');
    socket.off('callFailed');
    socket.off('callHandledElsewhere');
    socket.off('callHold');

    socket.on('incomingCall', (data: any) => {
      const { callActive, nativeCallActive, receivingCall, caller, roomName, preConnectCall } = get();

      if (
        (roomName && data.roomName && roomName === data.roomName) ||
        (preConnectCall?.roomName && data.roomName && preConnectCall.roomName === data.roomName)
      ) {
        return;
      }

      if (
        (callActive || nativeCallActive || receivingCall) &&
        caller &&
        caller.toString() !== data.from?.toString()
      ) {
        socket.emit('userBusy', { to: data.from, roomName: data.roomName || '' });
        return;
      }

      if (typeof data.callerScreenshotPrivacy === 'boolean' && data.from) {
        try {
          const { usePrivacyStore } = require('./usePrivacyStore');
          usePrivacyStore
            .getState()
            .setPeerScreenshotPrivacy(String(data.from), data.callerScreenshotPrivacy);
        } catch {
          // ignore
        }
      }

      const isBackgrounded = AppState.currentState !== 'active';
      const disguiseCallAsNotes = shouldDisguiseCallsAsNotes() && !isChatterForegroundVisible();
      const mutedAll = areNotificationsMuted();
      if ((isBackgrounded || disguiseCallAsNotes) && mutedAll) {
        return;
      }

      // Confirm receipt to caller immediately so their UI updates from "Calling..." -> "Ringing..."
      if (data.from) {
        socket.emit('callRinging', { to: data.from, roomName: data.roomName || '' });
      }

      const incomingType: 'voice' | 'video' =
        data.callType === 'voice' || data.callType === 'audio' ? 'voice' : 'video';
      warmCallPermissionCache(incomingType);

      if ((isBackgrounded || disguiseCallAsNotes) && !mutedAll) {
        const showedNativeUi = showNativeIncomingCallUi({
          callerId: String(data.from || ''),
          callerName: data.name || 'Incoming Caller',
          callerAvatar: data.avatar || '',
          callType: data.callType || 'video',
          callId: data.roomName || '',
          token: data.token || '',
          url: data.url || '',
          signalToken: data.signalToken || '',
          sentAt: Date.now(),
          callerScreenshotPrivacy:
            typeof data.callerScreenshotPrivacy === 'boolean'
              ? data.callerScreenshotPrivacy
              : true,
        });
        if (showedNativeUi) {
          if (disguiseCallAsNotes) {
            // Keep Notes Vault cover and avoid mounting Chatter call modal over Notes
            return;
          }
          // Native Android owns the single incoming UI (IncomingCallActivity on lock screen or
          // CallStyle banner when unlocked outside Chatter). Only silently pre-connect LiveKit —
          // never mount a second JS IncomingCallModal underneath!
          get().prewarmIncomingCall({ ...data, callType: incomingType });
          return;
        }
        presentIncomingCallLocalNotification(data);
        if (disguiseCallAsNotes) {
          return;
        }
      }

      if (!mutedAll) {
        playRingtone();
      }

      if (data.token && data.url && data.roomName) {
        if (isNativeCallEngineAvailable) {
          prewarmNativeIncomingCall({
            callerId: data.from,
            callerName: data.name,
            callerAvatar: data.avatar,
            callType: incomingType,
            callId: String(data.roomName),
            token: String(data.token),
            url: String(data.url),
            signalToken: data.signalToken || null,
            sentAt: data.sentAt,
            callerScreenshotPrivacy: data.callerScreenshotPrivacy,
          });
        } else {
          callEngine.prewarmIncoming(String(data.roomName), String(data.url), String(data.token));
        }
      }

      Keyboard.dismiss();
      set({
        receivingCall: true,
        preConnectCall: null,
        roomName: data.roomName,
        preparedToken: data.token || null,
        preparedUrl: data.url || null,
        pendingSignalToken: data.signalToken || null,
        caller: data.from,
        callerName: data.name || 'Incoming Caller',
        callerAvatar: data.avatar || '',
        callType: incomingType,
        targetUser: {
          _id: data.from,
          fullName: data.name || 'Incoming Caller',
          profilePic: data.avatar || '',
          ...(typeof data.callerScreenshotPrivacy === 'boolean'
            ? { screenshotPrivacy: data.callerScreenshotPrivacy }
            : {}),
        },
        callStatus: 'ringing',
      });
    });

    socket.on('callRinging', (data: any) => {
      const { callActive, nativeCallActive, isCaller, callAccepted, callStatus, roomName } = get();
      if ((!callActive && !nativeCallActive) || !isCaller || callAccepted) return;
      if (data?.roomName && roomName && data.roomName !== roomName) return;
      if (nativeCallActive) {
        setNativeCallStatus(roomName, 'ringing');
        if (callStatus === 'calling') {
          set({ callStatus: 'ringing' });
        }
        return;
      }
      if (callStatus === 'calling') {
        set({ callStatus: 'ringing' });
        playOutgoingRingback();
      }
    });

    socket.on('callAccepted', (data?: any) => {
      const { callActive, nativeCallActive, callTimeoutId, roomName, preparedToken, preparedUrl, callStatus } = get();
      if (!callActive && !nativeCallActive) return;
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      stopCallSounds();
      if (callTimeoutId) clearTimeout(callTimeoutId);
      set({
        callAccepted: true,
        callStatus: callStatus === 'connected' ? 'connected' : 'connecting',
        callTimeoutId: null,
      });

      if (nativeCallActive) {
        setNativeCallStatus(roomName, 'accepted');
        if (roomName && (!preparedToken || !preparedUrl)) {
          get().resolveCallCredentials(roomName);
        }
        return;
      }

      callEngine.onCallerCallAccepted();

      if (roomName && (!preparedToken || !preparedUrl)) {
        get().resolveCallCredentials(roomName);
      }
    });

    socket.on('callEnded', (data?: any) => {
      const { callActive, nativeCallActive, receivingCall, preConnectCall, roomName } = get();
      const endedRoom = data?.roomName ? String(data.roomName) : null;
      // Ignore stale callEnded meant for a different previous room if we're already in a new call
      if (endedRoom && roomName && endedRoom !== roomName) {
        if (preConnectCall?.roomName === endedRoom) {
          get().clearPreConnectCall(endedRoom);
        }
        return;
      }
      if (!callActive && !nativeCallActive && !receivingCall && !preConnectCall) return;
      dismissIncomingCallNotifications();
      if (isNativeCallEngineAvailable) {
        handleNativeRemoteCancelled(endedRoom || roomName, true);
      }
      if (preConnectCall) {
        get().clearPreConnectCall();
      }
      if (nativeCallActive) {
        set({
          nativeCallActive: false,
          roomName: null,
          callAccepted: false,
          receivingCall: false,
          localOnHold: false,
          remoteOnHold: false,
          callStatus: 'idle',
        });
        useToastStore.getState().showToast('Call ended', 'info');
        return;
      }
      if (!callActive && !receivingCall) return;
      stopCallSounds();
      get().leaveCall(false);
      useToastStore.getState().showToast('Call ended', 'info');
    });

    socket.on('callRejected', (data?: any) => {
      const { callActive, nativeCallActive, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (!callActive && !nativeCallActive) return;
      dismissIncomingCallNotifications();
      get().clearPreConnectCall();
      stopCallSounds();
      if (nativeCallActive) {
        endNativeCall(false, 'declined');
        set({ nativeCallActive: false, roomName: null, callAccepted: false, callStatus: 'idle' });
        useToastStore.getState().showToast('Call was declined', 'info');
        return;
      }
      get().leaveCall(false);
      useToastStore.getState().showToast('Call was declined', 'info');
    });

    socket.on('userBusy', (data?: any) => {
      const { callActive, nativeCallActive, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (!callActive && !nativeCallActive) return;
      stopCallSounds();
      if (nativeCallActive) {
        endNativeCall(false, 'busy');
        set({ nativeCallActive: false, roomName: null, callAccepted: false, callStatus: 'idle' });
        useToastStore.getState().showToast('User is busy on another call', 'error');
        return;
      }
      get().leaveCall(false);
      useToastStore.getState().showToast('User is busy on another call', 'error');
    });

    socket.on('callFailed', (data?: any) => {
      const { callActive, nativeCallActive, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      if (!callActive && !nativeCallActive) return;
      stopCallSounds();
      if (nativeCallActive) {
        endNativeCall(false, 'failed');
        set({ nativeCallActive: false, roomName: null, callAccepted: false, callStatus: 'idle' });
        useToastStore.getState().showToast(data?.message || 'User is unavailable', 'error');
        return;
      }
      get().leaveCall(false);
      useToastStore.getState().showToast(data?.message || 'User is unavailable', 'error');
    });

    socket.on('callHandledElsewhere', (data?: any) => {
      const { receivingCall, callActive, nativeCallActive, callAccepted, preConnectCall, roomName } = get();
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      dismissIncomingCallNotifications();
      // Never cancel if THIS device is currently accepting or already in the call!
      if (callActive || nativeCallActive || callAccepted) return;
      if (isNativeCallEngineAvailable) {
        // Only tear down an unaccepted prewarm — NEVER kill an active native call accepted on this device!
        handleNativeCallHandledElsewhere(data?.roomName || roomName);
      }
      if (preConnectCall) {
        get().clearPreConnectCall();
      }
      if (receivingCall) {
        stopCallSounds();
        callEngine.teardown();
        set({
          receivingCall: false,
          preConnectCall: null,
          roomName: null,
          preparedToken: null,
          preparedUrl: null,
          pendingSignalToken: null,
          caller: null,
          callerName: '',
          callerAvatar: '',
          targetUser: null,
          callStatus: 'idle',
        });
      }
    });
    socket.on('callHold', (data?: any) => {
      const { callActive, nativeCallActive, roomName } = get();
      if (!callActive && !nativeCallActive) return;
      if (data?.roomName && roomName && String(data.roomName) !== roomName) return;
      const peerHold = Boolean(data?.onHold);
      set({ remoteOnHold: peerHold });
      if (nativeCallActive) {
        setNativeRemoteCallHold(roomName, peerHold);
      }
    });
  },

  reconcileActiveCallOnSocketReconnect: async () => {
    const { callActive, nativeCallActive, receivingCall, roomName, isCaller, callAccepted } = get();
    if ((!callActive && !nativeCallActive && !receivingCall) || !roomName) return;
    try {
      const res = await axiosInstance.get('/livekit/call-state', {
        params: { roomName },
        timeout: 5000,
      });
      const stateData = res?.data;
      // Re-read current state after await to ensure we didn't switch calls mid-flight
      const live = get();
      if (live.roomName !== roomName) return;
      if (stateData && stateData.exists === false) {
        // Only tear down if still unanswered/ringing or connecting; if already connected on LiveKit,
        // LiveKit owns active call liveness.
        if (!live.callAccepted || live.callStatus !== 'connected') {
          live.handleRemoteCallCancelled(roomName, true);
        }
        return;
      }
      if (stateData?.answered && isCaller && !callAccepted) {
        stopCallSounds();
        if (live.callTimeoutId) clearTimeout(live.callTimeoutId);
        set({
          callAccepted: true,
          callStatus: live.callStatus === 'connected' ? 'connected' : 'connecting',
          callTimeoutId: null,
        });
        if (live.nativeCallActive) {
          setNativeCallStatus(roomName, 'accepted');
        } else {
          callEngine.onCallerCallAccepted();
        }
      }
      if (typeof stateData?.peerOnHold === 'boolean') {
        set({ remoteOnHold: stateData.peerOnHold });
        if (live.nativeCallActive) {
          setNativeRemoteCallHold(roomName, stateData.peerOnHold);
        }
      }
    } catch {
      // ignore transient network errors
    }
  },

  uninitializeSocketListeners: () => {
    const socket = useAuthStore.getState().socket;
    if (socket) {
      socket.off('incomingCall');
      socket.off('callRinging');
      socket.off('callAccepted');
      socket.off('callEnded');
      socket.off('callRejected');
      socket.off('userBusy');
      socket.off('callFailed');
      socket.off('callHandledElsewhere');
      socket.off('callHold');
    }
  },

  startDurationTimer: () => {
    const { timerIntervalId, callConnectedAtMs } = get();
    const startMs = callConnectedAtMs || Date.now();
    if (!callConnectedAtMs) {
      set({ callConnectedAtMs: startMs });
    }
    if (timerIntervalId) return;

    const tick = () => {
      const started = get().callConnectedAtMs;
      if (!started) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - started) / 1000));
      if (elapsed !== get().callDuration) {
        set({ callDuration: elapsed });
      }
    };

    tick();
    const interval = setInterval(tick, 1000);

    set({ timerIntervalId: interval });
  },

  syncDurationNow: () => {
    const started = get().callConnectedAtMs;
    if (!started) return;
    const elapsed = Math.max(0, Math.floor((Date.now() - started) / 1000));
    if (elapsed !== get().callDuration) {
      set({ callDuration: elapsed });
    }
  },

  resolveCallCredentials: async (roomName, tokenOverride, urlOverride) => {
    let token = tokenOverride || get().preparedToken;
    let url = urlOverride || get().preparedUrl;

    if (!token || !url) {
      try {
        const res = await axiosInstance.get('/livekit/token', {
          params: { roomName },
        });
        token = res.data?.token || null;
        url = res.data?.url || null;
      } catch (err) {
        console.warn('Could not fetch LiveKit credentials from server:', err);
      }
    }

    if (!token || !url) return null;

    if (get().nativeCallActive && get().roomName === roomName) {
      set({ preparedToken: token, preparedUrl: url });
      setNativeCallCredentials(roomName, url, token);
    } else if (get().callActive && get().roomName === roomName) {
      set({ preparedToken: token, preparedUrl: url });
      // Activate singleton CallEngine directly from store (0ms — never waits on React useEffect!)
      callEngine.activateCall(roomName, url, token);
    }

    return { token, url };
  },

  callUser: async (userToCall, type = 'video') => {
    const authUser = useAuthStore.getState().authUser;
    const socket = useAuthStore.getState().socket;

    if (!authUser) return;
    Keyboard.dismiss();

    // Never allow starting a second call while already in an active or ringing call
    const current = get();
    if (current.callActive || current.nativeCallActive || current.receivingCall) {
      const activePeerId = current.caller || current.targetUser?._id || null;
      if (
        (current.callActive || current.nativeCallActive) &&
        activePeerId &&
        String(activePeerId) === String(userToCall._id)
      ) {
        current.returnToActiveCall();
      } else {
        useToastStore.getState().showToast('You are already in a call', 'info');
      }
      return;
    }

    // 1. Verify runtime permissions (always re-check via fast hasCallPermissions so OS revocations
    //    in Android Settings are never masked by a stale in-memory cache!)
    const alreadyGranted = Platform.OS === 'android' ? await hasCallPermissions(type) : true;
    if (!alreadyGranted) {
      grantedCallPermCache.voice = false;
      grantedCallPermCache.video = false;
      const perm = await requestCallPermissions(type);
      if (!perm.granted) {
        showPermissionAlert(perm, `start a ${type} call`);
        return;
      }
    }
    grantedCallPermCache.voice = true;
    if (type === 'video') grantedCallPermCache.video = true;

    // Re-check after async permission prompt in case a call started concurrently
    const postPerm = get();
    if (postPerm.callActive || postPerm.nativeCallActive || postPerm.receivingCall) {
      useToastStore.getState().showToast('You are already in a call', 'info');
      return;
    }

    // Cancel any delayed AudioSession teardown from a previous call synchronously!
    cancelPendingStopLiveKitCallAudio();

    // If Socket.IO is disconnected or waking up from Doze, nudge reconnection in parallel
    // while our dual-path HTTP fallback guarantees the callee STILL rings on the 1st try!
    if (socket && !socket.connected) {
      try {
        socket.connect();
      } catch {
        // ignore
      }
    }

    const roomName = `call_${authUser._id}_${userToCall._id}_${Date.now()}`;
    const initialSpeaker = type === 'video';
    const useNativeEngine = isNativeCallEngineAvailable;

    if (useNativeEngine) {
      // Pure Native A1: open native ActiveCallActivity immediately at t=0ms!
      // Keep JS `callActive: false` so React Native `ActiveCallView` never mounts over it.
      startNativeOutgoingCall({
        roomName,
        peerId: userToCall._id,
        peerName: userToCall.fullName || 'Chatter Call',
        peerAvatar: userToCall.profilePic || '',
        callType: type,
        callerScreenshotPrivacy: userToCall.screenshotPrivacy !== false,
      });

      set({
        callActive: false,
        nativeCallActive: true,
        callAccepted: false,
        callEnded: false,
        roomName,
        preparedToken: null,
        preparedUrl: null,
        caller: userToCall._id,
        targetUser: userToCall,
        callType: type,
        isCaller: true,
        callStatus: 'calling',
      });
    } else {
      // Start Android Foreground Service (phoneCall|microphone|camera + WakeLock + WifiLock)
      // BEFORE activating WebRTC audio/mic so Android 14+ never silences capture in background/screen-off.
      if (Platform.OS === 'android') {
        startNativeCallForegroundService({
          callerName: userToCall.fullName || 'Chatter Call',
          callType: type,
          callStatus: 'calling',
          isMicMuted: false,
          hasCamera: type === 'video',
          connectedAtMs: 0,
        });
      }

      // Start LiveKit communication audio session (Bluetooth/headset/speaker/earpiece).
      // Stay in 'calling' (silent) until callee's device confirms receipt ('callRinging') -> 'ringing' + ringback.
      startLiveKitCallAudio(initialSpeaker, type === 'voice' && !initialSpeaker).catch(() => {});

      set({
        callActive: true,
        nativeCallActive: false,
        callAccepted: false,
        callEnded: false,
        roomName,
        preparedToken: null,
        preparedUrl: null,
        caller: userToCall._id,
        targetUser: userToCall,
        callType: type,
        isCaller: true,
        callStatus: 'calling',
        callDuration: 0,
        callConnectedAtMs: null,
        isMicMuted: false,
        isCameraOff: type === 'voice',
        isSpeakerOn: initialSpeaker,
        isMinimized: false,
        isSwapped: false,
        controlsVisible: true,
        facingMode: 'user',
        remoteHasVideo: false,
        remoteVideoMuted: false,
        remoteAudioMuted: false,
        audioBlocked: false,
        isReconnecting: false,
        localOnHold: false,
        remoteOnHold: false,
        preHoldMicMuted: false,
        preHoldCameraOff: false,
        localConnectionQuality: 'unknown',
      });

      // FaceTime/WhatsApp-style instant t=0ms local camera preview while calling/ringing!
      if (type === 'video') {
        callEngine.startOutgoingLocalPreview('user');
      }
    }

    const callPayload = {
      userToCall: userToCall._id,
      roomName,
      from: authUser._id,
      name: authUser.fullName,
      avatar: authUser.profilePic,
      callType: type,
      receiverName: userToCall.fullName,
    };

    const applyPeerPrivacy = (peerPrivacy: unknown) => {
      if (typeof peerPrivacy !== 'boolean') return;
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore
          .getState()
          .setPeerScreenshotPrivacy(String(userToCall._id), peerPrivacy);
      } catch {
        // ignore
      }
      if ((get().callActive || get().nativeCallActive) && get().roomName === roomName) {
        set((s) => ({
          targetUser: s.targetUser
            ? { ...s.targetUser, screenshotPrivacy: peerPrivacy }
            : s.targetUser,
        }));
      }
    };

    // 2. Fast-hedged dual-path call initiation (eliminates 1.4s zombie cellular CGNAT socket stalls!):
    // Try Socket.IO first; if no ACK arrives within 350ms (half-open cellular socket) or socket is
    // disconnected, immediately race idempotent POST /api/livekit/call over HTTPS and take whichever
    // resolves first!
    const initiateOverHttp = async (): Promise<any> => {
      try {
        const res = await axiosInstance.post('/livekit/call', callPayload, { timeout: 8000 });
        return res?.data || null;
      } catch (err: any) {
        return {
          ok: false,
          reason: 'network',
          message: err?.response?.data?.message || 'Could not reach server to place call',
        };
      }
    };

    const initiateFastHedged = (): Promise<any | null> =>
      new Promise((resolve) => {
        let settled = false;
        const finish = (val: any | null) => {
          if (settled) return;
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          resolve(val);
        };

        let hedgeTimer: ReturnType<typeof setTimeout> | null = null;

        if (!socket?.connected) {
          initiateOverHttp().then(finish);
          return;
        }

        let socketDone = false;
        let httpStarted = false;
        let httpDone = false;
        let lastFallbackErr: any = null;
        let networkGraceTimer: ReturnType<typeof setTimeout> | null = null;
        const isDefinitiveResult = (res: any) =>
          Boolean(
            res?.ok ||
              res?.reason === 'busy' ||
              res?.reason === 'offline' ||
              res?.reason === 'blocked' ||
              res?.reason === 'self' ||
              res?.reason === 'invalid'
          );
        const finishClean = (val: any | null) => {
          if (networkGraceTimer) {
            clearTimeout(networkGraceTimer);
            networkGraceTimer = null;
          }
          finish(val);
        };

        const startHttpHedge = () => {
          if (settled || httpStarted) return;
          if ((!get().callActive && !get().nativeCallActive) || get().roomName !== roomName) {
            finishClean(null);
            return;
          }
          httpStarted = true;
          initiateOverHttp().then((httpRes) => {
            httpDone = true;
            if (isDefinitiveResult(httpRes)) {
              finishClean(httpRes);
            } else {
              lastFallbackErr = httpRes;
              if (socketDone) {
                finishClean(httpRes);
              } else {
                // Never hang 45s on a half-open zombie socket when HTTP also hit a network error!
                networkGraceTimer = setTimeout(() => {
                  finishClean(lastFallbackErr || httpRes);
                }, 2500);
              }
            }
          });
        };

        // Healthy Socket.IO ACKs in ~50-180ms; if still silent at 350ms on cellular CGNAT,
        // launch idempotent HTTPS in parallel without waiting 1.4s!
        hedgeTimer = setTimeout(startHttpHedge, 350);

        socket.emit('callUser', callPayload, (ack: any) => {
          socketDone = true;
          if (isDefinitiveResult(ack)) {
            finishClean(ack);
            return;
          }
          if (!httpStarted) {
            startHttpHedge();
          } else if (httpDone) {
            finishClean(ack || lastFallbackErr);
          }
        });
      });

    const initiateDualPath = async () => {
      const result = await initiateFastHedged();

      if ((!get().callActive && !get().nativeCallActive) || get().roomName !== roomName) return;

      applyPeerPrivacy(result?.peerScreenshotPrivacy);

      if (result?.ok && result?.token && result?.url) {
        get().resolveCallCredentials(roomName, result.token, result.url);
      } else if (result?.ok) {
        get().resolveCallCredentials(roomName, null, null);
      } else {
        const reasonMsg =
          result?.reason === 'busy'
            ? 'User is busy on another call'
            : result?.message || 'Unable to connect call';
        stopCallSounds();
        if (get().nativeCallActive) {
          endNativeCall(false, result?.reason || 'failed');
          set({ nativeCallActive: false, roomName: null, callAccepted: false, callStatus: 'idle' });
        } else {
          get().leaveCall(false);
        }
        useToastStore.getState().showToast(reasonMsg, 'error');
      }
    };

    initiateDualPath().catch(() => {});

    if (!useNativeEngine) {
      const timeoutId = setTimeout(() => {
        if (!get().callAccepted && get().callActive && get().roomName === roomName) {
          useToastStore.getState().showToast('No answer', 'info');
          get().leaveCall(true);
        }
      }, 45000);

      set({ callTimeoutId: timeoutId });
    }
  },

  prewarmIncomingCall: (data) => {
    if (!data?.roomName || !data?.token || !data?.url) return;
    if (get().callActive || get().nativeCallActive) return;
    if (data.sentAt && Date.now() - Number(data.sentAt) > 90_000) return;

    const incomingType: 'voice' | 'video' =
      data.callType === 'voice' || data.callType === 'audio' ? 'voice' : 'video';
    warmCallPermissionCache(incomingType);

    if (preConnectExpiryTimer) {
      clearTimeout(preConnectExpiryTimer);
      preConnectExpiryTimer = null;
    }
    const targetRoom = String(data.roomName);
    preConnectExpiryTimer = setTimeout(() => {
      preConnectExpiryTimer = null;
      if (get().preConnectCall?.roomName === targetRoom && !get().callActive) {
        set({ preConnectCall: null });
      }
    }, 55_000);

    if (isNativeCallEngineAvailable) {
      prewarmNativeIncomingCall({
        callerId: data.from || '',
        callerName: data.name || 'Incoming Caller',
        callerAvatar: data.avatar || '',
        callType: incomingType,
        callId: targetRoom,
        token: String(data.token),
        url: String(data.url),
        signalToken: data.signalToken || null,
        sentAt: data.sentAt,
        callerScreenshotPrivacy: data.callerScreenshotPrivacy,
      });
    } else {
      callEngine.prewarmIncoming(targetRoom, String(data.url), String(data.token));
    }

    set({
      preConnectCall: {
        roomName: targetRoom,
        url: String(data.url),
        token: String(data.token),
        callType: incomingType,
      },
    });
  },

  clearPreConnectCall: (roomName) => {
    const cur = get().preConnectCall;
    if (!cur) return;
    if (roomName && cur.roomName !== roomName) return;
    if (preConnectExpiryTimer) {
      clearTimeout(preConnectExpiryTimer);
      preConnectExpiryTimer = null;
    }
    if (!get().callActive) {
      callEngine.teardown();
    }
    set({ preConnectCall: null });
  },

  syncNativeCallState: (event) => {
    if (event.active) {
      if (get().receivingCall) {
        stopCallSounds();
      }
      const mappedStatus: CallState['callStatus'] =
        event.status === 'calling' ||
        event.status === 'ringing' ||
        event.status === 'connecting' ||
        event.status === 'connected'
          ? event.status
          : 'connecting';
      set({
        nativeCallActive: true,
        callActive: false,
        receivingCall: false,
        roomName: event.roomName || get().roomName,
        caller: event.peerId || get().caller,
        callerName: event.peerName || get().callerName,
        callerAvatar: event.peerAvatar || get().callerAvatar,
        callType: event.callType,
        isCaller: event.isCaller,
        callAccepted: event.callAccepted,
        callStatus: mappedStatus,
      });
    } else if (get().nativeCallActive && (!event.roomName || !get().roomName || get().roomName === event.roomName)) {
      set({
        nativeCallActive: false,
        callAccepted: false,
        receivingCall: false,
        roomName: null,
        preparedToken: null,
        preparedUrl: null,
        pendingSignalToken: null,
        caller: null,
        callerName: '',
        callerAvatar: '',
        targetUser: null,
        callStatus: 'idle',
      });
    }
  },

  handleNativeCallEnded: (event) => {
    const { roomName, peerId, notifyRemote, reason } = event;
    const state = get();
    if (notifyRemote && peerId) {
      const socket = useAuthStore.getState().socket;
      if (socket?.connected) {
        socket.emit('endCall', { to: peerId, roomName: roomName || state.roomName || '' });
      }
    }
    const wasActiveForThisRoom =
      state.nativeCallActive && (!roomName || !state.roomName || state.roomName === roomName);
    if (wasActiveForThisRoom) {
      set({
        nativeCallActive: false,
        callAccepted: false,
        receivingCall: false,
        localOnHold: false,
        remoteOnHold: false,
        roomName: null,
        preparedToken: null,
        preparedUrl: null,
        pendingSignalToken: null,
        caller: null,
        callerName: '',
        callerAvatar: '',
        targetUser: null,
        callStatus: 'idle',
      });
    }
    if (wasActiveForThisRoom && reason === 'no_answer') {
      useToastStore.getState().showToast('No answer', 'info');
    } else if (wasActiveForThisRoom && reason === 'failed') {
      useToastStore.getState().showToast('Could not connect call', 'error');
    }
  },

  handleRemoteCallCancelled: (cancelledRoomName, forceIfConnecting = false) => {
    const { callActive, nativeCallActive, isCaller, callStatus, receivingCall, callAccepted, roomName, preConnectCall } = get();
    dismissIncomingCallNotifications();
    if (isNativeCallEngineAvailable) {
      handleNativeRemoteCancelled(cancelledRoomName || roomName, forceIfConnecting);
    }
    if (nativeCallActive && (!cancelledRoomName || !roomName || roomName === cancelledRoomName)) {
      // Never let a stale pre-accept `call_cancelled` wipe an already-accepted active native call
      if (!forceIfConnecting && callAccepted && !isCaller) {
        return;
      }
      set({
        nativeCallActive: false,
        roomName: null,
        callAccepted: false,
        receivingCall: false,
        localOnHold: false,
        remoteOnHold: false,
        callStatus: 'idle',
      });
      return;
    }

    if (preConnectCall && (!cancelledRoomName || preConnectCall.roomName === cancelledRoomName)) {
      get().clearPreConnectCall(cancelledRoomName);
    }

    // If callee is still ringing (and NOT currently mid-accept), dismiss cleanly
    if (receivingCall && !callActive && !callAccepted) {
      if (!cancelledRoomName || !roomName || roomName === cancelledRoomName) {
        stopCallSounds();
        callEngine.teardown();
        if (preConnectExpiryTimer) {
          clearTimeout(preConnectExpiryTimer);
          preConnectExpiryTimer = null;
        }
        set({
          receivingCall: false,
          preConnectCall: null,
          roomName: null,
          preparedToken: null,
          preparedUrl: null,
          pendingSignalToken: null,
          caller: null,
          callerName: '',
          callerAvatar: '',
          targetUser: null,
          callStatus: 'idle',
        });
      }
      return;
    }

    // Only tear down an active connecting call when explicitly confirmed ended by server (`forceIfConnecting`)
    // — prevents stale/delayed FCM cancel pushes from killing a call the user just answered!
    if (
      forceIfConnecting &&
      callActive &&
      !isCaller &&
      callStatus !== 'connected' &&
      (!cancelledRoomName || !roomName || roomName === cancelledRoomName)
    ) {
      stopCallSounds();
      get().leaveCall(false);
      useToastStore.getState().showToast('Call ended', 'info');
    }
  },

  receivePushCall: async (data, autoAccept = false) => {
    if (!data?.roomName || !data?.from) return;

    // Ignore stale unaccepted call pushes older than 90s; never drop an explicit user accept action
    if (!autoAccept && data.sentAt && Date.now() - Number(data.sentAt) > 90_000) {
      dismissIncomingCallNotifications();
      get().clearPreConnectCall(data.roomName);
      useToastStore.getState().showToast('Missed call from ' + (data.name || 'User'), 'info');
      return;
    }

    const { callActive, nativeCallActive, receivingCall, roomName } = get();
    if ((callActive || nativeCallActive) && roomName === data.roomName) {
      return;
    }
    if ((callActive || nativeCallActive) && roomName && roomName !== data.roomName && !autoAccept) {
      const liveSocket = useAuthStore.getState().socket;
      if (liveSocket?.connected && data.from) {
        liveSocket.emit('userBusy', { to: data.from, roomName: data.roomName });
      }
      return;
    }
    if (!autoAccept && receivingCall && roomName === data.roomName) {
      return;
    }
    if (!autoAccept && receivingCall && roomName && roomName !== data.roomName) {
      const liveSocket = useAuthStore.getState().socket;
      if (liveSocket?.connected && data.from) {
        liveSocket.emit('userBusy', { to: data.from, roomName: data.roomName });
      }
      return;
    }

    if (typeof data.callerScreenshotPrivacy === 'boolean' && data.from) {
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore
          .getState()
          .setPeerScreenshotPrivacy(String(data.from), data.callerScreenshotPrivacy);
      } catch {
        // ignore
      }
    }

    const incomingType: 'voice' | 'video' =
      data.callType === 'voice' || data.callType === 'audio' ? 'voice' : 'video';
    if (!autoAccept) {
      warmCallPermissionCache(incomingType);
    }

    Keyboard.dismiss();
    set({
      receivingCall: !autoAccept,
      // When autoAccept is true, keep preConnectCall alive until answerCall() atomically sets
      // callActive: true — otherwise shouldKeepEngineAlive would flash false and tear down the pre-connected room!
      preConnectCall: autoAccept ? get().preConnectCall : null,
      roomName: data.roomName,
      preparedToken: data.token || null,
      preparedUrl: data.url || null,
      pendingSignalToken: data.signalToken || null,
      caller: data.from,
      callerName: data.name || 'Incoming Caller',
      callerAvatar: data.avatar || '',
      callType: incomingType,
      targetUser: {
        _id: data.from,
        fullName: data.name || 'Incoming Caller',
        profilePic: data.avatar || '',
        ...(typeof data.callerScreenshotPrivacy === 'boolean'
          ? { screenshotPrivacy: data.callerScreenshotPrivacy }
          : {}),
      },
      callStatus: 'ringing',
    });

    if (autoAccept) {
      if (isNativeCallEngineAvailable) {
        acceptNativeIncomingCall({
          callerId: data.from,
          callerName: data.name || 'Incoming Caller',
          callerAvatar: data.avatar || '',
          callType: incomingType,
          callId: data.roomName,
          token: data.token || null,
          url: data.url || null,
          signalToken: data.signalToken || null,
          sentAt: data.sentAt,
          callerScreenshotPrivacy: data.callerScreenshotPrivacy,
        });
        set({
          receivingCall: false,
          callActive: false,
          nativeCallActive: true,
          callAccepted: true,
          callStatus: 'connecting',
        });
      } else {
        await get().answerCall();
      }
    } else {
      if (data.token && data.url && data.roomName) {
        if (isNativeCallEngineAvailable) {
          prewarmNativeIncomingCall({
            callerId: data.from,
            callerName: data.name || 'Incoming Caller',
            callerAvatar: data.avatar || '',
            callType: incomingType,
            callId: String(data.roomName),
            token: String(data.token),
            url: String(data.url),
            signalToken: data.signalToken || null,
            sentAt: data.sentAt,
            callerScreenshotPrivacy: data.callerScreenshotPrivacy,
          });
        } else {
          callEngine.prewarmIncoming(String(data.roomName), String(data.url), String(data.token));
        }
      }
      const liveSocket = useAuthStore.getState().socket;
      if (liveSocket?.connected && data.from) {
        liveSocket.emit('callRinging', { to: data.from, roomName: data.roomName || '' });
      }
      if (!areNotificationsMuted()) {
        playRingtone();
      }
    }
  },

  answerCall: async () => {
    stopCallSounds();
    Keyboard.dismiss();

    const { roomName, caller, callerName, callerAvatar, callType, preparedToken, preparedUrl, pendingSignalToken, targetUser } = get();
    if (!roomName) return;

    // Pure Native A1 fast-path: ensure RECORD_AUDIO is granted BEFORE launching ActiveCallActivity/FGS
    // so Android 14-16 grants FOREGROUND_SERVICE_TYPE_MICROPHONE on the very first startForeground!
    if (isNativeCallEngineAvailable && caller) {
      const hasPerm = Platform.OS === 'android' ? await hasCallPermissions(callType) : true;
      if (!hasPerm) {
        const perm = await requestCallPermissions(callType);
        if (!perm.granted) {
          showPermissionAlert(perm, `answer this ${callType} call`);
          return;
        }
      }
      grantedCallPermCache.voice = true;
      if (callType === 'video') grantedCallPermCache.video = true;

      const socket = useAuthStore.getState().socket;
      if (socket?.connected) {
        socket.emit('answerCall', { to: caller, roomName });
      }
      acceptNativeIncomingCall({
        callerId: caller,
        callerName: callerName || targetUser?.fullName || 'Incoming Caller',
        callerAvatar: callerAvatar || targetUser?.profilePic || '',
        callType,
        callId: roomName,
        token: preparedToken,
        url: preparedUrl,
        signalToken: pendingSignalToken,
        callerScreenshotPrivacy: targetUser?.screenshotPrivacy !== false,
      });
      set({
        receivingCall: false,
        callActive: false,
        nativeCallActive: true,
        callAccepted: true,
        callStatus: 'connecting',
      });
      return;
    }

    dismissIncomingCallNotifications();

    // Mark callAccepted synchronously BEFORE async permission checks so our own server's
    // `callHandledElsewhere` event can NEVER wipe roomName while we're awaiting permissions!
    set({ callAccepted: true });

    const socket = useAuthStore.getState().socket;

    // Immediately notify caller at 0ms (don't wait for Android permission bridge round-trip!)
    if (socket?.connected) {
      socket.emit('answerCall', { to: caller, roomName });
    } else {
      if (caller) {
        axiosInstance
          .post('/livekit/signal', {
            action: 'accept',
            callerId: caller,
            roomName,
            ...(pendingSignalToken ? { signalToken: pendingSignalToken } : {}),
          })
          .then((res) => {
            if (res?.data?.ended && get().roomName === roomName) {
              get().handleRemoteCallCancelled(roomName, true);
            }
          })
          .catch(() => {});
      }
      if (socket) {
        socket.once('connect', () => {
          if (get().callActive && get().roomName === roomName) {
            socket.emit('answerCall', { to: caller, roomName });
          }
        });
      }
    }

    const initialSpeaker = callType === 'video';
    const currentTargetName = get().targetUser?.fullName || get().callerName || 'Chatter Call';

    // Pre-start AudioSession in parallel with async Android permission check (saves ~80-120ms on cold start!)
    cancelPendingStopLiveKitCallAudio();
    startLiveKitCallAudio(initialSpeaker, callType === 'voice' && !initialSpeaker).catch(() => {});

    // Fast-path: skip async permission bridge round-trip when already granted in this session (0ms!)
    const alreadyGranted = grantedCallPermCache[callType] || (await hasCallPermissions(callType));
    if (alreadyGranted) {
      grantedCallPermCache.voice = true;
      if (callType === 'video') grantedCallPermCache.video = true;
    } else {
      if (Platform.OS === 'android' && AppState.currentState !== 'active') {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            sub.remove();
            resolve();
          };
          const sub = AppState.addEventListener('change', (s) => {
            if (s === 'active') finish();
          });
          const timer = setTimeout(finish, 750);
        });
      }

      const perm = await requestCallPermissions(callType);
      if (!perm.granted) {
        if (preConnectExpiryTimer) {
          clearTimeout(preConnectExpiryTimer);
          preConnectExpiryTimer = null;
        }
        stopLiveKitCallAudio();
        set({ preConnectCall: null, receivingCall: false, callAccepted: false, callStatus: 'idle' });
        showPermissionAlert(perm, `join this ${callType} call`);
        return;
      }
      grantedCallPermCache.voice = true;
      if (callType === 'video') grantedCallPermCache.video = true;
    }

    if (Platform.OS === 'android') {
      startNativeCallForegroundService({
        callerName: currentTargetName,
        callType,
        callStatus: 'connecting',
        isMicMuted: false,
        hasCamera: callType === 'video',
        connectedAtMs: 0,
      });
    }

    if (preConnectExpiryTimer) {
      clearTimeout(preConnectExpiryTimer);
      preConnectExpiryTimer = null;
    }

    const prevTimeout = get().callTimeoutId;
    if (prevTimeout) clearTimeout(prevTimeout);

    // Callee connect watchdog (22s): tolerates slow 4G cold starts, and double-checks authoritative
    // server state before giving up so we never kill an active slow handshake.
    const calleeConnectWatchdog = setTimeout(async () => {
      const live = get();
      if (!live.callActive || live.isCaller || live.roomName !== roomName || live.callStatus === 'connected') {
        return;
      }
      try {
        const res = await axiosInstance.get('/livekit/call-state', {
          params: { roomName },
          timeout: 3000,
        });
        if (res?.data?.exists && res?.data?.active) {
          // Call is still alive on server -> give 10s final grace for media ICE to finish
          const finalWatchdog = setTimeout(() => {
            const cur = get();
            if (cur.callActive && !cur.isCaller && cur.roomName === roomName && cur.callStatus !== 'connected') {
              useToastStore.getState().showToast('Call ended', 'info');
              cur.leaveCall(false);
            }
          }, 10_000);
          set({ callTimeoutId: finalWatchdog });
          return;
        }
      } catch {
        // Fall through to end
      }
      const after = get();
      if (after.callActive && !after.isCaller && after.roomName === roomName && after.callStatus !== 'connected') {
        useToastStore.getState().showToast('Call ended', 'info');
        after.leaveCall(false);
      }
    }, 22_000);

    set({
      callAccepted: true,
      callActive: true,
      receivingCall: false,
      preConnectCall: null,
      callStatus: 'connecting',
      callDuration: 0,
      callConnectedAtMs: null,
      callTimeoutId: calleeConnectWatchdog,
      isCaller: false,
      isMicMuted: false,
      isCameraOff: callType === 'voice',
      isSpeakerOn: initialSpeaker,
      isMinimized: false,
      isSwapped: false,
      controlsVisible: true,
      facingMode: 'user',
      remoteHasVideo: false,
      remoteVideoMuted: false,
      remoteAudioMuted: false,
      audioBlocked: false,
      isReconnecting: false,
      localOnHold: false,
      remoteOnHold: false,
      preHoldMicMuted: false,
      preHoldCameraOff: false,
      localConnectionQuality: 'unknown',
    });

    // Ensure LiveKit token & URL are present (duration timer begins once media track connects)
    await get().resolveCallCredentials(roomName, preparedToken, preparedUrl);
  },

  rejectCall: (callerIdOverride, roomNameOverride) => {
    stopCallSounds();
    dismissIncomingCallNotifications();

    const targetCaller = callerIdOverride || get().caller;
    const resolvedRoom = roomNameOverride || get().roomName;
    const { pendingSignalToken } = get();
    if (isNativeCallEngineAvailable) {
      handleNativeRemoteCancelled(resolvedRoom);
    }
    const socket = useAuthStore.getState().socket;

    if (targetCaller) {
      if (socket?.connected) {
        socket.emit('rejectCall', { to: targetCaller, ...(resolvedRoom ? { roomName: resolvedRoom } : {}) });
      } else {
        set({ pendingDecline: { callerId: targetCaller, roomName: resolvedRoom || null } });
        axiosInstance
          .post('/livekit/signal', {
            action: 'decline',
            callerId: targetCaller,
            roomName: resolvedRoom || '',
            ...(pendingSignalToken ? { signalToken: pendingSignalToken } : {}),
          })
          .then(() => {
            const cur = get().pendingDecline;
            if (cur && cur.callerId === targetCaller && cur.roomName === (resolvedRoom || null)) {
              set({ pendingDecline: null });
            }
          })
          .catch(() => {});
      }
    }

    if (preConnectExpiryTimer) {
      clearTimeout(preConnectExpiryTimer);
      preConnectExpiryTimer = null;
    }

    callEngine.teardown();

    set({
      receivingCall: false,
      preConnectCall: null,
      roomName: null,
      preparedToken: null,
      preparedUrl: null,
      pendingSignalToken: null,
      caller: null,
      callerName: '',
      callerAvatar: '',
      targetUser: null,
      callStatus: 'idle',
    });
  },

  leaveCall: (emitEvent = true) => {
    const {
      caller,
      roomName,
      callDuration,
      callConnectedAtMs,
      callActive,
      nativeCallActive,
      receivingCall,
      callTimeoutId,
      timerIntervalId,
      bridgeCommandHandler,
    } = get();

    // If a Pure Native Android call is active, route teardown cleanly through NativeLiveKitEngine
    // instead of stopping CallForegroundService out from under Kotlin!
    if (nativeCallActive && !callActive) {
      endNativeCall(emitEvent, 'ended');
      set({
        nativeCallActive: false,
        roomName: null,
        preparedToken: null,
        preparedUrl: null,
        pendingSignalToken: null,
        preConnectCall: null,
        localOnHold: false,
        remoteOnHold: false,
        receivingCall: false,
        caller: null,
        callerName: '',
        callerAvatar: '',
        targetUser: null,
        callAccepted: false,
        callStatus: 'idle',
      });
      return;
    }

    const shouldPlayEndTone = callActive || receivingCall;

    stopCallSounds();
    dismissIncomingCallNotifications();

    if (shouldPlayEndTone) {
      playEndCallTone();
    }

    if (Platform.OS === 'android') {
      stopNativeCallForegroundService();
    }
    setProximityEnabled(false);
    if (shouldPlayEndTone) {
      // Cancelable delayed stop lets the 340ms hangup chime play cleanly while never racing a rapid retry!
      scheduleStopLiveKitCallAudio(420);
    } else {
      stopLiveKitCallAudio().catch(() => {});
    }
    updateNativeCallPipState({
      active: false,
      callType: 'video',
      isMicMuted: false,
      isCameraOff: false,
    });

    const socket = useAuthStore.getState().socket;

    if (callTimeoutId) clearTimeout(callTimeoutId);
    if (timerIntervalId) clearInterval(timerIntervalId);

    callEngine.teardown();
    if (bridgeCommandHandler) {
      try {
        bridgeCommandHandler({ type: 'DISCONNECT' });
      } catch {
        // safe fallback
      }
    }

    if (emitEvent && callActive && socket && caller) {
      const exactDurationSec = callConnectedAtMs
        ? Math.max(1, Math.round((Date.now() - callConnectedAtMs) / 1000))
        : callDuration;
      socket.emit('endCall', {
        to: caller,
        ...(roomName ? { roomName } : {}),
        ...(exactDurationSec > 0 ? { durationSec: exactDurationSec } : {}),
      });
    }

    if (preConnectExpiryTimer) {
      clearTimeout(preConnectExpiryTimer);
      preConnectExpiryTimer = null;
    }

    set({
      roomName: null,
      preparedToken: null,
      preparedUrl: null,
      pendingSignalToken: null,
      preConnectCall: null,
      remoteHasVideo: false,
      remoteVideoMuted: false,
      remoteAudioMuted: false,
      audioBlocked: false,
      isReconnecting: false,
      localOnHold: false,
      remoteOnHold: false,
      preHoldMicMuted: false,
      preHoldCameraOff: false,
      localConnectionQuality: 'unknown',
      receivingCall: false,
      caller: null,
      callerName: '',
      callerAvatar: '',
      targetUser: null,
      callAccepted: false,
      callEnded: true,
      callActive: false,
      callStatus: 'idle',
      isMicMuted: false,
      isCameraOff: false,
      isSpeakerOn: true,
      isMinimized: false,
      isSystemPip: false,
      isSwapped: false,
      controlsVisible: true,
      facingMode: 'user',
      callDuration: 0,
      callConnectedAtMs: null,
      callTimeoutId: null,
      timerIntervalId: null,
    });

    setTimeout(() => {
      set({ callEnded: false });
    }, 1500);
  },

  toggleMic: async () => {
    const { isMicMuted, nativeCallActive, callActive, bridgeCommandHandler } = get();
    if (nativeCallActive && !callActive) {
      toggleNativeCallMic();
      return;
    }
    const nextMuted = !isMicMuted;

    if (!nextMuted) {
      const perm = await requestCallPermissions('voice');
      if (!perm.granted) {
        showPermissionAlert(perm, 'use the microphone');
        return;
      }
    }

    set({ isMicMuted: nextMuted });
    callEngine.setMic(nextMuted);
    bridgeCommandHandler?.({ type: 'SET_MIC', muted: nextMuted });
  },

  toggleCamera: async () => {
    const { isCameraOff, bridgeCommandHandler, callActive, callType, isSpeakerOn } = get();
    const nextCameraOff = !isCameraOff;

    // Request Android CAMERA permission before turning on camera during a voice-started call
    if (!nextCameraOff) {
      const perm = await requestCallPermissions('video');
      if (!perm.granted) {
        showPermissionAlert(perm, 'turn on video');
        return;
      }
    }

    const nextCallType = !nextCameraOff ? 'video' : callType;
    const nextSpeaker = !nextCameraOff ? true : isSpeakerOn;

    if (callActive) {
      if (!nextCameraOff) {
        setLiveKitSpeakerphoneOn(true).catch(() => {});
        setProximityEnabled(false);
        // Immediately upgrade Android FGS type mask to include CAMERA once permission is granted
        if (Platform.OS === 'android') {
          const { targetUser, callerName, callStatus, isMicMuted, callConnectedAtMs } = get();
          startNativeCallForegroundService({
            callerName: targetUser?.fullName || callerName || 'Chatter Call',
            callType: nextCallType,
            callStatus,
            isMicMuted,
            hasCamera: true,
            connectedAtMs: callConnectedAtMs || 0,
          });
        }
      } else {
        setProximityEnabled(nextCallType === 'voice' && !nextSpeaker);
      }
    }

    set({
      isCameraOff: nextCameraOff,
      callType: nextCallType,
      isSpeakerOn: nextSpeaker,
    });
    callEngine.setCamera(!nextCameraOff);
    bridgeCommandHandler?.({ type: 'SET_CAMERA', enabled: !nextCameraOff });
  },

  toggleSpeaker: () => {
    const { isSpeakerOn, callActive, callType, isMinimized, isSystemPip } = get();
    const nextSpeaker = !isSpeakerOn;
    setLiveKitSpeakerphoneOn(nextSpeaker).catch(() => {});
    if (callActive) {
      setProximityEnabled(callType === 'voice' && !nextSpeaker && !isMinimized && !isSystemPip);
    }
    set({ isSpeakerOn: nextSpeaker });
  },

  toggleSwap: () => {
    const { isSwapped, bridgeCommandHandler } = get();
    const next = !isSwapped;
    set({ isSwapped: next });
    bridgeCommandHandler?.({ type: 'SET_SWAPPED', swapped: next });
  },

  setMinimized: (minimized) => {
    const { callActive, callType, isSpeakerOn, isSystemPip, bridgeCommandHandler } = get();
    if (callActive) {
      // Disable ear proximity sensor while minimized so user can text freely in chat!
      setProximityEnabled(callType === 'voice' && !isSpeakerOn && !minimized && !isSystemPip);
    }
    set({
      isMinimized: minimized,
      controlsVisible: true,
    });
    bridgeCommandHandler?.({ type: 'SET_MINIMIZED', minimized });
  },

  setSystemPip: (inPip) => {
    const { callActive, callType, isSpeakerOn, isMinimized } = get();
    if (callActive) {
      setProximityEnabled(callType === 'voice' && !isSpeakerOn && !isMinimized && !inPip);
    }
    set({ isSystemPip: inPip });
  },

  setControlsVisible: (visible) => {
    set({ controlsVisible: visible });
    get().bridgeCommandHandler?.({ type: 'SET_CONTROLS_VISIBLE', visible });
  },

  setLocalCallHold: (onHold) => {
    const {
      callActive,
      nativeCallActive,
      callType,
      isSpeakerOn,
      isMinimized,
      isSystemPip,
      localOnHold,
      isMicMuted,
      isCameraOff,
      preHoldMicMuted,
      preHoldCameraOff,
      caller,
      roomName,
      bridgeCommandHandler,
    } = get();
    if ((!callActive && !nativeCallActive) || localOnHold === onHold) return;

    const socket = useAuthStore.getState().socket;

    // Pure Native Android calls handle local mic/speaker/camera mute inside Kotlin NativeLiveKitEngine;
    // JS still mirrors `localOnHold` and emits Socket.IO `callHold` so web/mobile peers see "On hold".
    if (nativeCallActive && !callActive) {
      set({ localOnHold: onHold });
      if (socket?.connected && caller) {
        socket.emit('callHold', { to: caller, roomName: roomName || '', onHold });
      }
      return;
    }

    if (onHold) {
      set({
        localOnHold: true,
        preHoldMicMuted: isMicMuted,
        preHoldCameraOff: isCameraOff,
        isMicMuted: true,
        isCameraOff: true,
      });
      callEngine.setMic(true);
      callEngine.setRemoteAudioPausedForHold(true);
      stopLiveKitCallAudio().catch(() => {});
      bridgeCommandHandler?.({ type: 'SET_MIC', muted: true });
      if (!isCameraOff && callType === 'video') {
        callEngine.setCamera(false);
        bridgeCommandHandler?.({ type: 'SET_CAMERA', enabled: false });
      }
      if (socket?.connected && caller) {
        socket.emit('callHold', { to: caller, roomName: roomName || '', onHold: true });
      }
    } else {
      set({
        localOnHold: false,
        isMicMuted: preHoldMicMuted,
        isCameraOff: preHoldCameraOff,
      });
      // Force-restart Android AudioSession & speaker routing (a finished GSM/VoIP call resets AudioManager to MODE_NORMAL)
      startLiveKitCallAudio(
        isSpeakerOn,
        callType === 'voice' && !isSpeakerOn && !isMinimized && !isSystemPip,
        true
      )
        .then(() => {
          callEngine.setRemoteAudioPausedForHold(false);
          return setLiveKitSpeakerphoneOn(isSpeakerOn);
        })
        .catch(() => {
          callEngine.setRemoteAudioPausedForHold(false);
        });
      callEngine.setMic(preHoldMicMuted);
      bridgeCommandHandler?.({ type: 'SET_MIC', muted: preHoldMicMuted });
      if (!preHoldCameraOff && callType === 'video') {
        callEngine.setCamera(true);
        bridgeCommandHandler?.({ type: 'SET_CAMERA', enabled: true });
      }
      if (socket?.connected && caller) {
        socket.emit('callHold', { to: caller, roomName: roomName || '', onHold: false });
      }
    }
  },

  returnToActiveCall: () => {
    const { nativeCallActive, callActive } = get();
    if (nativeCallActive) {
      reopenNativeCallUi();
    } else if (callActive) {
      get().setMinimized(false);
    }
  },

  switchCamera: async () => {
    const { facingMode, isCameraOff, bridgeCommandHandler } = get();
    if (isCameraOff) return;
    const nextFacing = facingMode === 'user' ? 'environment' : 'user';
    set({ facingMode: nextFacing });
    callEngine.switchCamera(nextFacing);
    bridgeCommandHandler?.({ type: 'SWITCH_CAMERA', facingMode: nextFacing });
  },
}));
