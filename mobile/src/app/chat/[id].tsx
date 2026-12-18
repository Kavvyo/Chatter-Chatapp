import React, { useEffect, useRef, useCallback, useState, useMemo } from 'react';
import {
  View,
  Text,
  FlatList,
  Image,
  StyleSheet,
  ActivityIndicator,
  KeyboardAvoidingView,
  Keyboard,
  Platform,
  TouchableOpacity,
  Modal,
  Pressable,
  TextInput,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurTargetView } from 'expo-blur';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Clock, Trash2, UserMinus, Check, EyeOff, Eye, Lock, ChevronDown } from 'lucide-react-native';
import { triggerHaptic } from '../../lib/callAudio';
import { useChatStore, type Message } from '../../store/useChatStore';
import { useFriendsStore } from '../../store/useFriendsStore';
import { useAuthStore } from '../../store/useAuthStore';
import { useCallStore } from '../../store/useCallStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { ChatHeader } from '../../components/chat/ChatHeader';
import { MessageBubble } from '../../components/chat/MessageBubble';
import { MessageActionModal, type MessageAnchorRect } from '../../components/chat/MessageActionModal';
import { MessageInput } from '../../components/chat/MessageInput';
import { TypingIndicator } from '../../components/chat/TypingIndicator';
import { useVoicePlayerStore } from '../../lib/voiceMessages';
import Avatar from '../../components/ui/Avatar';
import {
  LiquidGlassView,
  LiquidSkeletonRow,
  SpringPressable,
} from '../../components/ui/LiquidPrimitives';

const CHAT_BG_TILE = require('../../../assets/images/chat-bg-tile.png');

const BURST_WINDOW_MS = 5 * 60 * 1000;
const EMPTY_MESSAGES: Message[] = [];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface ChatTimelineRow {
  message: Message;
  formattedTime: string;
  showDateDivider: boolean;
  dateLabel: string;
  isFirstInGroup: boolean;
  isLastInGroup: boolean;
}

function formatMessageTimeFromDate(d: Date | null): string {
  if (!d) return '';
  const hours24 = d.getHours();
  if (Number.isNaN(hours24)) return '';
  const mins = d.getMinutes();
  const suffix = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 || 12;
  return `${hours12 < 10 ? '0' : ''}${hours12}:${mins < 10 ? '0' : ''}${mins} ${suffix}`;
}

function getMessageDayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDateDivider(d: Date, nowYear: number, startOfTodayMs: number): string {
  const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startOfTodayMs - startOfDay) / 86400000);

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays > 1 && diffDays < 7) {
    return WEEKDAYS[d.getDay()] || '';
  }
  const monthDay = `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === nowYear ? monthDay : `${monthDay}, ${d.getFullYear()}`;
}

export default function ChatConversationScreen() {
  const { id, unreadCount: paramUnreadCount } = useLocalSearchParams<{ id: string; unreadCount?: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const theme = useThemeStore((s) => s.theme);
  const authUser = useAuthStore((s) => s.authUser);
  const peerIdStr = id ? String(id) : '';
  const isPeerBlocked = useAuthStore((s) => Boolean(peerIdStr && s.blockedPeerIds.includes(peerIdStr)));
  const messages = useChatStore((s) => (peerIdStr ? s.messagesByUser[peerIdStr] || EMPTY_MESSAGES : EMPTY_MESSAGES));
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
  const getUsers = useChatStore((s) => s.getUsers);
  const unfriendUser = useFriendsStore((s) => s.unfriendUser);
  const hideChatWithPin = usePrivacyStore((s) => s.hideChatWithPin);
  const unhideChat = usePrivacyStore((s) => s.unhideChat);
  const isChatHidden = usePrivacyStore((s) => Boolean(id && s.hiddenChats[String(id)]));
  const showAlert = useToastStore((s) => s.showAlert);
  const showToast = useToastStore((s) => s.showToast);
  const [menuVisible, setMenuVisible] = useState(false);
  const [pinModalVisible, setPinModalVisible] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');
  const [showPinValue, setShowPinValue] = useState(false);
  const [actionTarget, setActionTarget] = useState<{
    message: Message;
    isSender: boolean;
    anchor?: MessageAnchorRect;
  } | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const markReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [justReceivedIncoming, setJustReceivedIncoming] = useState(false);

  const flatListRef = useRef<FlatList<ChatTimelineRow>>(null);
  const chatBlurTargetRef = useRef<React.ComponentRef<typeof View>>(null);
  const openedAtMsRef = useRef<number>(Date.now());
  const initialUnreadCountRef = useRef<number>(
    parseInt(paramUnreadCount || '0', 10) || (id ? useChatStore.getState().unreadCounts[id] || 0 : 0)
  );
  const [firstUnreadId, setFirstUnreadId] = useState<string | null>(() => {
    const count = initialUnreadCountRef.current;
    const initMsgs = id ? useChatStore.getState().messagesByUser[id] || [] : [];
    const myId = useAuthStore.getState().authUser?._id;
    if (count > 0 && myId && initMsgs.length > 0) {
      const incoming = initMsgs.filter((m) => m.senderId !== myId);
      const unread = incoming.filter((m) => !m.read);
      const target = unread.length > 0 ? unread[0] : incoming.slice(-count)[0];
      return target?._id || null;
    }
    return null;
  });
  const unreadEvaluatedRef = useRef(false);
  const lastNewestKeyRef = useRef<string | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [scrolledUnreadCount, setScrolledUnreadCount] = useState(0);
  const isScrolledUpRef = useRef(false);

  // Pre-compute reversed timeline rows + grouping/date metadata ONCE per message list change
  // (eliminates 6x `new Date()` & ICU `toLocaleDateString()` calls per row during render/scroll!)
  const reversedRows = useMemo<ChatTimelineRow[]>(() => {
    const len = messages.length;
    if (len === 0) return [];

    // Hide unread divider immediately on the same render frame when user sends a reply
    const tailMsg = messages[len - 1];
    const hasRepliedInSession = Boolean(
      tailMsg &&
        authUser?._id &&
        tailMsg.senderId === authUser._id &&
        (tailMsg._id.startsWith('temp_') ||
          (tailMsg.clientCreatedAt && tailMsg.clientCreatedAt >= openedAtMsRef.current))
    );
    const activeFirstUnreadId = hasRepliedInSession ? null : firstUnreadId;

    const now = new Date();
    const nowYear = now.getFullYear();
    const startOfTodayMs = new Date(nowYear, now.getMonth(), now.getDate()).getTime();

    const parsedDates: (Date | null)[] = new Array(len);
    const tsArr: number[] = new Array(len);
    const dayKeys: string[] = new Array(len);
    for (let i = 0; i < len; i++) {
      const m = messages[i];
      const d = m.createdAt ? new Date(m.createdAt) : null;
      const t = d ? d.getTime() : NaN;
      if (d && !Number.isNaN(t)) {
        parsedDates[i] = d;
        tsArr[i] = t;
        dayKeys[i] = getMessageDayKey(d);
      } else {
        parsedDates[i] = null;
        tsArr[i] = m.clientCreatedAt || 0;
        dayKeys[i] = '';
      }
    }

    const out: ChatTimelineRow[] = new Array(len);
    for (let i = len - 1, outIdx = 0; i >= 0; i--, outIdx++) {
      const item = messages[i];
      const olderMsg = i > 0 ? messages[i - 1] : undefined;
      const newerMsg = i < len - 1 ? messages[i + 1] : undefined;

      const itemDayKey = dayKeys[i];
      const olderDayKey = i > 0 ? dayKeys[i - 1] : '';
      const newerDayKey = i < len - 1 ? dayKeys[i + 1] : '';
      const showDateDivider = Boolean(itemDayKey && (!olderMsg || itemDayKey !== olderDayKey));
      const dateLabel =
        showDateDivider && parsedDates[i]
          ? formatDateDivider(parsedDates[i]!, nowYear, startOfTodayMs)
          : '';

      const isFirstUnread = item._id === activeFirstUnreadId;
      const itemTs = tsArr[i];
      const olderTs = i > 0 ? tsArr[i - 1] : 0;
      const newerTs = i < len - 1 ? tsArr[i + 1] : 0;

      const isFirstInGroup =
        !olderMsg ||
        showDateDivider ||
        isFirstUnread ||
        olderMsg.senderId !== item.senderId ||
        Math.abs(itemTs - olderTs) > BURST_WINDOW_MS;

      const isLastInGroup =
        !newerMsg ||
        (Boolean(newerDayKey) && newerDayKey !== itemDayKey) ||
        newerMsg._id === activeFirstUnreadId ||
        newerMsg.senderId !== item.senderId ||
        Math.abs(newerTs - itemTs) > BURST_WINDOW_MS;

      out[outIdx] = {
        message: item,
        formattedTime: formatMessageTimeFromDate(parsedDates[i]),
        showDateDivider,
        dateLabel,
        isFirstInGroup,
        isLastInGroup,
      };
    }
    return out;
  }, [messages, firstUnreadId, authUser?._id]);

  const reversedRowsRef = useRef(reversedRows);
  useEffect(() => {
    reversedRowsRef.current = reversedRows;
  }, [reversedRows]);

  // Automatically close chat screen if peer becomes mutually blocked
  useEffect(() => {
    if (isPeerBlocked) {
      setSelectedUser(null);
      router.back();
    }
  }, [isPeerBlocked, setSelectedUser, router]);

  // Sync selected user from id if missing (reads store imperatively to avoid subscribing to full arrays)
  useEffect(() => {
    if (!id) return;

    const currentSelected = useChatStore.getState().selectedUser;
    if (!currentSelected || currentSelected._id !== id) {
      const found =
        useFriendsStore.getState().friends.find((f) => f._id === id) ||
        useChatStore.getState().users.find((u) => u._id === id) ||
        useChatStore.getState().conversationPeers[id];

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
  }, [id, getUsers, setSelectedUser]);

  // Load cached messages immediately + run silent delta sync AFTER navigation transition settles
  // so tapping a chat slides in at locked 60/120fps without competing network/purge work mid-animation.
  useEffect(() => {
    let cancelled = false;
    let rafId: number | null = null;
    let deferTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleAfterTransition = (fn: () => void, delayMs = 320) => {
      rafId = requestAnimationFrame(() => {
        deferTimer = setTimeout(() => {
          if (!cancelled) fn();
        }, delayMs);
      });
    };

    if (id) {
      openedAtMsRef.current = Date.now();
      unreadEvaluatedRef.current = false;
      lastNewestKeyRef.current = null;
      isScrolledUpRef.current = false;
      setShowScrollToBottom(false);
      setScrolledUnreadCount(0);

      const hasInMemoryMessages = Boolean(useChatStore.getState().messagesByUser[id]?.length);
      if (hasInMemoryMessages) {
        scheduleAfterTransition(() => {
          useChatStore.getState().purgeExpiredLocalMessages();
          getMessages(id);
        }, 320);
      } else {
        setFirstUnreadId(null);
        rafId = requestAnimationFrame(() => {
          if (!cancelled) getMessages(id);
        });
        deferTimer = setTimeout(() => {
          if (!cancelled) useChatStore.getState().purgeExpiredLocalMessages();
        }, 340);
      }
    }

    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (deferTimer !== null) clearTimeout(deferTimer);
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (markReadTimerRef.current) {
        clearTimeout(markReadTimerRef.current);
        markReadTimerRef.current = null;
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

  // Capture the first unread message on initial 1st view only, then defer markMessageAsRead
  // until AFTER the slide-in transition finishes so Zustand + AsyncStorage never stall mid-animation.
  useEffect(() => {
    if (!unreadEvaluatedRef.current && messages.length > 0 && id) {
      unreadEvaluatedRef.current = true;
      const count = initialUnreadCountRef.current;
      const incomingMessages = messages.filter((m) => m.senderId !== authUser?._id);
      const unreadIncoming = incomingMessages.filter((m) => !m.read);

      if (count > 0 && authUser && !firstUnreadId) {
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
      initialUnreadCountRef.current = 0;

      const peerIdToMark = String(id);
      if (markReadTimerRef.current) {
        clearTimeout(markReadTimerRef.current);
      }
      markReadTimerRef.current = setTimeout(() => {
        markReadTimerRef.current = null;
        if (useChatStore.getState().selectedUser?._id === peerIdToMark) {
          markMessageAsRead(peerIdToMark, unreadIds.length > 0 ? unreadIds : undefined);
        }
      }, 340);
    }
  }, [messages, id, authUser, markMessageAsRead, firstUnreadId]);

  // Track newest live message; scroll to bottom ONLY if user was scrolled up (never jitter at offset 0)
  const newestItem = reversedRows[0]?.message;
  const newestKey = newestItem ? newestItem.localId || newestItem._id : null;

  useEffect(() => {
    if (!newestItem || !newestKey) return;

    const isMine = newestItem.senderId === authUser?._id;
    let incomingPulseTimer: ReturnType<typeof setTimeout> | null = null;
    if (!isMine && newestItem.clientCreatedAt && Date.now() - newestItem.clientCreatedAt < 1500) {
      setJustReceivedIncoming(true);
      incomingPulseTimer = setTimeout(() => setJustReceivedIncoming(false), 1500);
    } else {
      setJustReceivedIncoming(false);
    }

    if (lastNewestKeyRef.current && newestKey !== lastNewestKeyRef.current) {
      if (isMine) {
        if (isScrolledUpRef.current) {
          flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
          isScrolledUpRef.current = false;
          setShowScrollToBottom(false);
          setScrolledUnreadCount(0);
        }
      } else if (isScrolledUpRef.current) {
        setScrolledUnreadCount((c) => c + 1);
      }
    }
    lastNewestKeyRef.current = newestKey;
    return () => {
      if (incomingPulseTimer) clearTimeout(incomingPulseTimer);
    };
  }, [newestKey, newestItem, authUser?._id]);

  const handleListScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const offsetY = e.nativeEvent.contentOffset.y;
    const scrolledUp = offsetY > 260;
    if (scrolledUp !== isScrolledUpRef.current) {
      isScrolledUpRef.current = scrolledUp;
      setShowScrollToBottom(scrolledUp);
      if (!scrolledUp) {
        setScrolledUnreadCount(0);
      }
    }
  }, []);

  const handleScrollToBottomPress = useCallback(() => {
    const list = flatListRef.current;
    if (list) {
      list.scrollToOffset({ offset: 0, animated: true });
    }
    isScrolledUpRef.current = false;
    setShowScrollToBottom(false);
    setScrolledUnreadCount(0);
  }, []);

  const handleLoadOlder = useCallback(async () => {
    if (!id || isLoadingOlder || !hasMoreOlder) return;
    await loadOlderMessages(id);
  }, [id, isLoadingOlder, hasMoreOlder, loadOlderMessages]);

  const handleMenuPress = useCallback(() => {
    setMenuVisible(true);
  }, []);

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
              await unhideChat(String(id));
              await unfriendUser(id);
              showToast('Unfriended successfully', 'info');
              router.back();
            }
          },
        },
      ]
    );
  };

  const handleToggleHideChat = async () => {
    if (!id) return;
    if (isChatHidden) {
      setMenuVisible(false);
      await unhideChat(String(id));
      showToast('Chat is visible in your chat list again', 'success');
      return;
    }
    setMenuVisible(false);
    setPinInput('');
    setPinError('');
    setShowPinValue(false);
    setPinModalVisible(true);
  };

  const handleConfirmHideWithPin = async () => {
    if (!id) return;
    const cleaned = pinInput.replace(/\D/g, '');
    if (cleaned.length < 4 || cleaned.length > 6) {
      setPinError('Enter a 4 to 6 digit PIN');
      return;
    }
    await hideChatWithPin(String(id), cleaned);
    setPinModalVisible(false);
    setPinInput('');
    setPinError('');
    showToast('Chat hidden. Search your PIN in Chats to open it.', 'success');
    router.back();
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
      Keyboard.dismiss();
      if (Platform.OS === 'android') {
        try {
          triggerHaptic('medium');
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

  // Uses reversedRowsRef so callback identity stays 100% stable across messages,
  // preserving React.memo on every mounted MessageBubble!
  const handlePressReplyQuote = useCallback(
    (targetMessageId: string) => {
      const list = reversedRowsRef.current;
      const idx = list.findIndex(
        (row) => row.message._id === targetMessageId || row.message.localId === targetMessageId
      );
      if (idx === -1) {
        showToast('Original message is older or deleted', 'info');
        return;
      }

      const targetId = list[idx].message._id;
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

  const selectedUserRef = useRef(selectedUser);
  useEffect(() => {
    selectedUserRef.current = selectedUser;
  }, [selectedUser]);

  const handlePressCallLog = useCallback(
    (callType: 'voice' | 'video') => {
      const target = selectedUserRef.current;
      if (!target) return;
      if (useAuthStore.getState().blockedPeerIds.includes(String(target._id))) {
        showToast('Unblock this user to start a call', 'error');
        return;
      }
      useCallStore.getState().callUser(target, callType);
    },
    [showToast]
  );

  const renderItem = useCallback(
    ({ item: row }: { item: ChatTimelineRow }) => {
      const { message: item, formattedTime, showDateDivider, dateLabel, isFirstInGroup, isLastInGroup } = row;
      const isFirstUnread = item._id === firstUnreadId;

      return (
        <View>
          {showDateDivider && Boolean(dateLabel) && (
            <View style={styles.dateDividerWrap}>
              <View
                style={[
                  styles.dateDividerPill,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(26, 29, 38, 0.88)'
                      : 'rgba(255, 255, 255, 0.92)',
                    borderColor: theme.isDark
                      ? 'rgba(255,255,255,0.08)'
                      : 'rgba(15,23,42,0.08)',
                  },
                ]}
              >
                <Text style={[styles.dateDividerText, { color: theme.baseContentMuted }]}>
                  {dateLabel}
                </Text>
              </View>
            </View>
          )}

          {isFirstUnread && (
            <View style={styles.unreadDividerContainer}>
              <View
                style={[
                  styles.unreadDividerLine,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(255,255,255,0.24)'
                      : 'rgba(15,23,42,0.22)',
                  },
                ]}
              />
              <View
                style={[
                  styles.unreadBadgePill,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(26, 29, 38, 0.92)'
                      : 'rgba(255, 255, 255, 0.95)',
                    borderColor: theme.isDark
                      ? 'rgba(255,255,255,0.16)'
                      : 'rgba(15,23,42,0.15)',
                    boxShadow: theme.shadowLevel1,
                  },
                ]}
              >
                <Text style={[styles.unreadDividerText, { color: theme.baseContent }]}>
                  Unread messages
                </Text>
              </View>
              <View
                style={[
                  styles.unreadDividerLine,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(255,255,255,0.24)'
                      : 'rgba(15,23,42,0.22)',
                  },
                ]}
              />
            </View>
          )}

          <MessageBubble
            message={item}
            theme={theme}
            formattedTime={formattedTime}
            isSender={item.senderId === authUser?._id}
            senderAvatar={selectedUser?.profilePic}
            peerName={selectedUser?.fullName}
            isHighlighted={highlightedMessageId === item._id}
            isFirstInGroup={isFirstInGroup}
            isLastInGroup={isLastInGroup}
            onLongPress={handleLongPressMessage}
            onReply={handleReplyMessage}
            onPressReplyQuote={handlePressReplyQuote}
            onRetry={handleRetryMessage}
            onPressCallLog={handlePressCallLog}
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
      handlePressCallLog,
    ]
  );

  const keyExtractor = useCallback(
    (row: ChatTimelineRow) => row.message.localId || row.message._id,
    []
  );

  const listHeader = useMemo(
    () => (
      <TypingIndicator
        visible={isTyping}
        instantHide={justReceivedIncoming}
        activity={typingActivity}
        avatarUri={selectedUser?.profilePic}
      />
    ),
    [isTyping, justReceivedIncoming, typingActivity, selectedUser?.profilePic]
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

  const chatMainBody = (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['left', 'right']}>
      {/* Status bar top fill matching ChatHeader surface color seamlessly */}
      <View style={{ height: insets.top, backgroundColor: theme.cardSurface }} />
      {/* Chat Header in normal flow so KeyboardAvoidingView aligns directly below header */}
      <ChatHeader onMenuPress={handleMenuPress} />

      <KeyboardAvoidingView
        style={[styles.keyboardAvoid, { backgroundColor: theme.base100 }]}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 90 : 0}
      >
        {/* Subtle tiled chat wallpaper (BitmapShader repeat — zero offscreen FBO allocation on mount) */}
        <Image
          source={CHAT_BG_TILE}
          resizeMode="repeat"
          fadeDuration={0}
          pointerEvents="none"
          style={[
            styles.chatBgPattern,
            {
              opacity: theme.isDark ? 0.055 : 0.065,
              tintColor: theme.isDark ? '#ffffff' : theme.baseContent,
            },
          ]}
        />

        {/* Messages List (inverted renders recent messages at bottom in 0ms without scroll jump) */}
        <View style={styles.listArea}>
          {isMessagesLoading ? (
            <View style={styles.loadingContainer}>
              {[0, 1, 2, 3, 4].map((idx) => (
                <LiquidSkeletonRow key={idx} index={idx} />
              ))}
            </View>
          ) : reversedRows.length === 0 ? (
            <View style={styles.emptyWrapper}>
              <View style={styles.emptyContainer}>
                <Avatar
                  uri={selectedUser?.profilePic}
                  size={72}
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
              data={reversedRows}
              keyExtractor={keyExtractor}
              renderItem={renderItem}
              initialNumToRender={10}
              maxToRenderPerBatch={6}
              updateCellsBatchingPeriod={16}
              windowSize={7}
              removeClippedSubviews={false}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
              contentContainerStyle={styles.listContent}
              onScroll={handleListScroll}
              scrollEventThrottle={100}
              onScrollToIndexFailed={handleScrollToIndexFailed}
              onEndReachedThreshold={0.25}
              onEndReached={handleLoadOlder}
              ListHeaderComponent={listHeader}
              ListFooterComponent={listFooter}
            />
          )}

          {showScrollToBottom && reversedRows.length > 0 && (
            <SpringPressable
              onPress={handleScrollToBottomPress}
              scaleTo={0.9}
              haptic="selection"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Scroll to newest messages"
              containerStyle={styles.scrollBottomFabWrap}
            >
              <View
                style={[
                  styles.scrollBottomFab,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(26, 29, 38, 0.94)'
                      : 'rgba(255, 255, 255, 0.96)',
                    boxShadow: theme.shadowLevel1,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.isDark
                      ? 'rgba(255,255,255,0.12)'
                      : 'rgba(15,23,42,0.10)',
                  },
                ]}
              >
                <ChevronDown size={21} color={theme.baseContent} strokeWidth={2.3} />
              </View>
              {scrolledUnreadCount > 0 && (
                <View style={[styles.scrollBottomBadge, { backgroundColor: theme.primary }]}>
                  <Text style={[styles.scrollBottomBadgeText, { color: theme.primaryContent }]}>
                    {scrolledUnreadCount > 99 ? '99+' : scrolledUnreadCount}
                  </Text>
                </View>
              )}
            </SpringPressable>
          )}
        </View>

        {/* Bottom Liquid Glass Input Field */}
        <MessageInput />
      </KeyboardAvoidingView>
    </SafeAreaView>
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.base100 }]}>
      {Platform.OS === 'android' ? (
        <View style={styles.container}>{chatMainBody}</View>
      ) : (
        <BlurTargetView ref={chatBlurTargetRef} style={styles.container}>
          {chatMainBody}
        </BlurTargetView>
      )}

      {actionTarget ? (
        <MessageActionModal
          visible={true}
          message={actionTarget.message}
          isSender={Boolean(actionTarget.isSender)}
          peerId={id ? String(id) : ''}
          peerName={selectedUser?.fullName}
          anchor={actionTarget.anchor || null}
          blurTarget={Platform.OS === 'android' ? undefined : chatBlurTargetRef}
          onClose={() => setActionTarget(null)}
        />
      ) : null}

      {menuVisible ? (
        <Modal
          visible={true}
          transparent
          animationType="fade"
          onRequestClose={() => setMenuVisible(false)}
        >
          <Pressable style={styles.menuOverlay} onPress={() => setMenuVisible(false)}>
            <Pressable onPress={() => {}}>
              <LiquidGlassView
                blurTarget={Platform.OS === 'android' ? undefined : chatBlurTargetRef}
                strong
                borderRadius={26}
                contentStyle={styles.menuSheet}
                tintOverlayColor={theme.glassStrongBg}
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
              onPress={handleToggleHideChat}
              style={styles.menuActionRow}
            >
              {isChatHidden ? (
                <Eye size={18} color={theme.primary} />
              ) : (
                <EyeOff size={18} color={theme.baseContent} />
              )}
              <View style={styles.menuActionBody}>
                <Text
                  style={[
                    styles.menuActionText,
                    { color: isChatHidden ? theme.primary : theme.baseContent },
                  ]}
                >
                  {isChatHidden ? 'Turn Off Hide Chat' : 'Hide Chat'}
                </Text>
                <Text style={[styles.menuActionSub, { color: theme.baseContentMuted }]}>
                  {isChatHidden
                    ? 'Show this chat in your chat list again'
                    : 'Hide from chat list behind a PIN'}
                </Text>
              </View>
              {isChatHidden && (
                <View style={[styles.hiddenStatePill, { backgroundColor: theme.primary + '1C' }]}>
                  <Text style={[styles.hiddenStatePillText, { color: theme.primary }]}>Hidden</Text>
                </View>
              )}
            </TouchableOpacity>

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
            </LiquidGlassView>
            </Pressable>
          </Pressable>
        </Modal>
      ) : null}

      {/* Set PIN Modal for Hide Chat */}
      {pinModalVisible ? (
        <Modal
          visible={true}
          transparent
          animationType="fade"
          statusBarTranslucent
          onRequestClose={() => setPinModalVisible(false)}
        >
        <KeyboardAvoidingView
          style={styles.pinModalRoot}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <Pressable style={styles.pinModalBackdrop} onPress={() => setPinModalVisible(false)}>
            <Pressable
              style={[
                styles.pinModalCard,
                { backgroundColor: theme.base200, borderColor: theme.base300 },
              ]}
              onPress={() => {}}
            >
              <View style={styles.pinModalHeader}>
                <View style={[styles.pinIconWrap, { backgroundColor: theme.primary + '18' }]}>
                  <Lock size={18} color={theme.primary} />
                </View>
                <Text style={[styles.pinModalTitle, { color: theme.baseContent }]}>
                  Hide Chat with PIN
                </Text>
              </View>

              <Text style={[styles.pinModalDesc, { color: theme.baseContentMuted }]}>
                Enter a 4–6 digit PIN to hide {selectedUser?.fullName || 'this chat'} from your chat list. Type this PIN in the Chats search bar whenever you want to open it.
              </Text>

              <View
                style={[
                  styles.pinInputWrap,
                  {
                    backgroundColor: theme.base100,
                    borderColor: pinError ? theme.error : theme.base300,
                  },
                ]}
              >
                <TextInput
                  value={pinInput}
                  onChangeText={(val) => {
                    const digitsOnly = val.replace(/\D/g, '').slice(0, 6);
                    setPinInput(digitsOnly);
                    if (pinError) setPinError('');
                  }}
                  placeholder="Enter 4–6 digit PIN"
                  placeholderTextColor={theme.baseContentMuted}
                  keyboardType="number-pad"
                  maxLength={6}
                  secureTextEntry={!showPinValue}
                  autoFocus
                  returnKeyType="done"
                  onSubmitEditing={handleConfirmHideWithPin}
                  style={[styles.pinInputField, { color: theme.baseContent }]}
                />
                <TouchableOpacity
                  onPress={() => setShowPinValue((v) => !v)}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  style={styles.pinEyeBtn}
                  accessibilityLabel={showPinValue ? 'Hide PIN' : 'Show PIN'}
                >
                  {showPinValue ? (
                    <EyeOff size={18} color={theme.baseContentMuted} />
                  ) : (
                    <Eye size={18} color={theme.baseContentMuted} />
                  )}
                </TouchableOpacity>
              </View>

              {Boolean(pinError) && (
                <Text style={[styles.pinErrorText, { color: theme.error }]}>{pinError}</Text>
              )}

              <View style={styles.pinBtnRow}>
                <TouchableOpacity
                  activeOpacity={0.75}
                  onPress={() => setPinModalVisible(false)}
                  style={[styles.pinBtn, { backgroundColor: theme.base300 }]}
                >
                  <Text style={[styles.pinBtnText, { color: theme.baseContent }]}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  activeOpacity={0.85}
                  onPress={handleConfirmHideWithPin}
                  style={[styles.pinBtn, { backgroundColor: theme.primary }]}
                >
                  <Text style={[styles.pinBtnText, { color: theme.primaryContent }]}>
                    Hide Chat
                  </Text>
                </TouchableOpacity>
              </View>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
      ) : null}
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
  },
  emptyWrapper: {
    flex: 1,
    justifyContent: 'space-between',
  },
  listArea: {
    flex: 1,
    position: 'relative',
  },
  listContent: {
    paddingTop: 6,
    paddingBottom: 10,
  },
  dateDividerWrap: {
    alignItems: 'center',
    marginTop: 12,
    marginBottom: 8,
  },
  dateDividerPill: {
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dateDividerText: {
    fontSize: 11.5,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  scrollBottomFabWrap: {
    position: 'absolute',
    right: 14,
    bottom: 12,
    zIndex: 25,
    elevation: 8,
  },
  scrollBottomFab: {
    width: 42,
    height: 42,
    borderRadius: 21,
    justifyContent: 'center',
    alignItems: 'center',
  },
  scrollBottomBadge: {
    position: 'absolute',
    top: -8,
    minWidth: 20,
    height: 20,
    borderRadius: 10,
    paddingHorizontal: 5,
    justifyContent: 'center',
    alignItems: 'center',
  },
  scrollBottomBadgeText: {
    fontSize: 10.5,
    fontWeight: '800',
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
    marginVertical: 12,
    paddingHorizontal: 16,
    gap: 10,
  },
  unreadDividerLine: {
    flex: 1,
    height: 1,
  },
  unreadBadgePill: {
    paddingHorizontal: 13,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  unreadDividerText: {
    fontSize: 11.5,
    fontWeight: '600',
    letterSpacing: 0.1,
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
    gap: 12,
    paddingVertical: 11,
    minHeight: 46,
  },
  menuActionBody: {
    flex: 1,
    gap: 2,
  },
  menuActionText: {
    fontSize: 15,
    fontWeight: '600',
  },
  menuActionSub: {
    fontSize: 12,
    lineHeight: 16,
  },
  hiddenStatePill: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 10,
  },
  hiddenStatePillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  pinModalRoot: {
    flex: 1,
  },
  pinModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.58)',
    justifyContent: 'center',
    paddingHorizontal: 22,
  },
  pinModalCard: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 20,
    gap: 12,
  },
  pinModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  pinIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pinModalTitle: {
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  pinModalDesc: {
    fontSize: 13,
    lineHeight: 19,
  },
  pinInputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 14,
    borderWidth: 1,
    paddingLeft: 14,
    paddingRight: 6,
    height: 50,
    marginTop: 2,
  },
  pinInputField: {
    flex: 1,
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 4,
    height: '100%',
  },
  pinEyeBtn: {
    width: 40,
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pinErrorText: {
    fontSize: 12.5,
    fontWeight: '600',
    marginTop: -4,
  },
  pinBtnRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  pinBtn: {
    flex: 1,
    minHeight: 46,
    borderRadius: 13,
    justifyContent: 'center',
    alignItems: 'center',
  },
  pinBtnText: {
    fontSize: 14.5,
    fontWeight: '700',
  },
  emptyText: {
    fontSize: 14,
    textAlign: 'center',
  },
});
