import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import { Lock } from 'lucide-react-native';
import { useRouter } from 'expo-router';
import { useAuthStore } from '../../store/useAuthStore';
import { useChatStore } from '../../store/useChatStore';
import { useCallStore } from '../../store/useCallStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import Avatar from '../ui/Avatar';
import { SpringPressable, type BlurTargetRef } from '../ui/LiquidPrimitives';

const BackIcon = ({ color }: { color: string }) => (
  <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
    <Path
      d="M19 12H5.5M11.5 18l-6-6 6-6"
      stroke={color}
      strokeWidth={2.25}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </Svg>
);

const VideoCallIcon = ({ color }: { color: string }) => (
  <Svg width={25} height={25} viewBox="0 0 24 24" fill="none">
    <Rect x={2} y={5.5} width={14} height={13} rx={3.4} fill={color} />
    <Path
      d="M17.3 9.95L21.05 7.45C21.78 6.96 22.75 7.48 22.75 8.36V15.64C22.75 16.52 21.78 17.04 21.05 16.55L17.3 14.05V9.95Z"
      fill={color}
    />
  </Svg>
);

const VoiceCallIcon = ({ color }: { color: string }) => (
  <Svg width={21} height={21} viewBox="0 0 24 24" fill="none">
    <Path
      d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2Z"
      fill={color}
    />
  </Svg>
);

const MoreDotsIcon = ({ color }: { color: string }) => (
  <Svg width={20} height={20} viewBox="0 0 24 24" fill="none">
    <Circle cx={12} cy={5.5} r={1.85} fill={color} />
    <Circle cx={12} cy={12} r={1.85} fill={color} />
    <Circle cx={12} cy={18.5} r={1.85} fill={color} />
  </Svg>
);

interface ChatHeaderProps {
  onMenuPress?: () => void;
  blurTarget?: BlurTargetRef;
}

function formatLastSeen(iso?: string | null): string {
  if (!iso) return 'Offline';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return 'Offline';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Last seen just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Last seen ${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `Last seen ${diffHr}h ago`;
  return `Last seen ${new Date(ts).toLocaleDateString()}`;
}

export const ChatHeader: React.FC<ChatHeaderProps> = React.memo(({ onMenuPress, blurTarget }) => {
  const router = useRouter();
  const selectedUser = useChatStore((s) => s.selectedUser);
  const isTyping = useChatStore((s) => s.isTyping);
  const typingActivity = useChatStore((s) => s.typingActivity);
  const activeDisappearMs = useChatStore((s) =>
    s.selectedUser ? s.disappearAfterMsByUser[s.selectedUser._id] || 0 : 0
  );
  const isSocketConnected = useAuthStore((s) => s.isSocketConnected);
  const isPeerOnline = useAuthStore((s) =>
    Boolean(s.isSocketConnected && selectedUser && s.onlineUsers.includes(selectedUser._id))
  );
  const lastSeenIso = useAuthStore((s) =>
    selectedUser?.hideLastSeen
      ? null
      : selectedUser
      ? s.lastSeenMap[selectedUser._id] || selectedUser.lastSeen
      : null
  );
  const callUser = useCallStore((s) => s.callUser);
  const returnToActiveCall = useCallStore((s) => s.returnToActiveCall);
  const isInCall = useCallStore((s) => s.callActive || s.nativeCallActive);
  const activeCallPeerId = useCallStore((s) =>
    s.callActive || s.nativeCallActive ? s.caller || s.targetUser?._id || null : null
  );
  const activeCallType = useCallStore((s) => s.callType);
  const isChatHidden = usePrivacyStore((s) =>
    Boolean(selectedUser && s.hiddenChats[selectedUser._id])
  );
  const theme = useThemeStore((s) => s.theme);
  const [showConnectingStatus, setShowConnectingStatus] = useState(false);

  useEffect(() => {
    if (isSocketConnected) {
      setShowConnectingStatus(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      setShowConnectingStatus(true);
    }, 3000);
    return () => clearTimeout(timer);
  }, [isSocketConnected]);

  const isOnline = isPeerOnline;
  const isActiveCallWithSelectedUser = Boolean(
    isInCall && selectedUser && activeCallPeerId && String(activeCallPeerId) === String(selectedUser._id)
  );
  const offlineLabel = showConnectingStatus && !isSocketConnected
    ? 'Connecting...'
    : formatLastSeen(lastSeenIso);
  const disappearSuffix = activeDisappearMs > 0 ? ` • ${Math.round(activeDisappearMs / 3600000)}h` : '';

  return (
    <View
      style={[
        styles.headerWrap,
        {
          backgroundColor: theme.cardSurface,
          borderBottomColor: theme.hairline,
        },
      ]}
    >
      <View style={styles.header}>
      <View style={styles.left}>
        <SpringPressable
          onPress={() => router.back()}
          style={styles.backBtn}
          scaleTo={0.9}
          haptic="light"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 6 }}
          accessibilityRole="button"
          accessibilityLabel="Back to chats"
        >
          <BackIcon color={theme.baseContent} />
        </SpringPressable>

        {/* Avatar + Online indicator */}
        <Avatar
          uri={selectedUser?.profilePic}
          size={40}
          showOnline={true}
          isOnline={isOnline}
        />

        {/* User Info */}
        <View style={styles.userInfo}>
          <View style={styles.nameRow}>
            <Text style={[styles.name, { color: theme.baseContent }]} numberOfLines={1}>
              {selectedUser ? selectedUser.fullName : 'Chat'}
            </Text>
            {isChatHidden && (
              <Lock size={12.5} color={theme.primary} strokeWidth={2.2} />
            )}
          </View>
          <Text
            numberOfLines={1}
            style={[
              styles.status,
              {
                color: theme.baseContentMuted,
              },
            ]}
          >
            {showConnectingStatus && !isSocketConnected
              ? 'Connecting...'
              : isTyping
              ? typingActivity === 'recording'
                ? 'recording audio...'
                : 'typing...'
              : selectedUser
              ? isOnline
                ? `Active now${disappearSuffix}`
                : `${offlineLabel}${disappearSuffix}`
              : 'Offline'}
          </Text>
        </View>
      </View>

      {/* Action Buttons: Return to Call (when active with this peer) or Video/Voice Call + Menu */}
      {selectedUser && (
        <View style={styles.actions}>
          {isActiveCallWithSelectedUser ? (
            <SpringPressable
              onPress={returnToActiveCall}
              style={styles.returnToCallBtn}
              scaleTo={0.94}
              haptic="light"
              hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
              accessibilityRole="button"
              accessibilityLabel="Return to call"
            >
              {activeCallType === 'video' ? (
                <VideoCallIcon color="#FFFFFF" />
              ) : (
                <VoiceCallIcon color="#FFFFFF" />
              )}
              <Text style={styles.returnToCallText}>Return</Text>
            </SpringPressable>
          ) : (
            <>
              <SpringPressable
                onPress={() => callUser(selectedUser, 'video')}
                style={[styles.actionBtn, isInCall && styles.actionBtnDisabled]}
                scaleTo={0.9}
                haptic="light"
                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                accessibilityRole="button"
                accessibilityLabel="Video call"
                accessibilityState={{ disabled: isInCall }}
              >
                <VideoCallIcon color={theme.baseContent} />
              </SpringPressable>

              <SpringPressable
                onPress={() => callUser(selectedUser, 'voice')}
                style={[styles.actionBtn, isInCall && styles.actionBtnDisabled]}
                scaleTo={0.9}
                haptic="light"
                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                accessibilityRole="button"
                accessibilityLabel="Voice call"
                accessibilityState={{ disabled: isInCall }}
              >
                <VoiceCallIcon color={theme.baseContent} />
              </SpringPressable>
            </>
          )}

          {onMenuPress && (
            <SpringPressable
              onPress={onMenuPress}
              style={styles.moreBtn}
              scaleTo={0.9}
              haptic="light"
              hitSlop={{ top: 6, bottom: 6, left: 4, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel="Chat options"
            >
              <MoreDotsIcon color={theme.baseContent} />
            </SpringPressable>
          )}
        </View>
      )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  headerWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    zIndex: 10,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 9,
    minHeight: 60,
  },
  left: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 9,
    minWidth: 0,
  },
  backBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    justifyContent: 'center',
    alignItems: 'center',
  },
  userInfo: {
    flex: 1,
    minWidth: 0,
    paddingRight: 4,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  name: {
    fontSize: 16.5,
    fontWeight: '700',
    letterSpacing: -0.25,
    flexShrink: 1,
  },
  status: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 1,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  actionBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    justifyContent: 'center',
    alignItems: 'center',
  },
  actionBtnDisabled: {
    opacity: 0.35,
  },
  returnToCallBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    backgroundColor: '#22C55E',
    marginRight: 2,
  },
  returnToCallText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  moreBtn: {
    width: 32,
    height: 38,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
});

export default ChatHeader;
