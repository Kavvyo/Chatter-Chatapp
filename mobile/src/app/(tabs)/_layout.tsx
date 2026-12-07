import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  LayoutChangeEvent,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Tabs } from 'expo-router';
import { MessageSquare, Users, Settings } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useThemeStore } from '../../store/useThemeStore';
import { useChatStore } from '../../store/useChatStore';
import { useFriendsStore } from '../../store/useFriendsStore';
import { useAuthStore } from '../../store/useAuthStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { triggerHaptic } from '../../lib/callAudio';
import {
  LiquidGlassView,
  TabBlurProvider,
  useTabBlurTarget,
} from '../../components/ui/LiquidPrimitives';

interface LiquidTabBarProps {
  state: { index: number; routes: Array<{ key: string; name: string; params?: object }> };
  descriptors: Record<string, { options?: { tabBarAccessibilityLabel?: string } }>;
  emitter?: {
    emit: (event: {
      type: 'tabPress' | 'tabLongPress';
      target?: string;
      canPreventDefault?: boolean;
    }) => { defaultPrevented?: boolean };
  };
  navigateToTab?: (routeKey: string) => void;
  navigation?: {
    emit: (event: {
      type: 'tabPress' | 'tabLongPress';
      target?: string;
      canPreventDefault?: boolean;
    }) => { defaultPrevented?: boolean };
    navigate: (name: string, params?: object) => void;
  };
  totalUnread: number;
  pendingRequestsCount: number;
}

const LiquidTabBar = React.memo(function LiquidTabBar({
  state,
  descriptors,
  emitter,
  navigateToTab,
  navigation,
  totalUnread,
  pendingRequestsCount,
}: LiquidTabBarProps) {
  const theme = useThemeStore((s) => s.theme);
  const insets = useSafeAreaInsets();
  const [barWidth, setBarWidth] = useState(0);

  const activeRouteName = state.routes[state.index]?.name || 'index';
  const activeBlurTarget = useTabBlurTarget(activeRouteName);

  const translateX = useRef(new Animated.Value(0)).current;
  const stretchX = useRef(new Animated.Value(1)).current;

  const horizontalPad = 6;
  const tabCount = state.routes.length;
  const tabWidth =
    barWidth > horizontalPad * 2 && tabCount > 0
      ? (barWidth - horizontalPad * 2) / tabCount
      : 0;

  useEffect(() => {
    if (tabWidth <= 0) return;
    Animated.parallel([
      Animated.spring(translateX, {
        toValue: state.index * tabWidth,
        tension: 280,
        friction: 24,
        useNativeDriver: true,
      }),
      Animated.sequence([
        Animated.timing(stretchX, {
          toValue: 1.05,
          duration: 70,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.spring(stretchX, {
          toValue: 1,
          tension: 300,
          friction: 20,
          useNativeDriver: true,
        }),
      ]),
    ]).start();
  }, [state.index, tabWidth, translateX, stretchX]);

  const handleLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w !== barWidth) {
      setBarWidth(w);
      if (w > horizontalPad * 2 && tabCount > 0) {
        translateX.setValue(state.index * ((w - horizontalPad * 2) / tabCount));
      }
    }
  };

  const bottomOffset = Math.max(insets.bottom, 10) + 6;

  return (
    <View
      pointerEvents="box-none"
      style={[styles.dockWrapper, { bottom: bottomOffset }]}
    >
      <View
        onLayout={handleLayout}
        style={styles.dockShadowWrap}
      >
        <LiquidGlassView
          blurTarget={activeBlurTarget}
          intensity={Platform.OS === 'ios' ? 58 : 28}
          strong
          borderRadius={30}
          isInteractive
          contentStyle={styles.dockContent}
        >
          {/* Liquid sliding active pill */}
          {tabWidth > 0 ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.activePill,
                {
                  width: tabWidth,
                  backgroundColor: theme.surfaceRaised,
                  boxShadow: theme.shadowLevel1,
                  transform: [{ translateX }, { scaleX: stretchX }],
                },
              ]}
            />
          ) : null}

          {state.routes.map((route, index) => {
            const options = descriptors[route.key]?.options || {};
            const isFocused = state.index === index;

            const label =
              route.name === 'index'
                ? 'Chats'
                : route.name === 'friends'
                ? 'Friends'
                : 'Settings';

            const badge =
              route.name === 'index'
                ? totalUnread > 0
                  ? totalUnread > 99
                    ? '99+'
                    : String(totalUnread)
                  : undefined
                : route.name === 'friends'
                ? pendingRequestsCount > 0
                  ? pendingRequestsCount > 99
                    ? '99+'
                    : String(pendingRequestsCount)
                  : undefined
                : undefined;

            const activeColor = theme.primary;
            const inactiveColor = theme.baseContentMuted;
            const iconColor = isFocused ? activeColor : inactiveColor;

            const renderIcon = () => {
              if (route.name === 'index') {
                return <MessageSquare size={21} color={iconColor} strokeWidth={isFocused ? 2.4 : 2} />;
              }
              if (route.name === 'friends') {
                return <Users size={21} color={iconColor} strokeWidth={isFocused ? 2.4 : 2} />;
              }
              return <Settings size={21} color={iconColor} strokeWidth={isFocused ? 2.4 : 2} />;
            };

            const onPress = () => {
              const event = (emitter ?? navigation)?.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });
              if (!isFocused && !event?.defaultPrevented) {
                triggerHaptic('selection');
                if (navigateToTab) {
                  navigateToTab(route.key);
                } else {
                  navigation?.navigate(route.name, route.params);
                }
              } else if (isFocused) {
                triggerHaptic('light');
              }
            };

            const onLongPress = () => {
              (emitter ?? navigation)?.emit({
                type: 'tabLongPress',
                target: route.key,
              });
            };

            return (
              <Pressable
                key={route.key}
                accessibilityRole="button"
                accessibilityState={isFocused ? { selected: true } : {}}
                accessibilityLabel={options.tabBarAccessibilityLabel}
                onPress={onPress}
                onLongPress={onLongPress}
                style={styles.tabButton}
              >
                <View style={styles.iconWrap}>
                  {renderIcon()}
                  {badge ? (
                    <View
                      style={[
                        styles.badgePill,
                        {
                          backgroundColor:
                            route.name === 'friends' ? theme.error : theme.primary,
                          borderColor: theme.base100,
                        },
                      ]}
                    >
                      <Text style={styles.badgeText}>{badge}</Text>
                    </View>
                  ) : null}
                </View>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.tabLabel,
                    {
                      color: isFocused ? activeColor : inactiveColor,
                      fontWeight: isFocused ? '700' : '600',
                    },
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </LiquidGlassView>
      </View>
    </View>
  );
});

export default function TabsLayout() {
  const unreadCounts = useChatStore((s) => s.unreadCounts);
  const fetchUnreadCounts = useChatStore((s) => s.fetchUnreadCounts);
  const pendingRequestsCount = useFriendsStore((s) => s.pendingRequests.length);
  const getPendingRequests = useFriendsStore((s) => s.getPendingRequests);
  const socket = useAuthStore((s) => s.socket);
  const hiddenChats = usePrivacyStore((s) => s.hiddenChats);

  useEffect(() => {
    fetchUnreadCounts();
    getPendingRequests();
  }, [socket, fetchUnreadCounts, getPendingRequests]);

  const totalUnread = useMemo(
    () =>
      Object.entries(unreadCounts).reduce((sum, [chatId, count]) => {
        if (hiddenChats[chatId]) return sum;
        return sum + (Number(count) || 0);
      }, 0),
    [unreadCounts, hiddenChats]
  );

  const renderTabBar = useCallback(
    (props: any) => (
      <LiquidTabBar
        {...props}
        totalUnread={totalUnread}
        pendingRequestsCount={pendingRequestsCount}
      />
    ),
    [totalUnread, pendingRequestsCount]
  );

  return (
    <TabBlurProvider>
      <Tabs
        screenOptions={{
          headerShown: false,
          tabBarHideOnKeyboard: true,
        }}
        tabBar={renderTabBar}
      >
        <Tabs.Screen name="index" options={{ title: 'Chats' }} />
        <Tabs.Screen name="friends" options={{ title: 'Friends' }} />
        <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
      </Tabs>
    </TabBlurProvider>
  );
}

const styles = StyleSheet.create({
  dockWrapper: {
    position: 'absolute',
    left: 20,
    right: 20,
    alignItems: 'center',
  },
  dockShadowWrap: {
    width: '100%',
    maxWidth: 420,
    borderRadius: 30,
  },
  dockContent: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 6,
    paddingVertical: 6,
    position: 'relative',
  },
  activePill: {
    position: 'absolute',
    top: 5,
    bottom: 5,
    left: 6,
    borderRadius: 24,
  },
  tabButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    gap: 3,
    zIndex: 1,
  },
  iconWrap: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgePill: {
    position: 'absolute',
    top: -6,
    right: -13,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  badgeText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '700',
  },
  tabLabel: {
    fontSize: 11,
    letterSpacing: 0.15,
  },
});
