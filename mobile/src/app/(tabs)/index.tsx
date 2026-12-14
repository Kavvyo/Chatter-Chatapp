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
  AppState,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurTargetView } from 'expo-blur';

const TabBlurContainer: React.ComponentType<any> =
  Platform.OS === 'android' ? View : BlurTargetView;
import { useFocusEffect, useRouter } from 'expo-router';
import {
  AlertCircle,
  ArrowUp,
  Ban,
  Check,
  CheckCheck,
  Clock,
  Image as ImageIcon,
  Lock,
  Mic,
  Phone,
  PhoneMissed,
  Search,
  SquarePen,
  Sticker as StickerIcon,
  Users,
  Video,
  X,
} from 'lucide-react-native';
import { formatVoiceDuration } from '../../lib/voiceMessages';
import { setScreenshotProtection, triggerHaptic } from '../../lib/callAudio';
import { useChatStore, ChatUser, Message } from '../../store/useChatStore';
import { useCallStore } from '../../store/useCallStore';
import { useFriendsStore } from '../../store/useFriendsStore';
import { useAuthStore } from '../../store/useAuthStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import type { ThemeColors } from '../../constants/themes';
import { useToastStore } from '../../store/useToastStore';
import Avatar from '../../components/ui/Avatar';
import {
  LiquidGlassView,
  LiquidSkeletonRow,
  SlidingSegmentedControl,
  SpringPressable,
  useTabBlurTarget,
} from '../../components/ui/LiquidPrimitives';

type FilterType = 'all' | 'online' | 'unread';

interface ConversationItem {
  user: ChatUser;
  lastMessage?: Message;
  unreadCount: number;
  sortTimeMs: number;
}

const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatConversationTime(iso?: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  const ts = date.getTime();
  if (Number.isNaN(ts)) return '';

  const now = new Date();
  const nowYear = now.getFullYear();
  const startOfToday = new Date(nowYear, now.getMonth(), now.getDate()).getTime();
  const startOfMsgDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfMsgDay) / 86400000);

  if (diffDays === 0) {
    const h24 = date.getHours();
    const mins = date.getMinutes();
    const suffix = h24 >= 12 ? 'PM' : 'AM';
    const h12 = h24 % 12 || 12;
    return `${h12 < 10 ? '0' : ''}${h12}:${mins < 10 ? '0' : ''}${mins} ${suffix}`;
  }
  if (diffDays === 1) {
    return 'Yesterday';
  }
  if (diffDays > 1 && diffDays < 7) {
    return WEEKDAYS_SHORT[date.getDay()] || '';
  }
  const monthDay = `${MONTHS_SHORT[date.getMonth()]} ${date.getDate()}`;
  if (date.getFullYear() === nowYear) {
    return monthDay;
  }
  return `${monthDay}, ${String(date.getFullYear()).slice(-2)}`;
}

function getPreviewSummary(
  msg: Message,
  myId?: string | null
): {
  kind: 'deleted' | 'sticker' | 'photo' | 'voice' | 'call_voice' | 'call_video' | 'call_missed' | 'text';
  label: string;
} {
  if (msg.isDeleted) {
    return { kind: 'deleted', label: 'This message was deleted' };
  }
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

function renderOutgoingTick(msg: Message, theme: ThemeColors) {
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
    return <CheckCheck size={14} strokeWidth={2.5} color={theme.readReceipt} style={styles.inlineIcon} />;
  }
  if (msg.delivered) {
    return <CheckCheck size={14} color={theme.baseContentMuted} style={styles.inlineIcon} />;
  }
  return <Check size={14} color={theme.baseContentMuted} style={styles.inlineIcon} />;
}

interface ConversationRowProps {
  user: ChatUser;
  lastMessage?: Message;
  unreadCount: number;
  isOnline: boolean;
  peerTyping: boolean;
  peerActivity?: 'typing' | 'recording' | false;
  isHidden: boolean;
  isActiveCallPeer: boolean;
  activeCallType: 'voice' | 'video';
  myId?: string;
  theme: ThemeColors;
  onSelect: (user: ChatUser) => void;
  onLongPress: (user: ChatUser) => void;
  onReturnToCall: () => void;
}

const ConversationRow = React.memo(function ConversationRow({
  user,
  lastMessage,
  unreadCount,
  isOnline,
  peerTyping,
  peerActivity,
  isHidden,
  isActiveCallPeer,
  activeCallType,
  myId,
  theme,
  onSelect,
  onLongPress,
  onReturnToCall,
}: ConversationRowProps) {
  const isMine = Boolean(lastMessage && lastMessage.senderId === myId);
  const hasUnreadHighlight = unreadCount > 0 && !isMine;
  const previewColor = hasUnreadHighlight ? theme.baseContent : theme.baseContentMuted;
  const preview = lastMessage ? getPreviewSummary(lastMessage, myId) : null;
  const timeLabel = lastMessage ? formatConversationTime(lastMessage.createdAt) : '';

  const handlePress = useCallback(() => onSelect(user), [onSelect, user]);
  const handleHold = useCallback(() => onLongPress(user), [onLongPress, user]);

  return (
    <Pressable
      onPress={handlePress}
      onLongPress={handleHold}
      delayLongPress={380}
      style={({ pressed }) => [
        styles.chatItemWrap,
        { backgroundColor: theme.base100, opacity: pressed ? 0.72 : 1 },
      ]}
    >
      <View style={styles.chatItem}>
        <Avatar
          uri={user.profilePic}
          size={52}
          showOnline={true}
          isOnline={isOnline}
          style={styles.avatarMargin}
        />

        <View style={styles.chatDetails}>
          <View style={styles.topRow}>
            <View style={styles.nameBadgeRow}>
              <Text
                style={[styles.userName, styles.userNameFlex, { color: theme.baseContent }]}
                numberOfLines={1}
              >
                {user.fullName}
              </Text>
              {isHidden && <Lock size={13} color={theme.primary} />}
            </View>
            {!isActiveCallPeer && Boolean(timeLabel) ? (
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
            ) : null}
          </View>

          <View style={styles.bottomRow}>
            <View style={styles.previewRow}>
              {peerTyping ? (
                <Text
                  style={[styles.previewText, { color: theme.accent || '#10b981', fontStyle: 'italic', fontWeight: '600' }]}
                  numberOfLines={1}
                >
                  {peerActivity === 'recording' ? 'recording audio...' : 'typing...'}
                </Text>
              ) : preview ? (
                <>
                  {isMine &&
                    lastMessage &&
                    !lastMessage.isDeleted &&
                    !(lastMessage.callLog?.callType && lastMessage.callLog?.status) &&
                    renderOutgoingTick(lastMessage, theme)}
                  {preview.kind === 'deleted' && (
                    <Ban size={13} color={theme.baseContentMuted} style={styles.inlineIcon} />
                  )}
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
                    <PhoneMissed size={13} color={theme.error || '#ef4444'} style={styles.inlineIcon} />
                  )}
                  <Text
                    style={[
                      styles.previewText,
                      {
                        color: preview.kind === 'deleted' ? theme.baseContentMuted : previewColor,
                        fontWeight: hasUnreadHighlight && preview.kind !== 'deleted' ? '600' : '400',
                        fontStyle: preview.kind === 'deleted' ? 'italic' : 'normal',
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

            {!isActiveCallPeer && unreadCount > 0 && (
              <View style={[styles.unreadBadge, { backgroundColor: theme.primary }]}>
                <Text style={[styles.unreadBadgeText, { color: theme.primaryContent }]}>
                  {unreadCount > 99 ? '99+' : unreadCount}
                </Text>
              </View>
            )}
          </View>
        </View>

        {isActiveCallPeer && (
          <SpringPressable
            onPress={(e: any) => {
              e?.stopPropagation?.();
              onReturnToCall();
            }}
            style={styles.returnToCallListBtn}
            scaleTo={0.94}
            haptic="light"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Return to call"
          >
            {activeCallType === 'video' ? (
              <Video size={16} color="#FFFFFF" strokeWidth={2.3} />
            ) : (
              <Phone size={15} color="#FFFFFF" strokeWidth={2.3} />
            )}
            <Text style={styles.returnToCallListText}>Return</Text>
          </SpringPressable>
        )}
      </View>
      <View style={[styles.rowHairline, { backgroundColor: theme.hairline }]} />
    </Pressable>
  );
});

const PickerFriendRow = React.memo(function PickerFriendRow({
  item,
  isOnline,
  theme,
  onPick,
}: {
  item: ChatUser;
  isOnline: boolean;
  theme: ThemeColors;
  onPick: (friend: ChatUser) => void;
}) {
  const handlePress = useCallback(() => onPick(item), [onPick, item]);
  return (
    <SpringPressable
      onPress={handlePress}
      scaleTo={0.985}
      style={styles.pickerRow}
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
            { color: isOnline ? theme.accent || '#10b981' : theme.baseContentMuted },
          ]}
        >
          {isOnline ? 'Online' : 'Tap to message'}
        </Text>
      </View>
    </SpringPressable>
  );
});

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
  const isUsersLoading = useChatStore((s) => s.isUsersLoading);
  const tabBlurTarget = useTabBlurTarget('index');
  const typingUsers = useChatStore((s) => s.typingUsers);
  const typingActivityByUser = useChatStore((s) => s.typingActivityByUser);
  const deleteAllMessages = useChatStore((s) => s.deleteAllMessages);
  const purgeExpiredLocalMessages = useChatStore((s) => s.purgeExpiredLocalMessages);
  const friends = useFriendsStore((s) => s.friends);
  const getFriends = useFriendsStore((s) => s.getFriends);
  const authUser = useAuthStore((s) => s.authUser);
  const onlineUsers = useAuthStore((s) => s.onlineUsers);
  const onlineSet = useMemo(() => new Set(onlineUsers), [onlineUsers]);
  const isSocketConnected = useAuthStore((s) => s.isSocketConnected);
  const blockedPeerIds = useAuthStore((s) => s.blockedPeerIds);
  const blockedSet = useMemo(() => new Set(blockedPeerIds), [blockedPeerIds]);
  const hiddenChats = usePrivacyStore((s) => s.hiddenChats);
  const isInCall = useCallStore((s) => s.callActive || s.nativeCallActive);
  const activeCallPeerId = useCallStore((s) =>
    s.callActive || s.nativeCallActive ? s.caller || s.targetUser?._id || null : null
  );
  const activeCallType = useCallStore((s) => s.callType);
  const returnToActiveCall = useCallStore((s) => s.returnToActiveCall);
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
      // Defer cleanup/native calls until AFTER the back-swipe transition finishes
      const timer = setTimeout(() => {
        purgeExpiredLocalMessages();
        if (Platform.OS === 'android') {
          setScreenshotProtection(true);
        }
      }, 240);
      return () => clearTimeout(timer);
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
      const isOnline = onlineSet.has(user._id);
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
    onlineSet,
    activeFilter,
    searchQuery,
  ]);

  const onlineChatsCount = useMemo(
    () => conversations.filter((c) => onlineSet.has(c.user._id)).length,
    [conversations, onlineSet]
  );

  const unreadChatsCount = useMemo(
    () => conversations.filter((c) => c.unreadCount > 0).length,
    [conversations]
  );

  // Silently hydrate top 12 recent chats from local AsyncStorage into RAM in the background
  // so tapping any recent chat opens at t=0ms with ZERO disk wait and ZERO skeleton flash!
  useEffect(() => {
    if (!authUser?._id || conversations.length === 0) return undefined;
    const topIds = conversations.slice(0, 12).map((c) => c.user._id);
    const timer = setTimeout(() => {
      useChatStore.getState().prewarmRecentChatsFromCache(topIds).catch(() => {});
    }, 450);
    return () => clearTimeout(timer);
  }, [authUser?._id, conversations]);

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

  const handleSelectChat = useCallback(
    (user: ChatUser) => {
      const unreadCount = useChatStore.getState().unreadCounts[user._id] || 0;
      if (isPinSearchMatch) {
        // Clear PIN immediately so pressing Back returns to the normal chat list with chat concealed
        setSearchQuery('');
      }
      setSelectedUser(user);
      router.push({
        pathname: '/chat/[id]' as any,
        params: { id: user._id, unreadCount: String(unreadCount) },
      });
    },
    [isPinSearchMatch, setSelectedUser, router]
  );

  const handleLongPressChat = useCallback(
    (user: ChatUser) => {
      triggerHaptic('medium');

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
    },
    [showAlert, deleteAllMessages, showToast]
  );

  const handleOpenNewChatPicker = useCallback(() => {
    setFriendSearchQuery('');
    getFriends(true);
    setNewChatModalVisible(true);
  }, [getFriends]);

  const handlePickFriendForChat = useCallback(
    (friend: ChatUser) => {
      setNewChatModalVisible(false);
      handleSelectChat(friend);
    },
    [handleSelectChat]
  );

  const conversationKeyExtractor = useCallback((item: ConversationItem) => item.user._id, []);

  const pickerKeyExtractor = useCallback((item: ChatUser) => item._id, []);

  const renderConversationItem = useCallback(
    ({ item }: { item: ConversationItem }) => (
      <ConversationRow
        user={item.user}
        lastMessage={item.lastMessage}
        unreadCount={item.unreadCount}
        isOnline={isSocketConnected && onlineSet.has(item.user._id)}
        peerTyping={Boolean(typingUsers[item.user._id])}
        peerActivity={typingActivityByUser[item.user._id]}
        isHidden={Boolean(hiddenChats[item.user._id])}
        isActiveCallPeer={Boolean(
          isInCall && activeCallPeerId && String(activeCallPeerId) === String(item.user._id)
        )}
        activeCallType={activeCallType}
        myId={authUser?._id}
        theme={theme}
        onSelect={handleSelectChat}
        onLongPress={handleLongPressChat}
        onReturnToCall={returnToActiveCall}
      />
    ),
    [
      isSocketConnected,
      onlineSet,
      typingUsers,
      typingActivityByUser,
      hiddenChats,
      isInCall,
      activeCallPeerId,
      activeCallType,
      authUser?._id,
      theme,
      handleSelectChat,
      handleLongPressChat,
      returnToActiveCall,
    ]
  );

  const renderPickerFriendItem = useCallback(
    ({ item }: { item: ChatUser }) => (
      <PickerFriendRow
        item={item}
        isOnline={onlineSet.has(item._id)}
        theme={theme}
        onPick={handlePickFriendForChat}
      />
    ),
    [onlineSet, theme, handlePickFriendForChat]
  );

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['top', 'left', 'right']}>
      <TabBlurContainer ref={Platform.OS === 'android' ? undefined : tabBlurTarget} style={styles.container}>
        {/* Top Editorial Header with Inline Compose Glass Pill */}
        <View style={styles.header}>
          <View style={styles.headerTitleGroup}>
            <Text style={[styles.appTitle, { color: theme.baseContent }]}>Chats</Text>
            {showConnectingPill && !isSocketConnected && (
              <View
                style={[
                  styles.connectingPill,
                  { backgroundColor: theme.surfaceRaised, boxShadow: theme.shadowLevel1 },
                ]}
              >
                <View style={[styles.connectingDot, { backgroundColor: theme.warning }]} />
                <Text style={[styles.connectingText, { color: theme.baseContentMuted }]}>
                  Connecting
                </Text>
              </View>
            )}
          </View>

          <SpringPressable
            onPress={handleOpenNewChatPicker}
            scaleTo={0.92}
            haptic="selection"
            accessibilityRole="button"
            accessibilityLabel="New Chat"
            style={[
              styles.composeGlassBtn,
              {
                backgroundColor: theme.surfaceRaised,
                boxShadow: theme.shadowLevel1,
              },
            ]}
          >
            <SquarePen size={19} color={theme.baseContent} strokeWidth={2.2} />
          </SpringPressable>
        </View>

        {/* Tonal Search Well */}
        <View style={[styles.searchBox, { backgroundColor: theme.subtleSurface }]}>
          <Search size={17} color={theme.baseContentMuted} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Search messages or people..."
            placeholderTextColor={theme.baseContentMuted}
            style={[styles.searchInput, { color: theme.baseContent }]}
          />
          {Boolean(searchQuery) && (
            <TouchableOpacity onPress={() => setSearchQuery('')} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
              <X size={16} color={theme.baseContentMuted} />
            </TouchableOpacity>
          )}
        </View>

        {/* Liquid Sliding Filter Bar (All / Online / Unread) */}
        <View style={styles.filterSection}>
          <SlidingSegmentedControl
            selectedKey={activeFilter}
            onSelect={(key) => setActiveFilter(key as 'all' | 'online' | 'unread')}
            options={[
              { key: 'all', label: 'All' },
              { key: 'online', label: 'Online', badge: onlineChatsCount },
              { key: 'unread', label: 'Unread', badge: unreadChatsCount },
            ]}
          />
        </View>

        {/* Active Conversations List */}
        {isUsersLoading && filteredConversations.length === 0 ? (
          <View style={styles.skeletonList}>
            {[0, 1, 2, 3, 4, 5].map((idx) => (
              <LiquidSkeletonRow key={idx} index={idx} />
            ))}
          </View>
        ) : (
          <FlatList
            data={filteredConversations}
            keyExtractor={conversationKeyExtractor}
            renderItem={renderConversationItem}
            initialNumToRender={12}
            maxToRenderPerBatch={10}
            updateCellsBatchingPeriod={16}
            windowSize={7}
            removeClippedSubviews={Platform.OS === 'android'}
            contentContainerStyle={[
              styles.listContent,
              { paddingBottom: Math.max(insets.bottom, 12) + 96 },
            ]}
            showsVerticalScrollIndicator={false}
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
                <View style={[styles.emptyIconCircle, { backgroundColor: theme.subtleSurface }]}>
                  <Users size={30} color={theme.baseContentMuted} />
                </View>
                <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>
                  {searchQuery.trim()
                    ? 'No matching chats'
                    : activeFilter === 'online'
                      ? 'No active chats online'
                      : activeFilter === 'unread'
                        ? 'All caught up'
                        : 'No conversations yet'}
                </Text>
                <Text style={[styles.emptySubtitle, { color: theme.baseContentMuted }]}>
                  {searchQuery.trim()
                    ? 'Try a different name or message keyword.'
                    : activeFilter !== 'all'
                      ? 'Switch to All to see your conversations.'
                      : friends.length > 0
                        ? 'Start a conversation with a friend to see it here.'
                        : 'Head over to Friends to find and connect with people.'}
                </Text>
                {!searchQuery.trim() && activeFilter === 'all' && (
                  <SpringPressable
                    onPress={
                      friends.length > 0
                        ? handleOpenNewChatPicker
                        : () => router.push('/(tabs)/friends' as any)
                    }
                    style={[styles.emptyCtaBtn, { backgroundColor: theme.ink }]}
                  >
                    <Text style={[styles.emptyCtaText, { color: theme.inkContent }]}>
                      {friends.length > 0 ? 'Start a New Chat' : 'Find Friends'}
                    </Text>
                  </SpringPressable>
                )}
              </View>
            }
          />
        )}
      </TabBlurContainer>

      {/* New Chat Friend Picker Modal */}
      <Modal
        visible={newChatModalVisible}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setNewChatModalVisible(false)}
      >
        <Pressable style={styles.modalOverlay} onPress={() => setNewChatModalVisible(false)}>
          <Pressable style={styles.modalSheetWrap} onPress={() => { }}>
            <LiquidGlassView
              blurTarget={tabBlurTarget}
              strong
              borderRadius={28}
              style={styles.modalSheet}
              tintOverlayColor={theme.glassStrongBg}
            >
              <View style={[styles.sheetGrabber, { backgroundColor: theme.hairline }]} />
              <View style={styles.modalHeader}>
                <Text style={[styles.modalTitle, { color: theme.baseContent }]}>New Chat</Text>
                <SpringPressable
                  onPress={() => setNewChatModalVisible(false)}
                  style={[styles.modalCloseBtn, { backgroundColor: theme.subtleSurface }]}
                >
                  <X size={18} color={theme.baseContent} />
                </SpringPressable>
              </View>

              <View
                style={[
                  styles.modalSearchBox,
                  { backgroundColor: theme.subtleSurface },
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
                keyExtractor={pickerKeyExtractor}
                style={styles.modalList}
                keyboardShouldPersistTaps="handled"
                initialNumToRender={12}
                maxToRenderPerBatch={10}
                windowSize={7}
                removeClippedSubviews={Platform.OS === 'android'}
                renderItem={renderPickerFriendItem}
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
            </LiquidGlassView>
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
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 10,
  },
  headerTitleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  appTitle: {
    fontSize: 30,
    fontWeight: '800',
    letterSpacing: -0.7,
  },
  connectingPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  connectingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  connectingText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  composeGlassBtn: {
    width: 40,
    height: 40,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    alignItems: 'center',
  },
  filterSection: {
    paddingHorizontal: 18,
    paddingBottom: 10,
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
  skeletonList: {
    paddingTop: 6,
  },
  listContent: {
    flexGrow: 1,
  },
  chatItemWrap: {
    position: 'relative',
  },
  chatItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 13,
  },
  rowHairline: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 84,
    marginRight: 18,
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
  nameBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: 8,
    gap: 6,
  },
  userNameFlex: {
    flex: undefined,
    flexShrink: 1,
    marginRight: 0,
  },
  userName: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    flex: 1,
    marginRight: 8,
  },
  timeText: {
    fontSize: 12,
  },
  returnToCallListBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    backgroundColor: '#22C55E',
    marginLeft: 10,
  },
  returnToCallListText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: -0.1,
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
    fontSize: 13.5,
    flexShrink: 1,
  },
  unreadBadge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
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
    paddingVertical: 76,
    gap: 12,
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
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  emptySubtitle: {
    fontSize: 13.5,
    textAlign: 'center',
    lineHeight: 19,
  },
  emptyCtaBtn: {
    marginTop: 8,
    paddingHorizontal: 22,
    paddingVertical: 12,
    borderRadius: 24,
  },
  emptyCtaText: {
    fontSize: 14,
    fontWeight: '700',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'flex-end',
    paddingHorizontal: 10,
    paddingBottom: 10,
  },
  modalSheetWrap: {
    maxHeight: '78%',
  },
  modalSheet: {
    paddingTop: 10,
    paddingBottom: 18,
  },
  sheetGrabber: {
    width: 38,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 10,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 12,
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: -0.3,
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
