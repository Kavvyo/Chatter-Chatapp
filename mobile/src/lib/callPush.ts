import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

export interface NativeCallActionPayload {
  action: 'accept' | 'decline' | 'ring';
  callerId: string;
  callerName: string;
  callerAvatar: string;
  callType: 'audio' | 'voice' | 'video';
  callId: string;
  token?: string;
  url?: string;
  sentAt?: number;
  callerScreenshotPrivacy?: boolean;
  timestampMs?: number;
}

const nativeModule = Platform.OS === 'android' ? NativeModules.CallPushModule : null;
const emitter = nativeModule ? new NativeEventEmitter(nativeModule) : null;

export const isNativeCallUiAvailable = Boolean(nativeModule?.showIncomingCallUi);

export async function consumePendingCallActions(): Promise<NativeCallActionPayload[]> {
  if (!nativeModule?.consumePendingCallActions) return [];
  try {
    const items = await nativeModule.consumePendingCallActions();
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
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
      sentAt: data.sentAt || Date.now(),
      callerScreenshotPrivacy: data.callerScreenshotPrivacy !== false,
    });
    return true;
  } catch {
    return false;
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
