import React, { useEffect, useRef, useCallback, useState, useMemo } from 'react';
import {
  View,
  Text,
  FlatList,
  Image,
  StyleSheet,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  TouchableOpacity,
  Modal,
  Pressable,
  Vibration,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BlurTargetView } from 'expo-blur';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Clock, Trash2, UserMinus, Check } from 'lucide-react-native';
import { useChatStore, type Message } from '../../store/useChatStore';
import { useFriendsStore } from '../../store/useFriendsStore';
import { useAuthStore } from '../../store/useAuthStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { ChatHeader } from '../../components/chat/ChatHeader';
import { MessageBubble } from '../../components/chat/MessageBubble';
import { MessageActionModal, type MessageAnchorRect } from '../../components/chat/MessageActionModal';
import { MessageInput } from '../../components/chat/MessageInput';
import { TypingIndicator } from '../../components/chat/TypingIndicator';
import { useVoicePlayerStore } from '../../lib/voiceMessages';
import Avatar from '../../components/ui/Avatar';

const CHAT_BG_TILE = require('../../../assets/images/chat-bg-tile.png');

export default function ChatConversationScreen() {
  const { id, unreadCount: paramUnreadCount } = useLocalSearchParams<{ id: string; unreadCount?: string }>();
  const router = useRouter();
  const theme = useThemeStore((s) => s.theme);
  const authUser = useAuthStore((s) => s.authUser);
  const blockedPeerIds = useAuthStore((s) => s.blockedPeerIds);
  const messages = useChatStore((s) => s.messages);
  const getMessages = useChatStore((s) => s.getMessages);
  const loadOlderMessages = useChatStore((s) => s.loadOlderMessages);
  const hasMoreOlder = useChatStore((s) => (id ? s.hasMoreOlderByUser[id] === true : false));
  const isMessagesLoading = useChatStore((s) => s.isMessagesLoading);
  const isLoadingOlder = useChatStore((s) => s.isLoadingOlder);
  const selectedUser = useChatStore((s) => s.selectedUser);
  const setSelectedUser = useChatStore((s) => s.setSelectedUser);
  const setReplyingToMessage = useChatStore((s) => s.setReplyingToMessage);
  const retryMessage = useChatStore((s) => s.retryMessage);
  const retrySticker = useChatStore((s) => s.retrySticker);
  const retryVoiceMessage = useChatStore((s) => s.retryVoiceMessage);
  const isTyping = useChatStore((s) => s.isTyping);
  const typingActivity = useChatStore((s) => s.typingActivity);
  const deleteAllMessages = useChatStore((s) => s.deleteAllMessages);
  const markMessageAsRead = useChatStore((s) => s.markMessageAsRead);
  const currentDisappearMs = useChatStore((s) => (id ? s.disappearAfterMsByUser[id] || 0 : 0));
  const setDisappearingTimer = useChatStore((s) => s.setDisappearingTimer);
  const users = useChatStore((s) => s.users);
  const getUsers = useChatStore((s) => s.getUsers);
  const friends = useFriendsStore((s) => s.friends);
  const unfriendUser = useFriendsStore((s) => s.unfriendUser);
  const showAlert = useToastStore((s) => s.showAlert);
  const showToast = useToastStore((s) => s.showToast);
  const [menuVisible, setMenuVisible] = useState(false);
  const [actionTarget, setActionTarget] = useState<{
    message: Message;
    isSender: boolean;
    anchor?: MessageAnchorRect;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flatListRef = useRef<FlatList<Message>>(null);
  const chatBlurTargetRef = useRef<React.ComponentRef<typeof View>>(null);
  const initialUnreadCountRef = useRef<number>(
    parseInt(paramUnreadCount || '0', 10) || (id ? useChatStore.getState().unreadCounts[id] || 0 : 0)
  );
  const [firstUnreadId, setFirstUnreadId] = useState<string | null>(null);
  const unreadEvaluatedRef = useRef(false);
  const lastNewestKeyRef = useRef<string | null>(null);

  // Inverted list expects [newest, ..., oldest] so recent messages anchor at bottom in 0ms
  const reversedMessages = useMemo(() => [...messages].reverse(), [messages]);
  const reversedMessagesRef = useRef(reversedMessages);
  reversedMessagesRef.current = reversedMessages;

  // Automatically close chat screen if peer becomes mutually blocked
  useEffect(() => {
    if (id && blockedPeerIds.includes(String(id))) {
      setSelectedUser(null);
      router.back();
    }
  }, [id, blockedPeerIds, setSelectedUser, router]);

  // Sync selected user from id if missing
  useEffect(() => {
    if (!id) return;

    if (!selectedUser || selectedUser._id !== id) {
      const found =
        friends.find((f) => f._id === id) ||
        users.find((u) => u._id === id);

      if (found) {
        setSelectedUser(found);
      } else {
        getUsers().then(() => {
          const userList = useChatStore.getState().users;
          const userFound = userList.find((u) => u._id === id);
          if (userFound) setSelectedUser(userFound);
        });
      }
    }
  }, [id, friends, users]);

  // Load cached messages immediately + run silent delta sync on mount
  useEffect(() => {
    if (id) {
      unreadEvaluatedRef.current = false;
      lastNewestKeyRef.current = null;
      setFirstUnreadId(null);
      useChatStore.getState().purgeExpiredLocalMessages();
      getMessages(id);
    }

    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      useVoicePlayerStore.getState().stop();
      if (id && useChatStore.getState().selectedUser?._id === id) {
        setSelectedUser(null);
      }
    };
  }, [id]);

  // Live timer: expire disappearing messages promptly right on schedule while viewing chat
  useEffect(() => {
    let earliestMs = Infinity;
    for (const msg of messages) {
      if (!msg.expiresAt) continue;
      const ms = new Date(msg.expiresAt).getTime();
      if (!Number.isNaN(ms) && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    if (!Number.isFinite(earliestMs)) return undefined;
    const delayMs = Math.max(250, Math.min(earliestMs - Date.now() + 300, 60 * 60 * 1000));
    const timer = setTimeout(() => {
      useChatStore.getState().purgeExpiredLocalMessages();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [messages]);

  // Capture the first unread message on initial 1st view only, then mark as read
  useEffect(() => {
    if (!unreadEvaluatedRef.current && messages.length > 0 && id) {
      unreadEvaluatedRef.current = true;
      const count = initialUnreadCountRef.current;
      const incomingMessages = messages.filter((m) => m.senderId !== authUser?._id);
      const unreadIncoming = incomingMessages.filter((m) => !m.read);

      if (count > 0 && authUser) {
        const target =
          unreadIncoming.length > 0
            ? unreadIncoming[0]
            : incomingMessages.slice(-count)[0];

        if (target) {
          setFirstUnreadId(target._id);
        }
      }

      const unreadIds = unreadIncoming
        .map((m) => m._id)
        .filter((mid) => !mid.startsWith('temp_'));
      markMessageAsRead(id, unreadIds.length > 0 ? unreadIds : undefined);
      initialUnreadCountRef.current = 0;
    }
  }, [messages, id, authUser]);

  // Snap smoothly to newest message (offset 0 in inverted list) ONLY when sending a live message
  const newestItem = reversedMessages[0];
  const newestKey = newestItem ? newestItem.localId || newestItem._id : null;
  useEffect(() => {
    if (!newestItem || !newestKey) return;

    if (lastNewestKeyRef.current && newestKey !== lastNewestKeyRef.current) {
      if (newestItem.clientCreatedAt && newestItem.senderId === authUser?._id) {
        flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
      }
    }
    lastNewestKeyRef.current = newestKey;
  }, [newestKey, newestItem, authUser?._id]);

  const handleLoadOlder = useCallback(async () => {
    if (!id || isLoadingOlder || !hasMoreOlder) return;
    await loadOlderMessages(id);
  }, [id, isLoadingOlder, hasMoreOlder, loadOlderMessages]);

  const handleMenuPress = () => {
    setMenuVisible(true);
  };

  const handleConfirmClearChat = () => {
    setMenuVisible(false);
    showAlert(
      'Clear Conversation',
      'Are you sure you want to delete all messages and local stickers in this conversation? This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear Chat',
          style: 'destructive',
          onPress: async () => {
            if (id) {
              await deleteAllMessages(id);
              showToast('Conversation cleared', 'info');
            }
          },
        },
      ]
    );
  };

  const handleConfirmUnfriend = () => {
    setMenuVisible(false);
    showAlert(
      'Unfriend User',
      `Remove ${selectedUser?.fullName || 'this user'} from friends and delete your conversation?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unfriend',
          style: 'destructive',
          onPress: async () => {
            if (id) {
              await unfriendUser(id);
              showToast('Unfriended successfully', 'info');
              router.back();
            }
          },
        },
      ]
    );
  };

  const handleSelectDisappearing = async (durationMs: number, label: string) => {
    if (!id) return;
    await setDisappearingTimer(id, durationMs);
    setMenuVisible(false);
    showToast(
      durationMs > 0
        ? `Disappearing messages set to ${label}`
        : 'Disappearing messages turned off',
      'success'
    );
  };

  const handleLongPressMessage = useCallback(
    (message: Message, isSender: boolean, anchor?: MessageAnchorRect) => {
      if (Platform.OS === 'android') {
        try {
          Vibration.vibrate(14);
        } catch {
          // ignore
        }
      }
      setActionTarget({ message, isSender, anchor });
    },
    []
  );

  const handleReplyMessage = useCallback(
    (message: Message) => {
      setReplyingToMessage(message);
    },
    [setReplyingToMessage]
  );

  const handleRetryMessage = useCallback(
    (message: Message) => {
      if (!id) return;
      const peerId = String(id);
      if (message.isSticker) {
        retrySticker(message._id, peerId);
        return;
      }
      if (message.isVoice) {
        retryVoiceMessage(message._id, peerId);
        return;
      }
      retryMessage(message.localId || message._id, peerId);
    },
    [id, retryMessage, retrySticker, retryVoiceMessage]
  );

  // Uses reversedMessagesRef so callback identity stays 100% stable across messages,
  // preserving React.memo on every mounted MessageBubble!
  const handlePressReplyQuote = useCallback(
    (targetMessageId: string) => {
      const list = reversedMessagesRef.current;
      const idx = list.findIndex(
        (m) => m._id === targetMessageId || m.localId === targetMessageId
      );
      if (idx === -1) {
        showToast('Original message is older or deleted', 'info');
        return;
      }

      const targetId = list[idx]._id;
      try {
        flatListRef.current?.scrollToIndex({
          index: idx,
          animated: true,
          viewPosition: 0.45,
        });
      } catch {
        // Handled by onScrollToIndexFailed
      }

      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
      }
      setHighlightedMessageId(null);
      requestAnimationFrame(() => {
        setHighlightedMessageId(targetId);
      });
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedMessageId(null);
        highlightTimerRef.current = null;
      }, 1350);
    },
    [showToast]
  );

  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      flatListRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index),
        animated: true,
      });
      setTimeout(() => {
        try {
          flatListRef.current?.scrollToIndex({
            index: info.index,
            animated: true,
            viewPosition: 0.45,
          });
        } catch {
          // ignore if list shrunk
        }
      }, 180);
    },
    []
  );

  const renderItem = useCallback(
    ({ item }: { item: Message }) => {
      const isFirstUnread = item._id === firstUnreadId;

      return (
        <View>
          {isFirstUnread && (
            <View style={styles.unreadDividerContainer}>
              <View style={[styles.unreadDividerLine, { backgroundColor: theme.primary + '50' }]} />
              <View
                style={[
                  styles.unreadBadgePill,
                  { backgroundColor: theme.base200, borderColor: theme.primary + '70' },
                ]}
              >
                <Text style={[styles.unreadDividerText, { color: theme.primary }]}>
                  Unread Messages
                </Text>
              </View>
              <View style={[styles.unreadDividerLine, { backgroundColor: theme.primary + '50' }]} />
            </View>
          )}

          <MessageBubble
            message={item}
            isSender={item.senderId === authUser?._id}
            senderAvatar={selectedUser?.profilePic}
            peerName={selectedUser?.fullName}
            isHighlighted={highlightedMessageId === item._id}
            onLongPress={handleLongPressMessage}
            onReply={handleReplyMessage}
            onPressReplyQuote={handlePressReplyQuote}
            onRetry={handleRetryMessage}
          />
        </View>
      );
    },
    [
      authUser?._id,
      selectedUser?.profilePic,
      selectedUser?.fullName,
      firstUnreadId,
      highlightedMessageId,
      theme,
      handleLongPressMessage,
      handleReplyMessage,
      handlePressReplyQuote,
      handleRetryMessage,
    ]
  );

  const keyExtractor = useCallback((item: Message) => item.localId || item._id, []);

  const listHeader = useMemo(
    () => (
      <TypingIndicator
        visible={isTyping}
        activity={typingActivity}
        avatarUri={selectedUser?.profilePic}
      />
    ),
    [isTyping, typingActivity, selectedUser?.profilePic]
  );

  const listFooter = useMemo(
    () =>
      hasMoreOlder ? (
        <TouchableOpacity
          onPress={handleLoadOlder}
          disabled={isLoadingOlder}
          style={[styles.loadOlderBtn, { backgroundColor: theme.base200, borderColor: theme.base300 }]}
          activeOpacity={0.75}
        >
          {isLoadingOlder ? (
            <ActivityIndicator size="small" color={theme.primary} />
          ) : (
            <Text style={[styles.loadOlderText, { color: theme.primary }]}>
              Load older messages
            </Text>
          )}
        </TouchableOpacity>
      ) : undefined,
    [hasMoreOlder, handleLoadOlder, isLoadingOlder, theme.base200, theme.base300, theme.primary]
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.base100 }]}>
      <BlurTargetView ref={chatBlurTargetRef} style={styles.container}>
        <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['top', 'left', 'right']}>
          {/* Chat Header */}
          <ChatHeader onMenuPress={handleMenuPress} />

      <KeyboardAvoidingView
        style={styles.keyboardAvoid}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
      >
        {/* Subtle tiled chat wallpaper */}
        <Image
          source={CHAT_BG_TILE}
          resizeMode="repeat"
          pointerEvents="none"
          style={[
            styles.chatBgPattern,
            {
              opacity: theme.isDark ? 0.065 : 0.075,
              tintColor: theme.isDark ? '#ffffff' : theme.baseContent,
            },
          ]}
        />

        {/* Messages List (inverted renders recent messages at bottom in 0ms without scroll jump) */}
        {isMessagesLoading ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={theme.primary} />
          </View>
        ) : reversedMessages.length === 0 ? (
          <View style={styles.emptyWrapper}>
            <View style={styles.emptyContainer}>
              <Avatar
                uri={selectedUser?.profilePic}
                size={68}
                showOnline={false}
              />
              <Text style={[styles.emptyTitle, { color: theme.baseContent }]}>
                {selectedUser ? selectedUser.fullName : 'Start chatting'}
              </Text>
              <Text style={[styles.emptyText, { color: theme.baseContentMuted }]}>
                {selectedUser
                  ? `Say hello to ${selectedUser.fullName.split(' ')[0]}`
                  : 'Send a message to start the conversation.'}
              </Text>
            </View>
            <TypingIndicator
              visible={isTyping}
              activity={typingActivity}
              avatarUri={selectedUser?.profilePic}
            />
          </View>
        ) : (
          <FlatList
            ref={flatListRef}
            inverted={true}
            data={reversedMessages}
            keyExtractor={keyExtractor}
            renderItem={renderItem}
            initialNumToRender={20}
            maxToRenderPerBatch={12}
            windowSize={11}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.listContent}
            onScrollToIndexFailed={handleScrollToIndexFailed}
            onEndReachedThreshold={0.25}
            onEndReached={handleLoadOlder}
            ListHeaderComponent={listHeader}
            ListFooterComponent={listFooter}
          />
        )}

        {/* Bottom Input Field */}
        <MessageInput />
      </KeyboardAvoidingView>
        </SafeAreaView>
      </BlurTargetView>

      <MessageActionModal
        visible={Boolean(actionTarget)}
        message={actionTarget?.message || null}
        isSender={Boolean(actionTarget?.isSender)}
        peerId={id ? String(id) : ''}
        anchor={actionTarget?.anchor || null}
        blurTarget={chatBlurTargetRef}
        onClose={() => setActionTarget(null)}
      />

      <Modal
        visible={menuVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setMenuVisible(false)}
      >
        <Pressable style={styles.menuOverlay} onPress={() => setMenuVisible(false)}>
          <Pressable
            style={[
              styles.menuSheet,
              { backgroundColor: theme.base200, borderColor: theme.base300 },
            ]}
            onPress={() => {}}
          >
            <View style={styles.menuSectionHeader}>
              <Clock size={16} color={theme.primary} />
              <Text style={[styles.menuSectionTitle, { color: theme.baseContent }]}>
                Disappearing Messages
              </Text>
            </View>
            <Text style={[styles.menuSectionDesc, { color: theme.baseContentMuted }]}>
              New messages disappear from both devices and servers after the timer expires.
            </Text>

            <View style={styles.timerGrid}>
              {[
                { label: 'Off', ms: 0 },
                { label: '1 hr', ms: 3600000 },
                { label: '5 hrs', ms: 18000000 },
                { label: '24 hrs', ms: 86400000 },
              ].map((opt) => {
                const active = currentDisappearMs === opt.ms;
                return (
                  <TouchableOpacity
                    key={opt.label}
                    activeOpacity={0.8}
                    onPress={() => handleSelectDisappearing(opt.ms, opt.label)}
                    style={[
                      styles.timerChip,
                      {
                        backgroundColor: active ? theme.primary : theme.base300,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.timerChipText,
                        { color: active ? theme.primaryContent : theme.baseContent },
                      ]}
                    >
                      {opt.label}
                    </Text>
                    {active && <Check size={12} color={theme.primaryContent} strokeWidth={3} />}
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={[styles.menuDivider, { backgroundColor: theme.base300 }]} />

            <TouchableOpacity
              activeOpacity={0.75}
              onPress={handleConfirmClearChat}
              style={styles.menuActionRow}
            >
              <Trash2 size={18} color={theme.error} />
              <Text style={[styles.menuActionText, { color: theme.error }]}>
                Clear Conversation
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              activeOpacity={0.75}
              onPress={handleConfirmUnfriend}
              style={styles.menuActionRow}
            >
              <UserMinus size={18} color={theme.error} />
              <Text style={[styles.menuActionText, { color: theme.error }]}>
                Unfriend
              </Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  keyboardAvoid: {
    flex: 1,
    overflow: 'hidden',
  },
  chatBgPattern: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: '100%',
    height: '100%',
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  emptyWrapper: {
    flex: 1,
    justifyContent: 'space-between',
  },
  listContent: {
    paddingVertical: 8,
  },
  loadOlderBtn: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
    marginVertical: 10,
    minHeight: 30,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadOlderText: {
    fontSize: 12,
    fontWeight: '600',
  },
  unreadDividerContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 14,
    paddingHorizontal: 16,
    gap: 10,
  },
  unreadDividerLine: {
    flex: 1,
    height: 1,
  },
  unreadBadgePill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 1,
  },
  unreadDividerText: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  emptyContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
    marginTop: 4,
  },
  menuOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  menuSheet: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 18,
    gap: 10,
  },
  menuSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  menuSectionTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  menuSectionDesc: {
    fontSize: 12,
    lineHeight: 16,
  },
  timerGrid: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  timerChip: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 10,
    borderRadius: 12,
  },
  timerChipText: {
    fontSize: 13,
    fontWeight: '700',
  },
  menuDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  menuActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 10,
  },
  menuActionText: {
    fontSize: 15,
    fontWeight: '600',
  },
  emptyText: {
    fontSize: 14,
    textAlign: 'center',
  },
});
