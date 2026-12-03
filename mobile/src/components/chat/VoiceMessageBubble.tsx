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
  onLongPress?: () => void;
}

function formatMessageTime(dateString: string) {
  if (!dateString) return '';
  const date = new Date(dateString);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
}

export const VoiceMessageBubble: React.FC<VoiceMessageBubbleProps> = ({
  message,
  isSender,
  peerId,
  onLongPress,
}) => {
  const { theme } = useThemeStore();
  const { showAlert, showToast } = useToastStore();
  const {
    activeMessageId,
    isPlaying,
    positionMs,
    durationMs: playerDurationMs,
    speed,
    togglePlay,
    seekTo,
    cycleSpeed,
  } = useVoicePlayerStore();

  const [waveWidth, setWaveWidth] = useState(0);
  const [retrying, setRetrying] = useState(false);

  const isActive = activeMessageId === message._id;
  const playingThis = isActive && isPlaying;
  const totalMs =
    (isActive && playerDurationMs > 0 ? playerDurationMs : message.voiceDurationMs) || 0;
  const currentPosMs = isActive ? positionMs : 0;
  const progress = totalMs > 0 ? Math.max(0, Math.min(1, currentPosMs / totalMs)) : 0;

  const bars = useMemo(() => {
    const raw = message.voiceWaveform;
    if (Array.isArray(raw) && raw.length > 0) {
      return resampleWaveform(raw, 30);
    }
    return resampleWaveform([], 30);
  }, [message.voiceWaveform]);

  const localUri = message.voiceUri || message._id;
  const fileAvailable = hasLocalVoiceFile(localUri);
  const isUploading = message.voiceStatus === 'uploading';
  const isQueued = message.voiceStatus === 'queued';
  const isExpired = message.voiceStatus === 'expired';
  const isFailed = message.voiceStatus === 'failed';
  const showRetryBanner = isSender && (isExpired || isFailed);

  const bubbleBg = isSender
    ? theme.primary
    : theme.isDark
    ? theme.neutral
    : theme.base200;
  const fgColor = isSender ? theme.primaryContent : theme.baseContent;
  const mutedFg = isSender ? theme.primaryContent + '99' : theme.baseContentMuted;
  const playBtnBg = isSender ? 'rgba(255,255,255,0.22)' : theme.primary + '1f';
  const playBtnIconColor = isSender ? theme.primaryContent : theme.primary;
  const activeBarColor = isSender ? theme.primaryContent : theme.primary;
  const idleBarColor = isSender ? theme.primaryContent + '52' : theme.baseContentMuted + '55';

  const handlePressPlay = () => {
    if (isUploading) return;
    if (!fileAvailable) {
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
    if (onLongPress) {
      onLongPress();
      return;
    }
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
    isActive && (isPlaying || currentPosMs > 0)
      ? formatVoiceDuration(currentPosMs)
      : formatVoiceDuration(totalMs);

  return (
    <Pressable
      onLongPress={handleLongPress}
      delayLongPress={380}
      style={[
        styles.bubble,
        isSender ? styles.senderBubble : styles.receiverBubble,
        { backgroundColor: bubbleBg },
      ]}
    >
      <View style={styles.mainRow}>
        <TouchableOpacity
          activeOpacity={0.78}
          onPress={handlePressPlay}
          disabled={isUploading}
          style={[styles.playBtn, { backgroundColor: playBtnBg }]}
        >
          {isUploading ? (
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
                {formatMessageTime(message.createdAt)}
              </Text>
              {isSender && (
                <View style={styles.receipt}>
                  {isExpired || isFailed ? (
                    <AlertCircle size={13} color={isSender ? '#fde047' : theme.error} />
                  ) : isUploading || isQueued ? (
                    <Clock size={11} color={mutedFg} />
                  ) : message.read ? (
                    <CheckCheck size={13} color={fgColor} />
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
};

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
