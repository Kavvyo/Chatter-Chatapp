import React, { useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  Bell,
  BookOpen,
  Calculator,
  Check,
  FileText,
  MessageCircle,
  Phone,
  RefreshCw,
} from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { usePrivacyStore } from '../../store/usePrivacyStore';
import { useToastStore } from '../../store/useToastStore';
import { AppLauncherPresetId } from '../../lib/callAudio';
import {
  NOTES_CALL_NOTIFICATION_VARIANTS,
  NOTES_MESSAGE_NOTIFICATION_VARIANTS,
} from '../../lib/notifications';
import {
  SettingToggleRow,
  SettingsScreenShell,
  SettingsSection,
} from '../../components/settings/SettingsComponents';
import { SpringPressable } from '../../components/ui/LiquidPrimitives';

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
  const {
    appPreset,
    setAppPreset,
    lockToNotesDisguise,
    disguiseNotificationsAsNotes,
    setDisguiseNotificationsAsNotes,
    disguiseCallsAsNotes,
    setDisguiseCallsAsNotes,
    muteAllNotifications,
  } = usePrivacyStore();
  const { showToast } = useToastStore();

  const [previewKind, setPreviewKind] = useState<'message' | 'call'>('message');
  const [msgSampleIdx, setMsgSampleIdx] = useState(0);
  const [callSampleIdx, setCallSampleIdx] = useState(0);

  const isNotesPreset = appPreset === 'notes';
  const showNotesMsgPreview = disguiseNotificationsAsNotes;
  const showNotesCallPreview = disguiseCallsAsNotes;
  const activeMsgSample =
    NOTES_MESSAGE_NOTIFICATION_VARIANTS[msgSampleIdx % NOTES_MESSAGE_NOTIFICATION_VARIANTS.length];
  const activeCallSample =
    NOTES_CALL_NOTIFICATION_VARIANTS[callSampleIdx % NOTES_CALL_NOTIFICATION_VARIANTS.length];

  const handleCyclePreview = () => {
    if (previewKind === 'call') {
      setCallSampleIdx((prev) => (prev + 1) % NOTES_CALL_NOTIFICATION_VARIANTS.length);
    } else {
      setMsgSampleIdx((prev) => (prev + 1) % NOTES_MESSAGE_NOTIFICATION_VARIANTS.length);
    }
  };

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

      {isNotesPreset && (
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

      <View style={styles.sectionSpacer}>
        <SettingsSection label="Notes Privacy Notifications" theme={theme}>
          {!isNotesPreset && (
            <View
              style={[
                styles.statusStrip,
                {
                  backgroundColor: theme.surfaceRaised,
                  borderBottomColor: theme.hairline,
                  borderBottomWidth: StyleSheet.hairlineWidth,
                },
              ]}
            >
              <Bell size={14} color={theme.baseContentMuted} />
              <Text style={[styles.statusStripText, { color: theme.baseContentMuted }]}>
                Active whenever the Notes icon & disguise preset is selected above.
              </Text>
            </View>
          )}

          <SettingToggleRow
            title="Notes-style message notifications"
            description="Show incoming texts and voice notes as varied Notes updates instead of sender names or message content."
            value={disguiseNotificationsAsNotes}
            onValueChange={setDisguiseNotificationsAsNotes}
            theme={theme}
          />

          <View style={[styles.insetDivider, { backgroundColor: theme.hairline }]} />

          <View style={styles.callModeRow}>
            <View style={styles.callModeHeader}>
              <View style={styles.callModeTextWrap}>
                <Text style={[styles.callModeTitle, { color: theme.baseContent }]}>
                  Receive call notifications as
                </Text>
                <Text style={[styles.callModeDesc, { color: theme.baseContentMuted }]}>
                  {disguiseCallsAsNotes
                    ? 'Incoming & missed calls show discreetly as varied Notes reminders when locked or inside Notes.'
                    : 'Incoming & missed calls appear as standard Call notifications with caller details and ringtone.'}
                </Text>
              </View>
            </View>

            <View
              style={[
                styles.segmentedTrack,
                {
                  backgroundColor: theme.surfaceRaised,
                  borderColor: theme.hairline,
                },
              ]}
            >
              <SpringPressable
                onPress={() => setDisguiseCallsAsNotes(false)}
                scaleTo={0.97}
                haptic="light"
                style={[
                  styles.segmentBtn,
                  !disguiseCallsAsNotes && {
                    backgroundColor: theme.primary,
                  },
                ]}
              >
                <Phone
                  size={14}
                  color={!disguiseCallsAsNotes ? '#ffffff' : theme.baseContentMuted}
                  strokeWidth={2.2}
                />
                <Text
                  style={[
                    styles.segmentLabel,
                    { color: !disguiseCallsAsNotes ? '#ffffff' : theme.baseContent },
                  ]}
                >
                  Call Notification
                </Text>
              </SpringPressable>

              <SpringPressable
                onPress={() => setDisguiseCallsAsNotes(true)}
                scaleTo={0.97}
                haptic="light"
                style={[
                  styles.segmentBtn,
                  disguiseCallsAsNotes && {
                    backgroundColor: '#f59e0b',
                  },
                ]}
              >
                <FileText
                  size={14}
                  color={disguiseCallsAsNotes ? '#ffffff' : theme.baseContentMuted}
                  strokeWidth={2.2}
                />
                <Text
                  style={[
                    styles.segmentLabel,
                    { color: disguiseCallsAsNotes ? '#ffffff' : theme.baseContent },
                  ]}
                >
                  Notes Notification
                </Text>
              </SpringPressable>
            </View>
          </View>
        </SettingsSection>
      </View>

      <SettingsSection label="Notification Preview" theme={theme}>
        <View style={styles.previewContainer}>
          <View style={styles.previewToolbar}>
            <View
              style={[
                styles.previewTabs,
                { backgroundColor: theme.surfaceRaised, borderColor: theme.hairline },
              ]}
            >
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={() => setPreviewKind('message')}
                style={[
                  styles.previewTab,
                  previewKind === 'message' && {
                    backgroundColor: theme.cardSurface,
                    boxShadow: theme.shadowLevel1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.previewTabText,
                    {
                      color:
                        previewKind === 'message' ? theme.baseContent : theme.baseContentMuted,
                    },
                  ]}
                >
                  Message
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={() => setPreviewKind('call')}
                style={[
                  styles.previewTab,
                  previewKind === 'call' && {
                    backgroundColor: theme.cardSurface,
                    boxShadow: theme.shadowLevel1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.previewTabText,
                    { color: previewKind === 'call' ? theme.baseContent : theme.baseContentMuted },
                  ]}
                >
                  Call
                </Text>
              </TouchableOpacity>
            </View>

            {(previewKind === 'message' ? showNotesMsgPreview : showNotesCallPreview) && (
              <SpringPressable
                onPress={handleCyclePreview}
                scaleTo={0.95}
                haptic="light"
                style={[
                  styles.shuffleBtn,
                  { backgroundColor: theme.surfaceRaised, borderColor: theme.hairline },
                ]}
              >
                <RefreshCw size={12} color={theme.baseContentMuted} strokeWidth={2.2} />
                <Text style={[styles.shuffleBtnText, { color: theme.baseContentMuted }]}>
                  Next text
                </Text>
              </SpringPressable>
            )}
          </View>

          {(() => {
            const isMessagePreview = previewKind === 'message';
            const isDisguised = isMessagePreview ? showNotesMsgPreview : showNotesCallPreview;
            const headerApp = isDisguised ? 'Notes' : 'Chatter';
            const badgeColor = isDisguised ? '#f59e0b' : '#10b981';
            const notifTitle = isDisguised
              ? isMessagePreview
                ? activeMsgSample.title
                : activeCallSample.title
              : 'Alex Mercer';
            const notifBody = isDisguised
              ? isMessagePreview
                ? activeMsgSample.body
                : activeCallSample.body
              : isMessagePreview
                ? 'Hey, are you free in 5 mins?'
                : 'Incoming voice call';

            return (
              <TouchableOpacity
                activeOpacity={isDisguised ? 0.85 : 1}
                onPress={isDisguised ? handleCyclePreview : undefined}
                style={[
                  styles.osBannerCard,
                  {
                    backgroundColor: theme.surfaceRaised,
                    borderColor: theme.hairline,
                  },
                ]}
              >
                <View style={styles.osBannerTop}>
                  <View style={[styles.osMiniIcon, { backgroundColor: badgeColor }]}>
                    {isDisguised ? (
                      <FileText size={11} color="#ffffff" strokeWidth={2.5} />
                    ) : isMessagePreview ? (
                      <MessageCircle size={11} color="#ffffff" strokeWidth={2.5} />
                    ) : (
                      <Phone size={11} color="#ffffff" strokeWidth={2.5} />
                    )}
                  </View>
                  <Text style={[styles.osAppName, { color: theme.baseContentMuted }]}>
                    {headerApp} · now
                  </Text>
                </View>

                <View style={styles.osBannerBodyRow}>
                  <View style={styles.osBannerTextCol}>
                    <Text style={[styles.osTitle, { color: theme.baseContent }]} numberOfLines={1}>
                      {notifTitle}
                    </Text>
                    <Text
                      style={[styles.osBody, { color: theme.baseContentMuted }]}
                      numberOfLines={2}
                    >
                      {notifBody}
                    </Text>
                  </View>

                  <View style={[styles.osLargeIcon, { backgroundColor: badgeColor }]}>
                    {isDisguised ? (
                      <FileText size={20} color="#ffffff" strokeWidth={2.2} />
                    ) : isMessagePreview ? (
                      <MessageCircle size={20} color="#ffffff" strokeWidth={2.2} />
                    ) : (
                      <Phone size={20} color="#ffffff" strokeWidth={2.2} />
                    )}
                  </View>
                </View>

                {!isMessagePreview && !isDisguised && (
                  <View style={styles.osCallActions}>
                    <View style={[styles.osCallPill, { backgroundColor: '#ef444418' }]}>
                      <Text style={[styles.osCallPillText, { color: '#ef4444' }]}>Decline</Text>
                    </View>
                    <View style={[styles.osCallPill, { backgroundColor: '#10b98118' }]}>
                      <Text style={[styles.osCallPillText, { color: '#10b981' }]}>Answer</Text>
                    </View>
                  </View>
                )}
              </TouchableOpacity>
            );
          })()}

          <Text style={[styles.previewFootnote, { color: theme.baseContentMuted }]}>
            {muteAllNotifications
              ? 'All notifications are currently muted in Settings → Notifications.'
              : isNotesPreset
                ? 'Live preview matches what appears on your lock screen & notification shade. Tap the preview or "Next text" to sample rotating Notes copy.'
                : 'Preview reflects your settings above. Apply the Notes icon preset to activate Notes disguise on notifications.'}
          </Text>
        </View>
      </SettingsSection>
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
  sectionSpacer: {
    marginTop: 18,
  },
  statusStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  statusStripText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 16,
  },
  callModeRow: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  callModeHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  callModeTextWrap: {
    flex: 1,
    gap: 3,
  },
  callModeTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  callModeDesc: {
    fontSize: 12.5,
    lineHeight: 17.5,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderRadius: 12,
    padding: 4,
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 10,
  },
  segmentLabel: {
    fontSize: 13,
    fontWeight: '700',
  },
  previewContainer: {
    padding: 16,
    gap: 12,
  },
  previewToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  previewTabs: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 3,
    borderWidth: StyleSheet.hairlineWidth,
  },
  previewTab: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 7,
  },
  previewTabText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  shuffleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
  },
  shuffleBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  osBannerCard: {
    borderRadius: 16,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  osBannerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  osMiniIcon: {
    width: 18,
    height: 18,
    borderRadius: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  osAppName: {
    fontSize: 12,
    fontWeight: '600',
  },
  osBannerBodyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  osBannerTextCol: {
    flex: 1,
    gap: 2,
  },
  osTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  osBody: {
    fontSize: 13.5,
    lineHeight: 18,
  },
  osLargeIcon: {
    width: 40,
    height: 40,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  osCallActions: {
    flexDirection: 'row',
    gap: 8,
    paddingTop: 4,
  },
  osCallPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
  },
  osCallPillText: {
    fontSize: 12.5,
    fontWeight: '700',
  },
  previewFootnote: {
    fontSize: 12,
    lineHeight: 17,
  },
});
