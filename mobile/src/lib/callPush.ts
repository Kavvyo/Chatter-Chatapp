import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

export interface NativeCallActionPayload {
  action: 'accept' | 'decline';
  callerId: string;
  callerName: string;
  callerAvatar: string;
  callType: 'audio' | 'video';
  callId: string;
  timestampMs?: number;
}

const nativeModule = Platform.OS === 'android' ? NativeModules.CallPushModule : null;
const emitter = nativeModule ? new NativeEventEmitter(nativeModule) : null;

export async function consumePendingCallActions(): Promise<NativeCallActionPayload[]> {
  if (!nativeModule?.consumePendingCallActions) return [];
  try {
    const items = await nativeModule.consumePendingCallActions();
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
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

export function dismissIncomingCallUi(callId?: string | null): void {
  if (!nativeModule?.dismissIncomingCallUi) return;
  try {
    nativeModule.dismissIncomingCallUi(callId ?? null);
  } catch {
    // ignore
  }
}
