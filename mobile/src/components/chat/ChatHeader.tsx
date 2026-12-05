import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { ArrowLeft, Phone, Video, EllipsisVertical, Lock } from 'lucide-react-native';
import { useRouter } from 'expo-router';
import { useAuthStore } from '../../store/useAuthStore';
import { useChatStore } from '../../store/useChatStore';
import { useCallStore } from '../../store/useCallStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import Avatar from '../ui/Avatar';

interface ChatHeaderProps {
  onMenuPress?: () => void;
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

export const ChatHeader: React.FC<ChatHeaderProps> = ({ onMenuPress }) => {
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
  const offlineLabel = showConnectingStatus && !isSocketConnected
    ? 'Connecting...'
    : formatLastSeen(lastSeenIso);
  const disappearSuffix = activeDisappearMs > 0 ? ` • ${Math.round(activeDisappearMs / 3600000)}h` : '';
  const dividerColor = theme.isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.07)';

  return (
    <View style={[styles.header, { backgroundColor: theme.base100, borderBottomColor: dividerColor }]}>
      <View style={styles.left}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={styles.backBtn}
          activeOpacity={0.6}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 6 }}
          accessibilityRole="button"
          accessibilityLabel="Back to chats"
        >
          <ArrowLeft size={22} color={theme.baseContent} strokeWidth={2.1} />
        </TouchableOpacity>

        {/* Avatar + Online indicator */}
        <Avatar
          uri={selectedUser?.profilePic}
          size={38}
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
                color: showConnectingStatus && !isSocketConnected
                  ? theme.baseContentMuted
                  : isTyping
                  ? theme.primary
                  : isOnline
                  ? '#10b981'
                  : theme.baseContentMuted,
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

      {/* Action Buttons: Video Call, Voice Call, Menu (borderless WhatsApp-style 48dp hit targets) */}
      {selectedUser && (
        <View style={styles.actions}>
          <TouchableOpacity
            onPress={() => callUser(selectedUser, 'video')}
            style={styles.actionBtn}
            activeOpacity={0.6}
            hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
            accessibilityRole="button"
            accessibilityLabel="Video call"
          >
            <Video size={21} color={theme.baseContent} strokeWidth={1.9} />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => callUser(selectedUser, 'voice')}
            style={styles.actionBtn}
            activeOpacity={0.6}
            hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
            accessibilityRole="button"
            accessibilityLabel="Voice call"
          >
            <Phone size={19.5} color={theme.baseContent} strokeWidth={1.9} />
          </TouchableOpacity>

          {onMenuPress && (
            <TouchableOpacity
              onPress={onMenuPress}
              style={styles.actionBtn}
              activeOpacity={0.6}
              hitSlop={{ top: 6, bottom: 6, left: 4, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel="Chat options"
            >
              <EllipsisVertical size={20} color={theme.baseContent} strokeWidth={2} />
            </TouchableOpacity>
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 6,
    paddingRight: 6,
    paddingVertical: 8,
    minHeight: 58,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  left: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 8,
    minWidth: 0,
  },
  backBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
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
    gap: 2,
  },
  actionBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    justifyContent: 'center',
    alignItems: 'center',
  },
});

export default ChatHeader;
