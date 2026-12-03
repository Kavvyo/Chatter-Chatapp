import toast from 'react-hot-toast';
import {create} from 'zustand';
import {axiosInstanace} from '../lib/axios.js';
import { useAuthStore } from './useAuthStore.js';
import { useChatStore } from './useChatStore.js';
import { usePrivacyStore } from './usePrivacyStore.js';

export const useFriendsStore = create((set, get) => ({
    friends: [],
    isFriendsLoading: false,
    pendingRequests: [],

    getFriends: async () => {
        set({isFriendsLoading: true});
        try {
            const res = await axiosInstanace.get('/friends/getfriends');
            const blockedSet = new Set(useAuthStore.getState().blockedPeerIds || []);
            const visibleFriends = (Array.isArray(res.data) ? res.data : []).filter(
                (f) => !blockedSet.has(f._id?.toString())
            );
            set({ friends: visibleFriends });
            usePrivacyStore.getState().setPeerPrivacyBatch(visibleFriends);

        } catch (error) {
            toast.error(error.response?.data?.message || "Failed to load friends");
        }
        finally{
            set({isFriendsLoading: false});
        }
    },

    sendRequest: async (userId) => {
        try {
            await axiosInstanace.post(`/friends/request/${userId}`);
            toast.success('Friend request sent!');
            
        } catch (error) {
            toast.error(error.response?.data?.message || 'An error occurred while sending the request.');
            
        }
    },

    getPendingRequests: async () => {
        try {
          const res = await axiosInstanace.get("/friends/pendingReqs");
          const blockedSet = new Set(useAuthStore.getState().blockedPeerIds || []);
          const visibleReqs = (Array.isArray(res.data) ? res.data : []).filter(
              (r) => !blockedSet.has(r.requester?._id?.toString())
          );
          set({ pendingRequests: visibleReqs }); 

        } catch (error) {
          toast.error(error.response?.data?.message || "Failed to load friend requests");
        }
    },

    acceptRequest: async (userId) => {
        try {
            await axiosInstanace.post(`/friends/accept/${userId}`);
            get().getFriends();
            get().getPendingRequests();
            toast.success('Friend request accepted');
        } catch (error) {
            toast.error(error.response?.data?.message || 'An error occurred while accept');
        }
    },

    cancelRequest: async (userId) => {
        try {
            await axiosInstanace.delete(`/friends/cancel/${userId}`);
            get().getPendingRequests();
            toast.success("Friend request canceled");
        } catch (error) {
            toast.error(error.response?.data?.message || "Failed to cancel request");
        }
    },

    subscribeToFriendReqests: () => {
        const socket = useAuthStore.getState().socket;
        if (!socket) return;

        socket.off("newFriendship");
        socket.off("acceptedFriendship");
        socket.off("unfriendNotify");
    
        socket.on("newFriendship", (newFriendship) => {
            if (useAuthStore.getState().blockedPeerIds?.includes(newFriendship?.requester?._id?.toString())) {
                return;
            }
            const { pendingRequests } = get();
            set({ pendingRequests: [...pendingRequests, newFriendship] });
            
            // console.log("Received new friend request:", newFriendship);
        
            toast.success(`${newFriendship.requester.fullName} sent you a friend request`);
        });

        socket.on("acceptedFriendship", (friendship) => {
            toast.success(`${friendship.recipient.fullName} accept your request`);
            get().getFriends();
        });

        socket.on("unfriendNotify", () => {
            const setSelectedUser = useChatStore.getState().setSelectedUser;

            get().getFriends();
            setSelectedUser(null);
        });
        
    },
    
    unSubscribeFromFriendReqests: () => {
        const socket = useAuthStore.getState().socket;
        if (!socket) return;
        socket.off("newFriendship");
        socket.off("acceptedFriendship");
        socket.off("unfriendNotify");

    },

    hideBlockedPeers: (blockedIds) => {
        if (!Array.isArray(blockedIds) || blockedIds.length === 0) return;
        const blockedSet = new Set(blockedIds.map(String));
        set((state) => ({
            friends: state.friends.filter((f) => !blockedSet.has(f._id?.toString())),
            pendingRequests: state.pendingRequests.filter(
                (r) => !blockedSet.has(r.requester?._id?.toString())
            ),
        }));
    },

    unfriendUser: async (userId) => {
        const setSelectedUser = useChatStore.getState().setSelectedUser;
        const deleteAllMessages = useChatStore.getState().deleteAllMessages;

        try {
            await axiosInstanace.delete(`/friends/unfriend/${userId}`);
            deleteAllMessages(userId);
            get().getFriends();
            setSelectedUser(null)
            toast.success("Unfriend succuess");
        } catch (error) {
            toast.error(error.response?.data?.message || "Failed to unfriend user");
        }
    },
    
      
}));