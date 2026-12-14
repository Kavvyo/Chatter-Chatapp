import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  LayoutChangeEvent,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  Vibration,
  View,
} from 'react-native';
import {
  AlertCircle,
  Check,
  CheckCheck,
  Clock,
  Pause,
  Play,
  RotateCcw,
} from 'lucide-react-native';
import { useChatStore, type Message } from '../../store/useChatStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import {
  formatVoiceDuration,
  hasLocalVoiceFile,
  resampleWaveform,
  useVoicePlayerStore,
} from '../../lib/voiceMessages';

interface VoiceMessageBubbleProps {
  message: Message;
  isSender: boolean;
  peerId: string;
  peerName?: string;
  onPressReplyQuote?: (messageId: string) => void;
  onLongPress?: () => void;
}

function formatMessageTime(dateString: string) {
  if (!dateString) return '';
  const date = new Date(dateString);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
}

export const VoiceMessageBubble = React.memo<VoiceMessageBubbleProps>(({
  message,
  isSender,
  peerId,
  peerName,
  onPressReplyQuote,
  onLongPress,
}) => {
  const theme = useThemeStore((s) => s.theme);
  const showAlert = useToastStore((s) => s.showAlert);
  const showToast = useToastStore((s) => s.showToast);

  // Granular selectors: ONLY the currently playing voice bubble subscribes to 11Hz positionMs ticks!
  const isActive = useVoicePlayerStore((s) => s.activeMessageId === message._id);
  const playingThis = useVoicePlayerStore(
    (s) => s.activeMessageId === message._id && s.isPlaying
  );
  const currentPosMs = useVoicePlayerStore((s) =>
    s.activeMessageId === message._id ? s.positionMs : 0
  );
  const playerDurationMs = useVoicePlayerStore((s) =>
    s.activeMessageId === message._id ? s.durationMs : 0
  );
  const speed = useVoicePlayerStore((s) => s.speed);
  const togglePlay = useVoicePlayerStore((s) => s.togglePlay);
  const seekTo = useVoicePlayerStore((s) => s.seekTo);
  const cycleSpeed = useVoicePlayerStore((s) => s.cycleSpeed);

  const [waveWidth, setWaveWidth] = useState(0);
  const [retrying, setRetrying] = useState(false);

  const totalMs =
    (isActive && playerDurationMs > 0 ? playerDurationMs : message.voiceDurationMs) || 0;
  const progress = totalMs > 0 ? Math.max(0, Math.min(1, currentPosMs / totalMs)) : 0;

  const bars = useMemo(() => {
    const raw = message.voiceWaveform;
    if (Array.isArray(raw) && raw.length > 0) {
      return resampleWaveform(raw, 30);
    }
    return resampleWaveform([], 30);
  }, [message.voiceWaveform]);

  const localUri = message.voiceUri || message._id;
  const fileAvailable = useMemo(
    () => hasLocalVoiceFile(localUri),
    [localUri, message.voiceStatus]
  );
  const formattedTime = useMemo(() => formatMessageTime(message.createdAt), [message.createdAt]);
  const isUploading = message.voiceStatus === 'uploading';
  const isQueued = message.voiceStatus === 'queued';
  const isExpired = message.voiceStatus === 'expired';
  const isFailed = message.voiceStatus === 'failed';
  const showRetryBanner = isSender && (isExpired || isFailed);

  const bubbleBg = isSender ? theme.bubbleOutgoing : theme.bubbleIncoming;
  const fgColor = isSender ? theme.bubbleOutgoingText : theme.bubbleIncomingText;
  const mutedFg = isSender ? theme.bubbleOutgoingText + '99' : theme.baseContentMuted;
  const playBtnBg = isSender ? 'rgba(255,255,255,0.22)' : theme.primary + '1f';
  const playBtnIconColor = isSender ? theme.bubbleOutgoingText : theme.primary;
  const activeBarColor = isSender ? theme.bubbleOutgoingText : theme.primary;
  const idleBarColor = isSender ? theme.bubbleOutgoingText + '52' : theme.baseContentMuted + '55';

  const handlePressPlay = () => {
    if (!fileAvailable) {
      if (isUploading) return;
      showToast('Audio file is no longer on this device', 'info');
      return;
    }

    togglePlay(message._id, localUri, message.voiceDurationMs || 0, () => {
      // Auto-play next consecutive incoming voice message from the same peer
      if (!isSender) {
        const list = useChatStore.getState().messagesByUser[peerId] || [];
        const idx = list.findIndex((m) => m._id === message._id);
        const nextMsg = idx >= 0 ? list[idx + 1] : null;
        if (
          nextMsg &&
          nextMsg.isVoice &&
          nextMsg.senderId === message.senderId &&
          hasLocalVoiceFile(nextMsg.voiceUri || nextMsg._id)
        ) {
          useVoicePlayerStore
            .getState()
            .togglePlay(nextMsg._id, nextMsg.voiceUri || nextMsg._id, nextMsg.voiceDurationMs || 0);
        }
      }
    });
  };

  const handleWaveLayout = (e: LayoutChangeEvent) => {
    setWaveWidth(e.nativeEvent.layout.width);
  };

  const handleWavePress = (locationX: number) => {
    if (waveWidth <= 0 || totalMs <= 0 || !fileAvailable) return;
    const ratio = Math.max(0, Math.min(1, locationX / waveWidth));
    const targetMs = Math.round(ratio * totalMs);
    if (!isActive) {
      const started = togglePlay(message._id, localUri, message.voiceDurationMs || 0);
      if (started) {
        setTimeout(() => seekTo(message._id, targetMs), 50);
      }
    } else {
      seekTo(message._id, targetMs);
    }
  };

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    await useChatStore.getState().retryVoiceMessage(message._id, peerId);
    setRetrying(false);
  };

  const handleLongPress = () => {
    if (message.isDeleted) return;
    if (onLongPress) {
      onLongPress();
      return;
    }
    if (!isSender) return;
    if (Platform.OS === 'android') {
      try {
        Vibration.vibrate(16);
      } catch {
        // ignore
      }
    }
    showAlert(
      'Delete Voice Message',
      'Delete this voice message from both devices and the cloud?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await useChatStore.getState().deleteVoiceMessage(message._id, peerId);
            showToast('Voice message deleted', 'info');
          },
        },
      ]
    );
  };

  const durationLabel =
    isActive && (playingThis || currentPosMs > 0)
      ? formatVoiceDuration(currentPosMs)
      : formatVoiceDuration(totalMs);

  const replyTo = message.replyTo?.messageId ? message.replyTo : null;
  const currentUserId = isSender ? message.senderId : message.receiverId;
  const replySenderLabel = replyTo
    ? replyTo.senderId === currentUserId
      ? 'You'
      : replyTo.senderName || peerName || 'User'
    : '';
  const replyPreviewText = replyTo
    ? replyTo.isVoice
      ? 'Voice message'
      : replyTo.isSticker
      ? 'Sticker'
      : replyTo.hasImage && !replyTo.text
      ? 'Photo'
      : replyTo.text || 'Message'
    : '';

  return (
    <Pressable
      onLongPress={handleLongPress}
      delayLongPress={380}
      style={[
        styles.bubble,
        isSender ? styles.senderBubble : styles.receiverBubble,
        { backgroundColor: bubbleBg, boxShadow: theme.shadowLevel1 },
        isSender ? theme.bubbleOutgoingGlass : theme.bubbleIncomingGlass,
      ]}
    >
      {replyTo && (
        <TouchableOpacity
          activeOpacity={0.76}
          onPress={() => onPressReplyQuote?.(replyTo.messageId)}
          style={[
            styles.replyQuoteBox,
            {
              backgroundColor: isSender
                ? 'rgba(0,0,0,0.16)'
                : theme.isDark
                ? 'rgba(255,255,255,0.07)'
                : 'rgba(15,23,42,0.06)',
            },
          ]}
        >
          <View
            style={[
              styles.replyQuoteBar,
              { backgroundColor: isSender ? theme.primaryContent : theme.primary },
            ]}
          />
          <View style={styles.replyQuoteBody}>
            <Text
              numberOfLines={1}
              style={[
                styles.replyQuoteSender,
                { color: isSender ? theme.primaryContent : theme.primary },
              ]}
            >
              {replySenderLabel}
            </Text>
            <Text
              numberOfLines={1}
              style={[
                styles.replyQuoteText,
                { color: isSender ? theme.primaryContent + 'd4' : theme.baseContentMuted },
              ]}
            >
              {replyPreviewText}
            </Text>
          </View>
        </TouchableOpacity>
      )}

      <View style={styles.mainRow}>
        <TouchableOpacity
          activeOpacity={0.78}
          onPress={handlePressPlay}
          disabled={!fileAvailable && isUploading}
          style={[styles.playBtn, { backgroundColor: playBtnBg }]}
        >
          {isUploading && !fileAvailable ? (
            <ActivityIndicator size="small" color={playBtnIconColor} />
          ) : playingThis ? (
            <Pause size={18} color={playBtnIconColor} fill={playBtnIconColor} />
          ) : (
            <Play
              size={18}
              color={playBtnIconColor}
              fill={playBtnIconColor}
              style={styles.playIconOffset}
            />
          )}
        </TouchableOpacity>

        <View style={styles.waveColumn}>
          <Pressable
            onLayout={handleWaveLayout}
            onPress={(e) => handleWavePress(e.nativeEvent.locationX)}
            style={styles.waveformWrap}
          >
            {bars.map((amp, idx) => {
              const barProgress = (idx + 0.5) / bars.length;
              const filled = isActive && barProgress <= progress;
              const height = Math.max(4, Math.round((amp / 100) * 26));
              return (
                <View
                  key={idx}
                  style={[
                    styles.waveBar,
                    {
                      height,
                      backgroundColor: filled ? activeBarColor : idleBarColor,
                    },
                  ]}
                />
              );
            })}
          </Pressable>

          <View style={styles.metaRow}>
            <View style={styles.metaLeft}>
              <Text style={[styles.durationText, { color: mutedFg }]}>{durationLabel}</Text>
              {isActive && (
                <TouchableOpacity
                  onPress={cycleSpeed}
                  activeOpacity={0.75}
                  style={[
                    styles.speedPill,
                    {
                      backgroundColor: isSender
                        ? 'rgba(255,255,255,0.22)'
                        : theme.primary + '22',
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.speedText,
                      { color: isSender ? theme.primaryContent : theme.primary },
                    ]}
                  >
                    {speed}x
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            <View style={styles.metaRight}>
              <Text style={[styles.timeText, { color: mutedFg }]}>
                {formattedTime}
              </Text>
              {isSender && (
                <View style={styles.receipt}>
                  {isExpired || isFailed ? (
                    <AlertCircle size={13} color={isSender ? '#fde047' : theme.error} />
                  ) : isUploading || isQueued ? (
                    <Clock size={11} color={mutedFg} />
                  ) : message.read ? (
                    <CheckCheck size={13.5} strokeWidth={2.5} color={theme.readReceiptBubble} />
                  ) : message.delivered ? (
                    <CheckCheck size={13} color={mutedFg} />
                  ) : (
                    <Check size={13} color={mutedFg} />
                  )}
                </View>
              )}
            </View>
          </View>
        </View>
      </View>

      {showRetryBanner && (
        <View
          style={[
            styles.retryRow,
            {
              borderTopColor: isSender
                ? 'rgba(255,255,255,0.18)'
                : theme.base300,
            },
          ]}
        >
          <Text style={[styles.retryHint, { color: fgColor }]} numberOfLines={2}>
            {isExpired
              ? fileAvailable
                ? 'Undelivered after 3 days (removed from cloud)'
                : 'Undelivered after 3 days • Original audio removed'
              : fileAvailable
              ? 'Failed to send voice message'
              : 'Failed • Original audio missing'}
          </Text>
          {fileAvailable && (
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={handleRetry}
              disabled={retrying}
              style={[
                styles.retryBtn,
                {
                  backgroundColor: isSender
                    ? 'rgba(255,255,255,0.24)'
                    : theme.primary,
                },
              ]}
            >
              {retrying ? (
                <ActivityIndicator size="small" color={fgColor} />
              ) : (
                <>
                  <RotateCcw size={12} color={fgColor} />
                  <Text style={[styles.retryBtnText, { color: fgColor }]}>Retry</Text>
                </>
              )}
            </TouchableOpacity>
          )}
        </View>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  bubble: {
    width: 244,
    maxWidth: '80%',
    borderRadius: 18,
    paddingHorizontal: 11,
    paddingVertical: 10,
    gap: 8,
  },
  senderBubble: {
    borderBottomRightRadius: 4,
  },
  receiverBubble: {
    borderBottomLeftRadius: 4,
  },
  mainRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  replyQuoteBox: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderRadius: 9,
    overflow: 'hidden',
  },
  replyQuoteBar: {
    width: 3,
  },
  replyQuoteBody: {
    flex: 1,
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 1,
  },
  replyQuoteSender: {
    fontSize: 11,
    fontWeight: '700',
  },
  replyQuoteText: {
    fontSize: 11.5,
  },
  playBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  playIconOffset: {
    marginLeft: 2,
  },
  waveColumn: {
    flex: 1,
    gap: 5,
    minWidth: 0,
  },
  waveformWrap: {
    height: 28,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
  },
  waveBar: {
    width: 3,
    borderRadius: 2,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  metaLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  durationText: {
    fontSize: 11,
    fontWeight: '600',
  },
  speedPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
  },
  speedText: {
    fontSize: 10,
    fontWeight: '800',
  },
  metaRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  timeText: {
    fontSize: 10,
  },
  receipt: {
    marginLeft: 1,
  },
  retryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 7,
    gap: 8,
  },
  retryHint: {
    flex: 1,
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '500',
  },
  retryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 12,
  },
  retryBtnText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
});
