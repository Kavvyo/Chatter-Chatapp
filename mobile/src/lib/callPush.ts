import {
  NativeEventEmitter,
  NativeModules,
  Platform,
} from 'react-native';

export interface NativeCallActionPayload {
  action: 'accept' | 'decline' | 'ring' | 'prewarm' | 'cancel_prewarm' | 'call_cancelled';
  callerId: string;
  callerName: string;
  callerAvatar: string;
  callType: 'audio' | 'voice' | 'video';
  callId: string;
  token?: string;
  url?: string;
  signalToken?: string;
  sentAt?: number;
  callerScreenshotPrivacy?: boolean;
  timestampMs?: number;
}

const nativeModule = Platform.OS === 'android' ? NativeModules.CallPushModule : null;
const emitter = nativeModule ? new NativeEventEmitter(nativeModule) : null;

export const isNativeCallUiAvailable = Boolean(nativeModule?.showIncomingCallUi);
export const isNativeCallEngineAvailable =
  Platform.OS === 'android' && Boolean(nativeModule?.startNativeOutgoingCall);

export async function consumePendingCallActions(): Promise<NativeCallActionPayload[]> {
  if (!nativeModule?.consumePendingCallActions) return [];
  try {
    const items = await nativeModule.consumePendingCallActions();
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

export async function consumePendingPrewarmCall(): Promise<NativeCallActionPayload | null> {
  if (!nativeModule?.consumePendingPrewarmCall) return null;
  try {
    const item = await nativeModule.consumePendingPrewarmCall();
    return item && typeof item === 'object' ? (item as NativeCallActionPayload) : null;
  } catch {
    return null;
  }
}

export async function getNativeCachedRegionalUrl(rawUrl: string): Promise<string> {
  if (!nativeModule?.getCachedRegionalUrl || !rawUrl) return '';
  try {
    const resolved = await nativeModule.getCachedRegionalUrl(rawUrl);
    return typeof resolved === 'string' ? resolved : '';
  } catch {
    return '';
  }
}

export function prewarmNativeLiveKitRegion(url?: string | null, token?: string | null): void {
  if (!nativeModule?.prewarmNativeLiveKitRegion || !url) return;
  try {
    nativeModule.prewarmNativeLiveKitRegion(url, token || '');
  } catch {
    // ignore
  }
}

export function prewarmNativeIncomingCall(data: {
  callerId: string;
  callerName?: string;
  callerAvatar?: string;
  callType?: 'voice' | 'video' | 'audio';
  callId: string;
  token?: string | null;
  url?: string | null;
  signalToken?: string | null;
  sentAt?: number;
  callerScreenshotPrivacy?: boolean;
}): boolean {
  if (!nativeModule?.prewarmNativeIncomingCall) return false;
  try {
    nativeModule.prewarmNativeIncomingCall({
      callerId: data.callerId,
      callerName: data.callerName || 'Incoming Caller',
      callerAvatar: data.callerAvatar || '',
      callType: data.callType || 'video',
      callId: data.callId,
      token: data.token || '',
      url: data.url || '',
      signalToken: data.signalToken || '',
      sentAt: data.sentAt || Date.now(),
      callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
    });
    return true;
  } catch {
    return false;
  }
}

export function acceptNativeIncomingCall(data: {
  callerId: string;
  callerName?: string;
  callerAvatar?: string;
  callType?: 'voice' | 'video' | 'audio';
  callId: string;
  token?: string | null;
  url?: string | null;
  signalToken?: string | null;
  sentAt?: number;
  callerScreenshotPrivacy?: boolean;
}): boolean {
  if (!nativeModule?.acceptNativeIncomingCall) return false;
  try {
    nativeModule.acceptNativeIncomingCall({
      callerId: data.callerId,
      callerName: data.callerName || 'Incoming Caller',
      callerAvatar: data.callerAvatar || '',
      callType: data.callType || 'video',
      callId: data.callId,
      token: data.token || '',
      url: data.url || '',
      signalToken: data.signalToken || '',
      sentAt: data.sentAt || Date.now(),
      callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
    });
    return true;
  } catch {
    return false;
  }
}

export function startNativeOutgoingCall(data: {
  roomName: string;
  peerId: string;
  peerName?: string;
  peerAvatar?: string;
  callType: 'voice' | 'video';
  callerScreenshotPrivacy?: boolean;
}): boolean {
  if (!nativeModule?.startNativeOutgoingCall) return false;
  try {
    nativeModule.startNativeOutgoingCall({
      roomName: data.roomName,
      peerId: data.peerId,
      peerName: data.peerName || 'Chatter Call',
      peerAvatar: data.peerAvatar || '',
      callType: data.callType,
      callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
    });
    return true;
  } catch {
    return false;
  }
}

export function setNativeCallCredentials(roomName: string, url: string, token: string): void {
  if (!nativeModule?.setNativeCallCredentials) return;
  try {
    nativeModule.setNativeCallCredentials(roomName, url, token);
  } catch {
    // ignore
  }
}

export function setNativeCallStatus(roomName: string | null | undefined, status: 'ringing' | 'accepted'): void {
  if (!nativeModule?.setNativeCallStatus) return;
  try {
    nativeModule.setNativeCallStatus(roomName || '', status);
  } catch {
    // ignore
  }
}

export function endNativeCall(notifyRemote = true, reason = 'ended'): void {
  if (!nativeModule?.endNativeCall) return;
  try {
    nativeModule.endNativeCall(Boolean(notifyRemote), reason);
  } catch {
    // ignore
  }
}

export function handleNativeRemoteCancelled(roomName?: string | null, forceEnded = false): void {
  if (!nativeModule?.handleNativeRemoteCancelled) return;
  try {
    if (forceEnded && nativeModule?.handleNativeRemoteEnded) {
      nativeModule.handleNativeRemoteEnded(roomName || '');
    } else {
      nativeModule.handleNativeRemoteCancelled(roomName || '');
    }
  } catch {
    // ignore
  }
}

export function setNativeRemoteCallHold(roomName: string | null | undefined, onHold: boolean): void {
  if (!nativeModule?.setNativeRemoteCallHold) return;
  try {
    nativeModule.setNativeRemoteCallHold(roomName || '', Boolean(onHold));
  } catch {
    // ignore
  }
}

export function toggleNativeCallMic(): void {
  if (!nativeModule?.toggleNativeCallMic) return;
  try {
    nativeModule.toggleNativeCallMic();
  } catch {
    // ignore
  }
}

export function reopenNativeCallUi(): boolean {
  if (!nativeModule?.reopenNativeCallUi) return false;
  try {
    nativeModule.reopenNativeCallUi();
    return true;
  } catch {
    return false;
  }
}

export function prewarmCallPalettes(entries: Array<{ peerId: string; avatarUrl?: string | null }>): void {
  if (!nativeModule?.prewarmCallPalettes || !Array.isArray(entries) || entries.length === 0) return;
  try {
    const clean = entries
      .filter((e) => Boolean(e?.peerId) && Boolean(e?.avatarUrl?.trim()))
      .map((e) => ({ peerId: e.peerId, avatarUrl: e.avatarUrl!.trim() }));
    if (clean.length > 0) {
      nativeModule.prewarmCallPalettes(clean);
    }
  } catch {
    // ignore
  }
}

export async function getCachedCallPalette(
  peerId: string,
  peerName: string,
  avatarUrl?: string | null
): Promise<string[] | null> {
  if (!nativeModule?.getCachedCallPalette) return null;
  try {
    const res = await nativeModule.getCachedCallPalette(peerId || '', peerName || '', avatarUrl || '');
    if (Array.isArray(res) && res.length >= 4) {
      return res.slice(0, 4).map(String);
    }
  } catch {
    // ignore
  }
  return null;
}

export function handleNativeCallHandledElsewhere(roomName?: string | null): void {
  if (!nativeModule?.handleNativeCallHandledElsewhere) return;
  try {
    nativeModule.handleNativeCallHandledElsewhere(roomName || '');
  } catch {
    // ignore
  }
}

export interface NativeCallStateEvent {
  active: boolean;
  roomName: string;
  peerId: string;
  peerName: string;
  peerAvatar: string;
  callType: 'voice' | 'video';
  isCaller: boolean;
  callAccepted: boolean;
  status: string;
  connectedAtMs: number;
  isMicMuted: boolean;
  isCameraOff: boolean;
  isSpeakerOn: boolean;
  localOnHold?: boolean;
  remoteOnHold?: boolean;
  lastEndReason?: string;
  lastEndedRoomName?: string;
}

function normalizeNativeCallStatePayload(payload: any): NativeCallStateEvent {
  return {
    active: Boolean(payload?.active),
    roomName: typeof payload?.roomName === 'string' ? payload.roomName : '',
    peerId: typeof payload?.peerId === 'string' ? payload.peerId : '',
    peerName: typeof payload?.peerName === 'string' ? payload.peerName : '',
    peerAvatar: typeof payload?.peerAvatar === 'string' ? payload.peerAvatar : '',
    callType: payload?.callType === 'voice' || payload?.callType === 'audio' ? 'voice' : 'video',
    isCaller: Boolean(payload?.isCaller),
    callAccepted: Boolean(payload?.callAccepted),
    status: typeof payload?.status === 'string' ? payload.status : 'idle',
    connectedAtMs: typeof payload?.connectedAtMs === 'number' ? payload.connectedAtMs : 0,
    isMicMuted: Boolean(payload?.isMicMuted),
    isCameraOff: Boolean(payload?.isCameraOff),
    isSpeakerOn: Boolean(payload?.isSpeakerOn),
    localOnHold: Boolean(payload?.localOnHold),
    remoteOnHold: Boolean(payload?.remoteOnHold),
    lastEndReason: typeof payload?.lastEndReason === 'string' ? payload.lastEndReason : '',
    lastEndedRoomName: typeof payload?.lastEndedRoomName === 'string' ? payload.lastEndedRoomName : '',
  };
}

export async function getNativeCallState(): Promise<NativeCallStateEvent | null> {
  if (!nativeModule?.getNativeCallState) return null;
  try {
    const payload = await nativeModule.getNativeCallState();
    return payload && typeof payload === 'object' ? normalizeNativeCallStatePayload(payload) : null;
  } catch {
    return null;
  }
}

export async function getNativeCallDiagnostics(): Promise<string[]> {
  if (!nativeModule?.getCallDiagnostics) return [];
  try {
    const list = await nativeModule.getCallDiagnostics();
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

export function subscribeNativeCallStateChanged(
  listener: (event: NativeCallStateEvent) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeCallStateChanged', (payload: any) => {
    listener(normalizeNativeCallStatePayload(payload));
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export interface NativeCallEndedEvent {
  roomName: string;
  peerId: string;
  notifyRemote: boolean;
  reason: string;
}

export function subscribeNativeCallEnded(
  listener: (event: NativeCallEndedEvent) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeCallEnded', (payload: any) => {
    listener({
      roomName: typeof payload?.roomName === 'string' ? payload.roomName : '',
      peerId: typeof payload?.peerId === 'string' ? payload.peerId : '',
      notifyRemote: Boolean(payload?.notifyRemote),
      reason: typeof payload?.reason === 'string' ? payload.reason : 'ended',
    });
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export async function shouldBypassInitialBiometricLock(): Promise<boolean> {
  if (!nativeModule?.shouldBypassInitialBiometricLock) return false;
  try {
    return Boolean(await nativeModule.shouldBypassInitialBiometricLock());
  } catch {
    return false;
  }
}

export function subscribeNativeCallActions(
  listener: (payload: NativeCallActionPayload) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeCallAction', (payload) => {
    listener(payload as NativeCallActionPayload);
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function subscribeNativeIncomingCalls(
  listener: (payload: NativeCallActionPayload) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeIncomingCall', (payload) => {
    listener(payload as NativeCallActionPayload);
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function showNativeIncomingCallUi(data: {
  callerId: string;
  callerName?: string;
  callerAvatar?: string;
  callType?: 'voice' | 'video' | 'audio';
  callId: string;
  token?: string | null;
  url?: string | null;
  signalToken?: string | null;
  sentAt?: number;
  callerScreenshotPrivacy?: boolean;
}): boolean {
  if (!nativeModule?.showIncomingCallUi) return false;
  try {
    nativeModule.showIncomingCallUi({
      callerId: data.callerId,
      callerName: data.callerName || 'Incoming Caller',
      callerAvatar: data.callerAvatar || '',
      callType: data.callType || 'video',
      callId: data.callId,
      token: data.token || '',
      url: data.url || '',
      signalToken: data.signalToken || '',
      sentAt: data.sentAt || Date.now(),
      callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
    });
    return true;
  } catch {
    return false;
  }
}

export function syncNativeSessionConfig(config: {
  apiUrl?: string;
  authCookie?: string | null;
  autoClearOnClose?: boolean;
  muteAllNotifications?: boolean;
  appPreset?: string;
  disguiseNotificationsAsNotes?: boolean;
  disguiseCallsAsNotes?: boolean;
}): void {
  if (!nativeModule?.syncSessionConfig) return;
  try {
    nativeModule.syncSessionConfig(config);
  } catch {
    // ignore
  }
}

export interface NativeBackgroundVoicePayload {
  messageId: string;
  senderId: string;
  senderName: string;
  senderAvatar: string;
  durationMs: number;
  waveform: string;
  localUri: string;
  createdAt: string;
  expiresAt?: string;
}

export async function consumePendingBackgroundVoices(): Promise<NativeBackgroundVoicePayload[]> {
  if (!nativeModule?.consumePendingBackgroundVoices) return [];
  try {
    const items = await nativeModule.consumePendingBackgroundVoices();
    return Array.isArray(items) ? (items as NativeBackgroundVoicePayload[]) : [];
  } catch {
    return [];
  }
}

export function subscribeBackgroundVoiceDownloaded(
  listener: (payload: NativeBackgroundVoicePayload) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onBackgroundVoiceDownloaded', (payload: any) => {
    if (payload?.messageId && payload?.senderId) {
      listener(payload as NativeBackgroundVoicePayload);
    }
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export interface NativeBackgroundMessagePayload {
  messageId: string;
  senderId: string;
  senderName: string;
  senderAvatar: string;
  text: string;
  image: string;
  hasImage: boolean;
  isSticker: boolean;
  truncated: boolean;
  seq: number;
  createdAt: string;
  expiresAt?: string;
  replyTo?: string;
}

export async function consumePendingBackgroundMessages(): Promise<NativeBackgroundMessagePayload[]> {
  if (!nativeModule?.consumePendingBackgroundMessages) return [];
  try {
    const items = await nativeModule.consumePendingBackgroundMessages();
    return Array.isArray(items) ? (items as NativeBackgroundMessagePayload[]) : [];
  } catch {
    return [];
  }
}

export function subscribeBackgroundMessageReceived(
  listener: (payload: NativeBackgroundMessagePayload) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onBackgroundMessageReceived', (payload: any) => {
    if (payload?.messageId && payload?.senderId) {
      listener(payload as NativeBackgroundMessagePayload);
    }
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export async function consumePendingOpenChatPeerId(): Promise<string> {
  if (!nativeModule?.consumePendingOpenChatPeerId) return '';
  try {
    const peerId = await nativeModule.consumePendingOpenChatPeerId();
    return typeof peerId === 'string' ? peerId : '';
  } catch {
    return '';
  }
}

export function subscribeOpenChatFromNotification(
  listener: (peerId: string) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onOpenChatFromNotification', (payload: any) => {
    if (typeof payload?.peerId === 'string' && payload.peerId) {
      listener(payload.peerId);
    }
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function clearNativeChatNotifications(peerId?: string | null): void {
  if (!nativeModule?.clearChatNotifications) return;
  try {
    nativeModule.clearChatNotifications(peerId ?? null);
  } catch {
    // ignore
  }
}

export async function consumePendingAutoClearBefore(): Promise<string> {
  if (!nativeModule?.consumePendingAutoClearBefore) return '';
  try {
    const val = await nativeModule.consumePendingAutoClearBefore();
    return typeof val === 'string' ? val : '';
  } catch {
    return '';
  }
}

export function subscribeAutoClearTriggered(
  listener: (beforeIso: string) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onAutoClearTriggered', (payload: any) => {
    listener(typeof payload?.beforeIso === 'string' ? payload.beforeIso : '');
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function markExternalActivityOpen(durationMs = 120_000): void {
  if (!nativeModule?.markExternalActivityOpen) return;
  try {
    nativeModule.markExternalActivityOpen(durationMs);
  } catch {
    // ignore
  }
}

export function dismissIncomingCallUi(callId?: string | null): void {
  if (!nativeModule?.dismissIncomingCallUi) return;
  try {
    nativeModule.dismissIncomingCallUi(callId ?? null);
  } catch {
    // ignore
  }
}

export function startNativeCallForegroundService(state: {
  callerName: string;
  callType: 'voice' | 'video';
  callStatus: string;
  isMicMuted: boolean;
  hasCamera: boolean;
  connectedAtMs?: number;
}): void {
  if (!nativeModule?.startCallForegroundService) return;
  try {
    nativeModule.startCallForegroundService({
      callerName: state.callerName || 'Chatter Call',
      callType: state.callType || 'voice',
      callStatus: state.callStatus || 'connecting',
      isMicMuted: Boolean(state.isMicMuted),
      hasCamera: Boolean(state.hasCamera),
      connectedAtMs: Number(state.connectedAtMs) || 0,
    });
  } catch {
    // ignore
  }
}

export function stopNativeCallForegroundService(): void {
  if (!nativeModule?.stopCallForegroundService) return;
  try {
    nativeModule.stopCallForegroundService();
  } catch {
    // ignore
  }
}

export async function waitForCallForegroundServiceReady(timeoutMs = 350): Promise<boolean> {
  if (Platform.OS !== 'android' || !nativeModule?.waitForCallForegroundServiceReady) {
    return true;
  }
  try {
    return Boolean(await nativeModule.waitForCallForegroundServiceReady(timeoutMs));
  } catch {
    return true;
  }
}

export type NativeNetworkTransport = 'wifi' | 'cellular' | 'other' | 'none' | 'unknown';

export async function getNativeNetworkTransport(): Promise<NativeNetworkTransport> {
  if (Platform.OS !== 'android' || !nativeModule?.getCurrentNetworkTransport) {
    return 'unknown';
  }
  try {
    const t = await nativeModule.getCurrentNetworkTransport();
    if (t === 'wifi' || t === 'cellular' || t === 'other' || t === 'none') {
      return t;
    }
  } catch {
    // ignore
  }
  return 'unknown';
}

export function updateNativeCallPipState(state: {
  active: boolean;
  callType: 'voice' | 'video';
  isMicMuted: boolean;
  isCameraOff: boolean;
}): void {
  if (!nativeModule?.updateCallPipState) return;
  try {
    nativeModule.updateCallPipState(state);
  } catch {
    // ignore
  }
}

export async function enterNativeSystemPip(): Promise<boolean> {
  if (!nativeModule?.enterSystemPip) return false;
  try {
    return Boolean(await nativeModule.enterSystemPip());
  } catch {
    return false;
  }
}

export function subscribeNativePipChanged(
  listener: (isInPictureInPicture: boolean) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onPictureInPictureChanged', (payload: any) => {
    listener(Boolean(payload?.isInPictureInPicture));
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function subscribeNativeCallControls(
  listener: (control: 'toggle_mic' | 'end_call') => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeCallControl', (payload: any) => {
    if (payload?.control === 'toggle_mic' || payload?.control === 'end_call') {
      listener(payload.control);
    }
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function subscribeNativeCallHold(
  listener: (onHold: boolean) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeCallHold', (payload: any) => {
    listener(Boolean(payload?.onHold));
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function subscribeNativeScreenState(
  listener: (screenOff: boolean) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeScreenState', (payload: any) => {
    listener(Boolean(payload?.screenOff));
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export interface NativeNetworkChangeEvent {
  available: boolean;
  transport: NativeNetworkTransport;
  switched: boolean;
}

export function subscribeNativeNetworkChanged(
  listener: (event: NativeNetworkChangeEvent) => void
): () => void {
  if (!emitter) return () => {};
  const sub = emitter.addListener('onNativeNetworkChanged', (payload: any) => {
    const rawT = payload?.transport;
    const transport: NativeNetworkTransport =
      rawT === 'wifi' || rawT === 'cellular' || rawT === 'other' || rawT === 'none'
        ? rawT
        : 'unknown';
    listener({
      available: Boolean(payload?.available),
      transport,
      switched: Boolean(payload?.switched),
    });
  });
  return () => {
    try {
      sub.remove();
    } catch {
      // ignore
    }
  };
}

export function recordNativeDiagnostic(
  tag: string,
  message: string,
  level: 'info' | 'warn' | 'error' = 'info'
): void {
  if (!nativeModule?.recordDiagnostic) return;
  try {
    nativeModule.recordDiagnostic(tag, message, level);
  } catch {
    // ignore
  }
}

export function triggerNativeDiagnosticUpload(
  trigger: 'call_failure' | 'js_error' | 'manual' = 'js_error',
  reason = ''
): void {
  if (!nativeModule?.triggerDiagnosticUpload) return;
  try {
    nativeModule.triggerDiagnosticUpload(trigger, reason);
  } catch {
    // ignore
  }
}
