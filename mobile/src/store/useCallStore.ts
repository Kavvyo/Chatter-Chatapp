import { AppState, Keyboard, Linking, Platform } from 'react-native';
import { create } from 'zustand';
import { Socket } from 'socket.io-client';
import { useAuthStore } from './useAuthStore';
import { useToastStore } from './useToastStore';
import { playRingtone, playEndCallTone, stopCallSounds } from '../lib/sound';
import { hasCallPermissions, requestCallPermissions, type CallPermissionResult } from '../lib/permissions';
import { axiosInstance } from '../lib/axios';
import {
  areNotificationsMuted,
  dismissIncomingCallNotifications,
  presentIncomingCallLocalNotification,
  shouldDisguiseCallsAsNotes,
} from '../lib/notifications';
import { isChatterForegroundVisible } from './usePrivacyStore';
import {
  acceptNativeIncomingCall,
  dismissIncomingCallUi,
  endNativeCall,
  getNativeCallState,
  handleNativeCallHandledElsewhere,
  handleNativeRemoteCancelled,
  isNativeCallEngineAvailable,
  prewarmNativeIncomingCall,
  reopenNativeCallUi,
  setNativeCallCredentials,
  setNativeCallStatus,
  setNativeRemoteCallHold,
  showNativeIncomingCallUi,
  startNativeOutgoingCall,
  toggleNativeCallMic,
  type NativeCallEndedEvent,
  type NativeCallStateEvent,
} from '../lib/callPush';

export interface CallTargetUser {
  _id: string;
  fullName: string;
  profilePic?: string;
  screenshotPrivacy?: boolean;
}

export interface IncomingPushCallData {
  from: string;
  name?: string;
  avatar?: string;
  callType?: 'voice' | 'video' | 'audio';
  roomName: string;
  token?: string;
  url?: string;
  signalToken?: string;
  sentAt?: number;
  callerScreenshotPrivacy?: boolean;
}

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

interface CallState {
  callActive: boolean;
  nativeCallActive: boolean;
  receivingCall: boolean;
  incomingHandoffVisible: boolean;
  callAccepted: boolean;
  isCaller: boolean;
  callType: 'voice' | 'video';
  callStatus: string;
  roomName: string | null;
  caller: string | null;
  callerName: string;
  callerAvatar: string;
  callerScreenshotPrivacy: boolean;
  targetUser: CallTargetUser | null;
  preparedToken: string | null;
  preparedUrl: string | null;
  pendingSignalToken: string | null;
  pendingDecline: { callerId: string; roomName: string | null } | null;
  isMicMuted: boolean;
  isCameraOff: boolean;
  isSpeakerOn: boolean;
  localOnHold: boolean;
  remoteOnHold: boolean;
  connectedAtMs: number;

  initializeSocketListeners: (socket: Socket) => void;
  uninitializeSocketListeners: () => void;
  callUser: (userToCall: CallTargetUser, type: 'voice' | 'video') => Promise<void>;
  answerCall: () => Promise<void>;
  rejectCall: (explicitCallerId?: string, explicitRoomName?: string | null) => void;
  leaveCall: (notifyRemote?: boolean) => void;
  toggleMic: () => void;
  returnToActiveCall: () => void;
  setLocalCallHold: (onHold: boolean) => void;
  receivePushCall: (data: IncomingPushCallData, autoAccept?: boolean) => void;
  prewarmIncomingCall: (data: IncomingPushCallData) => void;
  clearPreConnectCall: (roomName?: string | null) => void;
  handleRemoteCallCancelled: (roomName?: string | null, forceEnded?: boolean) => void;
  syncNativeCallState: (event: NativeCallStateEvent) => void;
  handleNativeCallEnded: (event: NativeCallEndedEvent) => void;
  hydrateNativeCallState: () => Promise<void>;
  reconcileActiveCallOnSocketReconnect: () => Promise<void>;
  resetCallState: () => void;
}

let boundSocket: Socket | null = null;
let incomingRingTimeout: ReturnType<typeof setTimeout> | null = null;
let handoffTimer: ReturnType<typeof setTimeout> | null = null;
let outgoingCallInFlight = false;
let callGeneration = 0;

function clearIncomingRingTimeout() {
  if (incomingRingTimeout) {
    clearTimeout(incomingRingTimeout);
    incomingRingTimeout = null;
  }
}

function clearHandoffTimer() {
  if (handoffTimer) {
    clearTimeout(handoffTimer);
    handoffTimer = null;
  }
}

function normalizeCallType(raw?: string | null): 'voice' | 'video' {
  return raw === 'voice' || raw === 'audio' ? 'voice' : 'video';
}

function sendHttpSignalFallback(
  action: 'accept' | 'decline' | 'busy' | 'ringing' | 'end',
  roomName: string | null,
  signalToken: string | null,
  extra: Record<string, any> = {}
) {
  if (!roomName) return;
  axiosInstance
    .post(
      '/livekit/signal',
      {
        action,
        roomName,
        ...(signalToken ? { signalToken } : {}),
        ...extra,
      },
      { timeout: 6000 }
    )
    .catch(() => {});
}

const INITIAL_CALL_STATE = {
  callActive: false,
  nativeCallActive: false,
  receivingCall: false,
  incomingHandoffVisible: false,
  callAccepted: false,
  isCaller: false,
  callType: 'video' as const,
  callStatus: 'idle',
  roomName: null as string | null,
  caller: null as string | null,
  callerName: '',
  callerAvatar: '',
  callerScreenshotPrivacy: true,
  targetUser: null as CallTargetUser | null,
  preparedToken: null as string | null,
  preparedUrl: null as string | null,
  pendingSignalToken: null as string | null,
  pendingDecline: null as { callerId: string; roomName: string | null } | null,
  isMicMuted: false,
  isCameraOff: false,
  isSpeakerOn: false,
  localOnHold: false,
  remoteOnHold: false,
  connectedAtMs: 0,
};

export const useCallStore = create<CallState>((set, get) => ({
  ...INITIAL_CALL_STATE,

  resetCallState: () => {
    clearIncomingRingTimeout();
    clearHandoffTimer();
    outgoingCallInFlight = false;
    stopCallSounds();
    dismissIncomingCallNotifications().catch(() => {});
    if (get().nativeCallActive) {
      endNativeCall(true, 'logout');
    } else {
      dismissIncomingCallUi(null);
    }
    set({ ...INITIAL_CALL_STATE });
  },

  hydrateNativeCallState: async () => {
    if (!isNativeCallEngineAvailable) return;
    const snap = await getNativeCallState();
    if (snap) {
      get().syncNativeCallState(snap);
    }
  },

  returnToActiveCall: () => {
    if (get().nativeCallActive) {
      reopenNativeCallUi();
    }
  },

  toggleMic: () => {
    if (get().nativeCallActive) {
      toggleNativeCallMic();
    }
  },

  setLocalCallHold: (onHold: boolean) => {
    const state = get();
    set({ localOnHold: onHold });
    const socket = useAuthStore.getState().socket;
    const peerId = state.isCaller ? state.targetUser?._id : state.caller;
    if (socket?.connected && peerId && state.roomName) {
      socket.emit('callHold', {
        to: peerId,
        roomName: state.roomName,
        onHold: Boolean(onHold),
      });
    }
  },

  prewarmIncomingCall: (data) => {
    if (!data?.from || !data?.roomName) return;
    const state = get();
    if (state.nativeCallActive || state.callActive) return;

    const callType = normalizeCallType(data.callType);
    if (isNativeCallEngineAvailable) {
      prewarmNativeIncomingCall({
        callerId: data.from,
        callerName: data.name || 'Incoming Caller',
        callerAvatar: data.avatar || '',
        callType,
        callId: data.roomName,
        token: data.token || '',
        url: data.url || '',
        signalToken: data.signalToken || '',
        sentAt: data.sentAt || Date.now(),
        callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
      });
    }

    if (!state.receivingCall || state.roomName === data.roomName) {
      set({
        roomName: data.roomName,
        preparedToken: data.token || state.preparedToken,
        preparedUrl: data.url || state.preparedUrl,
        pendingSignalToken: data.signalToken || state.pendingSignalToken,
      });
    }
  },

  clearPreConnectCall: (roomName) => {
    const state = get();
    if (!roomName || state.roomName === roomName) {
      dismissIncomingCallUi(roomName || state.roomName);
    }
  },

  callUser: async (userToCall, type) => {
    if (!userToCall?._id) return;
    const state = get();
    if (state.nativeCallActive || state.callActive || state.receivingCall || outgoingCallInFlight) {
      if (state.nativeCallActive) {
        reopenNativeCallUi();
      } else {
        useToastStore.getState().showToast('You are already in a call.', 'info');
      }
      return;
    }

    if (!isNativeCallEngineAvailable) {
      useToastStore.getState().showToast('Native call engine is unavailable in this build.', 'error');
      return;
    }

    const authUser = useAuthStore.getState().authUser;
    if (!authUser?._id) return;

    outgoingCallInFlight = true;
    const myGen = ++callGeneration;
    try {
      Keyboard.dismiss();
      const perm = await requestCallPermissions(type);
      if (!perm.granted) {
        showPermissionAlert(perm, `make a ${type} call`);
        return;
      }

      if (myGen !== callGeneration) return;
      const roomName = `call_${authUser._id}_${userToCall._id}_${Date.now()}`;
      const callerPrivacy = userToCall.screenshotPrivacy !== false;

      // Launch native ActiveCallActivity + FGS + ringback immediately (0ms perceived latency)
      startNativeOutgoingCall({
        roomName,
        peerId: userToCall._id,
        peerName: userToCall.fullName || 'Chatter Call',
        peerAvatar: userToCall.profilePic || '',
        callType: type,
        callerScreenshotPrivacy: callerPrivacy,
      });

      set({
        nativeCallActive: true,
        callActive: false,
        receivingCall: false,
        incomingHandoffVisible: false,
        callAccepted: false,
        isCaller: true,
        callType: type,
        callStatus: 'calling',
        roomName,
        targetUser: userToCall,
        caller: null,
        callerName: '',
        callerAvatar: '',
        callerScreenshotPrivacy: callerPrivacy,
        isMicMuted: false,
        isCameraOff: type === 'voice',
        isSpeakerOn: type === 'video',
        localOnHold: false,
        remoteOnHold: false,
        connectedAtMs: 0,
      });

      const callPayload = {
        userToCall: userToCall._id,
        roomName,
        callType: type,
        name: authUser.fullName || 'User',
        avatar: authUser.profilePic || '',
        receiverName: userToCall.fullName || 'User',
      };

      const socket = useAuthStore.getState().socket;
      let data: any = null;

      if (socket?.connected) {
        data = await new Promise<any>((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve(null);
            }
          }, 3500);
          socket.emit('callUser', callPayload, (ack: any) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(ack || null);
            }
          });
        });
      }

      if (myGen !== callGeneration || get().roomName !== roomName || !get().nativeCallActive) {
        return;
      }

      if (!data || (!data.ok && !data.reason)) {
        const res = await axiosInstance.post('/livekit/call', callPayload, { timeout: 12000 });
        data = res.data || {};
      }

      if (myGen !== callGeneration || get().roomName !== roomName || !get().nativeCallActive) {
        return;
      }

      if (data.ok === false || !data.token || !data.url) {
        const reason = data.reason || 'failed';
        const msg =
          reason === 'busy'
            ? 'User is busy on another call'
            : data.message || 'Could not start call. Please check your connection.';
        if (get().nativeCallActive) {
          endNativeCall(false, reason);
        }
        set({ ...INITIAL_CALL_STATE });
        if (reason !== 'cancelled') {
          useToastStore.getState().showToast(msg, reason === 'busy' ? 'info' : 'error');
        }
        return;
      }

      if (typeof data.peerScreenshotPrivacy === 'boolean') {
        set({ callerScreenshotPrivacy: data.peerScreenshotPrivacy });
      }
      setNativeCallCredentials(roomName, String(data.url), String(data.token));
      if (data.signalToken) {
        set({ pendingSignalToken: String(data.signalToken) });
      }
    } catch (err: any) {
      const msg =
        err?.response?.data?.message ||
        err?.message ||
        'Could not start call. Please check your connection.';
      if (get().nativeCallActive) {
        endNativeCall(false, 'failed');
      }
      set({ ...INITIAL_CALL_STATE });
      useToastStore.getState().showToast(msg, 'error');
    } finally {
      outgoingCallInFlight = false;
    }
  },

  receivePushCall: (data, autoAccept = false) => {
    if (!data?.from || !data?.roomName) return;
    const state = get();
    const callType = normalizeCallType(data.callType);

    // If already in a DIFFERENT active call, reply busy immediately without disturbing current call
    if (
      (state.nativeCallActive || state.callActive) &&
      state.roomName &&
      state.roomName !== data.roomName
    ) {
      const socket = useAuthStore.getState().socket;
      if (socket?.connected) {
        socket.emit('userBusy', { to: data.from, roomName: data.roomName });
      } else {
        sendHttpSignalFallback('busy', data.roomName, data.signalToken || null);
      }
      return;
    }

    // Already accepted this exact room
    if (state.nativeCallActive && state.roomName === data.roomName && state.callAccepted) {
      reopenNativeCallUi();
      return;
    }

    const disguised = shouldDisguiseCallsAsNotes() && !isChatterForegroundVisible();
    if (disguised && !autoAccept) {
      showNativeIncomingCallUi({
        callerId: data.from,
        callerName: data.name || 'Incoming Caller',
        callerAvatar: data.avatar || '',
        callType,
        callId: data.roomName,
        token: data.token || '',
        url: data.url || '',
        signalToken: data.signalToken || '',
        sentAt: data.sentAt || Date.now(),
        callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
      });
      return;
    }

    clearIncomingRingTimeout();

    set({
      receivingCall: !autoAccept,
      incomingHandoffVisible: Boolean(autoAccept),
      callAccepted: Boolean(autoAccept),
      isCaller: false,
      callType,
      callStatus: autoAccept ? 'connecting' : 'ringing',
      roomName: data.roomName,
      caller: data.from,
      callerName: data.name || 'Incoming Caller',
      callerAvatar: data.avatar || '',
      callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
      targetUser: {
        _id: data.from,
        fullName: data.name || 'Incoming Caller',
        profilePic: data.avatar || '',
        screenshotPrivacy: data.callerScreenshotPrivacy !== false,
      },
      preparedToken: data.token || state.preparedToken,
      preparedUrl: data.url || state.preparedUrl,
      pendingSignalToken: data.signalToken || state.pendingSignalToken,
      isMicMuted: false,
      isCameraOff: callType === 'voice',
      isSpeakerOn: callType === 'video',
      localOnHold: false,
      remoteOnHold: false,
    });

    if (autoAccept) {
      stopCallSounds();
      dismissIncomingCallNotifications().catch(() => {});
      dismissIncomingCallUi(data.roomName);

      // Verify runtime mic/camera permissions before handing off to native engine
      hasCallPermissions(callType)
        .then(async (granted) => {
          if (!granted) {
            const perm = await requestCallPermissions(callType);
            if (!perm.granted) {
              showPermissionAlert(perm, `answer this ${callType} call`);
              get().rejectCall(data.from, data.roomName);
              return;
            }
          }
          const live = get();
          if (live.roomName !== data.roomName) return;

          acceptNativeIncomingCall({
            callerId: data.from,
            callerName: data.name || 'Incoming Caller',
            callerAvatar: data.avatar || '',
            callType,
            callId: data.roomName,
            token: live.preparedToken || data.token || '',
            url: live.preparedUrl || data.url || '',
            signalToken: live.pendingSignalToken || data.signalToken || '',
            sentAt: data.sentAt || Date.now(),
            callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
          });

          const socket = useAuthStore.getState().socket;
          if (socket?.connected) {
            socket.emit('answerCall', { to: data.from, roomName: data.roomName });
          } else {
            sendHttpSignalFallback('accept', data.roomName, live.pendingSignalToken || data.signalToken || null);
          }

          clearHandoffTimer();
          handoffTimer = setTimeout(() => {
            set({ incomingHandoffVisible: false });
          }, 550);
        })
        .catch(() => {
          set({ incomingHandoffVisible: false });
        });
      return;
    }

    // Ringing in foreground: pre-connect native room silently + notify caller "Ringing..."
    if (isNativeCallEngineAvailable) {
      prewarmNativeIncomingCall({
        callerId: data.from,
        callerName: data.name || 'Incoming Caller',
        callerAvatar: data.avatar || '',
        callType,
        callId: data.roomName,
        token: data.token || '',
        url: data.url || '',
        signalToken: data.signalToken || '',
        sentAt: data.sentAt || Date.now(),
        callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
      });
    }

    const socket = useAuthStore.getState().socket;
    if (socket?.connected) {
      socket.emit('callRinging', { to: data.from, roomName: data.roomName });
    } else {
      sendHttpSignalFallback('ringing', data.roomName, data.signalToken || null);
    }

    if (AppState.currentState === 'active') {
      Keyboard.dismiss();
      if (!areNotificationsMuted()) {
        playRingtone();
      }
    } else {
      presentIncomingCallLocalNotification({
        from: data.from,
        name: data.name,
        avatar: data.avatar,
        callType,
        roomName: data.roomName,
        token: data.token,
        url: data.url,
      }).catch(() => {});
    }

    incomingRingTimeout = setTimeout(() => {
      const live = get();
      if (live.receivingCall && !live.callAccepted && live.roomName === data.roomName) {
        stopCallSounds();
        dismissIncomingCallNotifications().catch(() => {});
        dismissIncomingCallUi(data.roomName);
        handleNativeRemoteCancelled(data.roomName, false);
        set({ ...INITIAL_CALL_STATE });
      }
    }, 48_000);
  },

  answerCall: async () => {
    const state = get();
    if (!state.caller || !state.roomName) return;

    const targetCaller = state.caller;
    const targetRoom = state.roomName;
    const targetName = state.callerName || 'Incoming Caller';
    const targetAvatar = state.callerAvatar || '';
    const targetType = state.callType;
    const targetPrivacy = state.callerScreenshotPrivacy;

    clearIncomingRingTimeout();
    stopCallSounds();
    dismissIncomingCallNotifications().catch(() => {});

    const perm = await requestCallPermissions(targetType);
    if (!perm.granted) {
      showPermissionAlert(perm, `answer this ${targetType} call`);
      get().rejectCall(targetCaller, targetRoom);
      return;
    }

    const live = get();
    if (live.roomName !== targetRoom) return;

    // Hold IncomingCallModal visible briefly while ActiveCallActivity enters over it (zero flash)
    set({
      receivingCall: false,
      incomingHandoffVisible: true,
      callAccepted: true,
      nativeCallActive: true,
      callStatus: 'connecting',
    });

    clearHandoffTimer();
    handoffTimer = setTimeout(() => {
      set({ incomingHandoffVisible: false });
    }, 550);

    dismissIncomingCallUi(targetRoom);

    let token = live.preparedToken;
    let url = live.preparedUrl;
    if (!token || !url) {
      try {
        const res = await axiosInstance.get('/livekit/token', {
          params: { roomName: targetRoom },
          timeout: 8000,
        });
        token = res.data?.token || '';
        url = res.data?.url || '';
      } catch {
        // Native engine can still resolve via token or fail cleanly
      }
    }

    acceptNativeIncomingCall({
      callerId: targetCaller,
      callerName: targetName,
      callerAvatar: targetAvatar,
      callType: targetType,
      callId: targetRoom,
      token: token || '',
      url: url || '',
      signalToken: live.pendingSignalToken || '',
      sentAt: Date.now(),
      callerScreenshotPrivacy: targetPrivacy,
    });

    const socket = useAuthStore.getState().socket;
    if (socket?.connected) {
      socket.emit('answerCall', { to: targetCaller, roomName: targetRoom });
    } else {
      sendHttpSignalFallback('accept', targetRoom, live.pendingSignalToken);
    }
  },

  rejectCall: (explicitCallerId, explicitRoomName) => {
    const state = get();
    const targetCaller = explicitCallerId || state.caller;
    const targetRoom = explicitRoomName !== undefined ? explicitRoomName : state.roomName;
    const sigToken = state.pendingSignalToken;

    clearIncomingRingTimeout();
    clearHandoffTimer();
    stopCallSounds();
    dismissIncomingCallNotifications().catch(() => {});
    dismissIncomingCallUi(targetRoom);
    handleNativeRemoteCancelled(targetRoom, false);

    if (targetCaller) {
      const socket = useAuthStore.getState().socket;
      if (socket?.connected) {
        socket.emit('rejectCall', {
          to: targetCaller,
          ...(targetRoom ? { roomName: targetRoom } : {}),
        });
      } else {
        sendHttpSignalFallback('decline', targetRoom, sigToken);
        set({ pendingDecline: { callerId: targetCaller, roomName: targetRoom || null } });
      }
    }

    set({
      ...INITIAL_CALL_STATE,
      pendingDecline: get().pendingDecline,
    });
  },

  leaveCall: (notifyRemote = true) => {
    const state = get();
    const peerId = state.isCaller ? state.targetUser?._id : state.caller;
    const room = state.roomName;
    const sigToken = state.pendingSignalToken;

    clearIncomingRingTimeout();
    clearHandoffTimer();
    stopCallSounds();
    dismissIncomingCallNotifications().catch(() => {});

    if (state.nativeCallActive) {
      endNativeCall(notifyRemote, 'ended');
    } else {
      dismissIncomingCallUi(room);
    }

    if (notifyRemote && peerId && room) {
      const socket = useAuthStore.getState().socket;
      const durationSec =
        state.connectedAtMs > 0 ? Math.max(0, Math.round((Date.now() - state.connectedAtMs) / 1000)) : 0;
      if (socket?.connected) {
        socket.emit('endCall', { to: peerId, roomName: room, durationSec });
      } else {
        sendHttpSignalFallback('end', room, sigToken, { durationSec });
      }
    }

    set({ ...INITIAL_CALL_STATE });
  },

  handleRemoteCallCancelled: (roomName, forceEnded = false) => {
    const state = get();
    if (roomName && state.roomName && state.roomName !== roomName) {
      // Still dismiss any stray native incoming notification for that room
      dismissIncomingCallUi(roomName);
      return;
    }

    clearIncomingRingTimeout();
    clearHandoffTimer();
    stopCallSounds();
    dismissIncomingCallNotifications().catch(() => {});
    dismissIncomingCallUi(roomName || state.roomName);

    if (state.nativeCallActive || forceEnded) {
      handleNativeRemoteCancelled(roomName || state.roomName, forceEnded);
    }

    set({ ...INITIAL_CALL_STATE });
  },

  syncNativeCallState: (event) => {
    const prev = get();
    if (!event.active) {
      clearIncomingRingTimeout();
      clearHandoffTimer();
      stopCallSounds();

      // Surface end-reason toast when transitioning from an active call to idle
      if (prev.nativeCallActive && event.lastEndReason) {
        const reason = event.lastEndReason;
        if (reason === 'rejected' || reason === 'declined') {
          useToastStore.getState().showToast('Call declined', 'info');
        } else if (reason === 'busy') {
          useToastStore.getState().showToast('User is busy on another call', 'info');
        } else if (reason === 'no_answer') {
          useToastStore.getState().showToast('No answer', 'info');
        } else if (reason === 'failed' || reason === 'connect_failed') {
          useToastStore.getState().showToast('Call connection failed', 'error');
        }
      }

      if (!prev.receivingCall) {
        set({ ...INITIAL_CALL_STATE });
      } else {
        set({
          nativeCallActive: false,
          incomingHandoffVisible: false,
        });
      }
      return;
    }

    const peerObj: CallTargetUser | null = event.peerId
      ? {
          _id: event.peerId,
          fullName: event.peerName || prev.targetUser?.fullName || prev.callerName || 'Chatter Call',
          profilePic: event.peerAvatar || prev.targetUser?.profilePic || prev.callerAvatar || '',
          screenshotPrivacy: prev.callerScreenshotPrivacy,
        }
      : prev.targetUser;

    set({
      nativeCallActive: true,
      callActive: false,
      receivingCall: false,
      callAccepted: event.callAccepted || prev.callAccepted,
      isCaller: event.isCaller,
      callType: event.callType,
      callStatus: event.status || prev.callStatus,
      roomName: event.roomName || prev.roomName,
      caller: event.isCaller ? null : event.peerId || prev.caller,
      callerName: event.isCaller ? '' : event.peerName || prev.callerName,
      callerAvatar: event.isCaller ? '' : event.peerAvatar || prev.callerAvatar,
      targetUser: peerObj,
      isMicMuted: event.isMicMuted,
      isCameraOff: event.isCameraOff,
      isSpeakerOn: event.isSpeakerOn,
      localOnHold: Boolean(event.localOnHold),
      remoteOnHold: Boolean(event.remoteOnHold),
      connectedAtMs: event.connectedAtMs || prev.connectedAtMs,
    });
  },

  handleNativeCallEnded: (event) => {
    const state = get();
    const peerId = event.peerId || (state.isCaller ? state.targetUser?._id : state.caller);
    const room = event.roomName || state.roomName;

    if (event.notifyRemote && peerId && room) {
      const socket = useAuthStore.getState().socket;
      const durationSec =
        state.connectedAtMs > 0 ? Math.max(0, Math.round((Date.now() - state.connectedAtMs) / 1000)) : 0;
      if (socket?.connected) {
        socket.emit('endCall', { to: peerId, roomName: room, durationSec });
      } else {
        sendHttpSignalFallback('end', room, state.pendingSignalToken, { durationSec });
      }
    }

    if (event.reason === 'connect_failed' || event.reason === 'failed') {
      useToastStore.getState().showToast('Call connection failed', 'error');
    } else if (event.reason === 'remote_left') {
      playEndCallTone();
    }

    clearIncomingRingTimeout();
    clearHandoffTimer();
    stopCallSounds();
    set({ ...INITIAL_CALL_STATE });
  },

  reconcileActiveCallOnSocketReconnect: async () => {
    const state = get();
    if (!state.roomName || (!state.nativeCallActive && !state.receivingCall)) return;
    try {
      const res = await axiosInstance.get('/livekit/call-state', {
        params: { roomName: state.roomName },
        timeout: 5000,
      });
      const data = res.data;
      if (data && data.active === false) {
        get().handleRemoteCallCancelled(state.roomName, true);
      }
    } catch {
      // Transient network error; leave call running
    }
  },

  initializeSocketListeners: (socket) => {
    if (boundSocket === socket) return;
    if (boundSocket) {
      get().uninitializeSocketListeners();
    }
    boundSocket = socket;

    socket.on('incomingCall', (data: any) => {
      if (!data?.from || !data?.roomName) return;
      get().receivePushCall(
        {
          from: String(data.from),
          name: data.name,
          avatar: data.avatar,
          callType: data.callType,
          roomName: String(data.roomName),
          token: data.token || undefined,
          url: data.url || undefined,
          signalToken: data.signalToken || undefined,
          callerScreenshotPrivacy:
            typeof data.callerScreenshotPrivacy === 'boolean' ? data.callerScreenshotPrivacy : true,
        },
        false
      );
    });

    socket.on('callRinging', (data: any) => {
      const state = get();
      if (!state.isCaller) return;
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      set({ callStatus: 'ringing' });
      setNativeCallStatus(state.roomName, 'ringing');
    });

    socket.on('callAccepted', (data: any) => {
      const state = get();
      if (!state.isCaller) return;
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      set({ callAccepted: true, callStatus: 'connecting' });
      setNativeCallStatus(state.roomName, 'accepted');
    });

    socket.on('callRejected', (data: any) => {
      const state = get();
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      if (!state.nativeCallActive && !state.receivingCall) return;
      playEndCallTone();
      useToastStore.getState().showToast('Call declined', 'info');
      get().handleRemoteCallCancelled(state.roomName, true);
    });

    socket.on('userBusy', (data: any) => {
      const state = get();
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      if (!state.nativeCallActive) return;
      playEndCallTone();
      useToastStore.getState().showToast('User is on another call', 'info');
      get().handleRemoteCallCancelled(state.roomName, true);
    });

    socket.on('callEnded', (data: any) => {
      const state = get();
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      if (data?.reason === 'no_answer') {
        useToastStore.getState().showToast('No answer', 'info');
      } else if (state.nativeCallActive && state.callAccepted) {
        playEndCallTone();
      }
      get().handleRemoteCallCancelled(data?.roomName || state.roomName, true);
    });

    socket.on('callFailed', (data: any) => {
      const state = get();
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      useToastStore.getState().showToast(data?.message || 'Call could not be completed', 'error');
      get().handleRemoteCallCancelled(data?.roomName || state.roomName, true);
    });

    socket.on('callHold', (data: any) => {
      const state = get();
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      const onHold = Boolean(data?.onHold);
      set({ remoteOnHold: onHold });
      setNativeRemoteCallHold(state.roomName, onHold);
    });

    socket.on('callHandledElsewhere', (data: any) => {
      const state = get();
      const rName = data?.roomName || state.roomName;
      if (data?.roomName && state.roomName && data.roomName !== state.roomName) return;
      clearIncomingRingTimeout();
      clearHandoffTimer();
      stopCallSounds();
      dismissIncomingCallNotifications().catch(() => {});
      dismissIncomingCallUi(rName);
      handleNativeCallHandledElsewhere(rName);
      set({ ...INITIAL_CALL_STATE });
    });
  },

  uninitializeSocketListeners: () => {
    if (!boundSocket) return;
    boundSocket.off('incomingCall');
    boundSocket.off('callRinging');
    boundSocket.off('callAccepted');
    boundSocket.off('callRejected');
    boundSocket.off('userBusy');
    boundSocket.off('callEnded');
    boundSocket.off('callFailed');
    boundSocket.off('callHold');
    boundSocket.off('callHandledElsewhere');
    boundSocket = null;
  },
}));
