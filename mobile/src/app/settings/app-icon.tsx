import React from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { BookOpen, Calculator, Check, FileText, MessageCircle } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useToastStore } from '../../store/useToastStore';
import { AppLauncherPresetId } from '../../lib/callAudio';
import { SettingsScreenShell } from '../../components/settings/SettingsComponents';

export const APP_PRESETS: Array<{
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

export default function AppIconSettingsScreen() {
  const { theme } = useThemeStore();
  const { appPreset, setAppPreset, lockToNotesDisguise } = usePrivacyStore();
  const { showToast } = useToastStore();

  const handleSelectAppPreset = (presetId: AppLauncherPresetId, label: string) => {
    if (presetId === appPreset) return;
    const body =
      presetId === 'notes'
        ? 'Switch launcher appearance to "Notes"? The whole app will turn into a local Google Keep-style Notes app. Tap the three-dot menu (⋮) → About inside Notes to unlock Chatter.'
        : `Switch launcher appearance to "${label}"? Your launcher may take a few seconds to update the home screen icon.`;
    Alert.alert('Change App Icon & Name', body, [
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
    ]);
  };

  return (
    <SettingsScreenShell
      title="App Name & Icon"
      subtitle="Choose how Chatter appears on your home screen"
    >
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
                  backgroundColor: theme.surfaceRaised,
                  boxShadow: theme.shadowLevel1,
                  borderColor: selected ? theme.primary : 'transparent',
                  borderWidth: selected ? 2 : 0,
                },
              ]}
            >
              <View style={[styles.presetBadge, { backgroundColor: preset.color }]}>
                <IconComp size={20} color="#ffffff" />
              </View>
              <Text style={[styles.presetLabel, { color: theme.baseContent }]} numberOfLines={1}>
                {preset.label}
              </Text>
              {selected && (
                <View style={[styles.presetCheck, { backgroundColor: theme.primary }]}>
                  <Check size={11} color={theme.primaryContent} strokeWidth={3} />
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
            styles.banner,
            {
              backgroundColor: theme.primary + '16',
              borderColor: theme.primary + '44',
            },
          ]}
        >
          <Text style={[styles.bannerText, { color: theme.primary }]}>
            Notes Disguise Active — Tap here to return to Notes screen now (use ⋮ → About to reopen Chatter).
          </Text>
        </TouchableOpacity>
      )}
    </SettingsScreenShell>
  );
}

const styles = StyleSheet.create({
  presetGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 10,
  },
  presetCard: {
    width: '48.3%',
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    position: 'relative',
  },
  presetBadge: {
    width: 38,
    height: 38,
    borderRadius: 11,
    justifyContent: 'center',
    alignItems: 'center',
  },
  presetLabel: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
  },
  presetCheck: {
    width: 20,
    height: 20,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  banner: {
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  bannerText: {
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 19,
  },
});
