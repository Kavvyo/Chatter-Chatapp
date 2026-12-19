import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform } from 'react-native';
import { create } from 'zustand';
import { axiosInstance } from '../lib/axios';
import {
  AppLauncherPresetId,
  getActiveAppPreset,
  getFullScreenCallsEnabled,
  setAppLauncherPreset,
  setFullScreenCallsEnabled,
} from '../lib/callAudio';
import { syncNativeSessionConfig } from '../lib/callPush';
import { API_URL } from '../lib/config';
import {
  setLocalNotificationsMuted,
  setNotesNotificationPreferences,
} from '../lib/notifications';

const PRIVACY_KEY = 'chatter_privacy_settings_v2';
const HIDDEN_CHATS_KEY = 'chatter_hidden_chats_v1';
const PENDING_PRIVACY_SYNC_KEY = 'chatter_pending_privacy_sync_v1';

let activePrivacyUserId: string | null = null;

function privacyKeyForUser(userId?: string | null): string {
  return userId ? `${PRIVACY_KEY}_${userId}` : PRIVACY_KEY;
}

function hiddenChatsKeyForUser(userId?: string | null): string {
  return userId ? `${HIDDEN_CHATS_KEY}_${userId}` : HIDDEN_CHATS_KEY;
}

function pendingSyncKeyForUser(userId?: string | null): string {
  return userId ? `${PENDING_PRIVACY_SYNC_KEY}_${userId}` : PENDING_PRIVACY_SYNC_KEY;
}

export interface ServerPrivacyPayload {
  screenshotPrivacy?: boolean;
  hideActiveStatus?: boolean;
  hideLastSeen?: boolean;
  isPublic?: boolean;
  hideEmail?: boolean;
  muteAllNotifications?: boolean;
}

interface PersistedPrivacy {
  protectScreenshots?: boolean;
  biometricsEnabled?: boolean;
  hideActiveStatus?: boolean;
  hideLastSeen?: boolean;
  isPublic?: boolean;
  hideEmail?: boolean;
  autoClearChatsOnClose?: boolean;
  muteAllNotifications?: boolean;
  disguiseNotificationsAsNotes?: boolean;
  disguiseCallsAsNotes?: boolean;
}

interface PrivacyState {
  protectScreenshots: boolean;
  biometricsEnabled: boolean;
  fullScreenCallsEnabled: boolean;
  hideActiveStatus: boolean;
  hideLastSeen: boolean;
  isPublic: boolean;
  hideEmail: boolean;
  autoClearChatsOnClose: boolean;
  muteAllNotifications: boolean;
  disguiseNotificationsAsNotes: boolean;
  disguiseCallsAsNotes: boolean;
  appPreset: AppLauncherPresetId;
  notesVaultUnlocked: boolean;
  isBiometricLocked: boolean;
  peerScreenshotPrivacy: Record<string, boolean>;
  hiddenChats: Record<string, string>;
  isLoaded: boolean;
  isSyncingServer: boolean;
  pendingServerPrivacyPatch: ServerPrivacyPayload;

  loadPrivacy: (userId?: string | null) => Promise<void>;
  syncFromAuthUser: (user?: ServerPrivacyPayload | null) => void;
  updateServerPrivacy: (patch: ServerPrivacyPayload) => Promise<boolean>;
  flushPendingPrivacySync: () => Promise<void>;
  resetForLogout: () => void;
  setProtectScreenshots: (enabled: boolean) => Promise<void>;
  setBiometricsEnabled: (enabled: boolean) => Promise<void>;
  setFullScreenCalls: (enabled: boolean) => void;
  setHideActiveStatus: (enabled: boolean) => Promise<void>;
  setHideLastSeen: (enabled: boolean) => Promise<void>;
  setIsPublic: (enabled: boolean) => Promise<void>;
  setHideEmail: (enabled: boolean) => Promise<void>;
  setAutoClearChatsOnClose: (enabled: boolean) => Promise<void>;
  setMuteAllNotifications: (enabled: boolean) => Promise<void>;
  setDisguiseNotificationsAsNotes: (enabled: boolean) => Promise<void>;
  setDisguiseCallsAsNotes: (enabled: boolean) => Promise<void>;
  setAppPreset: (preset: AppLauncherPresetId) => boolean;
  unlockNotesToChatter: () => void;
  lockToNotesDisguise: () => void;
  setBiometricLocked: (locked: boolean) => void;
  setPeerScreenshotPrivacy: (userId: string, enabled?: boolean) => void;
  setPeerPrivacyBatch: (users: Array<{ _id?: string; screenshotPrivacy?: boolean }>) => void;
  hideChatWithPin: (peerId: string, pin: string) => Promise<void>;
  unhideChat: (peerId: string) => Promise<void>;
}

async function persistHiddenChats(map: Record<string, string>) {
  try {
    await AsyncStorage.setItem(hiddenChatsKeyForUser(activePrivacyUserId), JSON.stringify(map));
  } catch {
    // Ignore storage write error
  }
}

async function persistLocal(state: PersistedPrivacy) {
  try {
    await AsyncStorage.setItem(privacyKeyForUser(activePrivacyUserId), JSON.stringify(state));
  } catch {
    // Ignore storage write error
  }
}

async function persistPendingServerPatch(patch: ServerPrivacyPayload) {
  const key = pendingSyncKeyForUser(activePrivacyUserId);
  try {
    if (Object.keys(patch).length === 0) {
      await AsyncStorage.removeItem(key);
    } else {
      await AsyncStorage.setItem(key, JSON.stringify(patch));
    }
  } catch {
    // Ignore storage write error
  }
}

function getPersistedSnapshot(state: PrivacyState): PersistedPrivacy {
  return {
    protectScreenshots: state.protectScreenshots,
    biometricsEnabled: state.biometricsEnabled,
    hideActiveStatus: state.hideActiveStatus,
    hideLastSeen: state.hideLastSeen,
    isPublic: state.isPublic,
    hideEmail: state.hideEmail,
    autoClearChatsOnClose: state.autoClearChatsOnClose,
    muteAllNotifications: state.muteAllNotifications,
    disguiseNotificationsAsNotes: state.disguiseNotificationsAsNotes,
    disguiseCallsAsNotes: state.disguiseCallsAsNotes,
  };
}

export const usePrivacyStore = create<PrivacyState>((set, get) => ({
  protectScreenshots: true,
  biometricsEnabled: false,
  fullScreenCallsEnabled: true,
  hideActiveStatus: false,
  hideLastSeen: false,
  isPublic: true,
  hideEmail: false,
  autoClearChatsOnClose: false,
  muteAllNotifications: false,
  disguiseNotificationsAsNotes: true,
  disguiseCallsAsNotes: false,
  appPreset: Platform.OS === 'android' ? getActiveAppPreset() : 'chatter',
  notesVaultUnlocked: false,
  isBiometricLocked: false,
  peerScreenshotPrivacy: {},
  hiddenChats: {},
  isLoaded: false,
  isSyncingServer: false,
  pendingServerPrivacyPatch: {},

  loadPrivacy: async (userId?: string | null) => {
    const resolvedUserId = userId ?? activePrivacyUserId;
    if (get().isLoaded && resolvedUserId === activePrivacyUserId) return;
    activePrivacyUserId = resolvedUserId || null;
    const nativeFullScreen = getFullScreenCallsEnabled();
    const nativePreset = getActiveAppPreset();
    let loadedHiddenChats: Record<string, string> = {};
    let loadedPendingPatch: ServerPrivacyPayload = {};
    try {
      const scopedPrivKey = privacyKeyForUser(activePrivacyUserId);
      const scopedHiddenKey = hiddenChatsKeyForUser(activePrivacyUserId);
      const scopedPendingKey = pendingSyncKeyForUser(activePrivacyUserId);
      const [rawScoped, rawV2, rawV1, rawScopedHidden, rawLegacyHidden, rawPending] = await Promise.all([
        AsyncStorage.getItem(scopedPrivKey),
        scopedPrivKey !== PRIVACY_KEY ? AsyncStorage.getItem(PRIVACY_KEY) : Promise.resolve(null),
        AsyncStorage.getItem('chatter_privacy_settings_v1'),
        AsyncStorage.getItem(scopedHiddenKey),
        scopedHiddenKey !== HIDDEN_CHATS_KEY ? AsyncStorage.getItem(HIDDEN_CHATS_KEY) : Promise.resolve(null),
        AsyncStorage.getItem(scopedPendingKey),
      ]);
      const rawHidden = rawScopedHidden || rawLegacyHidden;
      if (rawHidden) {
        try {
          const parsedHidden = JSON.parse(rawHidden);
          if (parsedHidden && typeof parsedHidden === 'object' && !Array.isArray(parsedHidden)) {
            const clean: Record<string, string> = {};
            for (const [peerId, pin] of Object.entries(parsedHidden)) {
              if (peerId && typeof pin === 'string' && pin.trim().length > 0) {
                clean[peerId] = pin.trim();
              }
            }
            loadedHiddenChats = clean;
          }
        } catch {
          loadedHiddenChats = {};
        }
      }
      if (rawPending) {
        try {
          const parsedPending = JSON.parse(rawPending);
          if (parsedPending && typeof parsedPending === 'object' && !Array.isArray(parsedPending)) {
            loadedPendingPatch = parsedPending as ServerPrivacyPayload;
          }
        } catch {
          loadedPendingPatch = {};
        }
      }
      const raw = rawScoped || rawV2 || rawV1;
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedPrivacy;
        const muteVal =
          typeof parsed.muteAllNotifications === 'boolean' ? parsed.muteAllNotifications : false;
        const autoClearVal =
          typeof parsed.autoClearChatsOnClose === 'boolean' ? parsed.autoClearChatsOnClose : false;
        const disguiseNotifVal =
          typeof parsed.disguiseNotificationsAsNotes === 'boolean'
            ? parsed.disguiseNotificationsAsNotes
            : true;
        const disguiseCallsVal =
          typeof parsed.disguiseCallsAsNotes === 'boolean' ? parsed.disguiseCallsAsNotes : false;
        set({
          protectScreenshots:
            typeof parsed.protectScreenshots === 'boolean' ? parsed.protectScreenshots : true,
          biometricsEnabled:
            typeof parsed.biometricsEnabled === 'boolean' ? parsed.biometricsEnabled : false,
          hideActiveStatus:
            typeof parsed.hideActiveStatus === 'boolean' ? parsed.hideActiveStatus : false,
          hideLastSeen:
            typeof parsed.hideLastSeen === 'boolean' ? parsed.hideLastSeen : false,
          isPublic:
            typeof parsed.isPublic === 'boolean' ? parsed.isPublic : true,
          hideEmail:
            typeof parsed.hideEmail === 'boolean' ? parsed.hideEmail : false,
          autoClearChatsOnClose: autoClearVal,
          muteAllNotifications: muteVal,
          disguiseNotificationsAsNotes: disguiseNotifVal,
          disguiseCallsAsNotes: disguiseCallsVal,
          fullScreenCallsEnabled: nativeFullScreen,
          appPreset: nativePreset,
          hiddenChats: loadedHiddenChats,
          pendingServerPrivacyPatch: loadedPendingPatch,
          isLoaded: true,
        });
        setLocalNotificationsMuted(muteVal);
        setNotesNotificationPreferences({
          appPreset: nativePreset,
          disguiseNotificationsAsNotes: disguiseNotifVal,
          disguiseCallsAsNotes: disguiseCallsVal,
        });
        syncNativeSessionConfig({
          apiUrl: API_URL,
          autoClearOnClose: autoClearVal,
          muteAllNotifications: muteVal,
          appPreset: nativePreset,
          disguiseNotificationsAsNotes: disguiseNotifVal,
          disguiseCallsAsNotes: disguiseCallsVal,
        });
        return;
      }
    } catch {
      // Fall back safely to defaults
    }
    set({
      fullScreenCallsEnabled: nativeFullScreen,
      appPreset: nativePreset,
      hiddenChats: loadedHiddenChats,
      pendingServerPrivacyPatch: loadedPendingPatch,
      isLoaded: true,
    });
    setLocalNotificationsMuted(false);
    setNotesNotificationPreferences({
      appPreset: nativePreset,
      disguiseNotificationsAsNotes: true,
      disguiseCallsAsNotes: false,
    });
    syncNativeSessionConfig({
      apiUrl: API_URL,
      autoClearOnClose: false,
      muteAllNotifications: false,
      appPreset: nativePreset,
      disguiseNotificationsAsNotes: true,
      disguiseCallsAsNotes: false,
    });
  },

  syncFromAuthUser: (user) => {
    if (!user) return;
    const pending = get().pendingServerPrivacyPatch;
    const next: Partial<PrivacyState> = {};
    if (typeof user.screenshotPrivacy === 'boolean' && pending.screenshotPrivacy === undefined) {
      next.protectScreenshots = user.screenshotPrivacy;
    }
    if (typeof user.hideActiveStatus === 'boolean' && pending.hideActiveStatus === undefined) {
      next.hideActiveStatus = user.hideActiveStatus;
    }
    if (typeof user.hideLastSeen === 'boolean' && pending.hideLastSeen === undefined) {
      next.hideLastSeen = user.hideLastSeen;
    }
    if (typeof user.isPublic === 'boolean' && pending.isPublic === undefined) {
      next.isPublic = user.isPublic;
    }
    if (typeof user.hideEmail === 'boolean' && pending.hideEmail === undefined) {
      next.hideEmail = user.hideEmail;
    }
    if (typeof user.muteAllNotifications === 'boolean' && pending.muteAllNotifications === undefined) {
      next.muteAllNotifications = user.muteAllNotifications;
      setLocalNotificationsMuted(user.muteAllNotifications);
      syncNativeSessionConfig({ muteAllNotifications: user.muteAllNotifications });
    }
    if (Object.keys(next).length > 0) {
      set(next);
      persistLocal(getPersistedSnapshot(get()));
    }
  },

  updateServerPrivacy: async (patch) => {
    const mergedPatch: ServerPrivacyPayload = {
      ...get().pendingServerPrivacyPatch,
      ...patch,
    };
    set({ isSyncingServer: true, pendingServerPrivacyPatch: mergedPatch });
    await persistPendingServerPatch(mergedPatch);
    try {
      const res = await axiosInstance.put('/auth/privacy', mergedPatch);
      // Clear only keys whose values didn't change while this request was in flight
      const latestPending = { ...get().pendingServerPrivacyPatch };
      for (const [k, v] of Object.entries(mergedPatch) as Array<
        [keyof ServerPrivacyPayload, boolean | undefined]
      >) {
        if (latestPending[k] === v) {
          delete latestPending[k];
        }
      }
      set({ pendingServerPrivacyPatch: latestPending });
      await persistPendingServerPatch(latestPending);

      const updatedUser = res?.data?.updatedUser || res?.data;
      if (updatedUser && typeof updatedUser === 'object') {
        get().syncFromAuthUser(updatedUser);
        try {
          const { useAuthStore } = require('./useAuthStore');
          const { setCachedAuthUser } = require('../lib/cache');
          const curAuth = useAuthStore.getState().authUser;
          if (curAuth && updatedUser._id && String(curAuth._id) === String(updatedUser._id)) {
            const merged = { ...curAuth, ...updatedUser };
            useAuthStore.setState({ authUser: merged });
            setCachedAuthUser(merged);
          }
        } catch {
          // ignore
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      set({ isSyncingServer: false });
    }
  },

  flushPendingPrivacySync: async () => {
    const pending = get().pendingServerPrivacyPatch;
    if (!pending || Object.keys(pending).length === 0 || get().isSyncingServer) return;
    await get().updateServerPrivacy(pending);
  },

  resetForLogout: () => {
    activePrivacyUserId = null;
    setLocalNotificationsMuted(false);
    set({
      protectScreenshots: true,
      biometricsEnabled: false,
      hideActiveStatus: false,
      hideLastSeen: false,
      isPublic: true,
      hideEmail: false,
      autoClearChatsOnClose: false,
      muteAllNotifications: false,
      disguiseNotificationsAsNotes: true,
      disguiseCallsAsNotes: false,
      notesVaultUnlocked: false,
      isBiometricLocked: false,
      peerScreenshotPrivacy: {},
      hiddenChats: {},
      pendingServerPrivacyPatch: {},
      isLoaded: false,
      isSyncingServer: false,
    });
  },

  setProtectScreenshots: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ protectScreenshots: val, isLoaded: true });
    await persistLocal(getPersistedSnapshot(get()));
    await get().updateServerPrivacy({ screenshotPrivacy: val });
  },

  setBiometricsEnabled: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ biometricsEnabled: val, isLoaded: true });
    await persistLocal(getPersistedSnapshot(get()));
  },

  setFullScreenCalls: (enabled: boolean) => {
    const val = Boolean(enabled);
    setFullScreenCallsEnabled(val);
    set({ fullScreenCallsEnabled: val });
  },

  setHideActiveStatus: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ hideActiveStatus: val });
    await persistLocal(getPersistedSnapshot(get()));
    await get().updateServerPrivacy({ hideActiveStatus: val });
  },

  setHideLastSeen: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ hideLastSeen: val });
    await persistLocal(getPersistedSnapshot(get()));
    await get().updateServerPrivacy({ hideLastSeen: val });
  },

  setIsPublic: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ isPublic: val });
    await persistLocal(getPersistedSnapshot(get()));
    await get().updateServerPrivacy({ isPublic: val });
  },

  setHideEmail: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ hideEmail: val });
    await persistLocal(getPersistedSnapshot(get()));
    await get().updateServerPrivacy({ hideEmail: val });
  },

  setAutoClearChatsOnClose: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ autoClearChatsOnClose: val, isLoaded: true });
    await persistLocal(getPersistedSnapshot(get()));
    try {
      const { getStoredAuthCookie } = require('../lib/axios');
      const cookie = await getStoredAuthCookie();
      syncNativeSessionConfig({
        apiUrl: API_URL,
        authCookie: cookie || '',
        autoClearOnClose: val,
      });
    } catch {
      syncNativeSessionConfig({ apiUrl: API_URL, autoClearOnClose: val });
    }
  },

  setMuteAllNotifications: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ muteAllNotifications: val, isLoaded: true });
    setLocalNotificationsMuted(val);
    syncNativeSessionConfig({ muteAllNotifications: val });
    await persistLocal(getPersistedSnapshot(get()));
    await get().updateServerPrivacy({ muteAllNotifications: val });
  },

  setDisguiseNotificationsAsNotes: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ disguiseNotificationsAsNotes: val, isLoaded: true });
    setNotesNotificationPreferences({
      appPreset: get().appPreset,
      disguiseNotificationsAsNotes: val,
      disguiseCallsAsNotes: get().disguiseCallsAsNotes,
    });
    syncNativeSessionConfig({
      appPreset: get().appPreset,
      disguiseNotificationsAsNotes: val,
    });
    await persistLocal(getPersistedSnapshot(get()));
  },

  setDisguiseCallsAsNotes: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ disguiseCallsAsNotes: val, isLoaded: true });
    setNotesNotificationPreferences({
      appPreset: get().appPreset,
      disguiseNotificationsAsNotes: get().disguiseNotificationsAsNotes,
      disguiseCallsAsNotes: val,
    });
    syncNativeSessionConfig({
      appPreset: get().appPreset,
      disguiseCallsAsNotes: val,
    });
    await persistLocal(getPersistedSnapshot(get()));
  },

  setAppPreset: (preset: AppLauncherPresetId) => {
    const ok = setAppLauncherPreset(preset);
    if (ok) {
      set({
        appPreset: preset,
        notesVaultUnlocked: false,
      });
      setNotesNotificationPreferences({
        appPreset: preset,
        disguiseNotificationsAsNotes: get().disguiseNotificationsAsNotes,
        disguiseCallsAsNotes: get().disguiseCallsAsNotes,
      });
      syncNativeSessionConfig({
        appPreset: preset,
        disguiseNotificationsAsNotes: get().disguiseNotificationsAsNotes,
        disguiseCallsAsNotes: get().disguiseCallsAsNotes,
      });
    }
    return ok;
  },

  unlockNotesToChatter: () => {
    set({ notesVaultUnlocked: true });
  },

  lockToNotesDisguise: () => {
    set({ notesVaultUnlocked: false });
  },

  setBiometricLocked: (locked: boolean) => {
    const val = Boolean(locked);
    if (get().isBiometricLocked === val) return;
    set({ isBiometricLocked: val });
  },

  setPeerScreenshotPrivacy: (userId: string, enabled?: boolean) => {
    if (!userId || typeof enabled !== 'boolean') return;
    set((state) => {
      if (state.peerScreenshotPrivacy[userId] === enabled) return state;
      return {
        peerScreenshotPrivacy: {
          ...state.peerScreenshotPrivacy,
          [userId]: enabled,
        },
      };
    });
  },

  setPeerPrivacyBatch: (users) => {
    if (!Array.isArray(users) || users.length === 0) return;
    set((state) => {
      let changed = false;
      const next = { ...state.peerScreenshotPrivacy };
      for (const user of users) {
        const id = user?._id ? String(user._id) : '';
        if (!id || typeof user.screenshotPrivacy !== 'boolean') continue;
        if (next[id] !== user.screenshotPrivacy) {
          next[id] = user.screenshotPrivacy;
          changed = true;
        }
      }
      return changed ? { peerScreenshotPrivacy: next } : state;
    });
  },

  hideChatWithPin: async (peerId: string, pin: string) => {
    const cleanId = String(peerId || '').trim();
    const cleanPin = String(pin || '').trim();
    if (!cleanId || !cleanPin) return;
    const next = { ...get().hiddenChats, [cleanId]: cleanPin };
    set({ hiddenChats: next });
    await persistHiddenChats(next);
  },

  unhideChat: async (peerId: string) => {
    const cleanId = String(peerId || '').trim();
    if (!cleanId || !get().hiddenChats[cleanId]) return;
    const next = { ...get().hiddenChats };
    delete next[cleanId];
    set({ hiddenChats: next });
    await persistHiddenChats(next);
  },
}));

/**
 * True ONLY when Chatter is genuinely visible and unlocked on the user's screen
 * (AppState === 'active', not covered by BiometricLockOverlay, and not disguised as Notes).
 * Used to guarantee accurate "Active now" presence and prevent premature blue "Seen" receipts.
 */
export function isChatterForegroundVisible(appStateOverride?: string): boolean {
  if (Platform.OS !== 'web' && (appStateOverride ?? AppState.currentState) !== 'active') {
    return false;
  }
  const st = usePrivacyStore.getState();
  if (st.isBiometricLocked) return false;
  if (Platform.OS === 'android' && st.appPreset === 'notes' && !st.notesVaultUnlocked) {
    return false;
  }
  return true;
}
