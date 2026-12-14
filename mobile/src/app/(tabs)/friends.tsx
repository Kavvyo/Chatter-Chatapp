import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  FlatList,
  TextInput,
  StyleSheet,
  RefreshControl,
  Platform,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurTargetView } from 'expo-blur';

const TabBlurContainer: React.ComponentType<any> =
  Platform.OS === 'android' ? View : BlurTargetView;
import { useRouter } from 'expo-router';
import { UserCheck, X, UserPlus, UserMinus, Search, Users, MessageSquare } from 'lucide-react-native';
import { useFriendsStore, type FriendRequest } from '../../store/useFriendsStore';
import { useChatStore, ChatUser } from '../../store/useChatStore';
import { useAuthStore } from '../../store/useAuthStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import type { ThemeColors } from '../../constants/themes';
import { useToastStore } from '../../store/useToastStore';
import Avatar from '../../components/ui/Avatar';
import {
  SlidingSegmentedControl,
  SpringPressable,
  useTabBlurTarget,
} from '../../components/ui/LiquidPrimitives';

type TabSection = 'requests' | 'find' | 'friends';

const RequestRow = React.memo(function RequestRow({
  requester,
  theme,
  onCancel,
  onAccept,
}: {
  requester: ChatUser;
  theme: ThemeColors;
  onCancel: (id: string) => void;
  onAccept: (id: string) => void;
}) {
  const handleCancel = useCallback(() => onCancel(requester._id), [onCancel, requester._id]);
  const handleAccept = useCallback(() => onAccept(requester._id), [onAccept, requester._id]);
  return (
    <View style={{ backgroundColor: theme.base100 }}>
      <View style={styles.cardRow}>
        <Avatar uri={requester.profilePic} size={48} style={styles.avatarMargin} />

        <View style={styles.userInfo}>
          <Text style={[styles.name, { color: theme.baseContent }]} numberOfLines={1}>
            {requester.fullName}
          </Text>
          <Text style={[styles.subtext, { color: theme.baseContentMuted }]}>
            Wants to connect with you
          </Text>
        </View>

        <View style={styles.actionButtons}>
          <SpringPressable
            onPress={handleCancel}
            style={[styles.iconButton, { backgroundColor: theme.error + '1A' }]}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <X size={18} color={theme.error} />
          </SpringPressable>

          <SpringPressable
            onPress={handleAccept}
            haptic="success"
            style={[styles.iconButton, { backgroundColor: theme.primary }]}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <UserCheck size={18} color={theme.primaryContent} />
          </SpringPressable>
        </View>
      </View>
      <View style={[styles.rowHairline, { backgroundColor: theme.hairline }]} />
    </View>
  );
});

const FindPersonRow = React.memo(function FindPersonRow({
  item,
  isFriend,
  isPending,
  theme,
  onAdd,
}: {
  item: ChatUser;
  isFriend: boolean;
  isPending: boolean;
  theme: ThemeColors;
  onAdd: (id: string) => void;
}) {
  const handleAdd = useCallback(() => onAdd(item._id), [onAdd, item._id]);
  return (
    <View style={{ backgroundColor: theme.base100 }}>
      <View style={styles.cardRow}>
        <Avatar uri={item.profilePic} size={48} style={styles.avatarMargin} />

        <View style={styles.userInfo}>
          <Text style={[styles.name, { color: theme.baseContent }]} numberOfLines={1}>
            {item.fullName}
          </Text>
          {!item.hideEmail && Boolean(item.email) && (
            <Text style={[styles.subtext, { color: theme.baseContentMuted }]} numberOfLines={1}>
              {item.email}
            </Text>
          )}
        </View>

        {isFriend ? (
          <View style={[styles.statusBadge, { backgroundColor: theme.subtleSurface }]}>
            <Text style={[styles.statusBadgeText, { color: theme.baseContent }]}>
              Friends
            </Text>
          </View>
        ) : isPending ? (
          <View style={[styles.statusBadge, { backgroundColor: theme.primary + '1E' }]}>
            <Text style={[styles.statusBadgeText, { color: theme.primary }]}>
              Pending
            </Text>
          </View>
        ) : (
          <SpringPressable
            onPress={handleAdd}
            style={[
              styles.addBtn,
              { backgroundColor: theme.ink, boxShadow: theme.shadowLevel1 },
            ]}
          >
            <UserPlus size={15} color={theme.inkContent} />
            <Text style={[styles.addBtnText, { color: theme.inkContent }]}>Add</Text>
          </SpringPressable>
        )}
      </View>
      <View style={[styles.rowHairline, { backgroundColor: theme.hairline }]} />
    </View>
  );
});

const FriendRow = React.memo(function FriendRow({
  item,
  theme,
  onOpenChat,
  onUnfriend,
}: {
  item: ChatUser;
  theme: ThemeColors;
  onOpenChat: (user: ChatUser) => void;
  onUnfriend: (user: ChatUser) => void;
}) {
  const handleChat = useCallback(() => onOpenChat(item), [onOpenChat, item]);
  const handleRemove = useCallback(() => onUnfriend(item), [onUnfriend, item]);
  return (
    <View style={{ backgroundColor: theme.base100 }}>
      <View style={styles.cardRow}>
        <SpringPressable
          style={styles.friendTapArea}
          scaleTo={0.985}
          haptic={false}
          onPress={handleChat}
        >
          <Avatar uri={item.profilePic} size={48} style={styles.avatarMargin} />

          <View style={styles.userInfo}>
            <Text style={[styles.name, { color: theme.baseContent }]} numberOfLines={1}>
              {item.fullName}
            </Text>
            <Text style={[styles.subtext, { color: theme.baseContentMuted }]} numberOfLines={1}>
              {!item.hideEmail && Boolean(item.email) ? item.email : 'Tap to message'}
            </Text>
          </View>
        </SpringPressable>

        <View style={styles.actionButtons}>
          <SpringPressable
            onPress={handleChat}
            style={[styles.chatIconBtn, { backgroundColor: theme.primary + '1A' }]}
          >
            <MessageSquare size={16} color={theme.primary} />
          </SpringPressable>

          <SpringPressable
            onPress={handleRemove}
            style={[styles.unfriendBtn, { backgroundColor: theme.error + '14' }]}
          >
            <UserMinus size={14} color={theme.error} />
            <Text style={[styles.unfriendBtnText, { color: theme.error }]}>Remove</Text>
          </SpringPressable>
        </View>
      </View>
      <View style={[styles.rowHairline, { backgroundColor: theme.hairline }]} />
    </View>
  );
});

export default function FriendsTab() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const tabBlurTarget = useTabBlurTarget('friends');
  const theme = useThemeStore((s) => s.theme);
  const authUser = useAuthStore((s) => s.authUser);
  const blockedPeerIds = useAuthStore((s) => s.blockedPeerIds);
  const blockedSet = useMemo(() => new Set(blockedPeerIds), [blockedPeerIds]);
  const hiddenChats = usePrivacyStore((s) => s.hiddenChats);
  const friends = useFriendsStore((s) => s.friends);
  const pendingRequests = useFriendsStore((s) => s.pendingRequests);
  const getFriends = useFriendsStore((s) => s.getFriends);
  const getPendingRequests = useFriendsStore((s) => s.getPendingRequests);
  const acceptRequest = useFriendsStore((s) => s.acceptRequest);
  const cancelRequest = useFriendsStore((s) => s.cancelRequest);
  const unfriendUser = useFriendsStore((s) => s.unfriendUser);
  const sendRequest = useFriendsStore((s) => s.sendRequest);
  const users = useChatStore((s) => s.users);
  const getUsers = useChatStore((s) => s.getUsers);
  const setSelectedUser = useChatStore((s) => s.setSelectedUser);
  const showToast = useToastStore((s) => s.showToast);
  const showAlert = useToastStore((s) => s.showAlert);

  const [activeTab, setActiveTab] = useState<TabSection>('requests');
  const [searchQuery, setSearchQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    getFriends();
    getPendingRequests();
    getUsers();
  }, [getFriends, getPendingRequests, getUsers]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await Promise.all([getFriends(), getPendingRequests(), getUsers()]);
    setRefreshing(false);
  }, [getFriends, getPendingRequests, getUsers]);

  const handleAccept = useCallback(
    async (userId: string) => {
      const res = await acceptRequest(userId);
      if (res.success) {
        showToast('Friend request accepted!', 'success');
      } else {
        showToast(res.message || 'Failed to accept friend request', 'error');
      }
    },
    [acceptRequest, showToast]
  );

  const handleCancel = useCallback(
    async (userId: string) => {
      const res = await cancelRequest(userId);
      if (res.success) {
        showToast('Request canceled', 'info');
      } else {
        showToast(res.message || 'Failed to cancel request', 'error');
      }
    },
    [cancelRequest, showToast]
  );

  const handleAddFriend = useCallback(
    async (userId: string) => {
      const res = await sendRequest(userId);
      if (res.success) {
        showToast('Friend request sent!', 'success');
      } else {
        showToast(res.message || 'Failed to send request', 'error');
      }
    },
    [sendRequest, showToast]
  );

  const handleOpenChat = useCallback(
    (user: ChatUser) => {
      setSelectedUser(user);
      router.push({
        pathname: '/chat/[id]' as any,
        params: { id: user._id },
      });
    },
    [setSelectedUser, router]
  );

  const handleUnfriend = useCallback(
    (user: ChatUser) => {
      showAlert(
        'Unfriend Confirmation',
        `Are you sure you want to unfriend ${user.fullName}? Conversation history will be deleted.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Unfriend',
            style: 'destructive',
            onPress: async () => {
              const res = await unfriendUser(user._id);
              if (res.success) {
                showToast(`Unfriended ${user.fullName}`, 'info');
              } else {
                showToast(res.message || 'Failed to unfriend user', 'error');
              }
            },
          },
        ]
      );
    },
    [showAlert, unfriendUser, showToast]
  );

  const visibleFriends = useMemo(
    () => friends.filter((f) => !blockedSet.has(f._id) && !hiddenChats[f._id]),
    [friends, blockedSet, hiddenChats]
  );
  const visiblePendingRequests = useMemo(
    () =>
      pendingRequests.filter(
        (r) => !blockedSet.has(r.requester?._id) && !hiddenChats[r.requester?._id]
      ),
    [pendingRequests, blockedSet, hiddenChats]
  );
  const friendIdSet = useMemo(() => new Set(friends.map((f) => f._id)), [friends]);
  const pendingRequesterSet = useMemo(
    () => new Set(pendingRequests.map((p) => p.requester?._id).filter(Boolean) as string[]),
    [pendingRequests]
  );

  // Filter users in the "Find" tab
  const filteredUsers = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    return users.filter((u) => {
      if (u._id === authUser?._id || blockedSet.has(u._id) || hiddenChats[u._id]) return false;
      if (!q) return true;
      return u.fullName.toLowerCase().includes(q);
    });
  }, [users, authUser?._id, blockedSet, hiddenChats, searchQuery]);

  const idKeyExtractor = useCallback((item: { _id: string }) => item._id, []);

  const renderRequestItem = useCallback(
    ({ item }: { item: FriendRequest }) => (
      <RequestRow
        requester={item.requester}
        theme={theme}
        onCancel={handleCancel}
        onAccept={handleAccept}
      />
    ),
    [theme, handleCancel, handleAccept]
  );

  const renderFindItem = useCallback(
    ({ item }: { item: ChatUser }) => (
      <FindPersonRow
        item={item}
        isFriend={friendIdSet.has(item._id)}
        isPending={pendingRequesterSet.has(item._id)}
        theme={theme}
        onAdd={handleAddFriend}
      />
    ),
    [friendIdSet, pendingRequesterSet, theme, handleAddFriend]
  );

  const renderFriendItem = useCallback(
    ({ item }: { item: ChatUser }) => (
      <FriendRow
        item={item}
        theme={theme}
        onOpenChat={handleOpenChat}
        onUnfriend={handleUnfriend}
      />
    ),
    [theme, handleOpenChat, handleUnfriend]
  );

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['top', 'left', 'right']}>
      <TabBlurContainer ref={Platform.OS === 'android' ? undefined : tabBlurTarget} style={styles.flex1}>
        {/* Header */}
        <View style={styles.header}>
          <Text style={[styles.headerTitle, { color: theme.baseContent }]}>Friends</Text>
        </View>

        {/* Liquid Sliding Segmented Control */}
        <View style={styles.segmentWrap}>
          <SlidingSegmentedControl
            selectedKey={activeTab}
            onSelect={(key) => setActiveTab(key as TabSection)}
            options={[
              { key: 'requests', label: 'Requests', badge: visiblePendingRequests.length },
              { key: 'find', label: 'Find People' },
              { key: 'friends', label: 'Friends', badge: visibleFriends.length },
            ]}
          />
        </View>

        {/* Tab 1: Pending Friend Requests */}
        {activeTab === 'requests' && (
          <FlatList
            data={visiblePendingRequests}
            keyExtractor={idKeyExtractor}
            initialNumToRender={10}
            maxToRenderPerBatch={10}
            updateCellsBatchingPeriod={16}
            windowSize={7}
            removeClippedSubviews={Platform.OS === 'android'}
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 12) + 96 }}
            showsVerticalScrollIndicator={false}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                colors={[theme.primary]}
                tintColor={theme.primary}
              />
            }
            renderItem={renderRequestItem}
            ListEmptyComponent={
              <View style={styles.emptyContainer}>
                <View style={[styles.emptyIconCircle, { backgroundColor: theme.subtleSurface }]}>
                  <Users size={30} color={theme.baseContentMuted} />
                </View>
                <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>
                  No pending requests
                </Text>
                <Text style={[styles.emptySubtitle, { color: theme.baseContentMuted }]}>
                  When someone sends you a friend request, it will appear here.
                </Text>
              </View>
            }
          />
        )}

        {/* Tab 2: Find People */}
        {activeTab === 'find' && (
          <View style={styles.flex1}>
            <View style={[styles.searchBox, { backgroundColor: theme.subtleSurface }]}>
              <Search size={17} color={theme.baseContentMuted} />
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search user by name..."
                placeholderTextColor={theme.baseContentMuted}
                style={[styles.searchInput, { color: theme.baseContent }]}
              />
            </View>

            <FlatList
              data={filteredUsers}
              keyExtractor={idKeyExtractor}
              initialNumToRender={10}
              maxToRenderPerBatch={10}
              updateCellsBatchingPeriod={16}
              windowSize={7}
              removeClippedSubviews={Platform.OS === 'android'}
              contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 12) + 96 }}
              showsVerticalScrollIndicator={false}
              refreshControl={
                <RefreshControl
                  refreshing={refreshing}
                  onRefresh={onRefresh}
                  colors={[theme.primary]}
                  tintColor={theme.primary}
                />
              }
              renderItem={renderFindItem}
              ListEmptyComponent={
                <View style={styles.emptyContainer}>
                  <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>No users found</Text>
                </View>
              }
            />
          </View>
        )}

        {/* Tab 3: My Friends List */}
        {activeTab === 'friends' && (
          <FlatList
            data={visibleFriends}
            keyExtractor={idKeyExtractor}
            initialNumToRender={10}
            maxToRenderPerBatch={10}
            updateCellsBatchingPeriod={16}
            windowSize={7}
            removeClippedSubviews={Platform.OS === 'android'}
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 12) + 96 }}
            showsVerticalScrollIndicator={false}
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={onRefresh}
                colors={[theme.primary]}
                tintColor={theme.primary}
              />
            }
            renderItem={renderFriendItem}
            ListEmptyComponent={
              <View style={styles.emptyContainer}>
                <View style={[styles.emptyIconCircle, { backgroundColor: theme.subtleSurface }]}>
                  <Users size={30} color={theme.baseContentMuted} />
                </View>
                <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>
                  No friends yet
                </Text>
                <Text style={[styles.emptySubtitle, { color: theme.baseContentMuted }]}>
                  Search for friends in the "Find People" tab.
                </Text>
              </View>
            }
          />
        )}
      </TabBlurContainer>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex1: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 10,
  },
  headerTitle: {
    fontSize: 30,
    fontWeight: '800',
    letterSpacing: -0.7,
  },
  segmentWrap: {
    paddingHorizontal: 18,
    paddingBottom: 12,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 18,
    marginBottom: 10,
    paddingHorizontal: 14,
    height: 42,
    borderRadius: 16,
    gap: 9,
  },
  searchInput: {
    flex: 1,
    fontSize: 14.5,
    height: '100%',
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 13,
  },
  rowHairline: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 80,
    marginRight: 18,
  },
  avatarMargin: {
    marginRight: 14,
  },
  userInfo: {
    flex: 1,
    minWidth: 0,
    marginRight: 8,
  },
  friendTapArea: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
  },
  chatIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  name: {
    fontSize: 15.5,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  subtext: {
    fontSize: 12.5,
    marginTop: 2,
  },
  actionButtons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  iconButton: {
    width: 38,
    height: 38,
    borderRadius: 15,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
  },
  addBtnText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  statusBadge: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 12,
  },
  statusBadgeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  unfriendBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 14,
  },
  unfriendBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 76,
    paddingHorizontal: 32,
    gap: 10,
  },
  emptyIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 4,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  emptySubtitle: {
    fontSize: 13.5,
    textAlign: 'center',
    lineHeight: 19,
  },
});
