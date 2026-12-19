import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Keyboard,
  Platform,
  Animated,
  AppState,
  BackHandler,
  Easing,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Image } from 'expo-image';
import { Camera, Check, CornerUpLeft, Image as ImageIcon, Mic, Pencil, Send, Smile, Trash2, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImagePicker from 'expo-image-picker';
import { useChatStore, type ReplyToSnapshot } from '../../store/useChatStore';
import { useAuthStore } from '../../store/useAuthStore';
import { useCallStore } from '../../store/useCallStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { triggerHaptic } from '../../lib/callAudio';
import { markExternalActivityOpen } from '../../lib/callPush';
import {
  cancelVoiceRecording,
  deleteLocalVoiceFile,
  formatVoiceDuration,
  requestMicrophonePermission,
  resampleWaveform,
  sampleVoiceRecordingAmplitude,
  startVoiceRecording,
  stopVoiceRecording,
  useVoicePlayerStore,
} from '../../lib/voiceMessages';
import type { ThemeColors } from '../../constants/themes';
import { StickerPicker } from './StickerPicker';
import { getReplyPreviewMeta } from './MessageBubble';
import { LiquidGlassView } from '../ui/LiquidPrimitives';

export const PENDING_PICKER_CHAT_KEY = 'chatter_pending_image_chat_id';

const LIVE_WAVE_INDICES = Array.from({ length: 28 }, (_, i) => i);

interface VoiceRecordingBarProps {
  theme: ThemeColors;
  cardBg: string;
  recordingStartMsRef: React.RefObject<number>;
  recordedAmpsRef: React.RefObject<number[]>;
  selectedPeerId?: string;
  onCancel: () => void;
  onFinish: () => void;
}

/**
 * Isolated recording leaf so the 100ms amplitude + timer ticker ONLY re-renders
 * the waveform bar rather than the full MessageInput & StickerPicker tree.
 */
const VoiceRecordingBar: React.FC<VoiceRecordingBarProps> = React.memo(
  ({ theme, cardBg, recordingStartMsRef, recordedAmpsRef, selectedPeerId, onCancel, onFinish }) => {
    const [elapsedMs, setElapsedMs] = useState(0);
    const [liveBars, setLiveBars] = useState<number[]>([]);
    const dotPulse = useRef(new Animated.Value(1)).current;
    const lastEmitRef = useRef(Date.now());
    const onFinishRef = useRef(onFinish);

    useEffect(() => {
      onFinishRef.current = onFinish;
    }, [onFinish]);

    useEffect(() => {
      const loop = Animated.loop(
        Animated.sequence([
          Animated.timing(dotPulse, { toValue: 0.25, duration: 500, useNativeDriver: true }),
          Animated.timing(dotPulse, { toValue: 1, duration: 500, useNativeDriver: true }),
        ])
      );
      loop.start();
      return () => {
        loop.stop();
        dotPulse.setValue(1);
      };
    }, [dotPulse]);

    useEffect(() => {
      const timer = setInterval(() => {
        const elapsed = Date.now() - recordingStartMsRef.current;
        const amp = sampleVoiceRecordingAmplitude();
        recordedAmpsRef.current.push(amp);
        setElapsedMs(elapsed);
        setLiveBars((prev) => [...prev.slice(-27), Math.max(12, amp)]);

        const nowMs = Date.now();
        const sock = useAuthStore.getState().socket;
        if (sock && selectedPeerId && nowMs - lastEmitRef.current >= 2500) {
          sock.emit('typing', { to: selectedPeerId, activity: 'recording' });
          lastEmitRef.current = nowMs;
        }

        if (elapsed >= 5 * 60 * 1000) {
          onFinishRef.current();
        }
      }, 100);
      return () => clearInterval(timer);
    }, [recordingStartMsRef, recordedAmpsRef, selectedPeerId]);

    return (
      <LiquidGlassView
        strong
        borderRadius={26}
        style={styles.recordingCardWrap}
        contentStyle={styles.recordingCard}
        tintOverlayColor={cardBg}
      >
        <TouchableOpacity
          onPress={onCancel}
          style={[styles.recordCancelBtn, { backgroundColor: theme.error + '1c' }]}
          activeOpacity={0.75}
          accessibilityLabel="Cancel voice recording"
        >
          <Trash2 size={19} color={theme.error} />
        </TouchableOpacity>

        <View style={styles.recordCenter}>
          <View style={styles.recordTimerRow}>
            <Animated.View style={[styles.recordRedDot, { opacity: dotPulse }]} />
            <Text style={[styles.recordTimerText, { color: theme.baseContent }]}>
              {formatVoiceDuration(elapsedMs)}
            </Text>
          </View>
          <View style={styles.liveWaveRow}>
            {LIVE_WAVE_INDICES.map((i) => {
              const amp = liveBars[liveBars.length - 28 + i] ?? 12;
              const h = Math.max(4, Math.round((amp / 100) * 22));
              return (
                <View
                  key={i}
                  style={[
                    styles.liveWaveBar,
                    {
                      height: h,
                      backgroundColor:
                        i >= 28 - liveBars.length ? theme.primary : theme.baseContentMuted + '40',
                    },
                  ]}
                />
              );
            })}
          </View>
        </View>

        <TouchableOpacity
          onPress={onFinish}
          style={[styles.primaryFabBtn, { backgroundColor: theme.primary }]}
          activeOpacity={0.85}
          accessibilityLabel="Send voice message"
        >
          <Send
            size={19}
            strokeWidth={2.2}
            color={theme.primaryContent}
            style={styles.paperRocketOffset}
          />
        </TouchableOpacity>
      </LiquidGlassView>
    );
  }
);

export const MessageInput: React.FC = React.memo(() => {
  const insets = useSafeAreaInsets();
  const [text, setText] = useState('');
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);
  const [showStickers, setShowStickers] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const isNativeCallActive = useCallStore((s) => s.nativeCallActive || s.callActive);
  const sendMessage = useChatStore((s) => s.sendMessage);
  const editMessage = useChatStore((s) => s.editMessage);
  const editingMessage = useChatStore((s) => s.editingMessage);
  const setEditingMessage = useChatStore((s) => s.setEditingMessage);
  const replyingToMessage = useChatStore((s) => s.replyingToMessage);
  const setReplyingToMessage = useChatStore((s) => s.setReplyingToMessage);
  const sendSticker = useChatStore((s) => s.sendSticker);
  const sendVoiceMessage = useChatStore((s) => s.sendVoiceMessage);
  const selectedUser = useChatStore((s) => s.selectedUser);
  const authUser = useAuthStore((s) => s.authUser);
  const socket = useAuthStore((s) => s.socket);
  const theme = useThemeStore((s) => s.theme);
  const showToast = useToastStore((s) => s.showToast);
  const inputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const typingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTypingEmitAtRef = useRef<number>(0);
  const isEmittingTypingRef = useRef<boolean>(false);
  const sendScale = useRef(new Animated.Value(1)).current;
  const sendMorphAnim = useRef(new Animated.Value(0)).current;
  const cameraSlotWidth = useRef(new Animated.Value(40)).current;
  const cameraSlotVis = useRef(new Animated.Value(1)).current;
  const bannerAnim = useRef(new Animated.Value(0)).current;
  const recordingIdRef = useRef<string | null>(null);
  const recordingStartMsRef = useRef<number>(0);
  const recordedAmpsRef = useRef<number[]>([]);

  // Recover Android ImagePicker result if OS recreated Activity while external gallery/camera ran.
  // Deferred until after chat slide-in transition finishes so mount makes 0 unnecessary native bridge calls.
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      try {
        await AsyncStorage.removeItem(PENDING_PICKER_CHAT_KEY).catch(() => {});
        const pending = await ImagePicker.getPendingResultAsync();
        if (!active || !pending) return;
        const result = Array.isArray(pending) ? pending[0] : pending;
        if (result && !('canceled' in result && result.canceled)) {
          const uri = 'assets' in result ? result.assets?.[0]?.uri : null;
          if (uri) {
            setImagePreview(uri);
          }
        }
      } catch {
        // Ignore if no pending picker result
      }
    }, 380);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const showSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => {
        setIsKeyboardVisible(true);
        setShowStickers(false);
      }
    );
    const hideSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setIsKeyboardVisible(false)
    );
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  useEffect(() => {
    if (!editingMessage) return;
    stopTypingNow();
    setShowStickers(false);
    setImagePreview(null);
    setText(editingMessage.text || '');
    setTimeout(() => {
      inputRef.current?.focus();
    }, 60);
  }, [editingMessage]);

  useEffect(() => {
    if (!replyingToMessage) return;
    setShowStickers(false);
    setTimeout(() => {
      inputRef.current?.focus();
    }, 60);
  }, [replyingToMessage]);

  useEffect(() => {
    if ((!showStickers && !editingMessage && !replyingToMessage) || Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (editingMessage) {
        setEditingMessage(null);
        setText('');
        return true;
      }
      if (replyingToMessage) {
        setReplyingToMessage(null);
        return true;
      }
      if (showStickers) {
        setShowStickers(false);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [showStickers, editingMessage, replyingToMessage, setEditingMessage, setReplyingToMessage]);

  const handleCancelEdit = () => {
    setEditingMessage(null);
    setText('');
  };

  const handleCancelReply = () => {
    setReplyingToMessage(null);
  };

  const toggleStickerDrawer = () => {
    if (!showStickers) {
      stopTypingNow();
      Keyboard.dismiss();
    }
    setShowStickers((prev) => !prev);
  };

  const stopTypingNow = () => {
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (isEmittingTypingRef.current && socket && selectedUser) {
      socket.emit('stopTyping', { to: selectedUser._id });
    }
    isEmittingTypingRef.current = false;
    lastTypingEmitAtRef.current = 0;
  };

  useEffect(() => {
    const activePeerId = selectedUser?._id;
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active' && isEmittingTypingRef.current) {
        stopTypingNow();
      }
    });
    return () => {
      sub.remove();
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (isEmittingTypingRef.current) {
        const s = useAuthStore.getState().socket;
        const targetId = activePeerId || useChatStore.getState().selectedUser?._id;
        if (s && targetId) s.emit('stopTyping', { to: targetId });
        isEmittingTypingRef.current = false;
        lastTypingEmitAtRef.current = 0;
      }
    };
  }, [selectedUser?._id, socket]);

  const handleTextChange = (newText: string) => {
    setText(newText);

    // Like WhatsApp, editing an old message never displays "typing..." to the peer
    if (!socket || !selectedUser || editingMessage) return;
    if (newText.trim().length === 0) {
      stopTypingNow();
      return;
    }

    // Instant 0ms leading-edge emit -> 2.5s keep-alive -> 2.2s clean inactivity auto-stop
    const now = Date.now();
    if (!isEmittingTypingRef.current || now - lastTypingEmitAtRef.current >= 2500) {
      socket.emit('typing', { to: selectedUser._id, activity: 'typing' });
      isEmittingTypingRef.current = true;
      lastTypingEmitAtRef.current = now;
    }

    if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = setTimeout(() => {
      typingTimeoutRef.current = null;
      if (isEmittingTypingRef.current && selectedUser) {
        socket.emit('stopTyping', { to: selectedUser._id });
        isEmittingTypingRef.current = false;
        lastTypingEmitAtRef.current = 0;
      }
    }, 2200);
  };

  const pickImageAsset = async (source: 'library' | 'camera') => {
    try {
      const permission =
        source === 'camera'
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        showToast(
          source === 'camera'
            ? 'Camera permission is required to take a photo'
            : 'Photo library permission is required to pick an image',
          'error'
        );
        return;
      }

      if (selectedUser?._id) {
        await AsyncStorage.setItem(PENDING_PICKER_CHAT_KEY, selectedUser._id).catch(() => {});
      }
      markExternalActivityOpen(120_000);

      const options: ImagePicker.ImagePickerOptions = {
        mediaTypes: ['images'],
        allowsEditing: false,
        quality: 0.65,
        base64: false,
        exif: false,
      };

      const result =
        source === 'camera'
          ? await ImagePicker.launchCameraAsync(options)
          : await ImagePicker.launchImageLibraryAsync(options);

      await AsyncStorage.removeItem(PENDING_PICKER_CHAT_KEY).catch(() => {});

      if (!result.canceled && result.assets?.[0]?.uri) {
        setImagePreview(result.assets[0].uri);
      }
    } catch {
      await AsyncStorage.removeItem(PENDING_PICKER_CHAT_KEY).catch(() => {});
      showToast('Could not attach that image. Please try again.', 'error');
    }
  };

  const handleSend = async () => {
    if (editingMessage) {
      const updatedText = text.trim();
      if (!updatedText || !selectedUser) return;
      setText('');
      await editMessage(editingMessage._id, selectedUser._id, updatedText);
      return;
    }

    if (!text.trim() && !imagePreview) return;

    stopTypingNow();

    const pendingText = text.trim();
    const pendingImageUri = imagePreview;
    const pendingReply = replyingToMessage;

    // Tactile haptic + crisp spring pulse on Send tap
    triggerHaptic('light');
    sendScale.setValue(0.84);
    Animated.spring(sendScale, {
      toValue: 1,
      damping: 18,
      stiffness: 440,
      mass: 0.55,
      useNativeDriver: true,
    }).start();

    // Instant reset for immediate 0ms UI feedback
    setText('');
    setImagePreview(null);
    if (pendingReply) setReplyingToMessage(null);

    const messagePayload: {
      text?: string;
      image?: string;
      localImageUri?: string;
      replyTo?: ReplyToSnapshot;
    } = {};
    if (pendingText) messagePayload.text = pendingText;
    if (pendingReply) {
      messagePayload.replyTo = {
        messageId: pendingReply._id,
        senderId: pendingReply.senderId,
        senderName:
          pendingReply.senderId === authUser?._id
            ? authUser?.fullName
            : selectedUser?.fullName,
        text: pendingReply.text,
        hasImage: Boolean(pendingReply.image),
        isSticker: Boolean(pendingReply.isSticker),
        isVoice: Boolean(pendingReply.isVoice),
        voiceDurationMs: pendingReply.voiceDurationMs,
      };
    }

    if (pendingImageUri) {
      if (pendingImageUri.startsWith('data:')) {
        messagePayload.image = pendingImageUri;
      } else {
        // Pass local file:// URI directly so the optimistic bubble paints in 0ms;
        // base64 encoding + upload run asynchronously off-frame in the FIFO outbox worker.
        messagePayload.localImageUri = pendingImageUri;
      }
    }

    // Non-blocking optimistic dispatch into durable per-chat FIFO outbox
    sendMessage(messagePayload);
  };

  useEffect(() => {
    return () => {
      if (recordingIdRef.current) {
        cancelVoiceRecording();
        recordingIdRef.current = null;
      }
    };
  }, []);

  const handleCancelRecording = useCallback(() => {
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (isEmittingTypingRef.current) {
      const s = useAuthStore.getState().socket;
      const pid = useChatStore.getState().selectedUser?._id;
      if (s && pid) s.emit('stopTyping', { to: pid });
      isEmittingTypingRef.current = false;
      lastTypingEmitAtRef.current = 0;
    }
    cancelVoiceRecording();
    recordingIdRef.current = null;
    recordedAmpsRef.current = [];
    setIsRecording(false);
  }, []);

  // Auto-cancel active voice recording if app backgrounds or a call starts so mic is released immediately
  useEffect(() => {
    if (!isRecording) return undefined;
    if (isNativeCallActive) {
      handleCancelRecording();
      return undefined;
    }
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active' && recordingIdRef.current) {
        handleCancelRecording();
      }
    });
    return () => sub.remove();
  }, [isRecording, isNativeCallActive, handleCancelRecording]);

  const handleStartRecording = async () => {
    if (isRecording || !selectedUser) return;
    if (isNativeCallActive) {
      showToast('Cannot record voice messages during an active call', 'info');
      return;
    }
    if (Platform.OS !== 'android') {
      showToast('Voice messages are currently supported on Android', 'info');
      return;
    }

    const granted = await requestMicrophonePermission();
    if (!granted) {
      showToast('Microphone permission is required for voice messages', 'error');
      return;
    }

    Keyboard.dismiss();
    setShowStickers(false);
    useVoicePlayerStore.getState().stop();

    const msgId = `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const uri = startVoiceRecording(msgId);
    if (!uri) {
      showToast('Could not start voice recording', 'error');
      return;
    }

    triggerHaptic('medium');

    recordingIdRef.current = msgId;
    recordingStartMsRef.current = Date.now();
    recordedAmpsRef.current = [];
    setIsRecording(true);

    // Emit WhatsApp-style "recording audio..." status immediately
    if (socket && selectedUser) {
      socket.emit('typing', { to: selectedUser._id, activity: 'recording' });
      isEmittingTypingRef.current = true;
      lastTypingEmitAtRef.current = Date.now();
    }
  };

  const handleFinishAndSendRecording = useCallback(async () => {
    if (!recordingIdRef.current) return;
    const msgId = recordingIdRef.current;
    const amps = [...recordedAmpsRef.current];
    const fallbackElapsed = Date.now() - recordingStartMsRef.current;

    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (isEmittingTypingRef.current) {
      const s = useAuthStore.getState().socket;
      const pid = useChatStore.getState().selectedUser?._id;
      if (s && pid) s.emit('stopTyping', { to: pid });
      isEmittingTypingRef.current = false;
      lastTypingEmitAtRef.current = 0;
    }
    recordingIdRef.current = null;
    recordedAmpsRef.current = [];
    setIsRecording(false);

    const rec = stopVoiceRecording();
    const durationMs = rec.durationMs > 0 ? rec.durationMs : fallbackElapsed;
    if (!rec.uri || durationMs < 450) {
      if (rec.uri) deleteLocalVoiceFile(rec.uri);
      showToast('Voice message too short', 'info');
      return;
    }

    const waveform = resampleWaveform(amps, 34);
    const pendingReply = useChatStore.getState().replyingToMessage;
    const curSelected = useChatStore.getState().selectedUser;
    const curAuth = useAuthStore.getState().authUser;
    if (pendingReply) setReplyingToMessage(null);
    const replyTo: ReplyToSnapshot | undefined = pendingReply
      ? {
          messageId: pendingReply._id,
          senderId: pendingReply.senderId,
          senderName:
            pendingReply.senderId === curAuth?._id
              ? curAuth?.fullName
              : curSelected?.fullName,
          text: pendingReply.text,
          hasImage: Boolean(pendingReply.image),
          isSticker: Boolean(pendingReply.isSticker),
          isVoice: Boolean(pendingReply.isVoice),
          voiceDurationMs: pendingReply.voiceDurationMs,
        }
      : undefined;

    await sendVoiceMessage({
      uri: rec.uri,
      durationMs,
      waveform,
      messageId: msgId,
      replyTo,
    });
  }, [sendVoiceMessage, setReplyingToMessage, showToast]);

  const replyPreviewMeta = useMemo(() => {
    if (!replyingToMessage) return null;
    return getReplyPreviewMeta({
      messageId: replyingToMessage._id,
      senderId: replyingToMessage.senderId,
      text: replyingToMessage.text,
      hasImage: Boolean(replyingToMessage.image),
      isSticker: Boolean(replyingToMessage.isSticker),
      isVoice: Boolean(replyingToMessage.isVoice),
      voiceDurationMs: replyingToMessage.voiceDurationMs,
    });
  }, [replyingToMessage]);

  const handleSelectSticker = useCallback(
    (sticker: any) => {
      const pendingReply = replyingToMessage;
      if (pendingReply) setReplyingToMessage(null);
      const replyTo: ReplyToSnapshot | undefined = pendingReply
        ? {
            messageId: pendingReply._id,
            senderId: pendingReply.senderId,
            senderName:
              pendingReply.senderId === authUser?._id
                ? authUser?.fullName
                : selectedUser?.fullName,
            text: pendingReply.text,
            hasImage: Boolean(pendingReply.image),
            isSticker: Boolean(pendingReply.isSticker),
            isVoice: Boolean(pendingReply.isVoice),
            voiceDurationMs: pendingReply.voiceDurationMs,
          }
        : undefined;
      sendSticker(sticker, replyTo);
    },
    [replyingToMessage, setReplyingToMessage, authUser?._id, authUser?.fullName, selectedUser?.fullName, sendSticker]
  );

  const canSend = Boolean(text.trim() || imagePreview);
  const hasTypedText = text.trim().length > 0;
  const hasBanner = Boolean(editingMessage || replyingToMessage);

  useEffect(() => {
    const anim = Animated.spring(sendMorphAnim, {
      toValue: canSend ? 1 : 0,
      stiffness: 460,
      damping: 28,
      mass: 0.65,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [canSend, sendMorphAnim]);

  useEffect(() => {
    const silkEase = Easing.bezier(0.22, 1, 0.36, 1);
    const anim = Animated.parallel([
      Animated.timing(cameraSlotWidth, {
        toValue: hasTypedText ? 0 : 40,
        duration: 180,
        easing: silkEase,
        useNativeDriver: false,
      }),
      Animated.timing(cameraSlotVis, {
        toValue: hasTypedText ? 0 : 1,
        duration: hasTypedText ? 120 : 200,
        easing: silkEase,
        useNativeDriver: true,
      }),
    ]);
    anim.start();
    return () => anim.stop();
  }, [hasTypedText, cameraSlotWidth, cameraSlotVis]);

  useEffect(() => {
    if (!hasBanner) {
      bannerAnim.setValue(0);
      return undefined;
    }
    bannerAnim.setValue(0);
    const anim = Animated.timing(bannerAnim, {
      toValue: 1,
      duration: 180,
      easing: Easing.bezier(0.22, 1, 0.36, 1),
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [hasBanner, bannerAnim]);

  const sendLayerScale = sendMorphAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0.55, 1],
  });
  const micLayerOpacity = sendMorphAnim.interpolate({
    inputRange: [0, 0.6, 1],
    outputRange: [1, 0.15, 0],
    extrapolate: 'clamp',
  });
  const micLayerScale = sendMorphAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.55],
  });
  const bannerAnimatedStyle = {
    opacity: bannerAnim,
    transform: [
      {
        translateY: bannerAnim.interpolate({
          inputRange: [0, 1],
          outputRange: [6, 0],
        }),
      },
    ],
  };
  const firstName = selectedUser?.fullName?.split(' ')[0];
  const cardBg = Platform.OS === 'android'
    ? theme.isDark
      ? theme.surfaceRaised
      : '#FFFFFF'
    : theme.glassStrongBg;
  const cardBorder = theme.glassBorder;
  const disabledSendBg = theme.subtleSurface;
  const dynamicBottomPadding = isKeyboardVisible ? 6 : Math.max(insets.bottom + 6, 10);

  return (
    <View
      style={[
        styles.outerContainer,
        {
          backgroundColor: showStickers ? theme.base100 : 'transparent',
          paddingBottom: dynamicBottomPadding,
        },
      ]}
    >
      {/* Floating Apple Liquid Glass Composer + Send/Mic Pill */}
      {isRecording ? (
        <VoiceRecordingBar
          theme={theme}
          cardBg={cardBg}
          recordingStartMsRef={recordingStartMsRef}
          recordedAmpsRef={recordedAmpsRef}
          selectedPeerId={selectedUser?._id}
          onCancel={handleCancelRecording}
          onFinish={handleFinishAndSendRecording}
        />
      ) : (
        <View style={styles.composerRow}>
          <LiquidGlassView
            strong
            borderRadius={26}
            showHighlight={!theme.isDark}
            style={[
              styles.composerPill,
              Platform.OS === 'android' && theme.isDark ? { elevation: 1 } : null,
            ]}
            tintOverlayColor={cardBg}
          >
            {editingMessage && (
              <Animated.View
                style={[
                  styles.editBanner,
                  { borderBottomColor: cardBorder },
                  bannerAnimatedStyle,
                ]}
              >
                <View style={[styles.editBannerBar, { backgroundColor: theme.primary }]} />
                <View style={styles.editBannerContent}>
                  <View style={styles.editBannerTitleRow}>
                    <Pencil size={12} color={theme.primary} strokeWidth={2.2} />
                    <Text style={[styles.editBannerTitle, { color: theme.primary }]}>
                      Edit message
                    </Text>
                  </View>
                  <Text
                    style={[styles.editBannerPreview, { color: theme.baseContentMuted }]}
                    numberOfLines={1}
                  >
                    {editingMessage.text}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={handleCancelEdit}
                  style={styles.editBannerClose}
                  activeOpacity={0.65}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <X size={16} color={theme.baseContentMuted} />
                </TouchableOpacity>
              </Animated.View>
            )}

            {replyingToMessage && !editingMessage && (
              <Animated.View
                style={[
                  styles.editBanner,
                  { borderBottomColor: cardBorder },
                  bannerAnimatedStyle,
                ]}
              >
                <View style={[styles.editBannerBar, { backgroundColor: theme.primary }]} />
                <View style={styles.editBannerContent}>
                  <View style={styles.editBannerTitleRow}>
                    <CornerUpLeft size={12} color={theme.primary} strokeWidth={2.2} />
                    <Text
                      style={[styles.editBannerTitle, { color: theme.primary }]}
                      numberOfLines={1}
                    >
                      Replying to{' '}
                      {replyingToMessage.senderId === authUser?._id
                        ? 'yourself'
                        : firstName || selectedUser?.fullName || 'User'}
                    </Text>
                  </View>
                  <Text
                    style={[styles.editBannerPreview, { color: theme.baseContentMuted }]}
                    numberOfLines={1}
                  >
                    {replyPreviewMeta?.label}
                  </Text>
                </View>
                {Boolean(replyingToMessage.image) && (
                  <Image
                    source={{ uri: replyingToMessage.image }}
                    style={styles.replyBannerThumb}
                    contentFit="cover"
                    cachePolicy="memory-disk"
                  />
                )}
                <TouchableOpacity
                  onPress={handleCancelReply}
                  style={styles.editBannerClose}
                  activeOpacity={0.65}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <X size={16} color={theme.baseContentMuted} />
                </TouchableOpacity>
              </Animated.View>
            )}

            {imagePreview && !editingMessage && (
              <View style={styles.previewContainer}>
                <Image
                  source={{ uri: imagePreview }}
                  style={styles.previewImage}
                  contentFit="cover"
                />
                <TouchableOpacity
                  onPress={() => setImagePreview(null)}
                  style={styles.removeImageBtn}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <X size={13} color="#ffffff" />
                </TouchableOpacity>
              </View>
            )}

            <View style={styles.inputRow}>
              {!editingMessage && (
                <TouchableOpacity
                  onPress={toggleStickerDrawer}
                  style={styles.pillIconBtn}
                  activeOpacity={0.6}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 4 }}
                  accessibilityRole="button"
                  accessibilityLabel="Stickers"
                >
                  <Smile
                    size={22}
                    strokeWidth={1.9}
                    color={showStickers ? theme.primary : theme.baseContentMuted}
                  />
                </TouchableOpacity>
              )}

              <TextInput
                ref={inputRef}
                value={text}
                onChangeText={handleTextChange}
                onFocus={() => setShowStickers(false)}
                onBlur={stopTypingNow}
                placeholder={
                  editingMessage
                    ? 'Edit message...'
                    : 'Message'
                }
                placeholderTextColor={theme.baseContentMuted}
                style={[
                  styles.input,
                  { color: theme.baseContent },
                  editingMessage && styles.inputEditingPad,
                ]}
                multiline
                maxLength={1000}
              />

              {!editingMessage && (
                <View style={styles.rightInlineActions}>
                  <TouchableOpacity
                    onPress={() => pickImageAsset('library')}
                    style={styles.pillIconBtn}
                    activeOpacity={0.6}
                    hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                    accessibilityRole="button"
                    accessibilityLabel="Attach photo"
                  >
                    <ImageIcon
                      size={21}
                      strokeWidth={1.9}
                      color={imagePreview ? theme.primary : theme.baseContentMuted}
                    />
                  </TouchableOpacity>

                  <Animated.View
                    style={{
                      width: cameraSlotWidth,
                      overflow: 'hidden',
                    }}
                  >
                    <Animated.View
                      pointerEvents={hasTypedText ? 'none' : 'auto'}
                      style={{
                        opacity: cameraSlotVis,
                        transform: [{ scale: cameraSlotVis.interpolate({ inputRange: [0, 1], outputRange: [0.65, 1] }) }],
                      }}
                    >
                      <TouchableOpacity
                        onPress={() => pickImageAsset('camera')}
                        style={styles.pillIconBtn}
                        activeOpacity={0.6}
                        hitSlop={{ top: 6, bottom: 6, left: 4, right: 6 }}
                        accessibilityRole="button"
                        accessibilityLabel="Take photo"
                      >
                        <Camera size={21} strokeWidth={1.9} color={theme.baseContentMuted} />
                      </TouchableOpacity>
                    </Animated.View>
                  </Animated.View>
                </View>
              )}
            </View>
          </LiquidGlassView>

          <Animated.View style={{ transform: [{ scale: sendScale }] }}>
            {editingMessage ? (
              <TouchableOpacity
                onPress={handleSend}
                disabled={!text.trim()}
                style={[
                  styles.primaryFabBtn,
                  {
                    backgroundColor: text.trim() ? theme.primary : disabledSendBg,
                    boxShadow: theme.shadowLevel1,
                  },
                ]}
                activeOpacity={0.82}
                accessibilityRole="button"
                accessibilityLabel="Save edited message"
              >
                <Check
                  size={20}
                  strokeWidth={2.6}
                  color={text.trim() ? theme.primaryContent : theme.baseContentMuted}
                />
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                onPress={canSend ? handleSend : handleStartRecording}
                style={[
                  styles.primaryFabBtn,
                  {
                    backgroundColor:
                      canSend || Platform.OS === 'android' ? theme.primary : disabledSendBg,
                    boxShadow: theme.shadowLevel1,
                  },
                ]}
                activeOpacity={0.82}
                accessibilityRole="button"
                accessibilityLabel={canSend ? 'Send message' : 'Record voice message'}
              >
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.fabIconOverlay,
                    {
                      opacity: sendMorphAnim,
                      transform: [{ scale: sendLayerScale }],
                    },
                  ]}
                >
                  <Send
                    size={19}
                    strokeWidth={2.2}
                    color={theme.primaryContent}
                    style={styles.paperRocketOffset}
                  />
                </Animated.View>
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.fabIconOverlay,
                    {
                      opacity: micLayerOpacity,
                      transform: [{ scale: micLayerScale }],
                    },
                  ]}
                >
                  <Mic
                    size={20}
                    strokeWidth={2.2}
                    color={
                      Platform.OS === 'android' ? theme.primaryContent : theme.baseContentMuted
                    }
                  />
                </Animated.View>
              </TouchableOpacity>
            )}
          </Animated.View>
        </View>
      )}

      {showStickers && <StickerPicker onSelectSticker={handleSelectSticker} />}
    </View>
  );
});

const styles = StyleSheet.create({
  outerContainer: {
    paddingHorizontal: 8,
    paddingTop: 5,
  },
  composerRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
  },
  composerPill: {
    flex: 1,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    minHeight: 52,
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  rightInlineActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  pillIconBtn: {
    width: 40,
    height: 44,
    borderRadius: 22,
    justifyContent: 'center',
    alignItems: 'center',
  },
  previewContainer: {
    position: 'relative',
    width: 68,
    height: 68,
    marginTop: 10,
    marginLeft: 12,
    marginBottom: 4,
  },
  previewImage: {
    width: 68,
    height: 68,
    borderRadius: 12,
  },
  removeImageBtn: {
    position: 'absolute',
    top: -5,
    right: -5,
    backgroundColor: 'rgba(0,0,0,0.75)',
    borderRadius: 10,
    padding: 3,
  },
  input: {
    flex: 1,
    fontSize: 16.5,
    lineHeight: 22.5,
    minHeight: 44,
    maxHeight: 126,
    paddingHorizontal: 6,
    paddingTop: Platform.OS === 'ios' ? 11 : 10,
    paddingBottom: Platform.OS === 'ios' ? 11 : 10,
    textAlignVertical: 'center',
  },
  inputEditingPad: {
    paddingLeft: 12,
  },
  primaryFabBtn: {
    width: 50,
    height: 50,
    borderRadius: 25,
    justifyContent: 'center',
    alignItems: 'center',
    position: 'relative',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.14,
    shadowRadius: 4,
    elevation: 3,
  },
  fabIconOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: 'center',
    alignItems: 'center',
  },
  paperRocketOffset: {
    marginRight: 1,
    marginTop: 1,
  },
  recordingCardWrap: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 12,
    elevation: 4,
  },
  recordingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 7,
    minHeight: 58,
    gap: 10,
  },
  recordCancelBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
  recordCenter: {
    flex: 1,
    gap: 4,
    minWidth: 0,
  },
  recordTimerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  recordRedDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#ef4444',
  },
  recordTimerText: {
    fontSize: 13.5,
    fontWeight: '700',
  },
  liveWaveRow: {
    height: 22,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
  },
  liveWaveBar: {
    width: 3,
    borderRadius: 2,
  },
  editBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingTop: 9,
    paddingBottom: 8,
    gap: 10,
  },
  editBannerBar: {
    width: 2.5,
    alignSelf: 'stretch',
    borderRadius: 2,
  },
  editBannerContent: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  editBannerTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  editBannerTitle: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  editBannerPreview: {
    fontSize: 12.5,
  },
  editBannerClose: {
    width: 28,
    height: 28,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  replyBannerThumb: {
    width: 34,
    height: 34,
    borderRadius: 8,
  },
});
