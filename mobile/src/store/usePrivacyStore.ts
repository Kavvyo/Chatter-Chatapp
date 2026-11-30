import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { axiosInstance } from '../lib/axios';
import {
  AppLauncherPresetId,
  getActiveAppPreset,
  getFullScreenCallsEnabled,
  setAppLauncherPreset,
  setFullScreenCallsEnabled,
} from '../lib/callAudio';

const PRIVACY_KEY = 'chatter_privacy_settings_v2';

export interface ServerPrivacyPayload {
  screenshotPrivacy?: boolean;
  hideActiveStatus?: boolean;
  hideLastSeen?: boolean;
  isPublic?: boolean;
}

interface PersistedPrivacy {
  protectScreenshots?: boolean;
  biometricsEnabled?: boolean;
  hideActiveStatus?: boolean;
  hideLastSeen?: boolean;
  isPublic?: boolean;
}

interface PrivacyState {
  protectScreenshots: boolean;
  biometricsEnabled: boolean;
  fullScreenCallsEnabled: boolean;
  hideActiveStatus: boolean;
  hideLastSeen: boolean;
  isPublic: boolean;
  appPreset: AppLauncherPresetId;
  peerScreenshotPrivacy: Record<string, boolean>;
  isLoaded: boolean;
  isSyncingServer: boolean;

  loadPrivacy: () => Promise<void>;
  syncFromAuthUser: (user?: ServerPrivacyPayload | null) => void;
  updateServerPrivacy: (patch: ServerPrivacyPayload) => Promise<boolean>;
  setProtectScreenshots: (enabled: boolean) => Promise<void>;
  setBiometricsEnabled: (enabled: boolean) => Promise<void>;
  setFullScreenCalls: (enabled: boolean) => void;
  setHideActiveStatus: (enabled: boolean) => Promise<void>;
  setHideLastSeen: (enabled: boolean) => Promise<void>;
  setIsPublic: (enabled: boolean) => Promise<void>;
  setAppPreset: (preset: AppLauncherPresetId) => boolean;
  setPeerScreenshotPrivacy: (userId: string, enabled?: boolean) => void;
  setPeerPrivacyBatch: (users: Array<{ _id?: string; screenshotPrivacy?: boolean }>) => void;
}

async function persistLocal(state: PersistedPrivacy) {
  try {
    await AsyncStorage.setItem(PRIVACY_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage write error
  }
}

export const usePrivacyStore = create<PrivacyState>((set, get) => ({
  protectScreenshots: true,
  biometricsEnabled: false,
  fullScreenCallsEnabled: true,
  hideActiveStatus: false,
  hideLastSeen: false,
  isPublic: true,
  appPreset: 'chatter',
  peerScreenshotPrivacy: {},
  isLoaded: false,
  isSyncingServer: false,

  loadPrivacy: async () => {
    if (get().isLoaded) return;
    const nativeFullScreen = getFullScreenCallsEnabled();
    const nativePreset = getActiveAppPreset();
    try {
      const raw = (await AsyncStorage.getItem(PRIVACY_KEY))
        || (await AsyncStorage.getItem('chatter_privacy_settings_v1'));
      if (raw) {
        const parsed = JSON.parse(raw) as PersistedPrivacy;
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
          fullScreenCallsEnabled: nativeFullScreen,
          appPreset: nativePreset,
          isLoaded: true,
        });
        return;
      }
    } catch {
      // Fall back safely to defaults
    }
    set({
      fullScreenCallsEnabled: nativeFullScreen,
      appPreset: nativePreset,
      isLoaded: true,
    });
  },

  syncFromAuthUser: (user) => {
    if (!user) return;
    const next: Partial<PrivacyState> = {};
    if (typeof user.screenshotPrivacy === 'boolean') {
      next.protectScreenshots = user.screenshotPrivacy;
    }
    if (typeof user.hideActiveStatus === 'boolean') {
      next.hideActiveStatus = user.hideActiveStatus;
    }
    if (typeof user.hideLastSeen === 'boolean') {
      next.hideLastSeen = user.hideLastSeen;
    }
    if (typeof user.isPublic === 'boolean') {
      next.isPublic = user.isPublic;
    }
    if (Object.keys(next).length > 0) {
      set(next);
      const s = get();
      persistLocal({
        protectScreenshots: s.protectScreenshots,
        biometricsEnabled: s.biometricsEnabled,
        hideActiveStatus: s.hideActiveStatus,
        hideLastSeen: s.hideLastSeen,
        isPublic: s.isPublic,
      });
    }
  },

  updateServerPrivacy: async (patch) => {
    set({ isSyncingServer: true });
    try {
      const res = await axiosInstance.put('/auth/privacy', patch);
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

  setProtectScreenshots: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ protectScreenshots: val, isLoaded: true });
    const s = get();
    await persistLocal({
      protectScreenshots: val,
      biometricsEnabled: s.biometricsEnabled,
      hideActiveStatus: s.hideActiveStatus,
      hideLastSeen: s.hideLastSeen,
      isPublic: s.isPublic,
    });
    await get().updateServerPrivacy({ screenshotPrivacy: val });
  },

  setBiometricsEnabled: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ biometricsEnabled: val, isLoaded: true });
    const s = get();
    await persistLocal({
      protectScreenshots: s.protectScreenshots,
      biometricsEnabled: val,
      hideActiveStatus: s.hideActiveStatus,
      hideLastSeen: s.hideLastSeen,
      isPublic: s.isPublic,
    });
  },

  setFullScreenCalls: (enabled: boolean) => {
    const val = Boolean(enabled);
    setFullScreenCallsEnabled(val);
    set({ fullScreenCallsEnabled: val });
  },

  setHideActiveStatus: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ hideActiveStatus: val });
    const s = get();
    await persistLocal({
      protectScreenshots: s.protectScreenshots,
      biometricsEnabled: s.biometricsEnabled,
      hideActiveStatus: val,
      hideLastSeen: s.hideLastSeen,
      isPublic: s.isPublic,
    });
    await get().updateServerPrivacy({ hideActiveStatus: val });
  },

  setHideLastSeen: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ hideLastSeen: val });
    const s = get();
    await persistLocal({
      protectScreenshots: s.protectScreenshots,
      biometricsEnabled: s.biometricsEnabled,
      hideActiveStatus: s.hideActiveStatus,
      hideLastSeen: val,
      isPublic: s.isPublic,
    });
    await get().updateServerPrivacy({ hideLastSeen: val });
  },

  setIsPublic: async (enabled: boolean) => {
    const val = Boolean(enabled);
    set({ isPublic: val });
    const s = get();
    await persistLocal({
      protectScreenshots: s.protectScreenshots,
      biometricsEnabled: s.biometricsEnabled,
      hideActiveStatus: s.hideActiveStatus,
      hideLastSeen: s.hideLastSeen,
      isPublic: val,
    });
    await get().updateServerPrivacy({ isPublic: val });
  },

  setAppPreset: (preset: AppLauncherPresetId) => {
    const ok = setAppLauncherPreset(preset);
    if (ok) {
      set({ appPreset: preset });
    }
    return ok;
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
}));
