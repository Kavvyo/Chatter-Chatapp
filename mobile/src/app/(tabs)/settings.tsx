import React, { useEffect } from 'react';
import {
  ActivityIndicator,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurTargetView } from 'expo-blur';

const TabBlurContainer: React.ComponentType<any> =
  Platform.OS === 'android' ? View : BlurTargetView;
import { useRouter } from 'expo-router';
import {
  ChevronRight,
  RefreshCw,
} from 'lucide-react-native';
import { THEMES } from '../../constants/themes';
import { useAuthStore } from '../../store/useAuthStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { useUpdateStore } from '../../store/useUpdateStore';
import Avatar from '../../components/ui/Avatar';
import {
  SpringPressable,
  useTabBlurTarget,
} from '../../components/ui/LiquidPrimitives';
import {
  SettingsActionRow,
  SettingsSection,
} from '../../components/settings/SettingsComponents';

const PRESET_LABELS: Record<string, string> = {
  chatter: 'Chatter',
  notes: 'Notes',
  calculator: 'Calculator',
  study: 'Study',
};

export default function SettingsTab() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const tabBlurTarget = useTabBlurTarget('settings');
  const theme = useThemeStore((s) => s.theme);
  const themeName = useThemeStore((s) => s.themeName);
  const authUser = useAuthStore((s) => s.authUser);
  const logOut = useAuthStore((s) => s.logOut);
  const showAlert = useToastStore((s) => s.showAlert);
  const biometricsEnabled = usePrivacyStore((s) => s.biometricsEnabled);
  const protectScreenshots = usePrivacyStore((s) => s.protectScreenshots);
  const hideActiveStatus = usePrivacyStore((s) => s.hideActiveStatus);
  const muteAllNotifications = usePrivacyStore((s) => s.muteAllNotifications);
  const fullScreenCallsEnabled = usePrivacyStore((s) => s.fullScreenCallsEnabled);
  const appPreset = usePrivacyStore((s) => s.appPreset);
  const lockToNotesDisguise = usePrivacyStore((s) => s.lockToNotesDisguise);
  const installedInfo = useUpdateStore((s) => s.installedInfo);
  const updateAvailable = useUpdateStore((s) => s.updateAvailable);
  const latestRelease = useUpdateStore((s) => s.latestRelease);
  const checkingUpdates = useUpdateStore((s) => s.checking);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const loadInstalledInfo = useUpdateStore((s) => s.loadInstalledInfo);

  useEffect(() => {
    loadInstalledInfo();
  }, [loadInstalledInfo]);

  const privacySummaryParts: string[] = [];
  if (protectScreenshots) privacySummaryParts.push('Screenshots blocked');
  if (Platform.OS === 'android' && biometricsEnabled) privacySummaryParts.push('App lock on');
  if (hideActiveStatus) privacySummaryParts.push('Status hidden');
  const privacySubtitle =
    privacySummaryParts.length > 0
      ? privacySummaryParts.join(' • ')
      : 'Lock, visibility, email & auto-clear';

  const notificationsSubtitle = muteAllNotifications
    ? 'All notifications muted'
    : Platform.OS === 'android' && fullScreenCallsEnabled
    ? 'Alerts on • Full-screen incoming calls'
    : 'Message & incoming call alerts';

  const formattedThemeName =
    themeName === 'auto'
      ? `System Auto (${theme.name})`
      : THEMES[themeName]?.name || themeName.charAt(0).toUpperCase() + themeName.slice(1);
  const presetLabel = PRESET_LABELS[appPreset] || 'Chatter';

  const handleLogoutPress = () => {
    showAlert('Confirm Log Out', 'Are you sure you want to sign out of your account?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Sign Out',
        style: 'destructive',
        onPress: () => logOut(),
      },
    ]);
  };

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: theme.base100 }]}
      edges={['top', 'left', 'right']}
    >
      <TabBlurContainer ref={Platform.OS === 'android' ? undefined : tabBlurTarget} style={styles.container}>
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: Math.max(insets.bottom, 12) + 96 },
          ]}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.header}>
            <Text style={[styles.title, { color: theme.baseContent }]}>Settings</Text>
          </View>

          {/* Elevated Profile Card */}
          <SpringPressable
            scaleTo={0.98}
            haptic="light"
            onPress={() => router.push('/settings/profile' as any)}
            style={[
              styles.profileCard,
              {
                backgroundColor: theme.surfaceRaised,
                boxShadow: theme.shadowLevel1,
              },
            ]}
          >
            <Avatar uri={authUser?.profilePic} size={60} showOnline isOnline />
            <View style={styles.profileInfo}>
              <Text style={[styles.profileName, { color: theme.baseContent }]} numberOfLines={1}>
                {authUser?.fullName || 'User'}
              </Text>
              <Text
                style={[styles.profileSubtitle, { color: theme.baseContentMuted }]}
                numberOfLines={1}
              >
                {authUser?.email || 'Manage photo, name & account info'}
              </Text>
            </View>
            <View
              style={[
                styles.profileChevronWrap,
                { backgroundColor: theme.cardSurface, boxShadow: theme.shadowLevel1 },
              ]}
            >
              <ChevronRight size={18} color={theme.baseContentMuted} />
            </View>
          </SpringPressable>

          {/* Account, Privacy & Notifications */}
          <SettingsSection label="Account & Privacy" theme={theme}>
            <SettingsActionRow
              title="Profile"
              subtitle="Photo, display name, email & stats"
              onPress={() => router.push('/settings/profile' as any)}
              theme={theme}
            />
            <SettingsActionRow
              title="Privacy"
              subtitle={privacySubtitle}
              onPress={() => router.push('/settings/privacy' as any)}
              showDivider
              theme={theme}
            />
            <SettingsActionRow
              title="Notifications & Calls"
              subtitle={notificationsSubtitle}
              onPress={() => router.push('/settings/notifications' as any)}
              showDivider
              theme={theme}
            />
          </SettingsSection>

          {/* Appearance & Disguise */}
          <SettingsSection label="Appearance" theme={theme}>
            <SettingsActionRow
              title="Themes"
              subtitle={`${formattedThemeName} • Liquid Glass preview`}
              onPress={() => router.push('/settings/themes' as any)}
              theme={theme}
            />
            {Platform.OS === 'android' && (
              <SettingsActionRow
                title="App Name & Icon"
                subtitle={`Launcher icon: ${presetLabel}`}
                onPress={() => router.push('/settings/app-icon' as any)}
                showDivider
                theme={theme}
              />
            )}
            {Platform.OS === 'android' && appPreset === 'notes' && (
              <SettingsActionRow
                title="Switch Back to Notes Screen"
                subtitle="Lock Chatter behind Notes disguise now"
                onPress={lockToNotesDisguise}
                showDivider
                theme={theme}
              />
            )}
          </SettingsSection>

          {/* App Updates & Account Session */}
          <SettingsSection label="App & Session" theme={theme}>
            {Platform.OS === 'android' && (
              <SettingsActionRow
                title="App Updates"
                subtitle={
                  updateAvailable && latestRelease?.versionName
                    ? `Installed v${installedInfo?.versionName || '1.0.0'} • v${latestRelease.versionName} ready`
                    : `Installed v${installedInfo?.versionName || '1.0.0'} (Build ${installedInfo?.versionCode || 1})`
                }
                onPress={() => checkForUpdates({ manual: true })}
                rightElement={
                  <SpringPressable
                    scaleTo={0.94}
                    disabled={checkingUpdates}
                    onPress={() => checkForUpdates({ manual: true })}
                    style={[
                      styles.updateCheckBtn,
                      {
                        backgroundColor: theme.ink,
                        boxShadow: theme.shadowLevel1,
                        opacity: checkingUpdates ? 0.7 : 1,
                      },
                    ]}
                  >
                    {checkingUpdates ? (
                      <ActivityIndicator size="small" color={theme.inkContent} />
                    ) : (
                      <RefreshCw size={13} color={theme.inkContent} />
                    )}
                    <Text style={[styles.updateCheckText, { color: theme.inkContent }]}>
                      {checkingUpdates ? 'Checking' : 'Check'}
                    </Text>
                  </SpringPressable>
                }
                theme={theme}
              />
            )}
            <SettingsActionRow
              title="Log Out"
              titleColor={theme.error}
              subtitle="Sign out of this device"
              onPress={handleLogoutPress}
              showDivider={Platform.OS === 'android'}
              showChevron={false}
              theme={theme}
            />
          </SettingsSection>

          <Text style={[styles.footerVersion, { color: theme.baseContentMuted }]}>
            Chatter {installedInfo?.versionName ? `v${installedInfo.versionName}` : ''}
          </Text>
        </ScrollView>
      </TabBlurContainer>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 110, // Room for floating bottom tab dock
    gap: 18,
  },
  header: {
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  title: {
    fontSize: 30,
    fontWeight: '800',
    letterSpacing: -0.7,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 24,
    paddingHorizontal: 15,
    paddingVertical: 15,
    gap: 14,
  },
  profileInfo: {
    flex: 1,
    minWidth: 0,
  },
  profileName: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  profileSubtitle: {
    fontSize: 13,
    marginTop: 3,
  },
  profileChevronWrap: {
    width: 34,
    height: 34,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  updateCheckBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    paddingVertical: 7,
    borderRadius: 16,
  },
  updateCheckText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  footerVersion: {
    textAlign: 'center',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
});
