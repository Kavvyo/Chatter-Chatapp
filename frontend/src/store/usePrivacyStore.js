import { create } from "zustand";
import { axiosInstanace } from "../lib/axios";
import toast from "react-hot-toast";

const STORAGE_KEY = "chatter_privacy_settings_v2";
const LEGACY_STORAGE_KEY = "chatter_privacy_settings_v1";
const DEFAULT_FAVICON_HREF = "/favicon.ico";

function loadInitialSettings() {
  try {
    const raw =
      localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        protectScreenshots:
          typeof parsed?.protectScreenshots === "boolean"
            ? parsed.protectScreenshots
            : true,
        hideActiveStatus:
          typeof parsed?.hideActiveStatus === "boolean" ? parsed.hideActiveStatus : false,
        hideLastSeen:
          typeof parsed?.hideLastSeen === "boolean" ? parsed.hideLastSeen : false,
        isPublic:
          typeof parsed?.isPublic === "boolean" ? parsed.isPublic : true,
        hideEmail:
          typeof parsed?.hideEmail === "boolean" ? parsed.hideEmail : false,
        muteAllNotifications:
          typeof parsed?.muteAllNotifications === "boolean"
            ? parsed.muteAllNotifications
            : false,
        appTitle:
          typeof parsed?.appTitle === "string" && parsed.appTitle.trim()
            ? parsed.appTitle.trim()
            : "Chatter",
        appIconUrl:
          typeof parsed?.appIconUrl === "string" ? parsed.appIconUrl.trim() : "",
      };
    }
  } catch {
    // Ignore storage read errors
  }
  return {
    protectScreenshots: true,
    hideActiveStatus: false,
    hideLastSeen: false,
    isPublic: true,
    hideEmail: false,
    muteAllNotifications: false,
    appTitle: "Chatter",
    appIconUrl: "",
  };
}

function persistSettings(state) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        protectScreenshots: state.protectScreenshots,
        hideActiveStatus: state.hideActiveStatus,
        hideLastSeen: state.hideLastSeen,
        isPublic: state.isPublic,
        hideEmail: state.hideEmail,
        muteAllNotifications: state.muteAllNotifications,
        appTitle: state.appTitle,
        appIconUrl: state.appIconUrl,
      })
    );
  } catch {
    // Ignore storage write errors
  }
}

export function applyWebBranding(appTitle, appIconUrl) {
  if (typeof document === "undefined") return;
  const cleanTitle = typeof appTitle === "string" && appTitle.trim() ? appTitle.trim() : "Chatter";
  document.title = cleanTitle;

  const iconHref =
    typeof appIconUrl === "string" && appIconUrl.trim() ? appIconUrl.trim() : DEFAULT_FAVICON_HREF;
  let link = document.querySelector("link[rel~='icon']");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  link.href = iconHref;
}

const initial = loadInitialSettings();
applyWebBranding(initial.appTitle, initial.appIconUrl);

export const usePrivacyStore = create((set, get) => ({
  protectScreenshots: initial.protectScreenshots,
  hideActiveStatus: initial.hideActiveStatus,
  hideLastSeen: initial.hideLastSeen,
  isPublic: initial.isPublic,
  hideEmail: initial.hideEmail,
  muteAllNotifications: initial.muteAllNotifications,
  appTitle: initial.appTitle,
  appIconUrl: initial.appIconUrl,
  peerScreenshotPrivacy: {},
  isUpdatingPrivacy: false,

  syncFromAuthUser: (user) => {
    if (!user) return;
    const patch = {};
    if (typeof user.screenshotPrivacy === "boolean") {
      patch.protectScreenshots = user.screenshotPrivacy;
    }
    if (typeof user.hideActiveStatus === "boolean") {
      patch.hideActiveStatus = user.hideActiveStatus;
    }
    if (typeof user.hideLastSeen === "boolean") {
      patch.hideLastSeen = user.hideLastSeen;
    }
    if (typeof user.isPublic === "boolean") {
      patch.isPublic = user.isPublic;
    }
    if (typeof user.hideEmail === "boolean") {
      patch.hideEmail = user.hideEmail;
    }
    if (typeof user.muteAllNotifications === "boolean") {
      patch.muteAllNotifications = user.muteAllNotifications;
    }
    if (Object.keys(patch).length > 0) {
      set(patch);
      persistSettings(get());
    }
  },

  updateServerPrivacy: async (patch) => {
    set({ isUpdatingPrivacy: true });
    try {
      const res = await axiosInstanace.put("/auth/privacy", patch);
      const updatedUser = res?.data?.updatedUser || res?.data;
      if (updatedUser && typeof updatedUser === "object") {
        get().syncFromAuthUser(updatedUser);
      }
      return true;
    } catch (error) {
      toast.error(error?.response?.data?.message || "Failed to update privacy setting");
      return false;
    } finally {
      set({ isUpdatingPrivacy: false });
    }
  },

  setProtectScreenshots: async (enabled) => {
    const value = Boolean(enabled);
    set({ protectScreenshots: value });
    persistSettings(get());
    await get().updateServerPrivacy({ screenshotPrivacy: value });
  },

  setHideActiveStatus: async (enabled) => {
    const value = Boolean(enabled);
    set({ hideActiveStatus: value });
    persistSettings(get());
    await get().updateServerPrivacy({ hideActiveStatus: value });
  },

  setHideLastSeen: async (enabled) => {
    const value = Boolean(enabled);
    set({ hideLastSeen: value });
    persistSettings(get());
    await get().updateServerPrivacy({ hideLastSeen: value });
  },

  setIsPublic: async (enabled) => {
    const value = Boolean(enabled);
    set({ isPublic: value });
    persistSettings(get());
    await get().updateServerPrivacy({ isPublic: value });
  },

  setHideEmail: async (enabled) => {
    const value = Boolean(enabled);
    set({ hideEmail: value });
    persistSettings(get());
    await get().updateServerPrivacy({ hideEmail: value });
  },

  setMuteAllNotifications: async (enabled) => {
    const value = Boolean(enabled);
    set({ muteAllNotifications: value });
    persistSettings(get());
    await get().updateServerPrivacy({ muteAllNotifications: value });
  },

  setWebBranding: ({ appTitle, appIconUrl }) => {
    const nextTitle =
      typeof appTitle === "string" && appTitle.trim() ? appTitle.trim() : "Chatter";
    const nextIcon = typeof appIconUrl === "string" ? appIconUrl.trim() : "";
    set({ appTitle: nextTitle, appIconUrl: nextIcon });
    persistSettings(get());
    applyWebBranding(nextTitle, nextIcon);
  },

  setPeerScreenshotPrivacy: (userId, enabled) => {
    if (!userId || typeof enabled !== "boolean") return;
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
        const id = user?._id ? String(user._id) : "";
        if (!id || typeof user.screenshotPrivacy !== "boolean") continue;
        if (next[id] !== user.screenshotPrivacy) {
          next[id] = user.screenshotPrivacy;
          changed = true;
        }
      }
      return changed ? { peerScreenshotPrivacy: next } : state;
    });
  },
}));
