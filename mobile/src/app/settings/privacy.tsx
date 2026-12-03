import React from 'react';
import { Alert, Platform } from 'react-native';
import {
  Clock,
  EyeOff,
  Lock,
  Mail,
  ShieldCheck,
  Trash2,
  UserX,
} from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useToastStore } from '../../store/useToastStore';
import {
  authenticateBiometricsAsync,
  canAuthenticateBiometrics,
} from '../../lib/callAudio';
import {
  SettingsScreenShell,
  SettingsSection,
  SettingToggleRow,
} from '../../components/settings/SettingsComponents';

export default function PrivacySettingsScreen() {
  const { theme } = useThemeStore();
  const {
    protectScreenshots,
    setProtectScreenshots,
    biometricsEnabled,
    setBiometricsEnabled,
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
  } = usePrivacyStore();
  const { showToast } = useToastStore();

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

  const handleToggleHideEmail = async (nextValue: boolean) => {
    await setHideEmail(nextValue);
    showToast(
      nextValue ? 'Your email address is now hidden from others' : 'Your email address is visible',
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

  return (
    <SettingsScreenShell title="Privacy" subtitle="Visibility, lock & chat protection">
      <SettingsSection label="Security & Lock" theme={theme}>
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
      </SettingsSection>

      <SettingsSection label="Who Can See My Info" theme={theme}>
        <SettingToggleRow
          icon={<EyeOff size={20} color={theme.primary} />}
          title="Hide Active Status"
          description="Hide your online indicator from others (you still see theirs)."
          value={hideActiveStatus}
          onValueChange={handleToggleHideActive}
          theme={theme}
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
      </SettingsSection>

      {Platform.OS === 'android' && (
        <SettingsSection label="Automatic Cleanup" theme={theme}>
          <SettingToggleRow
            icon={
              <Trash2 size={20} color={autoClearChatsOnClose ? theme.error : theme.primary} />
            }
            iconBg={autoClearChatsOnClose ? theme.error + '1f' : undefined}
            title="Auto-Clear Chats on Close"
            description="Automatically clear all cloud and device chats when closing Chatter."
            value={autoClearChatsOnClose}
            onValueChange={handleToggleAutoClearChats}
            theme={theme}
          />
        </SettingsSection>
      )}
    </SettingsScreenShell>
  );
}
