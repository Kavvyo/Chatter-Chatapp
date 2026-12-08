import React, { useEffect, useRef } from 'react';
import {
  Animated,
  Dimensions,
  Easing,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurView } from 'expo-blur';
import * as Clipboard from 'expo-clipboard';
import { Image } from 'expo-image';
import { Copy, CornerUpLeft, Mic, Pencil, RotateCcw, Sticker, Trash2 } from 'lucide-react-native';
import { useChatStore, type Message } from '../../store/useChatStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { resolveLocalStickerUri } from '../../lib/stickers';
import { formatVoiceDuration } from '../../lib/voiceMessages';
import { triggerHaptic } from '../../lib/callAudio';
import { LiquidGlassView } from '../ui/LiquidPrimitives';

export interface MessageAnchorRect {
  y: number;
  height: number;
}

interface MessageActionModalProps {
  visible: boolean;
  message: Message | null;
  isSender: boolean;
  peerId: string;
  anchor?: MessageAnchorRect | null;
  blurTarget?: React.RefObject<React.ComponentRef<typeof View> | null>;
  onClose: () => void;
}

function formatTime(dateString?: string) {
  if (!dateString) return '';
  const date = new Date(dateString);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
}

export const MessageActionModal: React.FC<MessageActionModalProps> = React.memo(({
  visible,
  message,
  isSender,
  peerId,
  anchor,
  blurTarget,
  onClose,
}) => {
  const insets = useSafeAreaInsets();
  const theme = useThemeStore((s) => s.theme);
  const showAlert = useToastStore((s) => s.showAlert);
  const showToast = useToastStore((s) => s.showToast);
  const setEditingMessage = useChatStore((s) => s.setEditingMessage);
  const setReplyingToMessage = useChatStore((s) => s.setReplyingToMessage);
  const retryMessage = useChatStore((s) => s.retryMessage);
  const deleteMessage = useChatStore((s) => s.deleteMessage);

  const backdropOpacity = useRef(new Animated.Value(0)).current;
  const menuScale = useRef(new Animated.Value(0.92)).current;
  const menuTranslateY = useRef(new Animated.Value(-8)).current;
  const bubbleScale = useRef(new Animated.Value(0.97)).current;

  useEffect(() => {
    if (!visible) return;
    backdropOpacity.setValue(0);
    menuScale.setValue(0.9);
    menuTranslateY.setValue(-10);
    bubbleScale.setValue(0.96);

    Animated.parallel([
      Animated.timing(backdropOpacity, {
        toValue: 1,
        duration: 95,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.timing(bubbleScale, {
        toValue: 1,
        duration: 110,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(menuScale, {
        toValue: 1,
        duration: 115,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(menuTranslateY, {
        toValue: 0,
        duration: 115,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }),
    ]).start();
  }, [visible, backdropOpacity, menuScale, menuTranslateY, bubbleScale]);

  if (!visible || !message) return null;

  const hasText = Boolean(message.text && message.text.trim().length > 0);
  const canCopy = hasText;
  const canEdit = Boolean(
    isSender &&
      hasText &&
      !message.isSticker &&
      !message.isVoice &&
      !message._id.startsWith('temp_')
  );

  const actions: Array<{
    key: string;
    label: string;
    destructive?: boolean;
    Icon: React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;
    onPress: () => void;
  }> = [];

  if (isSender && message.status === 'failed') {
    actions.push({
      key: 'retry',
      label: 'Retry Send',
      Icon: RotateCcw,
      onPress: () => {
        onClose();
        retryMessage(message.localId || message._id, peerId);
      },
    });
  }

  if (!message._id.startsWith('temp_')) {
    actions.push({
      key: 'reply',
      label: 'Reply',
      Icon: CornerUpLeft,
      onPress: () => {
        onClose();
        setReplyingToMessage(message);
      },
    });
  }

  if (canCopy) {
    actions.push({
      key: 'copy',
      label: 'Copy',
      Icon: Copy,
      onPress: async () => {
        const textToCopy = message.text || '';
        onClose();
        try {
          await Clipboard.setStringAsync(textToCopy);
          showToast('Copied to clipboard', 'info');
        } catch {
          showToast('Could not copy message', 'error');
        }
      },
    });
  }

  if (canEdit) {
    actions.push({
      key: 'edit',
      label: 'Edit',
      Icon: Pencil,
      onPress: () => {
        onClose();
        setEditingMessage(message);
      },
    });
  }

  actions.push({
    key: 'delete',
    label: 'Delete',
    destructive: true,
    Icon: Trash2,
    onPress: () => {
      onClose();
      showAlert(
        'Delete Message',
        'Delete this message from both devices and the server?',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Delete',
            style: 'destructive',
            onPress: async () => {
              await deleteMessage(message._id, peerId);
              showToast('Message deleted', 'info');
            },
          },
        ]
      );
    },
  });

  // Compute safe vertical position anchored right near the pressed bubble
  const screenHeight = Dimensions.get('window').height;
  const estimatedBubbleH = Math.min(Math.max(anchor?.height || 64, 52), 190);
  const estimatedMenuH = actions.length * 48 + 8;
  const estimatedBlockH = estimatedBubbleH + 10 + estimatedMenuH;
  const minTop = insets.top + 20;
  const maxTop = Math.max(minTop, screenHeight - insets.bottom - estimatedBlockH - 20);
  const targetTop =
    typeof anchor?.y === 'number'
      ? Math.max(minTop, Math.min(anchor.y, maxTop))
      : Math.max(minTop, Math.min((screenHeight - estimatedBlockH) * 0.48, maxTop));

  const resolvedStickerUri = message.isSticker
    ? message.stickerUri ||
      (message.stickerHash ? resolveLocalStickerUri(message.stickerHash) : null)
    : null;

  const menuBg = theme.glassStrongBg;
  const menuBorder = theme.glassBorder;
  const menuDivider = theme.hairline;
  const pressedRowBg = theme.subtleSurface;
  const bubbleBg = isSender ? theme.bubbleOutgoing : theme.bubbleIncoming;
  const bubbleFg = isSender ? theme.bubbleOutgoingText : theme.bubbleIncomingText;
  const bubbleMuted = isSender
    ? theme.bubbleOutgoingText + '95'
    : theme.baseContentMuted;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.root}>
        {/* Backdrop scrim (real GPU blur on iOS; zero-jank translucent scrim on Android) */}
        <Animated.View style={[styles.backdrop, { opacity: backdropOpacity }]}>
          {Platform.OS === 'ios' ? (
            <BlurView
              intensity={34}
              tint={theme.isDark ? 'dark' : 'default'}
              style={styles.backdrop}
            />
          ) : null}
          <View
            style={[
              styles.backdrop,
              {
                backgroundColor:
                  Platform.OS === 'android'
                    ? theme.isDark
                      ? 'rgba(6, 9, 14, 0.72)'
                      : 'rgba(12, 18, 28, 0.54)'
                    : theme.isDark
                      ? 'rgba(6, 9, 14, 0.56)'
                      : 'rgba(12, 18, 28, 0.42)',
              },
            ]}
          />
          <Pressable style={styles.backdrop} onPress={onClose} />
        </Animated.View>

        {/* Anchored lifted bubble + compact floating context menu */}
        <View
          pointerEvents="box-none"
          style={[
            styles.anchorContainer,
            {
              top: targetTop,
              alignItems: isSender ? 'flex-end' : 'flex-start',
            },
          ]}
        >
          {/* Lifted bubble preview matching actual chat styling */}
          <Animated.View
            style={[
              styles.bubbleWrapper,
              {
                opacity: backdropOpacity,
                transform: [{ scale: bubbleScale }],
              },
            ]}
          >
            {message.isSticker ? (
              resolvedStickerUri ? (
                <View style={styles.stickerPreviewWrap}>
                  <Image
                    source={{ uri: resolvedStickerUri }}
                    style={styles.stickerPreviewImg}
                    contentFit="contain"
                    cachePolicy="memory-disk"
                  />
                </View>
              ) : (
                <View
                  style={[
                    styles.bubble,
                    isSender ? styles.senderBubble : styles.receiverBubble,
                    { backgroundColor: bubbleBg, boxShadow: theme.shadowLevel1 },
                    isSender ? theme.bubbleOutgoingGlass : theme.bubbleIncomingGlass,
                  ]}
                >
                  <View style={styles.mediaTagRow}>
                    <Sticker size={16} color={bubbleFg} />
                    <Text style={[styles.bubbleText, { color: bubbleFg }]}>
                      {message.isAnimated ? 'Animated sticker' : 'Sticker'}
                    </Text>
                  </View>
                </View>
              )
            ) : message.isVoice ? (
              <View
                style={[
                  styles.bubble,
                  isSender ? styles.senderBubble : styles.receiverBubble,
                  { backgroundColor: bubbleBg, boxShadow: theme.shadowLevel1 },
                  isSender ? theme.bubbleOutgoingGlass : theme.bubbleIncomingGlass,
                ]}
              >
                <View style={styles.mediaTagRow}>
                  <Mic size={16} color={bubbleFg} />
                  <Text style={[styles.bubbleText, { color: bubbleFg }]}>
                    Voice message
                    {message.voiceDurationMs
                      ? ` • ${formatVoiceDuration(message.voiceDurationMs)}`
                      : ''}
                  </Text>
                </View>
              </View>
            ) : (
              <View
                style={[
                  styles.bubble,
                  isSender ? styles.senderBubble : styles.receiverBubble,
                  { backgroundColor: bubbleBg, boxShadow: theme.shadowLevel1 },
                  isSender ? theme.bubbleOutgoingGlass : theme.bubbleIncomingGlass,
                ]}
              >
                {Boolean(message.image) && (
                  <Image
                    source={{ uri: message.image }}
                    style={styles.previewImage}
                    contentFit="cover"
                    cachePolicy="memory-disk"
                  />
                )}
                {hasText && (
                  <Text
                    style={[styles.bubbleText, { color: bubbleFg }]}
                    numberOfLines={5}
                  >
                    {message.text}
                  </Text>
                )}
                <View style={styles.bubbleFooter}>
                  {message.isEdited && (
                    <Text style={[styles.bubbleMeta, styles.editedItalic, { color: bubbleMuted }]}>
                      edited
                    </Text>
                  )}
                  <Text style={[styles.bubbleMeta, { color: bubbleMuted }]}>
                    {formatTime(message.createdAt)}
                  </Text>
                </View>
              </View>
            )}
          </Animated.View>

          {/* Frosted Apple Liquid Glass Context Menu */}
          <Animated.View
            style={{
              opacity: backdropOpacity,
              transform: [{ translateY: menuTranslateY }, { scale: menuScale }],
            }}
          >
            <LiquidGlassView
              blurTarget={blurTarget}
              strong
              borderRadius={22}
              style={styles.menuCard}
              tintOverlayColor={menuBg}
            >
              {actions.map((item, idx) => {
                const IconComp = item.Icon;
                const color = item.destructive ? theme.error : theme.baseContent;
                return (
                  <Pressable
                    key={item.key}
                    onPress={() => {
                      triggerHaptic('selection');
                      item.onPress();
                    }}
                    style={({ pressed }) => [
                      styles.menuRow,
                      idx > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: menuDivider,
                      },
                      pressed && { backgroundColor: pressedRowBg },
                    ]}
                  >
                    <Text style={[styles.menuLabel, { color }]}>{item.label}</Text>
                    <IconComp size={18} color={color} strokeWidth={2.1} />
                  </Pressable>
                );
              })}
            </LiquidGlassView>
          </Animated.View>
        </View>
      </View>
    </Modal>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  anchorContainer: {
    position: 'absolute',
    left: 16,
    right: 16,
    gap: 10,
  },
  bubbleWrapper: {
    maxWidth: '82%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.24,
    shadowRadius: 18,
    elevation: 14,
  },
  bubble: {
    borderRadius: 21,
    paddingHorizontal: 15,
    paddingVertical: 10,
  },
  senderBubble: {
    borderBottomRightRadius: 5,
  },
  receiverBubble: {
    borderBottomLeftRadius: 5,
  },
  bubbleText: {
    fontSize: 16,
    lineHeight: 22.5,
  },
  previewImage: {
    width: 196,
    height: 120,
    borderRadius: 12,
    marginBottom: 6,
  },
  mediaTagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stickerPreviewWrap: {
    padding: 4,
  },
  stickerPreviewImg: {
    width: 112,
    height: 112,
  },
  bubbleFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 5,
    marginTop: 4,
  },
  bubbleMeta: {
    fontSize: 10,
    fontWeight: '500',
  },
  editedItalic: {
    fontStyle: 'italic',
  },
  menuCard: {
    width: 224,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.24,
    shadowRadius: 22,
    elevation: 16,
  },
  menuRow: {
    height: 50,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  menuLabel: {
    fontSize: 15.5,
    fontWeight: '600',
    letterSpacing: -0.15,
  },
});
