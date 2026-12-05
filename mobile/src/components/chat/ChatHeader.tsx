import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { ChevronLeft, Phone, Video, EllipsisVertical } from 'lucide-react-native';
import { useRouter } from 'expo-router';
import { useAuthStore } from '../../store/useAuthStore';
import { useChatStore } from '../../store/useChatStore';
import { useCallStore } from '../../store/useCallStore';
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
  const disappearSuffix = activeDisappearMs > 0 ? ` • ${Math.round(activeDisappearMs / 3600000)}h timer` : '';
  const surfaceBtnBg = theme.isDark ? 'rgba(255,255,255,0.07)' : theme.base200;
  const dividerColor = theme.isDark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)';

  return (
    <View style={[styles.header, { backgroundColor: theme.base100, borderBottomColor: dividerColor }]}>
      <View style={styles.left}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={[styles.backBtn, { backgroundColor: surfaceBtnBg }]}
          activeOpacity={0.7}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          <ChevronLeft size={22} color={theme.baseContent} />
        </TouchableOpacity>

        {/* Avatar + Online indicator */}
        <Avatar
          uri={selectedUser?.profilePic}
          size={40}
          showOnline={true}
          isOnline={isOnline}
        />

        {/* User Info */}
        <View style={styles.userInfo}>
          <Text style={[styles.name, { color: theme.baseContent }]} numberOfLines={1}>
            {selectedUser ? selectedUser.fullName : 'Chat'}
          </Text>
          <Text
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

      {/* Action Buttons: Voice Call, Video Call, Menu */}
      {selectedUser && (
        <View style={styles.actions}>
          <TouchableOpacity
            onPress={() => callUser(selectedUser, 'voice')}
            style={[styles.actionBtn, { backgroundColor: surfaceBtnBg }]}
            activeOpacity={0.7}
          >
            <Phone size={18} color={theme.baseContent} />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => callUser(selectedUser, 'video')}
            style={[styles.actionBtn, { backgroundColor: surfaceBtnBg }]}
            activeOpacity={0.7}
          >
            <Video size={18} color={theme.baseContent} />
          </TouchableOpacity>

          {onMenuPress && (
            <TouchableOpacity
              onPress={onMenuPress}
              style={[styles.actionBtn, { backgroundColor: surfaceBtnBg }]}
              activeOpacity={0.7}
            >
              <EllipsisVertical size={18} color={theme.baseContent} />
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
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: 0.5,
  },
  left: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 10,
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
  },
  name: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  status: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 1,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    justifyContent: 'center',
    alignItems: 'center',
  },
});

export default ChatHeader;
