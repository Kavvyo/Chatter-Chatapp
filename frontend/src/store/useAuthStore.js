import toast from 'react-hot-toast';
import {io} from 'socket.io-client'
import {create} from 'zustand';
import { axiosInstanace, clearWebAuthToken, getWebAuthToken } from '../lib/axios.js';
import { useChatStore } from './useChatStore.js';
import { useCallStore } from './useCallStore.js';
import { useFriendsStore } from './useFriendsStore.js';
import { useStickerStore } from './useStickerStore.js';
import { usePrivacyStore } from './usePrivacyStore.js';

const BACKEND_URL = (import.meta.env.VITE_BACKEND_URL || "https://chatter-chatapp.duckdns.org").replace(/\/+$/, "");
const BASE_URL = import.meta.env.MODE === "development" ? "http://localhost:5001" : BACKEND_URL;

let webPresenceListenersBound = false;
let webDisconnectGraceTimer = null;

function sameStringArray(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function syncWebChatStateOnConnectOrWake() {
    try {
        const chatState = useChatStore.getState();
        chatState.flushPendingMessages();
        chatState.fetchUnreadCounts({ silent: true });
        if (chatState.selectedUser?._id) {
            chatState.getMessages(chatState.selectedUser._id, { silent: true });
            if (typeof document === "undefined" || document.visibilityState === "visible") {
                chatState.markMessageAsRead(chatState.selectedUser._id);
            }
        }
    } catch {
        // ignore
    }
}

export const useAuthStore = create((set, get) => ({
    authUser: null,
    blockedPeerIds: [],
    isSigningUp: false,
    isLoggingIn:false,
    isUpdatingProfile: false,
    onlineUsers: [],
    lastSeenMap: {},
    isSocketConnected: false,
    socket: null,
    isCheckingAuth: true,
    isVerifing: false,

    syncBlockedPeerIds: (ids) => {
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
            useChatStore.getState().hideBlockedPeers(clean);
            useFriendsStore.getState().hideBlockedPeers(clean);
        }
    },

    addBlockedPeerId: (peerId) => {
        if (!peerId) return;
        const pid = peerId.toString();
        const current = get().blockedPeerIds;
        if (!current.includes(pid)) {
            get().syncBlockedPeerIds([...current, pid]);
        } else {
            get().syncBlockedPeerIds(current);
        }
    },

    removeBlockedPeerId: (peerId) => {
        if (!peerId) return;
        const pid = peerId.toString();
        set((state) => ({
            blockedPeerIds: state.blockedPeerIds.filter((id) => id !== pid),
        }));
    },

    checkAuth: async () => {
        try {
            const res = await axiosInstanace.get("/auth/check");
            set({ authUser: res.data });
            if (Array.isArray(res.data?.blockedPeerIds)) {
                get().syncBlockedPeerIds(res.data.blockedPeerIds);
            }
            usePrivacyStore.getState().syncFromAuthUser(res.data);
            get().connectSocket();

        } catch (error) {
            console.log('Error in checkAuth: ', error);
            clearWebAuthToken();
            set({ authUser: null, blockedPeerIds: [] });
        }
        finally{
            set({ isCheckingAuth: false});
        }
    },

    signUp: async (data) => {
        set({isSigningUp: true});
        try {
            await axiosInstanace.post("/auth/signup", data);
            await get().checkAuth();
        } catch (error) {
            toast.error(error?.response?.data?.message || "Signup failed");
        }
        finally{
            set({isSigningUp: false});
        }
    },

    logIn: async (data) => {
        set({isLoggingIn:true})
        try {
            await axiosInstanace.post("/auth/login", data);
            await get().checkAuth();
            toast.success("Logged in successfully");
        } catch (error) {
            toast.error(error?.response?.data?.message || "Login failed");
        }
        finally{
            set({isLoggingIn: false});
        }
    },

    logOut: async () => {
        const prevUserId = get().authUser?._id;
        try {
            await axiosInstanace.post("/auth/logout");
        } catch (error) {
            toast.error(error?.response?.data?.message || "Failed to log out");
        } finally {
            clearWebAuthToken();
            set({ authUser: null, blockedPeerIds: [], onlineUsers: [], lastSeenMap: {} });
            get().disConnectSocket();
            useChatStore.getState().reset(prevUserId);
            toast.success("Logged out successfully");
        }
    },

    updateProfile: async (data) => {
        set({isUpdatingProfile: true});
        try {
            const res = await axiosInstanace.put("auth/update-profile", data);
            set({authUser: res.data.updatedUser});
            toast.success("profile updated successfully");
        } catch (error) {
            console.log(error);
            toast.error(error.response.data.message);
        }
        finally {
            set({isUpdatingProfile: false});
        }
    },

    updateFullname: async (data) => {
        try {
            const res = await axiosInstanace.put("auth/update-fullname", data);
            set({authUser: res.data.updatedUser});
            toast.success("Full Name updated successfully");
        } catch (error) {
            console.log(error);
            toast.error(error.response.data.message);
        }

    },

    connectSocket: () => {

        const {authUser} = get();
        if(!authUser|| get().socket?.connected) return;

        const existing = get().socket;
        if (existing) {
            if (!existing.connected) existing.connect();
            return;
        }

        const socket = io(BASE_URL, {
            withCredentials: true,
            auth: (cb) => {
                const token = getWebAuthToken();
                cb({
                    ...(token ? { token } : {}),
                    platform: "web",
                    foreground: typeof document === "undefined" ? true : document.visibilityState === "visible",
                });
            },
            query: {
                userId: authUser._id,
                platform: "web",
                foreground:
                    typeof document === "undefined" || document.visibilityState === "visible"
                        ? "true"
                        : "false",
            },
            transports: ["polling", "websocket"],
            upgrade: true,
            timeout: 15000,
            reconnection: true,
            reconnectionDelay: 250,
            reconnectionDelayMax: 3000,
        });

        set({socket: socket, isSocketConnected: socket.connected});

        // Immediately bind call socket listeners & hydrate local IndexedDB stickers
        useStickerStore.getState().hydrateStickers();
        useCallStore.getState().initializeSocketListeners(socket);

        socket.on("connect", () => {
            if (webDisconnectGraceTimer) {
                clearTimeout(webDisconnectGraceTimer);
                webDisconnectGraceTimer = null;
            }
            set({ isSocketConnected: true });
            socket.emit("appState", {
                foreground: typeof document === "undefined" ? true : document.visibilityState === "visible",
            });
            socket.emit("requestOnlineUsers");
            if (typeof socket.hasListeners === "function" && socket.hasListeners("newSticker")) {
                socket.emit("syncPendingStickers");
            }
            if (typeof socket.hasListeners === "function" && socket.hasListeners("newVoiceMessage")) {
                socket.emit("syncPendingVoices");
            }
            useCallStore.getState().initializeSocketListeners(socket);
            useChatStore.getState().flushStickerOutbox(get().onlineUsers);
            syncWebChatStateOnConnectOrWake();
        });

        socket.on("connect_error", (err) => {
            console.warn("[socket] connect_error:", err?.message || err);
            if (get().isSocketConnected) {
                set({ isSocketConnected: false });
            }
        });

        socket.on("disconnect", () => {
            set({ isSocketConnected: false });
            useChatStore.setState({ typingUsers: {}, typingActivityByUser: {} });
            if (webDisconnectGraceTimer) clearTimeout(webDisconnectGraceTimer);
            webDisconnectGraceTimer = setTimeout(() => {
                if (!get().isSocketConnected) {
                    set({ onlineUsers: [] });
                }
            }, 2000);
        });

        socket.on("getOnlineUsers", (userIds) => {
            const blockedSet = new Set(get().blockedPeerIds);
            const normalized = (Array.isArray(userIds) ? userIds.map(String) : []).filter(
                (id) => !blockedSet.has(id)
            );
            if (!sameStringArray(get().onlineUsers, normalized)) {
                set({ onlineUsers: normalized });
            }
        });

        socket.on("userBlocked", ({ peerId } = {}) => {
            if (!peerId) return;
            get().addBlockedPeerId(peerId.toString());
        });

        socket.on("userUnblocked", ({ peerId } = {}) => {
            if (!peerId) return;
            get().removeBlockedPeerId(peerId.toString());
            useFriendsStore.getState().getFriends();
            useChatStore.getState().getUsers();
            useChatStore.getState().fetchUnreadCounts();
        });

        socket.on("userPrivacyUpdated", (payload) => {
            if (!payload?.userId) return;
            const uid = String(payload.userId);
            const currentAuth = get().authUser;
            if (currentAuth && String(currentAuth._id) === uid) {
                const updatedAuth = {
                    ...currentAuth,
                    ...(typeof payload.screenshotPrivacy === "boolean" ? { screenshotPrivacy: payload.screenshotPrivacy } : {}),
                    ...(typeof payload.hideActiveStatus === "boolean" ? { hideActiveStatus: payload.hideActiveStatus } : {}),
                    ...(typeof payload.hideLastSeen === "boolean" ? { hideLastSeen: payload.hideLastSeen } : {}),
                    ...(typeof payload.isPublic === "boolean" ? { isPublic: payload.isPublic } : {}),
                    ...(typeof payload.hideEmail === "boolean" ? { hideEmail: payload.hideEmail } : {}),
                };
                set({ authUser: updatedAuth });
                usePrivacyStore.getState().syncFromAuthUser(updatedAuth);
            }
            if (typeof payload.screenshotPrivacy === "boolean") {
                usePrivacyStore.getState().setPeerScreenshotPrivacy(uid, payload.screenshotPrivacy);
            }
            const patchUser = (u) => {
                if (!u || String(u._id) !== uid) return u;
                return {
                    ...u,
                    ...(typeof payload.screenshotPrivacy === "boolean" ? { screenshotPrivacy: payload.screenshotPrivacy } : {}),
                    ...(typeof payload.hideActiveStatus === "boolean" ? { hideActiveStatus: payload.hideActiveStatus } : {}),
                    ...(typeof payload.hideLastSeen === "boolean" ? { hideLastSeen: payload.hideLastSeen } : {}),
                    ...(payload.hideLastSeen ? { lastSeen: null } : {}),
                    ...(typeof payload.isPublic === "boolean" ? { isPublic: payload.isPublic } : {}),
                    ...(typeof payload.hideEmail === "boolean" ? { hideEmail: payload.hideEmail } : {}),
                    ...(payload.hideEmail === true ? { email: "" } : {}),
                };
            };
            useChatStore.setState((s) => {
                const updatedUsers = Array.isArray(s.users) ? s.users.map(patchUser) : s.users;
                const filteredUsers =
                    payload.isPublic === false && Array.isArray(updatedUsers)
                        ? updatedUsers.filter((u) => String(u._id) !== uid)
                        : updatedUsers;
                return {
                    users: filteredUsers,
                    selectedUser: patchUser(s.selectedUser),
                };
            });
            useCallStore.setState((s) => ({
                targetUser: patchUser(s.targetUser),
            }));
        });

        socket.on("userLastSeen", ({ userId, lastSeen }) => {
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

        socket.on("newFriendship", (newFriendship) => {
            if (get().blockedPeerIds.includes(newFriendship?.requester?._id?.toString())) return;
            console.log("Received new friend request:", newFriendship);
            toast.success(`${newFriendship.requester.fullName} sent you a friend request`);
        });

        if (!webPresenceListenersBound && typeof window !== "undefined") {
            webPresenceListenersBound = true;
            const probeSocket = () => {
                const { authUser: currentUser, socket: activeSocket, connectSocket } = get();
                if (!currentUser) return;
                if (!activeSocket) {
                    connectSocket();
                    return;
                }
                if (!activeSocket.connected) {
                    activeSocket.connect();
                    return;
                }
                activeSocket.timeout(7000).emit("heartbeat", (err) => {
                    if (err) {
                        set({ isSocketConnected: false });
                        try {
                            activeSocket.disconnect();
                        } catch {
                            // ignore socket teardown error before reconnect
                        }
                        activeSocket.connect();
                    } else {
                        activeSocket.emit("requestOnlineUsers");
                        syncWebChatStateOnConnectOrWake();
                    }
                });
            };
            window.addEventListener("online", probeSocket);
            window.addEventListener("offline", () => {
                set({ isSocketConnected: false });
                useChatStore.setState({ typingUsers: {}, typingActivityByUser: {} });
                if (webDisconnectGraceTimer) clearTimeout(webDisconnectGraceTimer);
                webDisconnectGraceTimer = setTimeout(() => {
                    if (!get().isSocketConnected) {
                        set({ onlineUsers: [] });
                    }
                }, 1500);
            });
            document.addEventListener("visibilitychange", () => {
                const isVisible = document.visibilityState === "visible";
                const activeSocket = get().socket;
                if (activeSocket?.connected) {
                    activeSocket.emit("appState", { foreground: isVisible });
                }
                if (isVisible) probeSocket();
            });
            window.addEventListener("pagehide", () => {
                const activeSocket = get().socket;
                if (activeSocket?.connected) {
                    activeSocket.emit("appState", { foreground: false });
                }
            });
        }
    },

    disConnectSocket: () => {
        if (webDisconnectGraceTimer) {
            clearTimeout(webDisconnectGraceTimer);
            webDisconnectGraceTimer = null;
        }
        useCallStore.getState().uninitializeSocketListeners();
        if(get().socket?.connected) get().socket.disconnect();
        set({ socket: null, isSocketConnected: false, onlineUsers: [] });
    },

    OtpVerify: async (data) => {
        set({isVerifing: true});
        try {
            await axiosInstanace.post("/auth/verify", data);
            await get().checkAuth();
            toast.success("Email verified!");
            toast.success("Account created successfully");
        } catch (error) {
            toast.error(error.response.data.message);
        }
        finally{
            set({isVerifing:false});
        }


    },
    
    resendOtp: async (email) => {
        try {
          await axiosInstanace.post("/auth/resend-otp", { email });
          toast.success("A new OTP has been sent to your email.");
          await get().checkAuth();
        } catch (error) {
          console.log(error);
          toast.error(error.response?.data?.message || "Failed to resend OTP.");
        }
    },

}));