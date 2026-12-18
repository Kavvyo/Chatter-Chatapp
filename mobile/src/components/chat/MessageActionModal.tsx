import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Dimensions,
  Easing,
  Keyboard,
  LayoutChangeEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurView } from 'expo-blur';
import * as Clipboard from 'expo-clipboard';
import { Copy, CornerUpLeft, Pencil, RotateCcw, Trash2 } from 'lucide-react-native';
import { useChatStore, type Message } from '../../store/useChatStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { triggerHaptic } from '../../lib/callAudio';
import { MessageBubble } from './MessageBubble';

export interface MessageAnchorRect {
  y: number;
  height: number;
}

interface MessageActionModalProps {
  visible: boolean;
  message: Message | null;
  isSender: boolean;
  peerId: string;
  peerName?: string;
  anchor?: MessageAnchorRect | null;
  blurTarget?: React.RefObject<React.ComponentRef<typeof View> | null>;
  onClose: () => void;
}

const MENU_WIDTH = 232;
const MENU_ROW_HEIGHT = 49;
const MENU_GAP = 12;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export const MessageActionModal: React.FC<MessageActionModalProps> = React.memo(
  ({ visible, message, isSender, peerId, peerName, anchor, blurTarget, onClose }) => {
    const insets = useSafeAreaInsets();
    const theme = useThemeStore((s) => s.theme);
    const showAlert = useToastStore((s) => s.showAlert);
    const showToast = useToastStore((s) => s.showToast);
    const setEditingMessage = useChatStore((s) => s.setEditingMessage);
    const setReplyingToMessage = useChatStore((s) => s.setReplyingToMessage);
    const retryMessage = useChatStore((s) => s.retryMessage);
    const retrySticker = useChatStore((s) => s.retrySticker);
    const retryVoiceMessage = useChatStore((s) => s.retryVoiceMessage);
    const deleteMessage = useChatStore((s) => s.deleteMessage);
    const deleteVoiceMessage = useChatStore((s) => s.deleteVoiceMessage);

    const rootRef = useRef<React.ComponentRef<typeof View>>(null);
    const [containerHeight, setContainerHeight] = useState(
      () => Dimensions.get('window').height
    );
    const [rootWindowY, setRootWindowY] = useState(0);
    const [measuredMenuHeight, setMeasuredMenuHeight] = useState<number | null>(null);
    const [androidBlurMethodReady, setAndroidBlurMethodReady] = useState(false);

    useEffect(() => {
      if (!visible || Platform.OS !== 'android') {
        setAndroidBlurMethodReady(false);
        return;
      }
      // Wait 1 frame so BlurView attaches blurTargetId BEFORE setting blurMethod='dimezisBlurView'
      const raf = requestAnimationFrame(() => setAndroidBlurMethodReady(true));
      return () => cancelAnimationFrame(raf);
    }, [visible]);

    const backdropOpacity = useRef(new Animated.Value(0)).current;
    const bubbleScale = useRef(new Animated.Value(0.95)).current;
    const menuScale = useRef(new Animated.Value(0.88)).current;
    const menuTranslateY = useRef(new Animated.Value(0)).current;

    const handleRootLayout = useCallback((e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      if (h > 0) {
        setContainerHeight((prev) => (prev === h ? prev : h));
      }
      const node = rootRef.current as
        | { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void }
        | null;
      node?.measureInWindow?.((_x, y) => {
        if (typeof y === 'number' && !Number.isNaN(y)) {
          setRootWindowY((prev) => (prev === y ? prev : y));
        }
      });
    }, []);

    const handleMenuLayout = useCallback((e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      if (h > 0) {
        setMeasuredMenuHeight((prev) => (prev === h ? prev : h));
      }
    }, []);

    // Close cleanly on Android hardware Back press while overlay is open
    useEffect(() => {
      if (!visible) return;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        onClose();
        return true;
      });
      return () => sub.remove();
    }, [visible, onClose]);

    const hasText = Boolean(message?.text && message.text.trim().length > 0);
    const canCopy = Boolean(message && !message.isDeleted && hasText);
    const canEdit = Boolean(
      message &&
        isSender &&
        !message.isDeleted &&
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

    if (message && !message.isDeleted) {
      const canRetry =
        isSender &&
        (message.status === 'failed' ||
          message.stickerStatus === 'failed' ||
          message.voiceStatus === 'failed' ||
          message.voiceStatus === 'expired');
      if (canRetry) {
        actions.push({
          key: 'retry',
          label: 'Retry Send',
          Icon: RotateCcw,
          onPress: () => {
            onClose();
            if (message.isSticker) {
              retrySticker(message._id, peerId);
            } else if (message.isVoice) {
              retryVoiceMessage(message._id, peerId);
            } else {
              retryMessage(message.localId || message._id, peerId);
            }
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

      if (isSender) {
        const isLocalDraft = message._id.startsWith('temp_');
        actions.push({
          key: 'delete',
          label: 'Delete',
          destructive: true,
          Icon: Trash2,
          onPress: () => {
            onClose();
            showAlert(
              'Delete Message',
              isLocalDraft
                ? 'Remove this unsent message?'
                : 'Delete this message for everyone?',
              [
                { text: 'Cancel', style: 'cancel' },
                {
                  text: 'Delete',
                  style: 'destructive',
                  onPress: async () => {
                    if (message.isVoice) {
                      await deleteVoiceMessage(message._id, peerId);
                    } else {
                      await deleteMessage(message._id, peerId);
                    }
                    showToast('Message deleted', 'info');
                  },
                },
              ]
            );
          },
        });
      }
    }

    // Dynamic free-space layout solver:
    // - Bottom bubbles -> menu opens ON TOP
    // - Top or middle bubbles -> menu opens ON BOTTOM (unless space below is insufficient)
    // - Giant/tight bubbles -> dynamically picks the roomier side & shifts minimally inside safe bounds
    const safeTop = insets.top + 14;
    const safeBottom = Math.max(safeTop + 200, containerHeight - insets.bottom - 14);
    const usableH = safeBottom - safeTop;
    const estimatedMenuH = actions.length * MENU_ROW_HEIGHT + 2;
    const menuH = measuredMenuHeight ?? estimatedMenuH;

    const maxAllowedBubbleH = Math.max(96, usableH - menuH - MENU_GAP);
    const rawBubbleH = Math.max(anchor?.height || 58, 44);
    const bubbleH = Math.min(rawBubbleH, maxAllowedBubbleH);
    const isBubbleClamped = rawBubbleH > maxAllowedBubbleH;

    const rawBubbleY =
      typeof anchor?.y === 'number'
        ? anchor.y - rootWindowY
        : safeTop + (usableH - bubbleH - MENU_GAP - menuH) * 0.42;

    const spaceBelow = safeBottom - (rawBubbleY + bubbleH + MENU_GAP);
    const spaceAbove = rawBubbleY - MENU_GAP - safeTop;
    const bubbleCenterRatio = (rawBubbleY + bubbleH / 2 - safeTop) / Math.max(1, usableH);

    let menuOnTop = false;
    if (bubbleCenterRatio > 0.56) {
      // Bottom area: place menu on top unless only bottom has room
      menuOnTop = spaceAbove >= menuH || spaceAbove >= spaceBelow;
    } else {
      // Top or middle area: place menu on bottom if room allows, else dynamically flip on top
      if (spaceBelow >= menuH) {
        menuOnTop = false;
      } else if (spaceAbove >= menuH || spaceAbove > spaceBelow) {
        menuOnTop = true;
      } else {
        menuOnTop = false;
      }
    }

    const bubbleTop = menuOnTop
      ? clamp(rawBubbleY, safeTop + menuH + MENU_GAP, safeBottom - bubbleH)
      : clamp(rawBubbleY, safeTop, safeBottom - bubbleH - MENU_GAP - menuH);

    const menuTop = menuOnTop
      ? Math.max(safeTop, bubbleTop - MENU_GAP - menuH)
      : Math.min(safeBottom - menuH, bubbleTop + bubbleH + MENU_GAP);

    useEffect(() => {
      if (!visible || !message) return;
      Keyboard.dismiss();
      backdropOpacity.setValue(0);
      bubbleScale.setValue(0.94);
      menuScale.setValue(0.86);
      menuTranslateY.setValue(menuOnTop ? 14 : -14);

      Animated.parallel([
        Animated.timing(backdropOpacity, {
          toValue: 1,
          duration: 155,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.spring(bubbleScale, {
          toValue: 1,
          tension: 120,
          friction: 11,
          useNativeDriver: true,
        }),
        Animated.spring(menuScale, {
          toValue: 1,
          tension: 130,
          friction: 12,
          useNativeDriver: true,
        }),
        Animated.spring(menuTranslateY, {
          toValue: 0,
          tension: 130,
          friction: 12,
          useNativeDriver: true,
        }),
      ]).start();
    }, [visible, message, menuOnTop, backdropOpacity, bubbleScale, menuScale, menuTranslateY]);

    if (!visible || !message || message.isDeleted || actions.length === 0) return null;

    const menuCardBg = theme.isDark
      ? 'rgba(22, 25, 34, 0.90)'
      : 'rgba(255, 255, 255, 0.92)';
    const menuBorderColor = theme.isDark
      ? 'rgba(255, 255, 255, 0.16)'
      : 'rgba(15, 23, 42, 0.08)';
    const menuDivider = theme.isDark
      ? 'rgba(255, 255, 255, 0.09)'
      : 'rgba(15, 23, 42, 0.07)';
    const pressedRowBg = theme.isDark
      ? 'rgba(255, 255, 255, 0.08)'
      : 'rgba(15, 23, 42, 0.05)';
    const scrimBg = blurTarget
      ? theme.isDark
        ? 'rgba(3, 5, 10, 0.40)'
        : 'rgba(10, 14, 24, 0.24)'
      : theme.isDark
        ? 'rgba(6, 8, 14, 0.72)'
        : 'rgba(12, 16, 26, 0.52)';

    return (
      <View ref={rootRef} style={styles.root} onLayout={handleRootLayout}>
        {/* Frosted live blur backdrop over the chat conversation */}
        <Animated.View style={[styles.backdrop, { opacity: backdropOpacity }]}>
          {Platform.OS === 'ios' ? (
            <BlurView
              intensity={24}
              tint={theme.isDark ? 'systemMaterialDark' : 'systemMaterialLight'}
              style={StyleSheet.absoluteFill}
            />
          ) : blurTarget ? (
            <BlurView
              blurTarget={blurTarget}
              blurMethod={androidBlurMethodReady ? 'dimezisBlurView' : 'none'}
              intensity={28}
              blurReductionFactor={4}
              tint={theme.isDark ? 'dark' : 'default'}
              style={StyleSheet.absoluteFill}
            />
          ) : null}
          <View style={[StyleSheet.absoluteFill, { backgroundColor: scrimBg }]} />
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        </Animated.View>

        {/* Lifted live bubble matching the exact chat UI */}
        <Animated.View
          pointerEvents={isBubbleClamped ? 'box-none' : 'none'}
          style={[
            styles.liftedBubbleLayer,
            {
              top: bubbleTop,
              alignItems: isSender ? 'flex-end' : 'flex-start',
              opacity: backdropOpacity,
              transform: [{ scale: bubbleScale }],
            },
          ]}
        >
          {isBubbleClamped ? (
            <ScrollView
              showsVerticalScrollIndicator={false}
              bounces={false}
              style={{ maxHeight: maxAllowedBubbleH }}
              contentContainerStyle={styles.clampedScrollContent}
            >
              <View pointerEvents="none" style={styles.bubbleShadowWrap}>
                <MessageBubble
                  message={message}
                  theme={theme}
                  isSender={isSender}
                  peerName={peerName}
                  previewOnly
                />
              </View>
            </ScrollView>
          ) : (
            <View pointerEvents="none" style={styles.bubbleShadowWrap}>
              <MessageBubble
                message={message}
                theme={theme}
                isSender={isSender}
                peerName={peerName}
                previewOnly
              />
            </View>
          )}
        </Animated.View>

        {/* Floating Liquid Glass Action Menu dynamically placed above or below */}
        <Animated.View
          onLayout={handleMenuLayout}
          style={[
            styles.menuAnchorLayer,
            {
              top: menuTop,
              alignItems: isSender ? 'flex-end' : 'flex-start',
              opacity: backdropOpacity,
              transform: [{ translateY: menuTranslateY }, { scale: menuScale }],
            },
          ]}
        >
          <View
            style={[
              styles.menuCard,
              {
                backgroundColor: menuCardBg,
                borderColor: menuBorderColor,
              },
            ]}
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
                  <IconComp size={18} color={color} strokeWidth={2.05} />
                </Pressable>
              );
            })}
          </View>
        </Animated.View>
      </View>
    );
  }
);

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 999,
    elevation: 30,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  liftedBubbleLayer: {
    position: 'absolute',
    left: 14,
    right: 14,
  },
  clampedScrollContent: {
    paddingVertical: 2,
  },
  bubbleShadowWrap: {
    width: '100%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.28,
    shadowRadius: 20,
    elevation: 16,
  },
  menuAnchorLayer: {
    position: 'absolute',
    left: 14,
    right: 14,
  },
  menuCard: {
    width: MENU_WIDTH,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 14 },
    shadowOpacity: 0.28,
    shadowRadius: 24,
    elevation: 18,
  },
  menuRow: {
    height: MENU_ROW_HEIGHT,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  menuLabel: {
    fontSize: 15.5,
    fontWeight: '500',
    letterSpacing: -0.2,
  },
});
