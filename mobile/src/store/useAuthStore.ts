import { AppState, Platform } from 'react-native';
import { create } from 'zustand';
import { io, Socket } from 'socket.io-client';
import {
  axiosInstance,
  clearAuthCookie,
  getCachedJwtTokenSync,
  getStoredAuthCookie,
  hasStoredAuthCookie,
  setUnauthorizedHandler,
} from '../lib/axios';
import { API_URL, BASE_URL } from '../lib/config';
import {
  consumePendingAutoClearBefore,
  prewarmNativeLiveKitRegion,
  syncNativeSessionConfig,
} from '../lib/callPush';
import { clearSyncedPushToken, registerAndSyncPushToken } from '../lib/notifications';
import {
  clearAllChatDataCaches,
  clearCachedAuthUser,
  clearUserDataCaches,
  getCachedAuthUser,
  setCachedAuthUser,
} from '../lib/cache';
import { isChatterForegroundVisible } from './usePrivacyStore';

export interface AuthUser {
  _id: string;
  fullName: string;
  email: string;
  profilePic?: string;
  isVerified: boolean;
  lastSeen?: string | null;
  createdAt?: string;
  screenshotPrivacy?: boolean;
  hideActiveStatus?: boolean;
  hideLastSeen?: boolean;
  isPublic?: boolean;
  hideEmail?: boolean;
  muteAllNotifications?: boolean;
  blockedPeerIds?: string[];
}

interface AuthState {
  authUser: AuthUser | null;
  blockedPeerIds: string[];
  isSigningUp: boolean;
  isLoggingIn: boolean;
  isUpdatingProfile: boolean;
  isVerifying: boolean;
  isCheckingAuth: boolean;
  onlineUsers: string[];
  lastSeenMap: Record<string, string>;
  isSocketConnected: boolean;
  socket: Socket | null;

  syncBlockedPeerIds: (ids: string[]) => void;
  addBlockedPeerId: (peerId: string) => void;
  removeBlockedPeerId: (peerId: string) => void;
  checkAuth: () => Promise<void>;
  signUp: (data: { fullName: string; email: string; password: string }) => Promise<{ success: boolean; message?: string }>;
  logIn: (data: { email: string; password: string }) => Promise<{ success: boolean; message?: string }>;
  logOut: () => Promise<void>;
  updateProfile: (data: { profilePic: string }) => Promise<{ success: boolean; message?: string }>;
  updateFullname: (data: { fullName: string }) => Promise<{ success: boolean; message?: string }>;
  OtpVerify: (data: { email: string; otp: string }) => Promise<{ success: boolean; message?: string }>;
  resendOtp: (email: string) => Promise<{ success: boolean; message?: string }>;

  connectSocket: () => void;
  disConnectSocket: () => void;
}

function hydrateDataStores(userId: string) {
  try {
    // Lazy imports avoid circular store dependencies at module evaluation
    const { useFriendsStore } = require('./useFriendsStore');
    const { useChatStore } = require('./useChatStore');
    useFriendsStore.getState().hydrateFromCache(userId);
    useChatStore.getState().hydrateFromCache(userId);
  } catch {
    // ignore
  }
}

let appStateSubscription: ReturnType<typeof AppState.addEventListener> | null = null;
let heartbeatWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveHeartbeatFailures = 0;
let lastPrewarmedLiveKitHost = '';
let lastRegionPrewarmFetchAt = 0;
let authSessionEpoch = 0;

function prewarmLiveKitRegionFromBackend(force = false) {
  const now = Date.now();
  if (!force && now - lastRegionPrewarmFetchAt < 60_000) return;
  lastRegionPrewarmFetchAt = now;
  axiosInstance
    .get('/livekit/prewarm', { timeout: 4000 })
    .then((res) => {
      const url = res?.data?.url;
      const token = res?.data?.token;
      if (url && typeof url === 'string') {
        prewarmNativeLiveKitRegion(url, token || null);
      }
    })
    .catch(() => {
      // ignore — fallback to direct connect
    });
}

function prewarmLiveKitDnsOnce(livekitUrl?: string, prewarmToken?: string | null) {
  if (!livekitUrl || typeof livekitUrl !== 'string') return;
  const trimmed = livekitUrl.trim();
  if (!trimmed) return;
  const httpUrl = trimmed
    .replace(/^wss:\/\//i, 'https://')
    .replace(/^ws:\/\//i, 'http://')
    .replace(/\/+$/, '');
  if (!httpUrl.startsWith('http')) return;
  const hostChanged = lastPrewarmedLiveKitHost !== httpUrl;
  if (hostChanged) {
    lastPrewarmedLiveKitHost = httpUrl;
    fetch(httpUrl, { method: 'HEAD' }).catch(() => {
      lastPrewarmedLiveKitHost = '';
    });
  }
  try {
    if (prewarmToken) {
      prewarmNativeLiveKitRegion(trimmed, prewarmToken);
    } else if (hostChanged) {
      prewarmNativeLiveKitRegion(trimmed, null);
      prewarmLiveKitRegionFromBackend(false);
    }
  } catch {
    // ignore
  }
}

function clearSocketTimers() {
  if (heartbeatWatchdogTimer) {
    clearInterval(heartbeatWatchdogTimer);
    heartbeatWatchdogTimer = null;
  }
  if (disconnectGraceTimer) {
    clearTimeout(disconnectGraceTimer);
    disconnectGraceTimer = null;
  }
  consecutiveHeartbeatFailures = 0;
}

function syncChatStateOnActiveOrConnect() {
  try {
    const { socket } = useAuthStore.getState();
    if (socket?.connected && typeof socket.hasListeners === 'function' && socket.hasListeners('newSticker')) {
      socket.emit('syncPendingStickers');
    }
    if (socket?.connected && typeof socket.hasListeners === 'function' && socket.hasListeners('newVoiceMessage')) {
      socket.emit('syncPendingVoices');
    }
    const { useChatStore } = require('./useChatStore');
    const chatState = useChatStore.getState();
    chatState.hydrateBackgroundMessages();
    chatState.hydrateBackgroundVoices();
    chatState.fetchUnreadCounts();
    chatState.flushPendingMessages();
    chatState.flushPendingStickers();
    chatState.flushPendingVoices();
    if (chatState.selectedUser?._id) {
      chatState.getMessages(chatState.selectedUser._id);
      if (isChatterForegroundVisible()) {
        chatState.markMessageAsRead(chatState.selectedUser._id);
      }
    }
  } catch {
    // ignore
  }
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  authUser: null,
  blockedPeerIds: [],
  isSigningUp: false,
  isLoggingIn: false,
  isUpdatingProfile: false,
  isVerifying: false,
  isCheckingAuth: true,
  onlineUsers: [],
  lastSeenMap: {},
  isSocketConnected: false,
  socket: null,

  syncBlockedPeerIds: (ids: string[]) => {
    const clean = Array.from(
      new Set((Array.isArray(ids) ? ids : []).map((id) => id?.toString()).filter(Boolean))
    );
    const blockedSet = new Set(clean);
    set((state) => {
      const nextOnline = state.onlineUsers.filter((id) => !blockedSet.has(id));
      const nextLastSeen = { ...state.lastSeenMap };
      for (const bid of clean) {
        delete nextLastSeen[bid];
      }
      return {
        blockedPeerIds: clean,
        onlineUsers: nextOnline,
        lastSeenMap: nextLastSeen,
      };
    });
    if (clean.length > 0) {
      try {
        const { useChatStore } = require('./useChatStore');
        const { useFriendsStore } = require('./useFriendsStore');
        useChatStore.getState().hideBlockedPeers(clean);
        useFriendsStore.getState().hideBlockedPeers(clean);
      } catch {
        // ignore
      }
    }
  },

  addBlockedPeerId: (peerId: string) => {
    if (!peerId) return;
    const pid = peerId.toString();
    const current = get().blockedPeerIds;
    if (!current.includes(pid)) {
      get().syncBlockedPeerIds([...current, pid]);
    } else {
      get().syncBlockedPeerIds(current);
    }
  },

  removeBlockedPeerId: (peerId: string) => {
    if (!peerId) return;
    const pid = peerId.toString();
    const next = get().blockedPeerIds.filter((id) => id !== pid);
    set({ blockedPeerIds: next });
  },

  checkAuth: async () => {
    const checkEpoch = ++authSessionEpoch;
    let hydratedFromCache = false;
    let pendingAutoClearBefore = '';

    try {
      pendingAutoClearBefore = await consumePendingAutoClearBefore();
      const [hasCookie, cachedUser] = await Promise.all([
        hasStoredAuthCookie(),
        getCachedAuthUser<AuthUser>(),
      ]);

      if (checkEpoch !== authSessionEpoch) return;

      if (hasCookie && cachedUser?._id) {
        if (pendingAutoClearBefore) {
          await clearAllChatDataCaches(cachedUser._id, pendingAutoClearBefore);
        }
        if (checkEpoch !== authSessionEpoch) return;
        getStoredAuthCookie()
          .then((cookie) => {
            if (cookie && checkEpoch === authSessionEpoch) {
              syncNativeSessionConfig({ apiUrl: API_URL, authCookie: cookie });
            }
          })
          .catch(() => {});
        hydratedFromCache = true;
        set({ authUser: cachedUser, isCheckingAuth: false });
        try {
          const { usePrivacyStore } = require('./usePrivacyStore');
          usePrivacyStore.getState().loadPrivacy(cachedUser._id).catch(() => {});
        } catch {
          // ignore
        }
        hydrateDataStores(cachedUser._id);
        get().connectSocket();
        registerAndSyncPushToken().catch(() => {});
      }
    } catch {
      // Fall through cleanly to network check
    }

    try {
      const res = await axiosInstance.get('/auth/check');
      if (checkEpoch !== authSessionEpoch) return;
      const freshUser = res.data as AuthUser;
      if (pendingAutoClearBefore && freshUser?._id) {
        await clearAllChatDataCaches(freshUser._id, pendingAutoClearBefore);
        axiosInstance
          .post('/messages/clear-all', { before: pendingAutoClearBefore })
          .catch(() => {});
        try {
          const { useChatStore } = require('./useChatStore');
          useChatStore.getState().clearAllChatsLocal(pendingAutoClearBefore);
        } catch {
          // ignore
        }
      }
      if (checkEpoch !== authSessionEpoch) return;
      set({ authUser: freshUser, isCheckingAuth: false });
      if (Array.isArray(freshUser?.blockedPeerIds)) {
        get().syncBlockedPeerIds(freshUser.blockedPeerIds);
      }
      await setCachedAuthUser(freshUser);
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        const privStore = usePrivacyStore.getState();
        await privStore.loadPrivacy(freshUser._id);
        privStore.syncFromAuthUser(freshUser);
        const cookie = await getStoredAuthCookie();
        if (checkEpoch === authSessionEpoch) {
          syncNativeSessionConfig({
            apiUrl: API_URL,
            authCookie: cookie || '',
            autoClearOnClose: usePrivacyStore.getState().autoClearChatsOnClose,
            muteAllNotifications: usePrivacyStore.getState().muteAllNotifications,
            appPreset: usePrivacyStore.getState().appPreset,
            disguiseNotificationsAsNotes: usePrivacyStore.getState().disguiseNotificationsAsNotes,
            disguiseCallsAsNotes: usePrivacyStore.getState().disguiseCallsAsNotes,
          });
        }
      } catch {
        // ignore
      }

      if (checkEpoch !== authSessionEpoch) return;
      if (!hydratedFromCache && freshUser?._id) {
        hydrateDataStores(freshUser._id);
      }

      get().connectSocket();
      registerAndSyncPushToken().catch(() => {});
    } catch (error: any) {
      if (checkEpoch !== authSessionEpoch) return;
      const status = error?.response?.status;
      if (status === 401 || status === 403 || !hydratedFromCache) {
        if (status === 401 || status === 403) {
          await clearAuthCookie();
          await clearCachedAuthUser();
          get().disConnectSocket();
        }
        set({ authUser: null, isCheckingAuth: false });
      } else {
        // Offline / transient network timeout: preserve cached user so offline history remains viewable
        set({ isCheckingAuth: false });
      }
    }
  },

  signUp: async (data) => {
    set({ isSigningUp: true });
    try {
      await axiosInstance.post('/auth/signup', data);
      await get().checkAuth();
      get().connectSocket();
      return { success: true };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Signup failed';
      return { success: false, message };
    } finally {
      set({ isSigningUp: false });
    }
  },

  logIn: async (data) => {
    set({ isLoggingIn: true });
    try {
      await axiosInstance.post('/auth/login', data);
      await get().checkAuth();
      get().connectSocket();
      return { success: true };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Login failed';
      return { success: false, message };
    } finally {
      set({ isLoggingIn: false });
    }
  },

  logOut: async () => {
    authSessionEpoch += 1;
    const userId = get().authUser?._id;
    try {
      await Promise.allSettled([
        clearSyncedPushToken(),
        axiosInstance.post('/auth/logout', undefined, { timeout: 3500 }),
      ]);
    } catch {
      // Continue cleanup anyway
    } finally {
      await clearAuthCookie();
      await clearCachedAuthUser();
      syncNativeSessionConfig({
        authCookie: '',
        autoClearOnClose: false,
      });
      if (userId) {
        await clearUserDataCaches(userId);
      }
      get().disConnectSocket();
      set({
        authUser: null,
        blockedPeerIds: [],
        onlineUsers: [],
        lastSeenMap: {},
        isSocketConnected: false,
      });
      try {
        const { useChatStore } = require('./useChatStore');
        const { useFriendsStore } = require('./useFriendsStore');
        const { useCallStore } = require('./useCallStore');
        const { usePrivacyStore } = require('./usePrivacyStore');
        const { stopVoicePlayback } = require('../lib/voiceMessages');
        stopVoicePlayback().catch(() => {});
        useCallStore.getState().resetCallState?.();
        useChatStore.getState().reset();
        useFriendsStore.getState().reset();
        usePrivacyStore.getState().resetForLogout?.();
      } catch {
        // ignore
      }
    }
  },

  updateProfile: async (data) => {
    set({ isUpdatingProfile: true });
    try {
      const res = await axiosInstance.put('/auth/update-profile', data);
      set({ authUser: res.data.updatedUser });
      await setCachedAuthUser(res.data.updatedUser);
      return { success: true };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Profile update failed';
      return { success: false, message };
    } finally {
      set({ isUpdatingProfile: false });
    }
  },

  updateFullname: async (data) => {
    try {
      const res = await axiosInstance.put('/auth/update-fullname', data);
      set({ authUser: res.data.updatedUser });
      await setCachedAuthUser(res.data.updatedUser);
      return { success: true };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Name update failed';
      return { success: false, message };
    }
  },

  OtpVerify: async (data) => {
    set({ isVerifying: true });
    try {
      await axiosInstance.post('/auth/verify', data);
      await get().checkAuth();
      return { success: true };
    } catch (error: any) {
      const message = error.response?.data?.message || 'OTP verification failed';
      return { success: false, message };
    } finally {
      set({ isVerifying: false });
    }
  },

  resendOtp: async (email) => {
    try {
      await axiosInstance.post('/auth/resend-otp', { email });
      await get().checkAuth();
      return { success: true };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to resend OTP';
      return { success: false, message };
    }
  },

  connectSocket: () => {
    const { authUser } = get();
    if (!authUser || get().socket?.connected) return;

    const existing = get().socket;
    if (existing) {
      if (!existing.connected) existing.connect();
      return;
    }

    const socket = io(BASE_URL, {
      auth: (cb) => {
        const jwtToken = getCachedJwtTokenSync();
        cb({
          ...(jwtToken ? { token: jwtToken } : {}),
          platform: Platform.OS,
          foreground: isChatterForegroundVisible(),
        });
      },
      query: {
        userId: authUser._id,
        platform: Platform.OS,
        foreground: isChatterForegroundVisible() ? 'true' : 'false',
      },
      // WebSocket-first handshake (~60ms 1-RTT connect instead of 400-700ms multi-RTT polling upgrade),
      // with automatic HTTP polling fallback + 2G-safe timeouts.
      transports: ['websocket', 'polling'],
      upgrade: true,
      rememberUpgrade: true,
      timeout: 25000,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 400,
      reconnectionDelayMax: 6000,
    });

    set({ socket, isSocketConnected: socket.connected });

    socket.on('getOnlineUsers', (userIds: string[]) => {
      const blockedSet = new Set(get().blockedPeerIds);
      const filtered = (Array.isArray(userIds) ? userIds.map(String) : []).filter(
        (id) => !blockedSet.has(id)
      );
      if (!sameStringArray(get().onlineUsers, filtered)) {
        set({ onlineUsers: filtered });
      }
    });

    socket.on('connect_error', (err) => {
      console.warn('[socket] connect_error:', err?.message || err);
      if (get().isSocketConnected) {
        set({ isSocketConnected: false });
      }
    });

    socket.on('userBlocked', ({ peerId }: { peerId?: string }) => {
      if (!peerId) return;
      get().addBlockedPeerId(peerId.toString());
    });

    socket.on('userUnblocked', ({ peerId }: { peerId?: string }) => {
      if (!peerId) return;
      get().removeBlockedPeerId(peerId.toString());
      try {
        const { useFriendsStore } = require('./useFriendsStore');
        const { useChatStore } = require('./useChatStore');
        useFriendsStore.getState().getFriends(true);
        useChatStore.getState().getUsers(true);
        useChatStore.getState().fetchUnreadCounts();
      } catch {
        // ignore
      }
    });

    socket.on('userLastSeen', ({ userId, lastSeen }: { userId?: string; lastSeen?: string | null }) => {
      if (!userId) return;
      const uid = userId.toString();
      if (get().blockedPeerIds.includes(uid)) return;
      set((state) => {
        const nextMap = { ...state.lastSeenMap };
        if (lastSeen) {
          nextMap[uid] = lastSeen;
        } else {
          delete nextMap[uid];
        }
        return { lastSeenMap: nextMap };
      });
    });

    socket.on('userPrivacyUpdated', (payload: any) => {
      if (!payload?.userId) return;
      const uid = String(payload.userId);
      const currentAuth = get().authUser;
      if (currentAuth && String(currentAuth._id) === uid) {
        const updatedAuth = {
          ...currentAuth,
          ...(typeof payload.screenshotPrivacy === 'boolean'
            ? { screenshotPrivacy: payload.screenshotPrivacy }
            : {}),
          ...(typeof payload.hideActiveStatus === 'boolean'
            ? { hideActiveStatus: payload.hideActiveStatus }
            : {}),
          ...(typeof payload.hideLastSeen === 'boolean'
            ? { hideLastSeen: payload.hideLastSeen }
            : {}),
          ...(typeof payload.isPublic === 'boolean' ? { isPublic: payload.isPublic } : {}),
          ...(typeof payload.hideEmail === 'boolean' ? { hideEmail: payload.hideEmail } : {}),
        };
        set({ authUser: updatedAuth });
        try {
          const { usePrivacyStore } = require('./usePrivacyStore');
          usePrivacyStore.getState().syncFromAuthUser(updatedAuth);
        } catch {
          // ignore
        }
      }

      if (payload.hideLastSeen === true || payload.lastSeen === null) {
        set((state) => {
          const nextMap = { ...state.lastSeenMap };
          delete nextMap[uid];
          return { lastSeenMap: nextMap };
        });
      }

      if (typeof payload.screenshotPrivacy === 'boolean') {
        try {
          const { usePrivacyStore } = require('./usePrivacyStore');
          usePrivacyStore.getState().setPeerScreenshotPrivacy(uid, payload.screenshotPrivacy);
        } catch {
          // ignore
        }
      }

      try {
        const patchUser = (u: any) => {
          if (!u || String(u._id) !== uid) return u;
          return {
            ...u,
            ...(typeof payload.screenshotPrivacy === 'boolean'
              ? { screenshotPrivacy: payload.screenshotPrivacy }
              : {}),
            ...(typeof payload.hideActiveStatus === 'boolean'
              ? { hideActiveStatus: payload.hideActiveStatus }
              : {}),
            ...(typeof payload.hideLastSeen === 'boolean'
              ? { hideLastSeen: payload.hideLastSeen }
              : {}),
            ...(payload.hideLastSeen ? { lastSeen: null } : {}),
            ...(typeof payload.isPublic === 'boolean' ? { isPublic: payload.isPublic } : {}),
            ...(typeof payload.hideEmail === 'boolean' ? { hideEmail: payload.hideEmail } : {}),
            ...(payload.hideEmail === true ? { email: '' } : {}),
          };
        };

        const { useChatStore } = require('./useChatStore');
        useChatStore.setState((s: any) => {
          const updatedUsers = Array.isArray(s.users) ? s.users.map(patchUser) : s.users;
          const filteredUsers =
            payload.isPublic === false && Array.isArray(updatedUsers)
              ? updatedUsers.filter((u: any) => String(u._id) !== uid)
              : updatedUsers;
          const nextPeers =
            s.conversationPeers && s.conversationPeers[uid]
              ? { ...s.conversationPeers, [uid]: patchUser(s.conversationPeers[uid]) }
              : s.conversationPeers;
          return {
            users: filteredUsers,
            conversationPeers: nextPeers,
            selectedUser: patchUser(s.selectedUser),
          };
        });

        const { useFriendsStore } = require('./useFriendsStore');
        useFriendsStore.setState((s: any) => ({
          friends: Array.isArray(s.friends) ? s.friends.map(patchUser) : s.friends,
        }));

        if (payload.hideEmail === false && (!currentAuth || String(currentAuth._id) !== uid)) {
          useChatStore.getState().getUsers(true);
          useFriendsStore.getState().getFriends(true);
        }

        const { useCallStore } = require('./useCallStore');
        useCallStore.setState((s: any) => ({
          targetUser: patchUser(s.targetUser),
        }));
      } catch {
        // ignore store patch error
      }
    });

    socket.on(
      'serverConfig',
      (cfg: { livekitUrl?: string; livekitPrewarmToken?: string | null } | null) => {
        if (cfg?.livekitUrl) {
          prewarmLiveKitDnsOnce(cfg.livekitUrl, cfg.livekitPrewarmToken || null);
        }
      }
    );

    socket.on('connect', () => {
      consecutiveHeartbeatFailures = 0;
      if (disconnectGraceTimer) {
        clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
      set({ isSocketConnected: true });
      socket.emit('appState', { foreground: isChatterForegroundVisible() });
      socket.emit('requestOnlineUsers');
      registerAndSyncPushToken().catch(() => {});

      try {
        const { useCallStore } = require('./useCallStore');
        const callState = useCallStore.getState();
        const pendingDecline = callState.pendingDecline;
        if (pendingDecline?.callerId) {
          socket.emit('rejectCall', {
            to: pendingDecline.callerId,
            ...(pendingDecline.roomName ? { roomName: pendingDecline.roomName } : {}),
          });
          useCallStore.setState({ pendingDecline: null });
        }
        callState.reconcileActiveCallOnSocketReconnect?.();
      } catch {
        // ignore
      }

      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore.getState().flushPendingPrivacySync?.();
      } catch {
        // ignore
      }

      syncChatStateOnActiveOrConnect();
    });

    socket.on('disconnect', () => {
      set({ isSocketConnected: false });
      try {
        const { useChatStore } = require('./useChatStore');
        useChatStore.setState({
          typingUsers: {},
          typingActivityByUser: {},
          isTyping: false,
          typingActivity: null,
        });
      } catch {
        // ignore
      }
      if (disconnectGraceTimer) clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = setTimeout(() => {
        if (!get().isSocketConnected) {
          set({ onlineUsers: [] });
        }
      }, 8000);
    });

    const probeOrReconnectSocket = (fullSync: boolean) => {
      const { authUser: currentUser, socket: activeSocket, connectSocket: ensureConnect } = get();
      if (!currentUser) return;
      if (!activeSocket) {
        ensureConnect();
        return;
      }
      if (!activeSocket.connected) {
        if (get().isSocketConnected) {
          set({ isSocketConnected: false });
        }
        activeSocket.connect();
        return;
      }

      // 2G-safe lightweight heartbeat probe (snappy 3.5s on foreground resume so stale background
      // TCP sockets recover quickly; 8s on background periodic watchdogs).
      activeSocket.timeout(fullSync ? 3500 : 8000).emit('heartbeat', (err: any) => {
        if (err) {
          consecutiveHeartbeatFailures += 1;
          if (fullSync || consecutiveHeartbeatFailures >= 2) {
            consecutiveHeartbeatFailures = 0;
            set({ isSocketConnected: false });
            try {
              activeSocket.disconnect();
            } catch {
              // ignore
            }
            activeSocket.connect();
          }
        } else {
          consecutiveHeartbeatFailures = 0;
          if (fullSync) {
            activeSocket.emit('appState', { foreground: isChatterForegroundVisible() });
            activeSocket.emit('requestOnlineUsers');
            registerAndSyncPushToken().catch(() => {});
            try {
              const { useCallStore } = require('./useCallStore');
              useCallStore.getState().reconcileActiveCallOnSocketReconnect?.();
            } catch {
              // ignore
            }
          }
        }
      });
    };

    if (!heartbeatWatchdogTimer) {
      heartbeatWatchdogTimer = setInterval(() => {
        if (AppState.currentState === 'active') {
          probeOrReconnectSocket(false);
        }
      }, 20000);
    }

    if (!appStateSubscription) {
      let lastAppState: string = AppState.currentState || 'active';
      appStateSubscription = AppState.addEventListener('change', (nextState) => {
        const isForeground = nextState === 'active';
        const wasBackground = lastAppState !== 'active';
        lastAppState = nextState;

        const activeSocket = get().socket;
        if (activeSocket?.connected) {
          // When Android ActiveCallActivity overlays MainActivity during a pure-native call,
          // MainActivity enters background, but the user is still actively in a Chatter call —
          // keep server foreground presence true instead of falsely broadcasting "Last seen just now".
          let inNativeCall = false;
          try {
            const { useCallStore } = require('./useCallStore');
            inNativeCall = Boolean(useCallStore.getState().nativeCallActive);
          } catch {
            // ignore
          }
          activeSocket.emit('appState', {
            foreground: inNativeCall || isChatterForegroundVisible(nextState),
          });
        }

        if (!wasBackground || !isForeground) return;
        // Immediately sync missed/background messages & unread counts on resume without waiting
        // for heartbeat RTT or an 8s dead-socket timeout!
        syncChatStateOnActiveOrConnect();
        probeOrReconnectSocket(true);
      });
    }
  },

  disConnectSocket: () => {
    clearSocketTimers();
    if (appStateSubscription) {
      appStateSubscription.remove();
      appStateSubscription = null;
    }
    if (get().socket) {
      get().socket?.disconnect();
    }
    set({ socket: null, isSocketConnected: false, onlineUsers: [] });
  },
}));

setUnauthorizedHandler(() => {
  const st = useAuthStore.getState();
  if (st.authUser) {
    st.logOut().catch(() => {});
  }
});
