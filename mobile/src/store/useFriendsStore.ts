import { create } from 'zustand';
import { axiosInstance } from '../lib/axios';
import { useAuthStore } from './useAuthStore';
import { useChatStore, ChatUser } from './useChatStore';
import {
  getCachedFriends,
  getCachedPendingRequests,
  prefetchImageUrls,
  setCachedFriends,
  setCachedPendingRequests,
} from '../lib/cache';
import { prewarmCallPalettes } from '../lib/callPush';

export interface FriendRequest {
  _id: string;
  requester: ChatUser;
  recipient: ChatUser;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
}

interface FriendsState {
  friends: ChatUser[];
  isFriendsLoading: boolean;
  pendingRequests: FriendRequest[];

  hydrateFromCache: (userId: string) => Promise<void>;
  getFriends: (silent?: boolean) => Promise<void>;
  sendRequest: (userId: string) => Promise<{ success: boolean; message?: string }>;
  getPendingRequests: () => Promise<void>;
  acceptRequest: (userId: string) => Promise<{ success: boolean; message?: string }>;
  cancelRequest: (userId: string) => Promise<{ success: boolean; message?: string }>;
  unfriendUser: (userId: string) => Promise<{ success: boolean; message?: string }>;
  subscribeToFriendReqests: () => void;
  unSubscribeFromFriendReqests: () => void;
  hideBlockedPeers: (blockedIds: string[]) => void;
  reset: () => void;
}

let friendsFetchInFlight: Promise<void> | null = null;
let lastFriendsFetchedAtMs = 0;
let pendingReqsFetchInFlight: Promise<void> | null = null;
let lastPendingReqsFetchedAtMs = 0;

export const useFriendsStore = create<FriendsState>((set, get) => ({
  friends: [],
  isFriendsLoading: false,
  pendingRequests: [],

  hydrateFromCache: async (userId: string) => {
    if (!userId) return;
    const [cachedFriends, cachedPending] = await Promise.all([
      getCachedFriends<ChatUser>(userId),
      getCachedPendingRequests<FriendRequest>(userId),
    ]);

    const blockedSet = new Set(useAuthStore.getState().blockedPeerIds);
    const updates: Partial<FriendsState> = {};
    if (cachedFriends && cachedFriends.length > 0 && get().friends.length === 0) {
      const visibleFriends = cachedFriends.filter((f) => !blockedSet.has(f._id));
      updates.friends = visibleFriends;
      prefetchImageUrls(visibleFriends.map((f) => f.profilePic));
      prewarmCallPalettes(
        visibleFriends.map((f) => ({ peerId: f._id, avatarUrl: f.profilePic }))
      );
      try {
        const { usePrivacyStore } = require('./usePrivacyStore');
        usePrivacyStore.getState().setPeerPrivacyBatch(visibleFriends);
      } catch {
        // ignore
      }
    }
    if (cachedPending && cachedPending.length > 0 && get().pendingRequests.length === 0) {
      updates.pendingRequests = cachedPending.filter(
        (req) => !blockedSet.has(req.requester?._id)
      );
    }

    if (Object.keys(updates).length > 0) {
      set(updates);
    }
  },

  getFriends: async (silent = false) => {
    const now = Date.now();
    if (friendsFetchInFlight) return friendsFetchInFlight;
    if (silent && now - lastFriendsFetchedAtMs < 2500 && get().friends.length > 0) {
      return;
    }

    const userId = useAuthStore.getState().authUser?._id;
    const hasExisting = get().friends.length > 0;

    if (!silent && !hasExisting) {
      set({ isFriendsLoading: true });
    }

    const task = (async () => {
      try {
        const res = await axiosInstance.get('/friends/getfriends');
        const freshFriends = res.data as ChatUser[];
        lastFriendsFetchedAtMs = Date.now();
        set({ friends: freshFriends });
        try {
          const { usePrivacyStore } = require('./usePrivacyStore');
          usePrivacyStore.getState().setPeerPrivacyBatch(freshFriends);
        } catch {
          // ignore
        }
        if (userId) {
          setCachedFriends(userId, freshFriends);
        }
        prefetchImageUrls(freshFriends.map((f) => f.profilePic));
        prewarmCallPalettes(
          freshFriends.map((f) => ({ peerId: f._id, avatarUrl: f.profilePic }))
        );
      } catch {
        // Keep cached friends visible if offline
      } finally {
        set({ isFriendsLoading: false });
      }
    })();

    friendsFetchInFlight = task;
    try {
      await task;
    } finally {
      if (friendsFetchInFlight === task) {
        friendsFetchInFlight = null;
      }
    }
  },

  sendRequest: async (userId: string) => {
    try {
      await axiosInstance.post(`/friends/request/${userId}`);
      return { success: true, message: 'Friend request sent!' };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to send request';
      return { success: false, message };
    }
  },

  getPendingRequests: async () => {
    if (pendingReqsFetchInFlight) return pendingReqsFetchInFlight;
    if (Date.now() - lastPendingReqsFetchedAtMs < 2000) return;

    const userId = useAuthStore.getState().authUser?._id;
    const task = (async () => {
      try {
        const res = await axiosInstance.get('/friends/pendingReqs');
        lastPendingReqsFetchedAtMs = Date.now();
        set({ pendingRequests: res.data });
        if (userId) {
          setCachedPendingRequests(userId, res.data);
        }
      } catch {
        // Keep cached pending requests if offline
      }
    })();

    pendingReqsFetchInFlight = task;
    try {
      await task;
    } finally {
      if (pendingReqsFetchInFlight === task) {
        pendingReqsFetchInFlight = null;
      }
    }
  },

  acceptRequest: async (userId: string) => {
    try {
      await axiosInstance.post(`/friends/accept/${userId}`);
      lastFriendsFetchedAtMs = 0;
      lastPendingReqsFetchedAtMs = 0;
      await Promise.all([get().getFriends(true), get().getPendingRequests()]);
      return { success: true, message: 'Friend request accepted!' };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to accept request';
      return { success: false, message };
    }
  },

  cancelRequest: async (userId: string) => {
    try {
      await axiosInstance.delete(`/friends/cancel/${userId}`);
      lastPendingReqsFetchedAtMs = 0;
      await get().getPendingRequests();
      return { success: true, message: 'Friend request canceled' };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to cancel request';
      return { success: false, message };
    }
  },

  unfriendUser: async (userId: string) => {
    try {
      await axiosInstance.delete(`/friends/unfriend/${userId}`);
      await useChatStore.getState().deleteAllMessages(userId);
      lastFriendsFetchedAtMs = 0;
      await get().getFriends(true);
      useChatStore.getState().setSelectedUser(null);
      return { success: true, message: 'Unfriended successfully' };
    } catch (error: any) {
      const message = error.response?.data?.message || 'Failed to unfriend user';
      return { success: false, message };
    }
  },

  subscribeToFriendReqests: () => {
    const socket = useAuthStore.getState().socket;
    if (!socket) return;

    socket.off('newFriendship');
    socket.off('acceptedFriendship');
    socket.off('unfriendNotify');

    socket.on('newFriendship', (newFriendship: FriendRequest) => {
      if (!newFriendship?._id) return;
      if (useAuthStore.getState().blockedPeerIds.includes(newFriendship.requester?._id)) return;
      const myId = useAuthStore.getState().authUser?._id;
      let nextList: FriendRequest[] | null = null;
      set((state) => {
        if (state.pendingRequests.some((r) => String(r._id) === String(newFriendship._id))) {
          return state;
        }
        nextList = [...state.pendingRequests, newFriendship];
        return { pendingRequests: nextList };
      });
      if (myId && nextList) setCachedPendingRequests(myId, nextList);
    });

    socket.on('acceptedFriendship', () => {
      lastFriendsFetchedAtMs = 0;
      get().getFriends(true);
    });

    socket.on('unfriendNotify', async (payload?: string | { userId?: string; peerId?: string; by?: string }) => {
      lastFriendsFetchedAtMs = 0;
      const unfriendedId =
        typeof payload === 'string'
          ? payload
          : payload?.userId || payload?.peerId || payload?.by || '';
      await get().getFriends(true);
      const selected = useChatStore.getState().selectedUser;
      if (!selected?._id) return;
      if (unfriendedId) {
        if (String(selected._id) === String(unfriendedId)) {
          useChatStore.getState().setSelectedUser(null);
        }
      } else {
        const stillFriend = get().friends.some((f) => String(f._id) === String(selected._id));
        if (!stillFriend) {
          useChatStore.getState().setSelectedUser(null);
        }
      }
    });
  },

  unSubscribeFromFriendReqests: () => {
    const socket = useAuthStore.getState().socket;
    if (!socket) return;
    socket.off('newFriendship');
    socket.off('acceptedFriendship');
    socket.off('unfriendNotify');
  },

  hideBlockedPeers: (blockedIds: string[]) => {
    if (!blockedIds || blockedIds.length === 0) return;
    const blockedSet = new Set(blockedIds.map(String));
    const myId = useAuthStore.getState().authUser?._id;
    set((state) => {
      const nextFriends = state.friends.filter((f) => !blockedSet.has(f._id));
      const nextPending = state.pendingRequests.filter(
        (r) => !blockedSet.has(r.requester?._id)
      );
      if (myId) {
        if (nextFriends.length !== state.friends.length) setCachedFriends(myId, nextFriends);
        if (nextPending.length !== state.pendingRequests.length) {
          setCachedPendingRequests(myId, nextPending);
        }
      }
      return { friends: nextFriends, pendingRequests: nextPending };
    });
  },

  reset: () => {
    friendsFetchInFlight = null;
    lastFriendsFetchedAtMs = 0;
    pendingReqsFetchInFlight = null;
    lastPendingReqsFetchedAtMs = 0;
    set({ friends: [], pendingRequests: [], isFriendsLoading: false });
  },
}));
