import React, { useEffect, useState } from 'react';
import { AppState, Platform, StyleSheet, Text, TouchableOpacity } from 'react-native';
import { BellOff, PhoneCall } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useToastStore } from '../../store/useToastStore';
import { markExternalActivityOpen } from '../../lib/callPush';
import {
  canDrawOverlays,
  canUseFullScreenIntent,
  openFullScreenIntentSettings,
  openOverlaySettings,
} from '../../lib/callAudio';
import {
  SettingsScreenShell,
  SettingsSection,
  SettingToggleRow,
} from '../../components/settings/SettingsComponents';

export default function NotificationsSettingsScreen() {
  const { theme } = useThemeStore();
  const {
    muteAllNotifications,
    setMuteAllNotifications,
    fullScreenCallsEnabled,
    setFullScreenCalls,
  } = usePrivacyStore();
  const { showToast } = useToastStore();

  const [hasFullScreenPermission, setHasFullScreenPermission] = useState(() =>
    canUseFullScreenIntent()
  );
  const [hasOverlayPermission, setHasOverlayPermission] = useState(() => canDrawOverlays());

  useEffect(() => {
    setHasFullScreenPermission(canUseFullScreenIntent());
    setHasOverlayPermission(canDrawOverlays());
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setHasFullScreenPermission(canUseFullScreenIntent());
        setHasOverlayPermission(canDrawOverlays());
      }
    });
    return () => sub.remove();
  }, []);

  const handleToggleMuteAllNotifications = async (nextValue: boolean) => {
    await setMuteAllNotifications(nextValue);
    showToast(
      nextValue
        ? 'All message and call notifications are turned off'
        : 'Message and call notifications enabled',
      'info'
    );
  };

  const handleToggleFullScreenCalls = (nextValue: boolean) => {
    setFullScreenCalls(nextValue);
    setHasFullScreenPermission(canUseFullScreenIntent());
    setHasOverlayPermission(canDrawOverlays());
    showToast(
      nextValue
        ? 'Full-screen incoming call display enabled'
        : 'Full-screen call overlay turned off',
      'info'
    );
  };

  return (
    <SettingsScreenShell title="Notifications & Calls" subtitle="Alerts, tones & call popups">
      <SettingsSection label="Notifications" theme={theme}>
        <SettingToggleRow
          icon={<BellOff size={20} color={muteAllNotifications ? theme.error : theme.primary} />}
          iconBg={muteAllNotifications ? theme.error + '1f' : undefined}
          title="Turn Off All Notifications"
          description="Silence all message notifications and incoming call alerts & popups."
          value={muteAllNotifications}
          onValueChange={handleToggleMuteAllNotifications}
          theme={theme}
        />
      </SettingsSection>

      {Platform.OS === 'android' && (
        <SettingsSection label="Incoming Calls" theme={theme}>
          <SettingToggleRow
            icon={<PhoneCall size={20} color={theme.primary} />}
            title="Full-Screen Incoming Calls"
            description="Show incoming call screen over other apps and on lockscreen."
            value={fullScreenCallsEnabled}
            onValueChange={handleToggleFullScreenCalls}
            theme={theme}
          />
          {fullScreenCallsEnabled && !hasFullScreenPermission && (
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={() => {
                markExternalActivityOpen(120_000);
                openFullScreenIntentSettings();
              }}
              style={[
                styles.permissionBanner,
                { backgroundColor: '#f59e0b22', borderColor: '#f59e0b66' },
              ]}
            >
              <Text style={[styles.permissionBannerText, { color: '#f59e0b' }]}>
                Allow Full-Screen Intent for lock-screen calls. Tap here to enable in Settings.
              </Text>
            </TouchableOpacity>
          )}
          {fullScreenCallsEnabled && !hasOverlayPermission && (
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={() => {
                markExternalActivityOpen(120_000);
                openOverlaySettings();
              }}
              style={[
                styles.permissionBanner,
                { backgroundColor: '#f59e0b22', borderColor: '#f59e0b66' },
              ]}
            >
              <Text style={[styles.permissionBannerText, { color: '#f59e0b' }]}>
                Allow Display Over Other Apps to show calls full screen in any app. Tap to enable.
              </Text>
            </TouchableOpacity>
          )}
        </SettingsSection>
      )}
    </SettingsScreenShell>
  );
}

const styles = StyleSheet.create({
  permissionBanner: {
    marginHorizontal: 14,
    marginBottom: 14,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  permissionBannerText: {
    fontSize: 12.5,
    fontWeight: '600',
    lineHeight: 18,
  },
});
