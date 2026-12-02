import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  TextInput,
  Switch,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  Send,
  Check,
  ShieldCheck,
  Lock,
  PhoneCall,
  EyeOff,
  Clock,
  UserX,
  MessageCircle,
  FileText,
  Calculator,
  BookOpen,
  DownloadCloud,
  RefreshCw,
  BellOff,
  Mail,
  Trash2,
} from 'lucide-react-native';
import { THEMES, ThemeColors } from '../../constants/themes';
import { useThemeStore } from '../../store/useThemeStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useToastStore } from '../../store/useToastStore';
import { useUpdateStore } from '../../store/useUpdateStore';
import { markExternalActivityOpen } from '../../lib/callPush';
import {
  AppLauncherPresetId,
  authenticateBiometricsAsync,
  canAuthenticateBiometrics,
  canDrawOverlays,
  canUseFullScreenIntent,
  openFullScreenIntentSettings,
  openOverlaySettings,
} from '../../lib/callAudio';

const APP_PRESETS: Array<{
  id: AppLauncherPresetId;
  label: string;
  color: string;
  Icon: React.ComponentType<{ size?: number; color?: string }>;
}> = [
  { id: 'chatter', label: 'Chatter', color: '#10b981', Icon: MessageCircle },
  { id: 'notes', label: 'Notes', color: '#f59e0b', Icon: FileText },
  { id: 'calculator', label: 'Calculator', color: '#3b82f6', Icon: Calculator },
  { id: 'study', label: 'Study', color: '#8b5cf6', Icon: BookOpen },
];

interface SettingToggleRowProps {
  icon: React.ReactNode;
  title: string;
  description: string;
  value: boolean;
  onValueChange: (val: boolean) => void;
  theme: ThemeColors;
  showDivider?: boolean;
}

const SettingToggleRow: React.FC<SettingToggleRowProps> = ({
  icon,
  title,
  description,
  value,
  onValueChange,
  theme,
  showDivider = false,
}) => (
  <View
    style={[
      styles.privacyRow,
      showDivider && {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.base300,
        paddingTop: 12,
        marginTop: 12,
      },
    ]}
  >
    <View style={[styles.privacyIconWrap, { backgroundColor: theme.primary + '1f' }]}>
      {icon}
    </View>
    <View style={styles.privacyTextWrap}>
      <Text style={[styles.privacyTitle, { color: theme.baseContent }]}>{title}</Text>
      <Text style={[styles.privacyDesc, { color: theme.baseContentMuted }]}>{description}</Text>
    </View>
    <Switch
      value={value}
      onValueChange={onValueChange}
      trackColor={{
        false: theme.base300,
        true: theme.primary + '88',
      }}
      thumbColor={value ? theme.primary : '#f4f4f5'}
    />
  </View>
);

export default function SettingsTab() {
  const { theme, themeName, setTheme } = useThemeStore();
  const {
    protectScreenshots,
    setProtectScreenshots,
    biometricsEnabled,
    setBiometricsEnabled,
    fullScreenCallsEnabled,
    setFullScreenCalls,
    hideActiveStatus,
    setHideActiveStatus,
    hideLastSeen,
    setHideLastSeen,
    isPublic,
    setIsPublic,
    hideEmail,
    setHideEmail,
    autoClearChatsOnClose,
    setAutoClearChatsOnClose,
    muteAllNotifications,
    setMuteAllNotifications,
    appPreset,
    setAppPreset,
    lockToNotesDisguise,
  } = usePrivacyStore();
  const { showToast } = useToastStore();
  const {
    installedInfo,
    updateAvailable,
    latestRelease,
    checking: checkingUpdates,
    checkForUpdates,
    loadInstalledInfo,
  } = useUpdateStore();
  const [hasFullScreenPermission, setHasFullScreenPermission] = useState(() =>
    canUseFullScreenIntent()
  );
  const [hasOverlayPermission, setHasOverlayPermission] = useState(() =>
    canDrawOverlays()
  );

  useEffect(() => {
    loadInstalledInfo();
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

  const themeKeys = Object.keys(THEMES);

  const handleSelectTheme = (key: string) => {
    setTheme(key as any);
    showToast(`Theme changed to ${key.charAt(0).toUpperCase() + key.slice(1)}`, 'info');
  };

  const handleToggleScreenshots = async (nextValue: boolean) => {
    await setProtectScreenshots(nextValue);
    showToast(
      nextValue
        ? 'Others are now blocked from screenshotting your chats & calls'
        : 'Others can now take screenshots in chats & calls with you',
      'info'
    );
  };

  const handleToggleBiometrics = async (nextValue: boolean) => {
    if (nextValue) {
      if (!canAuthenticateBiometrics()) {
        showToast('No screen lock or biometrics configured on this device', 'error');
        return;
      }
      const verified = await authenticateBiometricsAsync(
        'Enable App Lock',
        'Verify your biometrics or PIN to enable Chatter app lock'
      );
      if (!verified) {
        showToast('Authentication cancelled', 'info');
        return;
      }
      await setBiometricsEnabled(true);
      showToast('Biometric app lock enabled', 'success');
    } else {
      await setBiometricsEnabled(false);
      showToast('Biometric app lock disabled', 'info');
    }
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

  const handleToggleHideActive = async (nextValue: boolean) => {
    await setHideActiveStatus(nextValue);
    showToast(
      nextValue ? 'Your active status is now hidden' : 'Your active status is visible',
      'info'
    );
  };

  const handleToggleHideLastSeen = async (nextValue: boolean) => {
    await setHideLastSeen(nextValue);
    showToast(
      nextValue ? 'Your last seen timestamp is hidden' : 'Your last seen is visible',
      'info'
    );
  };

  const handleToggleHideFromSearch = async (hideFromPublic: boolean) => {
    await setIsPublic(!hideFromPublic);
    showToast(
      hideFromPublic
        ? 'Hidden from Find People & public search'
        : 'Visible in Find People & public search',
      'info'
    );
  };

  const handleToggleHideEmail = async (nextValue: boolean) => {
    await setHideEmail(nextValue);
    showToast(
      nextValue ? 'Your email address is now hidden from others' : 'Your email address is visible',
      'info'
    );
  };

  const handleToggleMuteAllNotifications = async (nextValue: boolean) => {
    await setMuteAllNotifications(nextValue);
    showToast(
      nextValue
        ? 'All message and call notifications are turned off'
        : 'Message and call notifications enabled',
      'info'
    );
  };

  const handleToggleAutoClearChats = async (nextValue: boolean) => {
    if (!nextValue) {
      await setAutoClearChatsOnClose(false);
      showToast('Auto-clear chats on app close turned off', 'info');
      return;
    }

    Alert.alert(
      'Auto-Clear Chats on Close',
      'Whenever you close Chatter, all cloud and device chat messages will be automatically deleted. Enable this feature?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Enable',
          style: 'destructive',
          onPress: async () => {
            await setAutoClearChatsOnClose(true);
            showToast('Chats will auto-clear whenever you close Chatter', 'success');
          },
        },
      ]
    );
  };

  const handleSelectAppPreset = (presetId: AppLauncherPresetId, label: string) => {
    if (presetId === appPreset) return;
    const body =
      presetId === 'notes'
        ? 'Switch launcher appearance to "Notes"? The whole app will turn into a local Google Keep-style Notes app. Tap the three-dot menu (⋮) → About inside Notes to unlock Chatter.'
        : `Switch launcher appearance to "${label}"? Your launcher may take a few seconds to update the home screen icon.`;
    Alert.alert(
      'Change App Icon & Name',
      body,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Apply',
          onPress: () => {
            const ok = setAppPreset(presetId);
            if (ok) {
              if (presetId !== 'notes') {
                showToast(`Launcher set to ${label}`, 'success');
              }
            } else {
              showToast('Could not switch launcher icon preset', 'error');
            }
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['top', 'left', 'right']}>
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Notifications Card */}
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: theme.baseContent }]}>Notifications</Text>
          <Text style={[styles.subtitle, { color: theme.baseContentMuted }]}>
            Control message and incoming call alerts across this account
          </Text>
        </View>

        <View
          style={[
            styles.privacyCard,
            { backgroundColor: theme.base200, borderColor: theme.base300 },
          ]}
        >
          <View style={styles.privacyRow}>
            <View
              style={[
                styles.privacyIconWrap,
                { backgroundColor: muteAllNotifications ? theme.error + '1f' : theme.primary + '1f' },
              ]}
            >
              <BellOff size={20} color={muteAllNotifications ? theme.error : theme.primary} />
            </View>
            <View style={styles.privacyTextWrap}>
              <Text style={[styles.privacyTitle, { color: theme.baseContent }]}>
                Turn Off All Notifications
              </Text>
              <Text style={[styles.privacyDesc, { color: theme.baseContentMuted }]}>
                Silence all message notifications and incoming call alerts & popups.
              </Text>
            </View>
            <TouchableOpacity
              activeOpacity={0.8}
              onPress={() => handleToggleMuteAllNotifications(!muteAllNotifications)}
              style={[
                styles.updateCheckBtn,
                {
                  backgroundColor: muteAllNotifications ? theme.error : theme.base300,
                },
              ]}
            >
              <Text
                style={[
                  styles.updateCheckText,
                  { color: muteAllNotifications ? '#ffffff' : theme.baseContent },
                ]}
              >
                {muteAllNotifications ? 'Muted' : 'Turn Off'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Privacy & Calls */}
        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: theme.baseContent }]}>Privacy & Calls</Text>
          <Text style={[styles.subtitle, { color: theme.baseContentMuted }]}>
            Security, lock, visibility, and incoming call behavior
          </Text>
        </View>

        <View
          style={[
            styles.privacyCard,
            { backgroundColor: theme.base200, borderColor: theme.base300 },
          ]}
        >
          <SettingToggleRow
            icon={<ShieldCheck size={20} color={theme.primary} />}
            title="Screenshot Protection"
            description="Prevent others from taking screenshots of your chats & calls."
            value={protectScreenshots}
            onValueChange={handleToggleScreenshots}
            theme={theme}
          />

          {Platform.OS === 'android' && (
            <SettingToggleRow
              icon={<Lock size={20} color={theme.primary} />}
              title="Biometric App Lock"
              description="Require fingerprint, face, or device PIN every time Chatter opens."
              value={biometricsEnabled}
              onValueChange={handleToggleBiometrics}
              theme={theme}
              showDivider
            />
          )}

          {Platform.OS === 'android' && (
            <>
              <SettingToggleRow
                icon={<PhoneCall size={20} color={theme.primary} />}
                title="Full-Screen Incoming Calls"
                description="Show incoming call screen over other apps and on lockscreen."
                value={fullScreenCallsEnabled}
                onValueChange={handleToggleFullScreenCalls}
                theme={theme}
                showDivider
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
            </>
          )}

          <SettingToggleRow
            icon={<EyeOff size={20} color={theme.primary} />}
            title="Hide Active Status"
            description="Hide your online indicator from others (you still see theirs)."
            value={hideActiveStatus}
            onValueChange={handleToggleHideActive}
            theme={theme}
            showDivider
          />

          <SettingToggleRow
            icon={<Clock size={20} color={theme.primary} />}
            title="Hide Last Seen"
            description="Hide when you were last active (you still see others' last seen)."
            value={hideLastSeen}
            onValueChange={handleToggleHideLastSeen}
            theme={theme}
            showDivider
          />

          <SettingToggleRow
            icon={<Mail size={20} color={theme.primary} />}
            title="Hide Email"
            description="Hide your email address from other users in Find People & Friends."
            value={hideEmail}
            onValueChange={handleToggleHideEmail}
            theme={theme}
            showDivider
          />

          <SettingToggleRow
            icon={<UserX size={20} color={theme.primary} />}
            title="Hide from Find People"
            description="Keep yourself hidden from public search & Find People (friends unaffected)."
            value={!isPublic}
            onValueChange={handleToggleHideFromSearch}
            theme={theme}
            showDivider
          />

          {Platform.OS === 'android' && (
            <SettingToggleRow
              icon={<Trash2 size={20} color={autoClearChatsOnClose ? theme.error : theme.primary} />}
              title="Auto-Clear Chats on Close"
              description="Automatically clear all cloud and device chats when closing Chatter."
              value={autoClearChatsOnClose}
              onValueChange={handleToggleAutoClearChats}
              theme={theme}
              showDivider
            />
          )}
        </View>

        {/* Launcher Icon & Name Presets */}
        {Platform.OS === 'android' && (
          <>
            <View style={styles.sectionHeader}>
              <Text style={[styles.sectionTitle, { color: theme.baseContent }]}>
                App Name & Icon
              </Text>
              <Text style={[styles.subtitle, { color: theme.baseContentMuted }]}>
                Choose how Chatter appears on your home screen & launcher
              </Text>
            </View>

            <View style={styles.presetGrid}>
              {APP_PRESETS.map((preset) => {
                const selected = appPreset === preset.id;
                const IconComp = preset.Icon;
                return (
                  <TouchableOpacity
                    key={preset.id}
                    activeOpacity={0.8}
                    onPress={() => handleSelectAppPreset(preset.id, preset.label)}
                    style={[
                      styles.presetCard,
                      {
                        backgroundColor: theme.base200,
                        borderColor: selected ? theme.primary : theme.base300,
                        borderWidth: selected ? 2 : 1,
                      },
                    ]}
                  >
                    <View style={[styles.presetBadge, { backgroundColor: preset.color }]}>
                      <IconComp size={18} color="#ffffff" />
                    </View>
                    <Text
                      style={[styles.presetLabel, { color: theme.baseContent }]}
                      numberOfLines={1}
                    >
                      {preset.label}
                    </Text>
                    {selected && (
                      <View style={[styles.presetCheck, { backgroundColor: theme.primary }]}>
                        <Check size={10} color={theme.primaryContent} strokeWidth={3} />
                      </View>
                    )}
                  </TouchableOpacity>
                );
              })}
            </View>

            {appPreset === 'notes' && (
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={lockToNotesDisguise}
                style={[
                  styles.permissionBanner,
                  {
                    backgroundColor: theme.primary + '16',
                    borderColor: theme.primary + '44',
                    marginTop: 10,
                    marginBottom: 4,
                  },
                ]}
              >
                <Text style={[styles.permissionBannerText, { color: theme.primary }]}>
                  Notes Disguise Active — Tap here to return to Notes screen now (use ⋮ → About to reopen Chatter).
                </Text>
              </TouchableOpacity>
            )}
          </>
        )}

        {/* App Updates Card (Android) */}
        {Platform.OS === 'android' && (
          <View
            style={[
              styles.privacyCard,
              { backgroundColor: theme.base200, borderColor: theme.base300 },
            ]}
          >
            <View style={styles.privacyRow}>
              <View style={[styles.privacyIconWrap, { backgroundColor: theme.primary + '1f' }]}>
                <DownloadCloud size={20} color={theme.primary} />
              </View>
              <View style={styles.privacyTextWrap}>
                <Text style={[styles.privacyTitle, { color: theme.baseContent }]}>
                  App Updates
                </Text>
                <Text style={[styles.privacyDesc, { color: theme.baseContentMuted }]}>
                  {updateAvailable && latestRelease?.versionName
                    ? `Installed v${installedInfo?.versionName || '1.0.0'} • v${latestRelease.versionName} ready`
                    : `Installed v${installedInfo?.versionName || '1.0.0'} (Build ${installedInfo?.versionCode || 1}) via GitHub Releases`}
                </Text>
              </View>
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
                  <RefreshCw size={14} color={theme.primaryContent} />
                )}
                <Text style={[styles.updateCheckText, { color: theme.primaryContent }]}>
                  {checkingUpdates ? 'Checking' : 'Check'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Theme Header */}
        <View style={styles.header}>
          <Text style={[styles.title, { color: theme.baseContent }]}>Theme</Text>
          <Text style={[styles.subtitle, { color: theme.baseContentMuted }]}>
            Choose a theme for your chat interface
          </Text>
        </View>

        {/* Theme selection grid */}
        <View style={styles.grid}>
          {themeKeys.map((key) => {
            const t: ThemeColors = THEMES[key];
            const isSelected = themeName === key;

            return (
              <TouchableOpacity
                key={key}
                onPress={() => handleSelectTheme(key)}
                style={[
                  styles.themeCard,
                  {
                    backgroundColor: t.base200,
                    borderColor: isSelected ? theme.primary : t.base300,
                    borderWidth: isSelected ? 2 : 1,
                  },
                ]}
                activeOpacity={0.8}
              >
                {/* 4 Swatch Colors */}
                <View style={[styles.swatchContainer, { backgroundColor: t.base100 }]}>
                  <View style={[styles.swatch, { backgroundColor: t.primary }]} />
                  <View style={[styles.swatch, { backgroundColor: t.secondary }]} />
                  <View style={[styles.swatch, { backgroundColor: t.accent }]} />
                  <View style={[styles.swatch, { backgroundColor: t.neutral }]} />
                </View>

                {/* Theme Name */}
                <View style={styles.themeNameRow}>
                  <Text style={[styles.themeName, { color: t.baseContent }]}>
                    {key.charAt(0).toUpperCase() + key.slice(1)}
                  </Text>
                  {isSelected && <Check size={14} color={theme.primary} />}
                </View>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* Live Chat Preview */}
        <View style={styles.previewSection}>
          <Text style={[styles.previewTitle, { color: theme.baseContent }]}>Preview</Text>

          <View
            style={[
              styles.previewContainer,
              { backgroundColor: theme.base200, borderColor: theme.base300 },
            ]}
          >
            {/* Mock Chat Card */}
            <View
              style={[
                styles.mockChat,
                { backgroundColor: theme.base100, borderColor: theme.base300 },
              ]}
            >
              {/* Header */}
              <View
                style={[
                  styles.mockHeader,
                  { borderBottomColor: theme.base300, backgroundColor: theme.base100 },
                ]}
              >
                <View style={[styles.mockAvatar, { backgroundColor: theme.primary }]}>
                  <Text style={[styles.mockAvatarText, { color: theme.primaryContent }]}>J</Text>
                </View>
                <View>
                  <Text style={[styles.mockName, { color: theme.baseContent }]}>John Doe</Text>
                  <Text style={[styles.mockStatus, { color: '#10b981' }]}>Online</Text>
                </View>
              </View>

              {/* Chat Messages */}
              <View style={styles.mockMessages}>
                {/* Incoming Message */}
                <View style={styles.incomingRow}>
                  <View style={[styles.mockBubble, { backgroundColor: theme.base300 }]}>
                    <Text style={[styles.bubbleText, { color: theme.baseContent }]}>
                      Hey! How's it going?
                    </Text>
                    <Text style={[styles.timeText, { color: theme.baseContentMuted }]}>
                      12:00 PM
                    </Text>
                  </View>
                </View>

                {/* Outgoing Message */}
                <View style={styles.outgoingRow}>
                  <View style={[styles.mockBubble, { backgroundColor: theme.primary }]}>
                    <Text style={[styles.bubbleText, { color: theme.primaryContent }]}>
                      I'm doing great! Just working on some new features.
                    </Text>
                    <Text style={[styles.timeText, { color: theme.primaryContent + '90' }]}>
                      12:01 PM
                    </Text>
                  </View>
                </View>
              </View>

              {/* Mock Input Bar */}
              <View
                style={[
                  styles.mockInputBar,
                  { borderTopColor: theme.base300, backgroundColor: theme.base100 },
                ]}
              >
                <TextInput
                  value="This is a preview"
                  editable={false}
                  style={[
                    styles.mockInput,
                    {
                      backgroundColor: theme.base200,
                      color: theme.baseContentMuted,
                      borderColor: theme.base300,
                    },
                  ]}
                />
                <View style={[styles.mockSendBtn, { backgroundColor: theme.primary }]}>
                  <Send size={15} color={theme.primaryContent} />
                </View>
              </View>
            </View>
          </View>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 104,
    gap: 16,
  },
  sectionHeader: {
    paddingTop: 6,
  },
  sectionTitle: {
    fontSize: 24,
    fontWeight: '800',
    marginBottom: 4,
  },
  privacyCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
  },
  privacyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  privacyIconWrap: {
    width: 42,
    height: 42,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  privacyTextWrap: {
    flex: 1,
    gap: 2,
  },
  privacyTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  privacyDesc: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  permissionBanner: {
    marginTop: 10,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  permissionBannerText: {
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
  },
  presetGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  presetCard: {
    flexBasis: '47%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 14,
  },
  presetBadge: {
    width: 34,
    height: 34,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  presetLabel: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
  },
  presetCheck: {
    width: 18,
    height: 18,
    borderRadius: 9,
    justifyContent: 'center',
    alignItems: 'center',
  },
  updateCheckBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
  },
  updateCheckText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  header: {
    paddingVertical: 8,
  },
  title: {
    fontSize: 24,
    fontWeight: '800',
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  themeCard: {
    flexBasis: '30%',
    flexGrow: 1,
    minWidth: 95,
    borderRadius: 12,
    padding: 8,
    gap: 6,
  },
  swatchContainer: {
    flexDirection: 'row',
    height: 28,
    borderRadius: 6,
    padding: 3,
    gap: 3,
  },
  swatch: {
    flex: 1,
    borderRadius: 4,
  },
  themeNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  themeName: {
    fontSize: 11,
    fontWeight: '700',
  },
  previewSection: {
    marginTop: 10,
    gap: 8,
  },
  previewTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  previewContainer: {
    borderRadius: 16,
    padding: 12,
    borderWidth: 1,
  },
  mockChat: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  mockHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    gap: 8,
  },
  mockAvatar: {
    width: 30,
    height: 30,
    borderRadius: 15,
    justifyContent: 'center',
    alignItems: 'center',
  },
  mockAvatarText: {
    fontSize: 12,
    fontWeight: '800',
  },
  mockName: {
    fontSize: 13,
    fontWeight: '700',
  },
  mockStatus: {
    fontSize: 10,
    fontWeight: '500',
  },
  mockMessages: {
    padding: 12,
    gap: 10,
  },
  incomingRow: {
    alignItems: 'flex-start',
  },
  outgoingRow: {
    alignItems: 'flex-end',
  },
  mockBubble: {
    maxWidth: '82%',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  bubbleText: {
    fontSize: 12,
    lineHeight: 16,
  },
  timeText: {
    fontSize: 9,
    marginTop: 4,
    alignSelf: 'flex-end',
  },
  mockInputBar: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 8,
    borderTopWidth: 1,
    gap: 8,
  },
  mockInput: {
    flex: 1,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 12,
  },
  mockSendBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
