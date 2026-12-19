import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  Modal,
  Animated,
  Easing,
  PanResponder,
  ActivityIndicator,
} from 'react-native';
import { triggerHaptic } from '../../lib/callAudio';
import { Image } from 'expo-image';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Ban,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  CheckCheck,
  Clock,
  CornerUpLeft,
  Image as ImageIcon,
  Mic,
  PhoneIncoming,
  PhoneOutgoing,
  RotateCcw,
  Smile,
  Video,
  X,
} from 'lucide-react-native';
import { Message, ReplyToSnapshot } from '../../store/useChatStore';
import type { ThemeColors } from '../../constants/themes';
import { useThemeStore } from '../../store/useThemeStore';
import { useStickerStore } from '../../store/useStickerStore';
import { useToastStore } from '../../store/useToastStore';
import { resolveLocalStickerUri } from '../../lib/stickers';
import { extractFirstUrl } from '../../lib/links';
import { VoiceMessageBubble } from './VoiceMessageBubble';
import { ChatImageViewerModal } from './ChatImageViewerModal';
import { LinkifiedText } from './LinkifiedText';
import { LinkPreviewCard } from './LinkPreviewCard';
import type { MessageAnchorRect } from './MessageActionModal';

const EMOJI_CLUSTER_RE =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?))*)/gu;

const ASCII_ONLY_RE = /^[\x00-\x7F]+$/;

function getEmojiOnlyCount(raw?: string | null): number {
  if (!raw || raw.length > 64 || ASCII_ONLY_RE.test(raw)) return 0;
  const compact = raw.replace(/\s+/g, '');
  if (!compact || compact.length > 48) return 0;
  try {
    const leftover = compact.replace(EMOJI_CLUSTER_RE, '');
    if (leftover.length > 0) return 0;
    const matches = compact.match(EMOJI_CLUSTER_RE);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

interface StickerTransferRingProps {
  mode: 'upload' | 'download';
  accentColor: string;
}

const StickerTransferRing: React.FC<StickerTransferRingProps> = ({ mode, accentColor }) => {
  const spin = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 850,
        easing: Easing.linear,
        useNativeDriver: true,
      })
    );
    loop.start();
    return () => loop.stop();
  }, [spin]);

  const rotate = spin.interpolate({
    inputRange: [0, 1],
    outputRange: ['0deg', '360deg'],
  });

  return (
    <View style={styles.transferBadgeCircle}>
      <Animated.View
        style={[
          styles.transferSpinArc,
          {
            borderTopColor: '#ffffff',
            borderRightColor: accentColor,
            transform: [{ rotate }],
          },
        ]}
      />
      {mode === 'upload' ? (
        <ArrowUp size={17} color="#ffffff" strokeWidth={2.5} />
      ) : (
        <ArrowDown size={17} color="#ffffff" strokeWidth={2.5} />
      )}
    </View>
  );
};

interface StickerDownloadPlaceholderProps {
  backgroundColor: string;
  textColor: string;
  accentColor: string;
}

const StickerDownloadPlaceholder: React.FC<StickerDownloadPlaceholderProps> = ({
  backgroundColor,
  textColor,
  accentColor,
}) => {
  const pulse = useRef(new Animated.Value(0.65)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 1,
          duration: 650,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0.65,
          duration: 650,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  return (
    <Animated.View
      style={[
        styles.stickerMissingBox,
        { backgroundColor, opacity: pulse },
      ]}
    >
      <StickerTransferRing mode="download" accentColor={accentColor} />
      <Text style={[styles.stickerMissingText, { color: textColor }]}>
        Downloading...
      </Text>
    </Animated.View>
  );
};

interface StickerPreviewModalProps {
  visible: boolean;
  onClose: () => void;
  stickerHash?: string;
  stickerUri?: string | null;
  isAnimated?: boolean;
}

const StickerPreviewModal: React.FC<StickerPreviewModalProps> = ({
  visible,
  onClose,
  stickerHash,
  stickerUri,
  isAnimated,
}) => {
  const { theme } = useThemeStore();
  const { showToast } = useToastStore();
  const packs = useStickerStore((s) => s.packs);
  const saveStickerToCollection = useStickerStore((s) => s.saveStickerToCollection);
  const [saving, setSaving] = useState(false);

  const isSaved = Boolean(
    stickerHash &&
    packs.some((p) => p.stickers.some((item) => item.stickerHash === stickerHash))
  );

  const handleSave = async () => {
    if (!stickerHash || isSaved || saving) return;
    setSaving(true);
    const res = await saveStickerToCollection({
      stickerHash,
      stickerUri,
      isAnimated,
    });
    setSaving(false);
    showToast(res.message, res.ok ? 'success' : 'error');
  };

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent
      animationType="fade"
      onRequestClose={onClose}
    >
      <TouchableOpacity
        activeOpacity={1}
        onPress={onClose}
        style={styles.stickerModalOverlay}
      >
        <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
          <X size={24} color="#ffffff" />
        </TouchableOpacity>

        {stickerUri && (
          <Image
            source={{ uri: stickerUri }}
            style={styles.stickerModalPreview}
            contentFit="contain"
            cachePolicy="memory-disk"
          />
        )}

        <TouchableOpacity
          activeOpacity={0.85}
          onPress={handleSave}
          disabled={!stickerHash || isSaved || saving}
          style={[
            styles.saveStickerBtn,
            {
              backgroundColor: isSaved ? 'rgba(255,255,255,0.16)' : theme.primary,
            },
          ]}
        >
          {isSaved ? (
            <BookmarkCheck size={18} color="#ffffff" />
          ) : (
            <BookmarkPlus size={18} color="#ffffff" />
          )}
          <Text style={styles.saveStickerText}>
            {isSaved
              ? 'Saved in Chatter'
              : saving
                ? 'Saving...'
                : 'Save to Chatter'}
          </Text>
        </TouchableOpacity>
      </TouchableOpacity>
    </Modal>
  );
};

interface MessageBubbleProps {
  message: Message;
  theme: ThemeColors;
  formattedTime?: string;
  isSender: boolean;
  senderAvatar?: string | null;
  peerName?: string;
  isHighlighted?: boolean;
  isFirstInGroup?: boolean;
  isLastInGroup?: boolean;
  previewOnly?: boolean;
  onLongPress?: (message: Message, isSender: boolean, anchor?: MessageAnchorRect) => void;
  onReply?: (message: Message) => void;
  onPressReplyQuote?: (messageId: string) => void;
  onRetry?: (message: Message) => void;
  onPressCallLog?: (callType: 'voice' | 'video') => void;
}

function formatTime(dateString: string) {
  if (!dateString) return '';
  const date = new Date(dateString);
  const hours24 = date.getHours();
  if (Number.isNaN(hours24)) return '';
  const mins = date.getMinutes();
  const suffix = hours24 >= 12 ? 'PM' : 'AM';
  const hours12 = hours24 % 12 || 12;
  return `${hours12 < 10 ? '0' : ''}${hours12}:${mins < 10 ? '0' : ''}${mins} ${suffix}`;
}

function formatShortDuration(ms?: number) {
  if (!ms || ms <= 0) return '';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function formatCallLogDuration(durationSec?: number): string {
  const total = Math.max(1, Math.round(Number(durationSec) || 0));
  if (total < 60) {
    return `${total} ${total === 1 ? 'sec' : 'secs'}`;
  }
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return mins > 0
      ? `${hrs} ${hrs === 1 ? 'hr' : 'hrs'} ${mins} ${mins === 1 ? 'min' : 'mins'}`
      : `${hrs} ${hrs === 1 ? 'hr' : 'hrs'}`;
  }
  return secs > 0
    ? `${mins} ${mins === 1 ? 'min' : 'mins'} ${secs} ${secs === 1 ? 'sec' : 'secs'}`
    : `${mins} ${mins === 1 ? 'min' : 'mins'}`;
}

export function getReplyPreviewMeta(replyTo: ReplyToSnapshot): {
  label: string;
  kind: 'text' | 'image' | 'sticker' | 'voice';
} {
  if (replyTo.isVoice) {
    const dur = formatShortDuration(replyTo.voiceDurationMs);
    return { label: dur ? `Voice message (${dur})` : 'Voice message', kind: 'voice' };
  }
  if (replyTo.isSticker) {
    return { label: 'Sticker', kind: 'sticker' };
  }
  if (replyTo.hasImage) {
    return { label: replyTo.text?.trim() ? replyTo.text.trim() : 'Photo', kind: 'image' };
  }
  return { label: replyTo.text?.trim() || 'Message', kind: 'text' };
}

const SWIPE_TRIGGER_PX = 42;
const ANIMATED_MSG_KEYS = new Set<string>();
const IMAGE_DIM_CACHE = new Map<string, { width: number; height: number }>();
const DEFAULT_IMAGE_CARD_SIZE = { width: 244, height: 196 };

function computeFittedImageSize(naturalW: number, naturalH: number): {
  width: number;
  height: number;
} {
  if (!naturalW || !naturalH || naturalW <= 0 || naturalH <= 0) {
    return DEFAULT_IMAGE_CARD_SIZE;
  }
  const MAX_W = 258;
  const MIN_W = 172;
  const MAX_H = 336;
  const MIN_H = 136;
  const ratio = naturalW / naturalH;

  let width = MAX_W;
  let height = Math.round(width / ratio);

  if (height > MAX_H) {
    height = MAX_H;
    width = Math.max(MIN_W, Math.round(height * ratio));
  } else if (height < MIN_H) {
    height = MIN_H;
  }

  return {
    width: Math.min(MAX_W, Math.max(MIN_W, width)),
    height: Math.min(MAX_H, Math.max(MIN_H, height)),
  };
}

function claimMessageEntryAnimation(key: string, clientCreatedAt?: number): boolean {
  if (!clientCreatedAt || Date.now() - clientCreatedAt >= 6_000) return false;
  if (ANIMATED_MSG_KEYS.has(key)) return false;
  ANIMATED_MSG_KEYS.add(key);
  if (ANIMATED_MSG_KEYS.size > 120) {
    const oldest = ANIMATED_MSG_KEYS.values().next().value;
    if (oldest) ANIMATED_MSG_KEYS.delete(oldest);
  }
  return true;
}

export const MessageBubble = React.memo<MessageBubbleProps>(
  ({
    message,
    theme,
    formattedTime: formattedTimeProp,
    isSender,
    senderAvatar,
    peerName,
    isHighlighted,
    isFirstInGroup = true,
    isLastInGroup = true,
    previewOnly = false,
    onLongPress,
    onReply,
    onPressReplyQuote,
    onRetry,
    onPressCallLog,
  }) => {
    const [imageModalVisible, setImageModalVisible] = useState(false);
    const [stickerModalVisible, setStickerModalVisible] = useState(false);
    const [isSwiping, setIsSwiping] = useState(false);
    const [imgSize, setImgSize] = useState<{ width: number; height: number }>(() =>
      message.image
        ? IMAGE_DIM_CACHE.get(message.image) ?? DEFAULT_IMAGE_CARD_SIZE
        : DEFAULT_IMAGE_CARD_SIZE
    );
    const bubbleAnchorRef = useRef<React.ComponentRef<typeof View>>(null);

    const handleImageLoad = (e: { source?: { width?: number; height?: number } }) => {
      const nw = e?.source?.width ?? 0;
      const nh = e?.source?.height ?? 0;
      if (!nw || !nh || !message.image) return;
      const fitted = computeFittedImageSize(nw, nh);
      IMAGE_DIM_CACHE.set(message.image, fitted);
      if (IMAGE_DIM_CACHE.size > 200) {
        const oldest = IMAGE_DIM_CACHE.keys().next().value;
        if (oldest) IMAGE_DIM_CACHE.delete(oldest);
      }
      setImgSize((prev) =>
        prev.width === fitted.width && prev.height === fitted.height ? prev : fitted
      );
    };

    const isPending =
      message._id.startsWith('temp_') ||
      message.status === 'queued' ||
      message.status === 'sending';
    const isFailed = message.status === 'failed';
    const currentUserId = isSender ? message.senderId : message.receiverId;

    // Refs so PanResponder always sees fresh props without being recreated
    const onReplyRef = useRef(onReply);
    const messageRef = useRef(message);
    const isPendingRef = useRef(isPending);
    useEffect(() => {
      onReplyRef.current = onReply;
      messageRef.current = message;
      isPendingRef.current = isPending;
    }, [onReply, message, isPending]);

    const triggerLongPress = () => {
      if (!onLongPress || message.isDeleted) return;
      const node = bubbleAnchorRef.current as
        | { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void }
        | null;
      if (node?.measureInWindow) {
        node.measureInWindow((_x: number, y: number, _w: number, height: number) => {
          onLongPress(message, isSender, { y, height });
        });
      } else {
        onLongPress(message, isSender);
      }
    };

    // Bidirectional swipe-to-reply animation + lazy highlight flash
    const swipeX = useRef(new Animated.Value(0)).current;
    const swipeTriggeredRef = useRef(false);

    // Animate each live sent/received message EXACTLY ONCE with a single phase-locked
    // native UI-thread progress driver so opacity, glide, and bloom move as one liquid curve.
    const stableMsgKey = message.localId || message._id;
    const shouldAnimateOnMount = useRef(
      !previewOnly && claimMessageEntryAnimation(stableMsgKey, message.clientCreatedAt)
    ).current;
    const [enterDone, setEnterDone] = useState(!shouldAnimateOnMount);
    const enterProgress = useRef(
      shouldAnimateOnMount ? new Animated.Value(0) : null
    ).current;

    const enterStyle = useMemo(() => {
      if (!shouldAnimateOnMount || !enterProgress || enterDone) return null;
      const startY = message.isSticker ? 14 : isSender ? 20 : 12;
      const startX = message.isSticker ? 0 : isSender ? 4 : -6;
      const startScale = message.isSticker ? 0.82 : isSender ? 0.94 : 0.95;
      return {
        opacity: enterProgress.interpolate({
          inputRange: [0, 0.24, 1],
          outputRange: [0, 1, 1],
          extrapolate: 'clamp',
        }),
        transform: [
          {
            translateY: enterProgress.interpolate({
              inputRange: [0, 1],
              outputRange: [startY, 0],
            }),
          },
          {
            translateX: Animated.add(
              enterProgress.interpolate({
                inputRange: [0, 1],
                outputRange: [startX, 0],
              }),
              swipeX
            ),
          },
          {
            scale: enterProgress.interpolate({
              inputRange: [0, 1],
              outputRange: [startScale, 1],
            }),
          },
        ],
      };
    }, [shouldAnimateOnMount, enterProgress, enterDone, isSender, message.isSticker, swipeX]);

    const highlightAnim = useRef<Animated.Value | null>(null);
    if (isHighlighted && !highlightAnim.current) {
      highlightAnim.current = new Animated.Value(0);
    }

    useEffect(() => {
      if (!isHighlighted || !highlightAnim.current) return;
      const anim = highlightAnim.current;
      anim.setValue(0);
      Animated.sequence([
        Animated.timing(anim, {
          toValue: 1,
          duration: 180,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.delay(520),
        Animated.timing(anim, {
          toValue: 0,
          duration: 500,
          easing: Easing.inOut(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start();
    }, [isHighlighted]);

    const panResponder = useRef(
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_evt, g) =>
          Boolean(onReplyRef.current) &&
          !isPendingRef.current &&
          !messageRef.current.isDeleted &&
          !(messageRef.current.callLog?.callType && messageRef.current.callLog?.status) &&
          Math.abs(g.dx) > 10 &&
          Math.abs(g.dx) > Math.abs(g.dy) * 1.4,
        onMoveShouldSetPanResponderCapture: (_evt, g) =>
          Boolean(onReplyRef.current) &&
          !isPendingRef.current &&
          !messageRef.current.isDeleted &&
          !(messageRef.current.callLog?.callType && messageRef.current.callLog?.status) &&
          Math.abs(g.dx) > 14 &&
          Math.abs(g.dx) > Math.abs(g.dy) * 1.6,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          swipeX.stopAnimation();
          swipeTriggeredRef.current = false;
          setIsSwiping(true);
        },
        onPanResponderMove: (_evt, g) => {
          const sign = g.dx >= 0 ? 1 : -1;
          const absDx = Math.abs(g.dx);
          const damped =
            absDx <= 50 ? absDx * 0.8 : 50 * 0.8 + (absDx - 50) * 0.24;
          const clamped = sign * Math.min(68, damped);
          swipeX.setValue(clamped);

          if (Math.abs(clamped) >= SWIPE_TRIGGER_PX) {
            if (!swipeTriggeredRef.current) {
              swipeTriggeredRef.current = true;
              triggerHaptic('selection');
            }
          } else if (Math.abs(clamped) < SWIPE_TRIGGER_PX - 10) {
            swipeTriggeredRef.current = false;
          }
        },
        onPanResponderRelease: () => {
          const shouldFire = swipeTriggeredRef.current;
          swipeTriggeredRef.current = false;
          Animated.spring(swipeX, {
            toValue: 0,
            stiffness: 420,
            damping: 32,
            mass: 0.7,
            overshootClamping: true,
            useNativeDriver: true,
          }).start(() => setIsSwiping(false));
          if (shouldFire && onReplyRef.current) {
            onReplyRef.current(messageRef.current);
          }
        },
        onPanResponderTerminate: () => {
          swipeTriggeredRef.current = false;
          Animated.spring(swipeX, {
            toValue: 0,
            stiffness: 420,
            damping: 32,
            mass: 0.7,
            overshootClamping: true,
            useNativeDriver: true,
          }).start(() => setIsSwiping(false));
        },
      })
    ).current;

    const swipeBadgeAnims = useMemo(() => {
      if (!isSwiping) return null;
      return {
        leftOpacity: swipeX.interpolate({
          inputRange: [6, SWIPE_TRIGGER_PX, 68],
          outputRange: [0, 1, 1],
          extrapolate: 'clamp',
        }),
        leftScale: swipeX.interpolate({
          inputRange: [6, SWIPE_TRIGGER_PX, 68],
          outputRange: [0.55, 1.04, 1],
          extrapolate: 'clamp',
        }),
        rightOpacity: swipeX.interpolate({
          inputRange: [-68, -SWIPE_TRIGGER_PX, -6],
          outputRange: [1, 1, 0],
          extrapolate: 'clamp',
        }),
        rightScale: swipeX.interpolate({
          inputRange: [-68, -SWIPE_TRIGGER_PX, -6],
          outputRange: [1, 1.04, 0.55],
          extrapolate: 'clamp',
        }),
      };
    }, [isSwiping, swipeX]);

    const highlightOpacity = useMemo(
      () =>
        isHighlighted && highlightAnim.current
          ? highlightAnim.current.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 0.22],
          })
          : null,
      [isHighlighted]
    );

    const formattedTime = useMemo(
      () => formattedTimeProp ?? formatTime(message.createdAt),
      [formattedTimeProp, message.createdAt]
    );

    useEffect(() => {
      if (!shouldAnimateOnMount || !enterProgress) return;
      const anim = message.isSticker
        ? Animated.spring(enterProgress, {
            toValue: 1,
            stiffness: 420,
            damping: 24,
            mass: 0.68,
            velocity: 1.5,
            useNativeDriver: true,
          })
        : isSender
          ? Animated.spring(enterProgress, {
              toValue: 1,
              stiffness: 460,
              damping: 32,
              mass: 0.65,
              velocity: 2.2,
              useNativeDriver: true,
            })
          : Animated.timing(enterProgress, {
              toValue: 1,
              duration: 240,
              easing: Easing.bezier(0.22, 1, 0.36, 1),
              useNativeDriver: true,
            });
      anim.start(({ finished }) => {
        if (finished) setEnterDone(true);
      });
      return () => anim.stop();
    }, [shouldAnimateOnMount, enterProgress, isSender, message.isSticker]);

    const resolvedStickerUri = useMemo(
      () =>
        message.isSticker
          ? message.stickerUri ||
          (message.stickerHash ? resolveLocalStickerUri(message.stickerHash) : null)
          : null,
      [message.isSticker, message.stickerUri, message.stickerHash]
    );

    const replyTo = message.replyTo?.messageId ? message.replyTo : null;
    const replyMeta = replyTo ? getReplyPreviewMeta(replyTo) : null;
    const replySenderLabel = replyTo
      ? replyTo.senderId === currentUserId
        ? 'You'
        : replyTo.senderName || peerName || 'User'
      : '';

    const replyBadgeBg = theme.isDark
      ? 'rgba(255,255,255,0.12)'
      : 'rgba(15,23,42,0.09)';

    const emojiOnlyCount = useMemo(
      () =>
        !message.image && !message.isSticker && !message.isVoice && !message.callLog
          ? getEmojiOnlyCount(message.text)
          : 0,
      [message.image, message.isSticker, message.isVoice, message.callLog, message.text]
    );

    const emojiSizeStyle =
      emojiOnlyCount === 1
        ? styles.emojiXL
        : emojiOnlyCount >= 2 && emojiOnlyCount <= 3
          ? styles.emojiLG
          : emojiOnlyCount >= 4 && emojiOnlyCount <= 6
            ? styles.emojiMD
            : undefined;

    const firstLinkUrl = useMemo(
      () => (!message.isDeleted && message.text ? extractFirstUrl(message.text) : null),
      [message.isDeleted, message.text]
    );

    const textLinkColor = isSender ? theme.bubbleOutgoingText : theme.primary;

    // WhatsApp-style inline timestamp+ticks for crisp short single-line text bubbles
    const isInlineMeta = Boolean(
      message.text &&
      !emojiOnlyCount &&
      !message.image &&
      !replyTo &&
      !isFailed &&
      !message.isEdited &&
      !firstLinkUrl &&
      message.text.length <= 24 &&
      !message.text.includes('\n')
    );

    const groupedCornerStyle = isSender
      ? {
        borderTopRightRadius: isFirstInGroup ? 21 : 6,
        borderBottomRightRadius: isLastInGroup ? 5 : 6,
      }
      : {
        borderTopLeftRadius: isFirstInGroup ? 21 : 6,
        borderBottomLeftRadius: isLastInGroup ? 5 : 6,
      };

    const rowSpacingStyle = previewOnly
      ? { marginTop: 0, marginBottom: 0, paddingHorizontal: 0 }
      : {
          marginTop: isFirstInGroup ? 8 : 1.5,
          marginBottom: isLastInGroup ? 2 : 1.5,
        };

    const renderReceiptIcon = () => (
      <View style={styles.receipt}>
        {isFailed ? (
          <AlertCircle size={13} color="#fde047" />
        ) : isPending ? (
          <Clock size={11.5} color={theme.bubbleOutgoingText + '85'} />
        ) : message.read ? (
          <CheckCheck size={14} strokeWidth={2.5} color={theme.readReceiptBubble} />
        ) : message.delivered ? (
          <CheckCheck size={14} color={theme.bubbleOutgoingText + 'b3'} />
        ) : (
          <Check size={14} color={theme.bubbleOutgoingText + '78'} />
        )}
      </View>
    );

    return (
      <View
        style={styles.swipeOuter}
        {...(previewOnly ? {} : panResponder.panHandlers)}
      >
        {/* Jump-to-message brief highlight tint (mounted only while highlighted) */}
        {highlightOpacity && (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.highlightOverlay,
              {
                backgroundColor: theme.primary,
                opacity: highlightOpacity,
              },
            ]}
          />
        )}

        {/* Swipe reveal badges (mounted lazily ONLY while actively swiping — saves 40+ SVGs on chat open) */}
        {swipeBadgeAnims && (
          <>
            <Animated.View
              pointerEvents="none"
              style={[
                styles.swipeBadge,
                styles.swipeBadgeLeft,
                {
                  backgroundColor: replyBadgeBg,
                  opacity: swipeBadgeAnims.leftOpacity,
                  transform: [{ scale: swipeBadgeAnims.leftScale }],
                },
              ]}
            >
              <CornerUpLeft size={16} color={theme.baseContent} strokeWidth={2.2} />
            </Animated.View>

            <Animated.View
              pointerEvents="none"
              style={[
                styles.swipeBadge,
                styles.swipeBadgeRight,
                {
                  backgroundColor: replyBadgeBg,
                  opacity: swipeBadgeAnims.rightOpacity,
                  transform: [{ scale: swipeBadgeAnims.rightScale }],
                },
              ]}
            >
              <CornerUpLeft size={16} color={theme.baseContent} strokeWidth={2.2} />
            </Animated.View>
          </>
        )}

        <Animated.View
          ref={bubbleAnchorRef as any}
          collapsable={false}
          style={[
            styles.row,
            rowSpacingStyle,
            isSender ? styles.senderRow : styles.receiverRow,
            enterStyle ? enterStyle : { transform: [{ translateX: swipeX }] },
          ]}
        >
          {message.isDeleted ? (
            <View
              style={[
                styles.bubble,
                styles.deletedBubble,
                {
                  backgroundColor: isSender
                    ? theme.bubbleOutgoing
                    : theme.bubbleIncoming,
                  borderColor: theme.isDark
                    ? 'rgba(255,255,255,0.12)'
                    : 'rgba(15,23,42,0.08)',
                },
                groupedCornerStyle,
              ]}
            >
              <View style={styles.deletedRow}>
                <Ban
                  size={14}
                  color={isSender ? theme.bubbleOutgoingText + 'a8' : theme.baseContentMuted}
                  strokeWidth={2}
                />
                <Text
                  style={[
                    styles.deletedText,
                    {
                      color: isSender
                        ? theme.bubbleOutgoingText + 'b8'
                        : theme.baseContentMuted,
                    },
                  ]}
                >
                  This message was deleted
                </Text>
                <Text
                  style={[
                    styles.deletedTime,
                    {
                      color: isSender
                        ? theme.bubbleOutgoingText + '88'
                        : theme.baseContentMuted,
                    },
                  ]}
                >
                  {formattedTime}
                </Text>
              </View>
            </View>
          ) : message.isSticker ? (
            <View
              style={[
                styles.stickerContainer,
                !isSender && styles.stickerReceiverContainer,
              ]}
            >
              {replyTo && replyMeta && (
                <TouchableOpacity
                  activeOpacity={0.76}
                  onPress={() => onPressReplyQuote?.(replyTo.messageId)}
                  onLongPress={triggerLongPress}
                  delayLongPress={320}
                  style={[
                    styles.stickerReplyBox,
                    {
                      backgroundColor: theme.isDark
                        ? 'rgba(30,32,40,0.86)'
                        : 'rgba(255,255,255,0.88)',
                    },
                  ]}
                >
                  <View style={[styles.replyQuoteBar, { backgroundColor: theme.primary }]} />
                  <View style={styles.replyQuoteBody}>
                    <Text numberOfLines={1} style={[styles.replyQuoteSender, { color: theme.primary }]}>
                      {replySenderLabel}
                    </Text>
                    <Text numberOfLines={1} style={[styles.replyQuoteText, { color: theme.baseContentMuted }]}>
                      {replyMeta.label}
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              {resolvedStickerUri ? (
                <TouchableOpacity
                  activeOpacity={0.88}
                  onPress={() => setStickerModalVisible(true)}
                  onLongPress={triggerLongPress}
                  delayLongPress={320}
                  style={styles.stickerMediaWrap}
                >
                  <Image
                    source={{ uri: resolvedStickerUri }}
                    style={[
                      styles.stickerImage,
                      (message.stickerStatus === 'uploading' ||
                        message.stickerStatus === 'downloading') &&
                      styles.stickerTransferringImage,
                    ]}
                    contentFit="contain"
                    cachePolicy="memory-disk"
                  />

                  {(message.stickerStatus === 'uploading' ||
                    message.stickerStatus === 'downloading') && (
                    <View style={styles.stickerOverlayCenter} pointerEvents="none">
                      <StickerTransferRing
                        mode={message.stickerStatus === 'uploading' ? 'upload' : 'download'}
                        accentColor={theme.primary}
                      />
                    </View>
                  )}
                </TouchableOpacity>
              ) : (
                <StickerDownloadPlaceholder
                  backgroundColor={theme.isDark ? theme.neutral : theme.base200}
                  textColor={theme.baseContentMuted}
                  accentColor={theme.primary}
                />
              )}

              {stickerModalVisible && (
                <StickerPreviewModal
                  visible={stickerModalVisible}
                  onClose={() => setStickerModalVisible(false)}
                  stickerHash={message.stickerHash}
                  stickerUri={resolvedStickerUri}
                  isAnimated={message.isAnimated}
                />
              )}

              <View
                style={[
                  styles.stickerFooterPill,
                  {
                    backgroundColor: theme.isDark
                      ? 'rgba(0,0,0,0.45)'
                      : 'rgba(255,255,255,0.82)',
                  },
                ]}
              >
                <Text style={[styles.time, { color: theme.baseContentMuted }]}>
                  {formattedTime}
                </Text>
                {isSender && (
                  <View style={styles.receipt}>
                    {message.stickerStatus === 'failed' ? (
                      <AlertCircle size={12} color={theme.error} />
                    ) : isPending || message.stickerStatus === 'queued' ? (
                      <Clock size={11} color={theme.baseContentMuted} />
                    ) : message.stickerStatus === 'uploading' ? (
                      <ArrowUp size={12} color={theme.primary} />
                    ) : message.read ? (
                      <CheckCheck size={13} strokeWidth={2.5} color={theme.readReceipt} />
                    ) : message.delivered ? (
                      <CheckCheck size={13} color={theme.baseContentMuted} />
                    ) : (
                      <Check size={13} color={theme.baseContentMuted} />
                    )}
                  </View>
                )}
              </View>

              {isSender && message.stickerStatus === 'failed' && (
                <TouchableOpacity
                  onPress={() => onRetry?.(message)}
                  activeOpacity={0.78}
                  style={styles.stickerRetryPill}
                >
                  <RotateCcw size={11.5} color="#ffffff" />
                  <Text style={styles.stickerRetryText}>
                    Not sent · Tap to retry
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          ) : message.isVoice ? (
            <VoiceMessageBubble
              message={message}
              isSender={isSender}
              peerId={isSender ? message.receiverId : message.senderId}
              peerName={peerName}
              onPressReplyQuote={onPressReplyQuote}
              onLongPress={onLongPress ? triggerLongPress : undefined}
            />
          ) : message.callLog?.callType && message.callLog?.status ? (
            (() => {
              const cl = message.callLog;
              const isVideoCall = cl.callType === 'video';
              const isMissedOrFailed =
                cl.status === 'missed' ||
                cl.status === 'declined' ||
                cl.status === 'no_answer' ||
                cl.status === 'busy';
              const isIncomingMissed =
                !isSender && (cl.status === 'missed' || cl.status === 'no_answer');
              const titleText = isIncomingMissed
                ? isVideoCall
                  ? 'Missed video call'
                  : 'Missed call'
                : isVideoCall
                  ? 'Video call'
                  : 'Voice call';
              const subtitleText =
                cl.status === 'completed'
                  ? formatCallLogDuration(cl.durationSec)
                  : cl.status === 'declined'
                    ? 'Declined'
                    : isSender
                      ? 'No answer'
                      : 'Tap to call back';

              const iconColor = isMissedOrFailed
                ? isSender || theme.isDark
                  ? '#f87171'
                  : '#dc2626'
                : isSender
                  ? theme.primaryContent
                  : theme.baseContent;
              const iconBadgeBg = isSender
                ? 'rgba(255,255,255,0.16)'
                : theme.isDark
                  ? 'rgba(255,255,255,0.11)'
                  : 'rgba(15,23,42,0.08)';
              const innerCardBg = isSender
                ? 'rgba(0,0,0,0.16)'
                : theme.isDark
                  ? 'rgba(255,255,255,0.05)'
                  : 'rgba(15,23,42,0.045)';
              const primaryTextColor = isSender ? theme.bubbleOutgoingText : theme.bubbleIncomingText;
              const mutedTextColor = isSender ? theme.bubbleOutgoingText + 'bf' : theme.baseContentMuted;
              const timeTextColor = isSender ? theme.bubbleOutgoingText + 'a6' : theme.baseContentMuted;

              return (
                <TouchableOpacity
                  activeOpacity={0.78}
                  onPress={() => onPressCallLog?.(isVideoCall ? 'video' : 'voice')}
                  onLongPress={triggerLongPress}
                  delayLongPress={320}
                  accessibilityRole="button"
                  accessibilityLabel={`${titleText}, ${subtitleText}, ${formattedTime}. Tap to call back`}
                  style={[
                    styles.callLogBubble,
                    { boxShadow: theme.shadowLevel1 },
                    isSender
                      ? [
                        styles.senderBubble,
                        { backgroundColor: theme.bubbleOutgoing },
                        theme.bubbleOutgoingGlass,
                      ]
                      : [
                        styles.receiverBubble,
                        { backgroundColor: theme.bubbleIncoming },
                        theme.bubbleIncomingGlass,
                      ],
                    groupedCornerStyle,
                  ]}
                >
                  <View style={[styles.callLogInnerCard, { backgroundColor: innerCardBg }]}>
                    <View style={[styles.callLogIconBadge, { backgroundColor: iconBadgeBg }]}>
                      {isVideoCall ? (
                        <Video size={18} color={iconColor} strokeWidth={2.2} />
                      ) : isSender ? (
                        <PhoneOutgoing size={18} color={iconColor} strokeWidth={2.2} />
                      ) : (
                        <PhoneIncoming size={18} color={iconColor} strokeWidth={2.2} />
                      )}
                    </View>
                    <View style={styles.callLogBody}>
                      <Text
                        numberOfLines={1}
                        style={[styles.callLogTitle, { color: primaryTextColor }]}
                      >
                        {titleText}
                      </Text>
                      <View style={styles.callLogSubRow}>
                        <Text
                          numberOfLines={1}
                          style={[styles.callLogSubtitle, { color: mutedTextColor }]}
                        >
                          {subtitleText}
                        </Text>
                        <Text style={[styles.callLogTime, { color: timeTextColor }]}>
                          {formattedTime}
                        </Text>
                      </View>
                    </View>
                  </View>
                </TouchableOpacity>
              );
            })()
          ) : message.image ? (
            <View
              style={[
                styles.imageMessageContainer,
                !isSender && styles.imageMessageReceiverContainer,
              ]}
            >
              {replyTo && replyMeta && (
                <TouchableOpacity
                  activeOpacity={0.76}
                  onPress={() => onPressReplyQuote?.(replyTo.messageId)}
                  onLongPress={triggerLongPress}
                  delayLongPress={320}
                  style={[
                    styles.imageReplyBox,
                    {
                      maxWidth: imgSize.width,
                      backgroundColor: theme.isDark
                        ? 'rgba(26, 30, 40, 0.88)'
                        : 'rgba(255, 255, 255, 0.92)',
                      borderColor: theme.isDark
                        ? 'rgba(255,255,255,0.1)'
                        : 'rgba(15,23,42,0.08)',
                    },
                  ]}
                >
                  <View style={[styles.replyQuoteBar, { backgroundColor: theme.primary }]} />
                  <View style={styles.replyQuoteBody}>
                    <Text numberOfLines={1} style={[styles.replyQuoteSender, { color: theme.primary }]}>
                      {replySenderLabel}
                    </Text>
                    <Text numberOfLines={1} style={[styles.replyQuoteText, { color: theme.baseContentMuted }]}>
                      {replyMeta.label}
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              <View
                style={[
                  styles.imageCard,
                  {
                    width: imgSize.width,
                    boxShadow: theme.shadowLevel1,
                    borderColor: theme.isDark
                      ? 'rgba(255,255,255,0.13)'
                      : 'rgba(15,23,42,0.1)',
                  },
                ]}
              >
                <TouchableOpacity
                  onPress={() => setImageModalVisible(true)}
                  onLongPress={triggerLongPress}
                  delayLongPress={320}
                  activeOpacity={0.92}
                  style={styles.imageContainer}
                >
                  <Image
                    source={{ uri: message.image }}
                    onLoad={handleImageLoad}
                    style={[
                      {
                        width: imgSize.width,
                        height: imgSize.height,
                      },
                      isSender && (isPending || isFailed) && styles.messageImageUploading,
                    ]}
                    contentFit="cover"
                    cachePolicy="memory-disk"
                    transition={140}
                  />

                  {isSender && isPending && !isFailed && (
                    <View style={styles.imageStatusBadge} pointerEvents="none">
                      {message.status === 'sending' ? (
                        <ActivityIndicator size="small" color="#ffffff" />
                      ) : (
                        <Clock size={15} color="#ffffff" />
                      )}
                    </View>
                  )}

                  {!message.text?.trim() && (
                    <View style={styles.imageOverlayMetaPill} pointerEvents="none">
                      {message.isEdited && (
                        <Text style={styles.imageOverlayEditedText}>edited</Text>
                      )}
                      <Text style={styles.imageOverlayTimeText}>{formattedTime}</Text>
                      {isSender && (
                        <View style={styles.receipt}>
                          {isFailed ? (
                            <AlertCircle size={12.5} color="#fde047" />
                          ) : isPending ? (
                            <Clock size={11} color="rgba(255,255,255,0.8)" />
                          ) : message.read ? (
                            <CheckCheck size={13.5} strokeWidth={2.5} color="#38bdf8" />
                          ) : message.delivered ? (
                            <CheckCheck size={13.5} color="rgba(255,255,255,0.88)" />
                          ) : (
                            <Check size={13.5} color="rgba(255,255,255,0.78)" />
                          )}
                        </View>
                      )}
                    </View>
                  )}
                </TouchableOpacity>

                {Boolean(message.text?.trim()) && (
                  <Pressable
                    onLongPress={triggerLongPress}
                    delayLongPress={320}
                    style={[
                      styles.imageCaptionFooter,
                      {
                        backgroundColor: theme.isDark
                          ? 'rgba(18, 22, 32, 0.90)'
                          : 'rgba(255, 255, 255, 0.94)',
                        borderTopColor: theme.isDark
                          ? 'rgba(255,255,255,0.08)'
                          : 'rgba(15,23,42,0.07)',
                      },
                    ]}
                  >
                    <LinkifiedText
                      text={message.text!}
                      style={[styles.imageCaptionText, { color: theme.baseContent }]}
                      linkColor={theme.primary}
                      onLongPress={triggerLongPress}
                      previewOnly={previewOnly}
                    />
                    <View style={styles.imageCaptionMetaRow}>
                      {message.isEdited && (
                        <Text style={[styles.editedLabel, { color: theme.baseContentMuted }]}>
                          edited
                        </Text>
                      )}
                      <Text style={[styles.time, { color: theme.baseContentMuted }]}>
                        {formattedTime}
                      </Text>
                      {isSender && (
                        <View style={styles.receipt}>
                          {isFailed ? (
                            <AlertCircle size={12.5} color={theme.error} />
                          ) : isPending ? (
                            <Clock size={11} color={theme.baseContentMuted} />
                          ) : message.read ? (
                            <CheckCheck size={13.5} strokeWidth={2.5} color={theme.readReceipt} />
                          ) : message.delivered ? (
                            <CheckCheck size={13.5} color={theme.baseContentMuted} />
                          ) : (
                            <Check size={13.5} color={theme.baseContentMuted} />
                          )}
                        </View>
                      )}
                    </View>
                  </Pressable>
                )}
              </View>

              {isSender && isFailed && (
                <TouchableOpacity
                  onPress={() => onRetry?.(message)}
                  activeOpacity={0.78}
                  style={styles.stickerRetryPill}
                >
                  <RotateCcw size={11.5} color="#ffffff" />
                  <Text style={styles.stickerRetryText}>
                    Not sent · Tap to retry
                  </Text>
                </TouchableOpacity>
              )}

              {imageModalVisible && (
                <ChatImageViewerModal
                  visible={imageModalVisible}
                  imageUri={message.image}
                  senderLabel={isSender ? 'You' : peerName || 'Photo'}
                  formattedTime={formattedTime}
                  caption={message.text}
                  isEdited={message.isEdited}
                  isSender={isSender}
                  isPending={isPending}
                  isFailed={isFailed}
                  isDelivered={message.delivered}
                  isRead={message.read}
                  readReceiptColor={theme.readReceipt}
                  onClose={() => setImageModalVisible(false)}
                  onReply={onReply ? () => onReply(message) : undefined}
                />
              )}
            </View>
          ) : (
            <Pressable
              onLongPress={triggerLongPress}
              delayLongPress={320}
              style={[
                styles.bubble,
                { boxShadow: theme.shadowLevel1 },
                isSender
                  ? [
                    styles.senderBubble,
                    { backgroundColor: theme.bubbleOutgoing },
                    theme.bubbleOutgoingGlass,
                  ]
                  : [
                    styles.receiverBubble,
                    { backgroundColor: theme.bubbleIncoming },
                    theme.bubbleIncomingGlass,
                  ],
                groupedCornerStyle,
              ]}
            >
              {/* Quoted Reply Preview */}
              {replyTo && replyMeta && (
                <TouchableOpacity
                  activeOpacity={0.76}
                  onPress={() => onPressReplyQuote?.(replyTo.messageId)}
                  onLongPress={triggerLongPress}
                  delayLongPress={320}
                  style={[
                    styles.replyQuoteBox,
                    {
                      backgroundColor: isSender
                        ? 'rgba(0,0,0,0.16)'
                        : theme.isDark
                          ? 'rgba(255,255,255,0.07)'
                          : 'rgba(15,23,42,0.055)',
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.replyQuoteBar,
                      {
                        backgroundColor: isSender ? theme.bubbleOutgoingText : theme.primary,
                      },
                    ]}
                  />
                  <View style={styles.replyQuoteBody}>
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.replyQuoteSender,
                        {
                          color: isSender ? theme.bubbleOutgoingText : theme.primary,
                        },
                      ]}
                    >
                      {replySenderLabel}
                    </Text>
                    <View style={styles.replyQuotePreviewRow}>
                      {replyMeta.kind === 'image' && (
                        <ImageIcon
                          size={12}
                          color={isSender ? theme.bubbleOutgoingText + 'cc' : theme.baseContentMuted}
                        />
                      )}
                      {replyMeta.kind === 'voice' && (
                        <Mic
                          size={12}
                          color={isSender ? theme.bubbleOutgoingText + 'cc' : theme.baseContentMuted}
                        />
                      )}
                      {replyMeta.kind === 'sticker' && (
                        <Smile
                          size={12}
                          color={isSender ? theme.bubbleOutgoingText + 'cc' : theme.baseContentMuted}
                        />
                      )}
                      <Text
                        numberOfLines={2}
                        style={[
                          styles.replyQuoteText,
                          {
                            color: isSender
                              ? theme.bubbleOutgoingText + 'd4'
                              : theme.baseContentMuted,
                          },
                        ]}
                      >
                        {replyMeta.label}
                      </Text>
                    </View>
                  </View>
                </TouchableOpacity>
              )}

              {/* Message Text + Timestamp & Read Receipt */}
              {isInlineMeta ? (
                <View style={styles.inlineTextRow}>
                  <Text
                    style={[
                      styles.text,
                      { color: isSender ? theme.bubbleOutgoingText : theme.bubbleIncomingText },
                    ]}
                  >
                    {message.text}
                  </Text>
                  <View style={styles.inlineMeta}>
                    <Text
                      style={[
                        styles.time,
                        { color: isSender ? theme.bubbleOutgoingText + '99' : theme.baseContentMuted },
                      ]}
                    >
                      {formattedTime}
                    </Text>
                    {isSender && renderReceiptIcon()}
                  </View>
                </View>
              ) : (
                <>
                  {Boolean(message.text) && (
                    <LinkifiedText
                      text={message.text!}
                      style={[
                        styles.text,
                        emojiSizeStyle,
                        { color: isSender ? theme.bubbleOutgoingText : theme.bubbleIncomingText },
                      ]}
                      linkColor={textLinkColor}
                      onLongPress={triggerLongPress}
                      previewOnly={previewOnly}
                    />
                  )}

                  {Boolean(firstLinkUrl) && (
                    <LinkPreviewCard
                      url={firstLinkUrl!}
                      theme={theme}
                      isSender={isSender}
                      onLongPress={triggerLongPress}
                      previewOnly={previewOnly}
                    />
                  )}

                  {/* Timestamp & Read Receipt */}
                  <View style={styles.footer}>
                    {message.isEdited && (
                      <Text
                        style={[
                          styles.editedLabel,
                          { color: isSender ? theme.bubbleOutgoingText + '88' : theme.baseContentMuted },
                        ]}
                      >
                        edited
                      </Text>
                    )}
                    <Text
                      style={[
                        styles.time,
                        { color: isSender ? theme.bubbleOutgoingText + '99' : theme.baseContentMuted },
                      ]}
                    >
                      {formattedTime}
                    </Text>

                    {isSender && renderReceiptIcon()}
                  </View>
                </>
              )}

              {isSender && isFailed && (
                <TouchableOpacity
                  onPress={() => onRetry?.(message)}
                  activeOpacity={0.78}
                  style={styles.failedRetryBar}
                >
                  <RotateCcw size={11.5} color="#ffffff" />
                  <Text style={styles.failedRetryText} numberOfLines={1}>
                    Not sent · Tap to retry
                  </Text>
                </TouchableOpacity>
              )}
            </Pressable>
          )}
        </Animated.View>
      </View>
    );
  },
  (prev, next) =>
    prev.message._id === next.message._id &&
    prev.message.read === next.message.read &&
    prev.message.delivered === next.message.delivered &&
    prev.message.status === next.message.status &&
    prev.message.errorMessage === next.message.errorMessage &&
    prev.message.isEdited === next.message.isEdited &&
    prev.message.isDeleted === next.message.isDeleted &&
    prev.message.deletedAt === next.message.deletedAt &&
    prev.message.expiresAt === next.message.expiresAt &&
    prev.message.text === next.message.text &&
    prev.message.image === next.message.image &&
    prev.message.replyTo?.messageId === next.message.replyTo?.messageId &&
    prev.message.replyTo?.text === next.message.replyTo?.text &&
    prev.message.stickerUri === next.message.stickerUri &&
    prev.message.stickerHash === next.message.stickerHash &&
    prev.message.stickerStatus === next.message.stickerStatus &&
    prev.message.voiceUri === next.message.voiceUri &&
    prev.message.voiceStatus === next.message.voiceStatus &&
    prev.message.callLog?.status === next.message.callLog?.status &&
    prev.message.callLog?.durationSec === next.message.callLog?.durationSec &&
    prev.message.callLog?.callType === next.message.callLog?.callType &&
    prev.theme === next.theme &&
    prev.formattedTime === next.formattedTime &&
    prev.isSender === next.isSender &&
    prev.senderAvatar === next.senderAvatar &&
    prev.peerName === next.peerName &&
    prev.isHighlighted === next.isHighlighted &&
    prev.isFirstInGroup === next.isFirstInGroup &&
    prev.isLastInGroup === next.isLastInGroup &&
    prev.previewOnly === next.previewOnly &&
    prev.onLongPress === next.onLongPress &&
    prev.onReply === next.onReply &&
    prev.onPressReplyQuote === next.onPressReplyQuote &&
    prev.onRetry === next.onRetry &&
    prev.onPressCallLog === next.onPressCallLog
);

const styles = StyleSheet.create({
  swipeOuter: {
    position: 'relative',
    justifyContent: 'center',
  },
  highlightOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  swipeBadge: {
    position: 'absolute',
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  swipeBadgeLeft: {
    left: 14,
  },
  swipeBadgeRight: {
    right: 14,
  },
  row: {
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'flex-end',
  },
  senderRow: {
    justifyContent: 'flex-end',
  },
  receiverRow: {
    justifyContent: 'flex-start',
    gap: 7,
  },
  bubbleAvatar: {
    marginBottom: 2,
  },
  bubbleAvatarSpacer: {
    width: 28,
  },
  bubble: {
    maxWidth: '82%',
    borderRadius: 21,
    paddingHorizontal: 15,
    paddingVertical: 10,
  },
  bubbleLightElevation: {
    shadowColor: '#0F172A',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.05,
    shadowRadius: 6,
    elevation: 1,
  },
  senderBubble: {
    borderBottomRightRadius: 5,
  },
  receiverBubble: {
    borderBottomLeftRadius: 5,
  },
  inlineTextRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
  },
  inlineMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingBottom: 1,
  },
  replyQuoteBox: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 10,
    overflow: 'hidden',
    marginBottom: 6,
    minWidth: 132,
  },
  replyQuoteBar: {
    width: 3,
  },
  replyQuoteBody: {
    flexShrink: 1,
    paddingHorizontal: 9,
    paddingVertical: 6,
    gap: 2,
  },
  replyQuoteSender: {
    fontSize: 11.5,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  replyQuotePreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  replyQuoteText: {
    fontSize: 12.5,
    lineHeight: 16,
    flexShrink: 1,
  },
  text: {
    fontSize: 16,
    lineHeight: 22.5,
  },
  emojiXL: {
    fontSize: 42,
    lineHeight: 50,
  },
  emojiLG: {
    fontSize: 34,
    lineHeight: 42,
  },
  emojiMD: {
    fontSize: 26,
    lineHeight: 34,
  },
  editedLabel: {
    fontSize: 10,
    fontStyle: 'italic',
  },
  deletedBubble: {
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderWidth: StyleSheet.hairlineWidth,
    opacity: 0.86,
  },
  deletedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  deletedText: {
    fontSize: 14,
    lineHeight: 19,
    fontStyle: 'italic',
  },
  deletedTime: {
    fontSize: 10,
    fontWeight: '500',
    marginLeft: 4,
  },
  imageMessageContainer: {
    alignItems: 'flex-end',
    gap: 5,
    maxWidth: '82%',
  },
  imageMessageReceiverContainer: {
    alignItems: 'flex-start',
  },
  imageReplyBox: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  imageCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  imageContainer: {
    position: 'relative',
  },
  messageImageUploading: {
    opacity: 0.72,
  },
  imageStatusBadge: {
    position: 'absolute',
    top: 10,
    right: 10,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(10,14,22,0.68)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.18)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  imageOverlayMetaPill: {
    position: 'absolute',
    right: 8,
    bottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 999,
    backgroundColor: 'rgba(8, 11, 18, 0.58)',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  imageOverlayTimeText: {
    color: '#ffffff',
    fontSize: 10.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  imageOverlayEditedText: {
    color: 'rgba(255,255,255,0.78)',
    fontSize: 10,
    fontStyle: 'italic',
  },
  imageCaptionFooter: {
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  imageCaptionText: {
    fontSize: 14.5,
    lineHeight: 20,
  },
  imageCaptionMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 3.5,
    marginTop: 4,
  },
  failedRetryBar: {
    marginTop: 7,
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 999,
    backgroundColor: '#0A0C10',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.16)',
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-end',
    gap: 5,
  },
  failedRetryText: {
    fontSize: 11.5,
    fontWeight: '600',
    color: '#ffffff',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 3,
    marginTop: 2.5,
  },
  time: {
    fontSize: 10.5,
    fontWeight: '500',
  },
  receipt: {
    marginLeft: 2,
  },
  closeBtn: {
    position: 'absolute',
    top: 48,
    right: 20,
    zIndex: 10,
    padding: 8,
    backgroundColor: 'rgba(255,255,255,0.2)',
    borderRadius: 20,
  },
  stickerContainer: {
    alignItems: 'flex-end',
    gap: 4,
  },
  stickerReceiverContainer: {
    alignItems: 'flex-start',
  },
  stickerMediaWrap: {
    position: 'relative',
    justifyContent: 'center',
    alignItems: 'center',
  },
  stickerImage: {
    width: 148,
    height: 148,
  },
  stickerTransferringImage: {
    opacity: 0.78,
  },
  stickerOverlayCenter: {
    position: 'absolute',
    inset: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  transferBadgeCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(15, 16, 22, 0.72)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  transferSpinArc: {
    position: 'absolute',
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 2.5,
    borderColor: 'rgba(255,255,255,0.22)',
  },
  stickerMissingBox: {
    width: 144,
    height: 144,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 10,
    gap: 8,
  },
  stickerMissingText: {
    fontSize: 11,
    textAlign: 'center',
    fontWeight: '600',
  },
  stickerModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.88)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  stickerModalPreview: {
    width: 220,
    height: 220,
  },
  saveStickerBtn: {
    marginTop: 28,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 24,
  },
  saveStickerText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '600',
  },
  stickerFooterPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 10,
  },
  stickerReplyBox: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 10,
    overflow: 'hidden',
    maxWidth: 190,
  },
  stickerRetryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: '#0A0C10',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  stickerRetryText: {
    fontSize: 11.5,
    fontWeight: '600',
    color: '#ffffff',
  },
  callLogBubble: {
    minWidth: 232,
    maxWidth: '78%',
    borderRadius: 18,
    padding: 6,
  },
  callLogInnerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 13,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 11,
  },
  callLogIconBadge: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  callLogBody: {
    flex: 1,
    minWidth: 0,
  },
  callLogTitle: {
    fontSize: 14.5,
    fontWeight: '700',
    lineHeight: 19,
  },
  callLogSubRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 10,
    marginTop: 2,
  },
  callLogSubtitle: {
    fontSize: 12.5,
    lineHeight: 16,
    flexShrink: 1,
  },
  callLogTime: {
    fontSize: 11,
    lineHeight: 14,
    flexShrink: 0,
  },
});
