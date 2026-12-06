import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  TextInput,
  StyleSheet,
  RefreshControl,
  Modal,
  Pressable,
  Platform,
  Vibration,
  AppState,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import {
  AlertCircle,
  ArrowUp,
  Check,
  CheckCheck,
  Clock,
  Image as ImageIcon,
  Lock,
  MessageSquarePlus,
  Mic,
  Phone,
  PhoneMissed,
  Search,
  Sticker as StickerIcon,
  Users,
  Video,
  X,
} from 'lucide-react-native';
import { formatVoiceDuration } from '../../lib/voiceMessages';
import { setScreenshotProtection } from '../../lib/callAudio';
import { useChatStore, ChatUser, Message } from '../../store/useChatStore';
import { useFriendsStore } from '../../store/useFriendsStore';
import { useAuthStore } from '../../store/useAuthStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import Avatar from '../../components/ui/Avatar';

type FilterType = 'all' | 'online' | 'unread';

interface ConversationItem {
  user: ChatUser;
  lastMessage?: Message;
  unreadCount: number;
  sortTimeMs: number;
}

function formatConversationTime(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const ts = date.getTime();
  if (Number.isNaN(ts)) return '';

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfMsgDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfMsgDay) / 86400000);

  if (diffDays === 0) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  if (diffDays === 1) {
    return 'Yesterday';
  }
  if (diffDays > 1 && diffDays < 7) {
    return date.toLocaleDateString([], { weekday: 'short' });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric', year: '2-digit' });
}

function getPreviewSummary(
  msg: Message,
  myId?: string | null
): { kind: 'sticker' | 'photo' | 'voice' | 'call_voice' | 'call_video' | 'call_missed' | 'text'; label: string } {
  if (msg.callLog?.callType && msg.callLog?.status) {
    const isVideo = msg.callLog.callType === 'video';
    const isMine = Boolean(myId && msg.senderId === myId);
    const isIncomingMissed = !isMine && (msg.callLog.status === 'missed' || msg.callLog.status === 'no_answer');
    if (isIncomingMissed) {
      return { kind: 'call_missed', label: isVideo ? 'Missed video call' : 'Missed call' };
    }
    return {
      kind: isVideo ? 'call_video' : 'call_voice',
      label: isVideo ? 'Video call' : 'Voice call',
    };
  }
  if (msg.isVoice) {
    const dur = msg.voiceDurationMs ? ` (${formatVoiceDuration(msg.voiceDurationMs)})` : '';
    return { kind: 'voice', label: `Voice message${dur}` };
  }
  if (msg.isSticker) {
    return { kind: 'sticker', label: msg.isAnimated ? 'Animated sticker' : 'Sticker' };
  }
  const cleanText = msg.text?.trim();
  if (msg.image) {
    return { kind: 'photo', label: cleanText || 'Photo' };
  }
  return { kind: 'text', label: cleanText || 'Message' };
}

export default function ChatsTab() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const theme = useThemeStore((s) => s.theme);
  const setSelectedUser = useChatStore((s) => s.setSelectedUser);
  const unreadCounts = useChatStore((s) => s.unreadCounts);
  const fetchUnreadCounts = useChatStore((s) => s.fetchUnreadCounts);
  const lastMessageByUser = useChatStore((s) => s.lastMessageByUser);
  const conversationPeers = useChatStore((s) => s.conversationPeers);
  const users = useChatStore((s) => s.users);
  const typingUsers = useChatStore((s) => s.typingUsers);
  const typingActivityByUser = useChatStore((s) => s.typingActivityByUser);
  const deleteAllMessages = useChatStore((s) => s.deleteAllMessages);
  const purgeExpiredLocalMessages = useChatStore((s) => s.purgeExpiredLocalMessages);
  const friends = useFriendsStore((s) => s.friends);
  const getFriends = useFriendsStore((s) => s.getFriends);
  const authUser = useAuthStore((s) => s.authUser);
  const onlineUsers = useAuthStore((s) => s.onlineUsers);
  const isSocketConnected = useAuthStore((s) => s.isSocketConnected);
  const blockedPeerIds = useAuthStore((s) => s.blockedPeerIds);
  const blockedSet = useMemo(() => new Set(blockedPeerIds), [blockedPeerIds]);
  const hiddenChats = usePrivacyStore((s) => s.hiddenChats);
  const showAlert = useToastStore((s) => s.showAlert);
  const showToast = useToastStore((s) => s.showToast);

  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<FilterType>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [newChatModalVisible, setNewChatModalVisible] = useState(false);
  const [friendSearchQuery, setFriendSearchQuery] = useState('');
  // Grace window so cold start / normal 1s handshake never flashes "Connecting..." like WhatsApp
  const [showConnectingPill, setShowConnectingPill] = useState(false);

  useEffect(() => {
    if (isSocketConnected) {
      setShowConnectingPill(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setShowConnectingPill(true);
    }, 3000);
    return () => clearTimeout(timer);
  }, [isSocketConnected]);

  useEffect(() => {
    if (!authUser?._id) return;
    getFriends(true);
    fetchUnreadCounts();
  }, [authUser?._id]);

  useFocusEffect(
    useCallback(() => {
      purgeExpiredLocalMessages();
      if (Platform.OS === 'android') {
        setScreenshotProtection(true);
      }
    }, [purgeExpiredLocalMessages])
  );

  // Check if searchQuery exactly matches the PIN of one or more hidden chats
  const matchedPinPeerIds = useMemo(() => {
    const raw = searchQuery.trim();
    const matched = new Set<string>();
    if (!raw) return matched;
    for (const [peerId, pin] of Object.entries(hiddenChats)) {
      if (pin && pin === raw) {
        matched.add(peerId);
      }
    }
    return matched;
  }, [searchQuery, hiddenChats]);

  const isPinSearchMatch = matchedPinPeerIds.size > 0;

  // Automatically clear PIN search if app goes to background so hidden chats stay concealed
  useEffect(() => {
    if (!isPinSearchMatch) return undefined;
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        setSearchQuery('');
      }
    });
    return () => sub.remove();
  }, [isPinSearchMatch]);

  const onRefresh = async () => {
    setRefreshing(true);
    await Promise.all([getFriends(true), fetchUnreadCounts()]);
    setRefreshing(false);
  };

  // Build conversation items: visible conversations exclude PIN-hidden chats;
  // hidden conversations appear ONLY when their exact PIN is entered in the search bar.
  const { conversations, matchedHiddenConversations } = useMemo(() => {
    const friendById = new Map<string, ChatUser>();
    for (const f of friends) {
      friendById.set(f._id, f);
    }
    const userById = new Map<string, ChatUser>();
    for (const u of users) {
      userById.set(u._id, u);
    }

    const peerIds = new Set<string>(Object.keys(lastMessageByUser));
    for (const [peerId, count] of Object.entries(unreadCounts)) {
      if (count > 0) peerIds.add(peerId);
    }
    // Always include PIN-matched hidden peers even if messages cleared/expired so user can reopen & unhide
    for (const peerId of matchedPinPeerIds) {
      peerIds.add(peerId);
    }

    const visibleList: ConversationItem[] = [];
    const hiddenMatchedList: ConversationItem[] = [];

    for (const peerId of peerIds) {
      if (!peerId || peerId === authUser?._id || blockedSet.has(peerId)) continue;
      const isHidden = Boolean(hiddenChats[peerId]);
      const isMatchedHidden = matchedPinPeerIds.has(peerId);

      if (isHidden && !isMatchedHidden) continue;

      const lastMessage = lastMessageByUser[peerId];
      const unreadCount = unreadCounts[peerId] || 0;
      if (!isMatchedHidden && !lastMessage && unreadCount <= 0) continue;

      const user =
        friendById.get(peerId) ||
        conversationPeers[peerId] ||
        userById.get(peerId);
      if (!user) continue;

      const sortTimeMs = lastMessage
        ? new Date(lastMessage.createdAt).getTime() || lastMessage.clientCreatedAt || 0
        : 0;

      const entry: ConversationItem = { user, lastMessage, unreadCount, sortTimeMs };
      if (isMatchedHidden) {
        hiddenMatchedList.push(entry);
      } else {
        visibleList.push(entry);
      }
    }

    visibleList.sort((a, b) => b.sortTimeMs - a.sortTimeMs);
    hiddenMatchedList.sort((a, b) => b.sortTimeMs - a.sortTimeMs);
    return { conversations: visibleList, matchedHiddenConversations: hiddenMatchedList };
  }, [
    friends,
    users,
    conversationPeers,
    lastMessageByUser,
    unreadCounts,
    authUser?._id,
    blockedSet,
    hiddenChats,
    matchedPinPeerIds,
  ]);

  const filteredConversations = useMemo(() => {
    if (isPinSearchMatch) {
      return matchedHiddenConversations;
    }
    const query = searchQuery.toLowerCase().trim();
    return conversations.filter(({ user, lastMessage, unreadCount }) => {
      const isOnline = onlineUsers.includes(user._id);
      if (activeFilter === 'online' && !isOnline) return false;
      if (activeFilter === 'unread' && unreadCount <= 0) return false;

      if (query) {
        const nameMatch = user.fullName.toLowerCase().includes(query);
        const textMatch = Boolean(lastMessage?.text?.toLowerCase().includes(query));
        return nameMatch || textMatch;
      }
      return true;
    });
  }, [
    isPinSearchMatch,
    matchedHiddenConversations,
    conversations,
    onlineUsers,
    activeFilter,
    searchQuery,
  ]);

  const onlineChatsCount = useMemo(
    () => conversations.filter((c) => onlineUsers.includes(c.user._id)).length,
    [conversations, onlineUsers]
  );

  const unreadChatsCount = useMemo(
    () => conversations.filter((c) => c.unreadCount > 0).length,
    [conversations]
  );

  const pickerFriends = useMemo(() => {
    const q = friendSearchQuery.toLowerCase().trim();
    const list = friends.filter(
      (f) =>
        !blockedSet.has(f._id) &&
        !hiddenChats[f._id] &&
        (q ? f.fullName.toLowerCase().includes(q) : true)
    );
    return [...list].sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [friends, friendSearchQuery, blockedSet, hiddenChats]);

  const handleSelectChat = (user: ChatUser) => {
    const unreadCount = unreadCounts[user._id] || 0;
    if (isPinSearchMatch) {
      // Clear PIN immediately so pressing Back returns to the normal chat list with chat concealed
      setSearchQuery('');
    }
    setSelectedUser(user);
    router.push({
      pathname: '/chat/[id]' as any,
      params: { id: user._id, unreadCount: String(unreadCount) },
    });
  };

  const handleLongPressChat = (user: ChatUser) => {
    if (Platform.OS === 'android') {
      try {
        Vibration.vibrate(18);
      } catch {
        // Ignore vibration failures
      }
    }

    showAlert(
      'Delete Chat',
      `Delete all messages and stickers in your chat with ${user.fullName}? They will remain in your friends list.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete Chat',
          style: 'destructive',
          onPress: async () => {
            await deleteAllMessages(user._id);
            showToast(`Deleted chat with ${user.fullName}`, 'info');
          },
        },
      ]
    );
  };

  const handleOpenNewChatPicker = () => {
    setFriendSearchQuery('');
    getFriends(true);
    setNewChatModalVisible(true);
  };

  const handlePickFriendForChat = (friend: ChatUser) => {
    setNewChatModalVisible(false);
    handleSelectChat(friend);
  };

  const renderOutgoingTick = (msg: Message) => {
    if (
      msg.status === 'failed' ||
      msg.stickerStatus === 'failed' ||
      msg.voiceStatus === 'failed' ||
      msg.voiceStatus === 'expired'
    ) {
      return <AlertCircle size={13} color={theme.error} style={styles.inlineIcon} />;
    }
    if (
      msg.status === 'queued' ||
      msg.status === 'sending' ||
      msg._id.startsWith('temp_') ||
      msg.stickerStatus === 'queued' ||
      msg.voiceStatus === 'queued'
    ) {
      return <Clock size={13} color={theme.baseContentMuted} style={styles.inlineIcon} />;
    }
    if (msg.stickerStatus === 'uploading' || msg.voiceStatus === 'uploading') {
      return <ArrowUp size={13} color={theme.primary} style={styles.inlineIcon} />;
    }
    if (msg.read) {
      return <CheckCheck size={14} color="#38bdf8" style={styles.inlineIcon} />;
    }
    if (msg.delivered) {
      return <CheckCheck size={14} color={theme.baseContentMuted} style={styles.inlineIcon} />;
    }
    return <Check size={14} color={theme.baseContentMuted} style={styles.inlineIcon} />;
  };

  const renderConversationItem = ({ item }: { item: ConversationItem }) => {
    const { user, lastMessage, unreadCount } = item;
    const isOnline = isSocketConnected && onlineUsers.includes(user._id);
    const peerTyping = Boolean(typingUsers[user._id]);
    const peerActivity = typingActivityByUser[user._id];
    const isMine = Boolean(lastMessage && lastMessage.senderId === authUser?._id);
    const hasUnreadHighlight = unreadCount > 0 && !isMine;
    const previewColor = hasUnreadHighlight ? theme.baseContent : theme.baseContentMuted;
    const preview = lastMessage ? getPreviewSummary(lastMessage, authUser?._id) : null;
    const timeLabel = lastMessage ? formatConversationTime(lastMessage.createdAt) : '';

    return (
      <TouchableOpacity
        onPress={() => handleSelectChat(user)}
        onLongPress={() => handleLongPressChat(user)}
        delayLongPress={380}
        style={[
          styles.chatItem,
          {
            backgroundColor: theme.base100,
            borderBottomColor: theme.base300 + '50',
          },
        ]}
        activeOpacity={0.7}
      >
        <Avatar
          uri={user.profilePic}
          size={52}
          showOnline={true}
          isOnline={isOnline}
          style={styles.avatarMargin}
        />

        <View style={styles.chatDetails}>
          <View style={styles.topRow}>
            <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8, gap: 6 }}>
              <Text style={[styles.userName, { color: theme.baseContent, flex: undefined, flexShrink: 1, marginRight: 0 }]} numberOfLines={1}>
                {user.fullName}
              </Text>
              {Boolean(hiddenChats[user._id]) && (
                <Lock size={13} color={theme.primary} />
              )}
            </View>
            {Boolean(timeLabel) && (
              <Text
                style={[
                  styles.timeText,
                  {
                    color: unreadCount > 0 ? theme.primary : theme.baseContentMuted,
                    fontWeight: unreadCount > 0 ? '700' : '500',
                  },
                ]}
              >
                {timeLabel}
              </Text>
            )}
          </View>

          <View style={styles.bottomRow}>
            <View style={styles.previewRow}>
              {peerTyping ? (
                <Text
                  style={[styles.previewText, { color: '#10b981', fontStyle: 'italic', fontWeight: '600' }]}
                  numberOfLines={1}
                >
                  {peerActivity === 'recording' ? 'recording audio...' : 'typing...'}
                </Text>
              ) : preview ? (
                <>
                  {isMine && lastMessage && !(lastMessage.callLog?.callType && lastMessage.callLog?.status) && renderOutgoingTick(lastMessage)}
                  {preview.kind === 'photo' && (
                    <ImageIcon size={14} color={previewColor} style={styles.inlineIcon} />
                  )}
                  {preview.kind === 'sticker' && (
                    <StickerIcon size={14} color={previewColor} style={styles.inlineIcon} />
                  )}
                  {preview.kind === 'voice' && (
                    <Mic size={14} color={previewColor} style={styles.inlineIcon} />
                  )}
                  {preview.kind === 'call_voice' && (
                    <Phone size={13} color={previewColor} style={styles.inlineIcon} />
                  )}
                  {preview.kind === 'call_video' && (
                    <Video size={14} color={previewColor} style={styles.inlineIcon} />
                  )}
                  {preview.kind === 'call_missed' && (
                    <PhoneMissed size={13} color="#ef4444" style={styles.inlineIcon} />
                  )}
                  <Text
                    style={[
                      styles.previewText,
                      {
                        color: previewColor,
                        fontWeight: hasUnreadHighlight ? '600' : '400',
                      },
                    ]}
                    numberOfLines={1}
                    ellipsizeMode="tail"
                  >
                    {preview.label}
                  </Text>
                </>
              ) : lastMessage ? (
                <Text
                  style={[styles.previewText, { color: theme.baseContent, fontWeight: '600' }]}
                  numberOfLines={1}
                >
                  New message
                </Text>
              ) : (
                <Text
                  style={[styles.previewText, { color: theme.baseContentMuted }]}
                  numberOfLines={1}
                >
                  {unreadCount > 0 ? 'New message' : 'Hidden chat'}
                </Text>
              )}
            </View>

            {unreadCount > 0 && (
              <View style={[styles.unreadBadge, { backgroundColor: theme.primary }]}>
                <Text style={[styles.unreadBadgeText, { color: theme.primaryContent }]}>
                  {unreadCount > 99 ? '99+' : unreadCount}
                </Text>
              </View>
            )}
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['top', 'left', 'right']}>
      {/* Top Header */}
      <View style={[styles.header, { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }]}>
        <Text style={[styles.appTitle, { color: theme.baseContent }]}>Chats</Text>
        {showConnectingPill && !isSocketConnected && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 12,
              backgroundColor: theme.base200,
              borderWidth: 0.5,
              borderColor: theme.base300,
            }}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: '#f59e0b',
              }}
            />
            <Text style={{ fontSize: 11.5, fontWeight: '600', color: theme.baseContentMuted }}>
              Connecting...
            </Text>
          </View>
        )}
      </View>

      {/* Category Filter Pills (All / Online / Unread) */}
      <View style={styles.filterSection}>
        <TouchableOpacity
          onPress={() => setActiveFilter('all')}
          style={[
            styles.filterPill,
            {
              backgroundColor: activeFilter === 'all' ? theme.primary : theme.base200,
              borderColor: activeFilter === 'all' ? theme.primary : theme.base300,
            },
          ]}
          activeOpacity={0.7}
        >
          <Text
            style={[
              styles.filterPillText,
              { color: activeFilter === 'all' ? theme.primaryContent : theme.baseContentMuted },
            ]}
          >
            All
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => setActiveFilter('online')}
          style={[
            styles.filterPill,
            {
              backgroundColor: activeFilter === 'online' ? theme.primary : theme.base200,
              borderColor: activeFilter === 'online' ? theme.primary : theme.base300,
            },
          ]}
          activeOpacity={0.7}
        >
          <Text
            style={[
              styles.filterPillText,
              { color: activeFilter === 'online' ? theme.primaryContent : theme.baseContentMuted },
            ]}
          >
            Online ({onlineChatsCount})
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => setActiveFilter('unread')}
          style={[
            styles.filterPill,
            {
              backgroundColor: activeFilter === 'unread' ? theme.primary : theme.base200,
              borderColor: activeFilter === 'unread' ? theme.primary : theme.base300,
            },
          ]}
          activeOpacity={0.7}
        >
          <Text
            style={[
              styles.filterPillText,
              { color: activeFilter === 'unread' ? theme.primaryContent : theme.baseContentMuted },
            ]}
          >
            {unreadChatsCount > 0 ? `Unread (${unreadChatsCount})` : 'Unread'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Search Bar */}
      <View style={[styles.searchBox, { backgroundColor: theme.base200, borderColor: theme.base300 }]}>
        <Search size={18} color={theme.baseContentMuted} />
        <TextInput
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Search chats..."
          placeholderTextColor={theme.baseContentMuted}
          style={[styles.searchInput, { color: theme.baseContent }]}
        />
        {Boolean(searchQuery) && (
          <TouchableOpacity onPress={() => setSearchQuery('')} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <X size={16} color={theme.baseContentMuted} />
          </TouchableOpacity>
        )}
      </View>

      {/* Active Conversations List */}
      <FlatList
        data={filteredConversations}
        keyExtractor={(item) => item.user._id}
        renderItem={renderConversationItem}
        contentContainerStyle={styles.listContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            colors={[theme.primary]}
            tintColor={theme.primary}
          />
        }
        ListEmptyComponent={
          <View style={styles.emptyContainer}>
            <Users size={48} color={theme.baseContentMuted} />
            <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>
              {searchQuery.trim()
                ? 'No matching chats'
                : activeFilter === 'online'
                ? 'No active chats online'
                : activeFilter === 'unread'
                ? 'No unread messages'
                : 'No chats yet'}
            </Text>
            <Text style={[styles.emptySubtitle, { color: theme.baseContentMuted }]}>
              {searchQuery.trim()
                ? 'Try a different name or message keyword.'
                : activeFilter !== 'all'
                ? 'Switch to All to see your conversations.'
                : friends.length > 0
                ? 'Start messaging a friend to see your conversations here.'
                : 'Head over to the Friends tab to find and add people.'}
            </Text>
            {!searchQuery.trim() && activeFilter === 'all' && (
              <TouchableOpacity
                onPress={
                  friends.length > 0
                    ? handleOpenNewChatPicker
                    : () => router.push('/(tabs)/friends' as any)
                }
                style={[styles.emptyCtaBtn, { backgroundColor: theme.primary }]}
                activeOpacity={0.8}
              >
                <Text style={[styles.emptyCtaText, { color: theme.primaryContent }]}>
                  {friends.length > 0 ? 'Start a New Chat' : 'Find Friends'}
                </Text>
              </TouchableOpacity>
            )}
          </View>
        }
      />

      {/* Floating Bottom-Right New Chat Button (WhatsApp-style FAB) */}
      <TouchableOpacity
        onPress={handleOpenNewChatPicker}
        activeOpacity={0.85}
        accessibilityRole="button"
        accessibilityLabel="New Chat"
        style={[
          styles.newChatFab,
          {
            backgroundColor: theme.primary,
            bottom: (insets.bottom > 0 ? insets.bottom + 6 : 14) + 64 + 16,
          },
        ]}
      >
        <MessageSquarePlus size={24} color={theme.primaryContent} />
      </TouchableOpacity>

      {/* New Chat Friend Picker Modal */}
      <Modal
        visible={newChatModalVisible}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setNewChatModalVisible(false)}
      >
        <Pressable style={styles.modalOverlay} onPress={() => setNewChatModalVisible(false)}>
          <Pressable
            style={[
              styles.modalSheet,
              { backgroundColor: theme.base100, borderColor: theme.base300 },
            ]}
            onPress={() => {}}
          >
            <View style={styles.modalHeader}>
              <Text style={[styles.modalTitle, { color: theme.baseContent }]}>New Chat</Text>
              <TouchableOpacity
                onPress={() => setNewChatModalVisible(false)}
                style={[styles.modalCloseBtn, { backgroundColor: theme.base200 }]}
              >
                <X size={18} color={theme.baseContent} />
              </TouchableOpacity>
            </View>

            <View
              style={[
                styles.modalSearchBox,
                { backgroundColor: theme.base200, borderColor: theme.base300 },
              ]}
            >
              <Search size={17} color={theme.baseContentMuted} />
              <TextInput
                value={friendSearchQuery}
                onChangeText={setFriendSearchQuery}
                placeholder="Search friends..."
                placeholderTextColor={theme.baseContentMuted}
                style={[styles.searchInput, { color: theme.baseContent }]}
              />
              {Boolean(friendSearchQuery) && (
                <TouchableOpacity onPress={() => setFriendSearchQuery('')}>
                  <X size={15} color={theme.baseContentMuted} />
                </TouchableOpacity>
              )}
            </View>

            <FlatList
              data={pickerFriends}
              keyExtractor={(item) => item._id}
              style={styles.modalList}
              keyboardShouldPersistTaps="handled"
              renderItem={({ item }) => {
                const isOnline = onlineUsers.includes(item._id);
                return (
                  <TouchableOpacity
                    onPress={() => handlePickFriendForChat(item)}
                    style={[styles.pickerRow, { borderBottomColor: theme.base300 + '50' }]}
                    activeOpacity={0.7}
                  >
                    <Avatar
                      uri={item.profilePic}
                      size={44}
                      showOnline={true}
                      isOnline={isOnline}
                      style={styles.avatarMargin}
                    />
                    <View style={styles.chatDetails}>
                      <Text style={[styles.pickerName, { color: theme.baseContent }]} numberOfLines={1}>
                        {item.fullName}
                      </Text>
                      <Text
                        style={[
                          styles.pickerSubtext,
                          { color: isOnline ? '#10b981' : theme.baseContentMuted },
                        ]}
                      >
                        {isOnline ? 'Online' : 'Tap to message'}
                      </Text>
                    </View>
                  </TouchableOpacity>
                );
              }}
              ListEmptyComponent={
                <View style={styles.pickerEmpty}>
                  <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>
                    {friends.length === 0 ? 'No friends yet' : 'No matching friends'}
                  </Text>
                  <Text style={[styles.emptySubtitle, { color: theme.baseContentMuted }]}>
                    {friends.length === 0
                      ? 'Add friends in the Friends tab to start chatting.'
                      : 'Try another search term.'}
                  </Text>
                  {friends.length === 0 && (
                    <TouchableOpacity
                      onPress={() => {
                        setNewChatModalVisible(false);
                        router.push('/(tabs)/friends' as any);
                      }}
                      style={[styles.emptyCtaBtn, { backgroundColor: theme.primary }]}
                    >
                      <Text style={[styles.emptyCtaText, { color: theme.primaryContent }]}>
                        Go to Friends
                      </Text>
                    </TouchableOpacity>
                  )}
                </View>
              }
            />
          </Pressable>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 12,
    paddingBottom: 8,
  },
  appTitle: {
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  newChatFab: {
    position: 'absolute',
    right: 20,
    width: 56,
    height: 56,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
    elevation: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.28,
    shadowRadius: 8,
  },
  filterSection: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 10,
    gap: 8,
  },
  filterPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 18,
    borderWidth: 1,
  },
  filterPillText: {
    fontSize: 12,
    fontWeight: '700',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 10,
    paddingHorizontal: 14,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    height: '100%',
  },
  listContent: {
    flexGrow: 1,
    paddingBottom: 156,
  },
  chatItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderBottomWidth: 1,
  },
  avatarMargin: {
    marginRight: 14,
  },
  chatDetails: {
    flex: 1,
    gap: 4,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  userName: {
    fontSize: 16,
    fontWeight: '700',
    flex: 1,
    marginRight: 8,
  },
  timeText: {
    fontSize: 12,
  },
  bottomRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  previewRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  inlineIcon: {
    marginRight: 5,
  },
  previewText: {
    fontSize: 13,
    flexShrink: 1,
  },
  unreadBadge: {
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 6,
  },
  unreadBadgeText: {
    fontSize: 11,
    fontWeight: '800',
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
    paddingVertical: 80,
    gap: 12,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '700',
  },
  emptySubtitle: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 18,
  },
  emptyCtaBtn: {
    marginTop: 6,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 20,
  },
  emptyCtaText: {
    fontSize: 13,
    fontWeight: '700',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    maxHeight: '78%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: 1,
    paddingTop: 16,
    paddingBottom: 24,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 12,
  },
  modalTitle: {
    fontSize: 19,
    fontWeight: '800',
  },
  modalCloseBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalSearchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 14,
    height: 42,
    borderRadius: 16,
    borderWidth: 1,
    gap: 8,
  },
  modalList: {
    flexGrow: 0,
  },
  pickerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 11,
    borderBottomWidth: 1,
  },
  pickerName: {
    fontSize: 15,
    fontWeight: '700',
  },
  pickerSubtext: {
    fontSize: 12,
    fontWeight: '500',
  },
  pickerEmpty: {
    alignItems: 'center',
    paddingHorizontal: 28,
    paddingVertical: 44,
    gap: 10,
  },
});
