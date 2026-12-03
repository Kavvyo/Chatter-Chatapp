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
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import {
  Bell,
  BellOff,
  ChevronRight,
  DownloadCloud,
  FileText,
  Lock,
  LogOut,
  Palette,
  RefreshCw,
  Smartphone,
  User,
} from 'lucide-react-native';
import { useAuthStore } from '../../store/useAuthStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { useUpdateStore } from '../../store/useUpdateStore';
import Avatar from '../../components/ui/Avatar';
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
  const { theme, themeName } = useThemeStore();
  const { authUser, logOut } = useAuthStore();
  const { showAlert } = useToastStore();
  const {
    biometricsEnabled,
    protectScreenshots,
    hideActiveStatus,
    muteAllNotifications,
    fullScreenCallsEnabled,
    appPreset,
    lockToNotesDisguise,
  } = usePrivacyStore();
  const {
    installedInfo,
    updateAvailable,
    latestRelease,
    checking: checkingUpdates,
    checkForUpdates,
    loadInstalledInfo,
  } = useUpdateStore();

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

  const formattedThemeName = themeName.charAt(0).toUpperCase() + themeName.slice(1);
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
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.baseContent }]}>Settings</Text>
        </View>

        {/* WhatsApp-Style Top Profile Summary Card */}
        <TouchableOpacity
          activeOpacity={0.75}
          onPress={() => router.push('/settings/profile' as any)}
          style={[
            styles.profileCard,
            { backgroundColor: theme.base200, borderColor: theme.base300 },
          ]}
        >
          <Avatar uri={authUser?.profilePic} size={58} showOnline isOnline />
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
          <View style={[styles.profileChevronWrap, { backgroundColor: theme.base100 }]}>
            <ChevronRight size={18} color={theme.baseContentMuted} />
          </View>
        </TouchableOpacity>

        {/* Account, Privacy & Notifications */}
        <SettingsSection label="Account & Privacy" theme={theme}>
          <SettingsActionRow
            icon={<User size={19} color={theme.primary} />}
            title="Profile"
            subtitle="Photo, display name, email & stats"
            onPress={() => router.push('/settings/profile' as any)}
            theme={theme}
          />
          <SettingsActionRow
            icon={<Lock size={19} color={theme.primary} />}
            title="Privacy"
            subtitle={privacySubtitle}
            onPress={() => router.push('/settings/privacy' as any)}
            showDivider
            theme={theme}
          />
          <SettingsActionRow
            icon={
              muteAllNotifications ? (
                <BellOff size={19} color={theme.error} />
              ) : (
                <Bell size={19} color={theme.primary} />
              )
            }
            iconBg={muteAllNotifications ? theme.error + '1f' : undefined}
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
            icon={<Palette size={19} color={theme.primary} />}
            title="Themes"
            subtitle={`${formattedThemeName} • Colors & live chat preview`}
            onPress={() => router.push('/settings/themes' as any)}
            theme={theme}
          />
          {Platform.OS === 'android' && (
            <SettingsActionRow
              icon={<Smartphone size={19} color={theme.primary} />}
              title="App Name & Icon"
              subtitle={`Launcher icon: ${presetLabel}`}
              onPress={() => router.push('/settings/app-icon' as any)}
              showDivider
              theme={theme}
            />
          )}
          {Platform.OS === 'android' && appPreset === 'notes' && (
            <SettingsActionRow
              icon={<FileText size={19} color="#f59e0b" />}
              iconBg="#f59e0b1f"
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
              icon={<DownloadCloud size={19} color={theme.primary} />}
              title="App Updates"
              subtitle={
                updateAvailable && latestRelease?.versionName
                  ? `Installed v${installedInfo?.versionName || '1.0.0'} • v${latestRelease.versionName} ready`
                  : `Installed v${installedInfo?.versionName || '1.0.0'} (Build ${installedInfo?.versionCode || 1})`
              }
              onPress={() => checkForUpdates({ manual: true })}
              rightElement={
                <TouchableOpacity
                  activeOpacity={0.8}
                  disabled={checkingUpdates}
                  onPress={() => checkForUpdates({ manual: true })}
                  style={[
                    styles.updateCheckBtn,
                    { backgroundColor: theme.primary, opacity: checkingUpdates ? 0.7 : 1 },
                  ]}
                >
                  {checkingUpdates ? (
                    <ActivityIndicator size="small" color={theme.primaryContent} />
                  ) : (
                    <RefreshCw size={13} color={theme.primaryContent} />
                  )}
                  <Text style={[styles.updateCheckText, { color: theme.primaryContent }]}>
                    {checkingUpdates ? 'Checking' : 'Check'}
                  </Text>
                </TouchableOpacity>
              }
              theme={theme}
            />
          )}
          <SettingsActionRow
            icon={<LogOut size={19} color={theme.error} />}
            iconBg={theme.error + '18'}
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
    fontSize: 28,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  profileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 18,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 14,
    gap: 14,
  },
  profileInfo: {
    flex: 1,
    minWidth: 0,
  },
  profileName: {
    fontSize: 17.5,
    fontWeight: '700',
  },
  profileSubtitle: {
    fontSize: 13,
    marginTop: 3,
  },
  profileChevronWrap: {
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  updateCheckBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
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
