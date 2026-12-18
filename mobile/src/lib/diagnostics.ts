import { Platform } from 'react-native';
import {
  getNativeCallDiagnostics,
  getNativeCallState,
  recordNativeDiagnostic,
  triggerNativeDiagnosticUpload,
} from './callPush';
import { useAuthStore } from '../store/useAuthStore';
import { useCallStore } from '../store/useCallStore';
import { useChatStore } from '../store/useChatStore';
import { usePrivacyStore } from '../store/usePrivacyStore';

export interface JsDiagnosticEntry {
  ts: string;
  tag: string;
  message: string;
}

const MAX_JS_DIAGNOSTIC_ENTRIES = 150;
const jsDiagnosticsBuffer: JsDiagnosticEntry[] = [];

export function recordJsDiagnostic(
  tag: string,
  message: string,
  level: 'info' | 'warn' | 'error' = 'info'
): void {
  const cleanTag = String(tag || 'app');
  const cleanMsg = String(message || '').slice(0, 300);
  jsDiagnosticsBuffer.push({
    ts: new Date().toISOString(),
    tag: cleanTag,
    message: cleanMsg,
  });
  if (jsDiagnosticsBuffer.length > MAX_JS_DIAGNOSTIC_ENTRIES) {
    jsDiagnosticsBuffer.splice(0, jsDiagnosticsBuffer.length - MAX_JS_DIAGNOSTIC_ENTRIES);
  }
  recordNativeDiagnostic(`JS:${cleanTag}`, cleanMsg, level);
}

let globalErrorLoggerInstalled = false;

/**
 * Installs a lightweight global JS error hook that appends error metadata (no user content)
 * to the rolling diagnostic log and triggers a debounced 5s-delayed WorkManager upload.
 */
export function installGlobalErrorLogger(): void {
  if (globalErrorLoggerInstalled || Platform.OS === 'web') return;
  globalErrorLoggerInstalled = true;
  try {
    const errorUtils = (globalThis as any)?.ErrorUtils;
    if (!errorUtils || typeof errorUtils.getGlobalHandler !== 'function') return;
    const prevHandler = errorUtils.getGlobalHandler();
    errorUtils.setGlobalHandler((error: any, isFatal?: boolean) => {
      try {
        const name = error?.name ? String(error.name) : 'Error';
        const msg = error?.message ? String(error.message).slice(0, 180) : 'Unknown JS error';
        const topFrame =
          typeof error?.stack === 'string'
            ? error.stack.split('\n')[1]?.trim()?.slice(0, 100) || ''
            : '';
        recordJsDiagnostic(
          isFatal ? 'FatalError' : 'UnhandledError',
          `${name}: ${msg}${topFrame ? ` @ ${topFrame}` : ''}`,
          'error'
        );
        triggerNativeDiagnosticUpload('js_error', `${name}: ${msg}`.slice(0, 120));
      } catch {
        // Never interfere with default error handling
      }
      if (typeof prevHandler === 'function') {
        prevHandler(error, isFatal);
      }
    });
  } catch {
    // ignore
  }
}

export function triggerManualDiagnosticsUpload(reason = 'manual'): void {
  triggerNativeDiagnosticUpload('manual', reason);
}

export function getJsDiagnostics(): JsDiagnosticEntry[] {
  return [...jsDiagnosticsBuffer];
}

export function clearJsDiagnostics(): void {
  jsDiagnosticsBuffer.length = 0;
}

export interface ChatterDiagnosticsReport {
  generatedAt: string;
  platform: string;
  auth: {
    hasUser: boolean;
    isSocketConnected: boolean;
    onlineUsersCount: number;
    blockedCount: number;
  };
  chat: {
    selectedPeerId: string | null;
    loadedConversations: number;
    totalUnreadPeers: number;
  };
  privacy: {
    appPreset: string;
    muteAllNotifications: boolean;
    disguiseNotificationsAsNotes: boolean;
    disguiseCallsAsNotes: boolean;
    pendingPrivacySyncKeys: string[];
  };
  callJs: {
    callActive: boolean;
    nativeCallActive: boolean;
    receivingCall: boolean;
    isCaller: boolean;
    callStatus: string;
    callType: string;
    roomName: string | null;
    localOnHold: boolean;
    remoteOnHold: boolean;
  };
  callNativeState: Record<string, unknown> | null;
  nativeCallDiagnostics: string[];
  jsDiagnostics: JsDiagnosticEntry[];
}

/**
 * Collects a privacy-safe diagnostic snapshot (no message bodies, tokens, or cookies)
 * combining native Kotlin call/Telecom/audio logs with JS socket/store state.
 */
export async function exportDiagnosticsReport(): Promise<ChatterDiagnosticsReport> {
  const auth = useAuthStore.getState();
  const chat = useChatStore.getState();
  const privacy = usePrivacyStore.getState();
  const call = useCallStore.getState();

  const [nativeState, nativeLogs] = await Promise.all([
    getNativeCallState().catch(() => null),
    getNativeCallDiagnostics().catch(() => []),
  ]);

  const totalUnreadPeers = Object.values(chat.unreadCounts).filter((c) => c > 0).length;

  return {
    generatedAt: new Date().toISOString(),
    platform: `${Platform.OS} ${String(Platform.Version)}`,
    auth: {
      hasUser: Boolean(auth.authUser?._id),
      isSocketConnected: auth.isSocketConnected,
      onlineUsersCount: auth.onlineUsers.length,
      blockedCount: auth.blockedPeerIds.length,
    },
    chat: {
      selectedPeerId: chat.selectedUser?._id || null,
      loadedConversations: Object.keys(chat.messagesByUser).length,
      totalUnreadPeers,
    },
    privacy: {
      appPreset: privacy.appPreset,
      muteAllNotifications: privacy.muteAllNotifications,
      disguiseNotificationsAsNotes: privacy.disguiseNotificationsAsNotes,
      disguiseCallsAsNotes: privacy.disguiseCallsAsNotes,
      pendingPrivacySyncKeys: Object.keys(privacy.pendingServerPrivacyPatch || {}),
    },
    callJs: {
      callActive: call.callActive,
      nativeCallActive: call.nativeCallActive,
      receivingCall: call.receivingCall,
      isCaller: call.isCaller,
      callStatus: call.callStatus,
      callType: call.callType,
      roomName: call.roomName,
      localOnHold: call.localOnHold,
      remoteOnHold: call.remoteOnHold,
    },
    callNativeState: nativeState as Record<string, unknown> | null,
    nativeCallDiagnostics: nativeLogs,
    jsDiagnostics: getJsDiagnostics(),
  };
}
