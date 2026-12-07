import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Check, Send } from 'lucide-react-native';
import { THEMES, THEME_KEYS, ThemeColors } from '../../constants/themes';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { triggerHaptic } from '../../lib/callAudio';
import { SpringPressable } from '../../components/ui/LiquidPrimitives';
import { SettingsScreenShell } from '../../components/settings/SettingsComponents';

export default function ThemesSettingsScreen() {
  const { theme, themeName, setTheme } = useThemeStore();
  const { showToast } = useToastStore();
  const manualThemeKeys = THEME_KEYS.filter((k) => k !== 'auto');

  const handleSelectTheme = (key: string) => {
    triggerHaptic('selection');
    setTheme(key);
    const label = key === 'auto' ? 'System Auto' : THEMES[key]?.name || key;
    showToast(`Theme switched to ${label}`, 'info');
  };

  const isAuto = themeName === 'auto';

  return (
    <SettingsScreenShell title="Themes" subtitle="Liquid Glass & surface palette">
      {/* Live Liquid Chat Preview */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>LIVE PREVIEW</Text>
        <View
          style={[
            styles.previewOuter,
            {
              backgroundColor: theme.cardSurface,
              boxShadow: theme.shadowLevel1,
            },
          ]}
        >
          <View style={[styles.mockChat, { backgroundColor: theme.base100 }]}>
            <View style={[styles.mockHeader, { backgroundColor: theme.cardSurface }]}>
              <View style={[styles.mockAvatar, { backgroundColor: theme.primary }]}>
                <Text style={[styles.mockAvatarText, { color: theme.primaryContent }]}>L</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.mockName, { color: theme.baseContent }]}>Liam Rivera</Text>
                <Text style={[styles.mockStatus, { color: theme.accent }]}>Online</Text>
              </View>
            </View>

            <View style={styles.mockMessages}>
              <View style={styles.incomingRow}>
                <View
                  style={[
                    styles.mockBubbleIncoming,
                    {
                      backgroundColor: theme.bubbleIncoming,
                      boxShadow: theme.shadowLevel1,
                    },
                  ]}
                >
                  <Text style={[styles.bubbleText, { color: theme.bubbleIncomingText }]}>
                    Still on for coffee at 4?
                  </Text>
                  <Text style={[styles.timeText, { color: theme.baseContentMuted }]}>11:42 AM</Text>
                </View>
              </View>

              <View style={styles.outgoingRow}>
                <View
                  style={[
                    styles.mockBubbleOutgoing,
                    { backgroundColor: theme.bubbleOutgoing, boxShadow: theme.shadowLevel1 },
                  ]}
                >
                  <Text style={[styles.bubbleText, { color: theme.bubbleOutgoingText }]}>
                    Yes! Love how clean this Level 1 depth look feels.
                  </Text>
                  <Text style={[styles.timeText, { color: theme.bubbleOutgoingText + 'B0' }]}>
                    11:43 AM
                  </Text>
                </View>
              </View>
            </View>

            <View style={styles.mockInputWrap}>
              <View
                style={[
                  styles.mockComposerPill,
                  {
                    backgroundColor: theme.surfaceRaised,
                    boxShadow: theme.shadowLevel1,
                  },
                ]}
              >
                <Text style={[styles.mockComposerPlaceholder, { color: theme.baseContentMuted }]}>
                  Message
                </Text>
                <View
                  style={[
                    styles.mockSendBtn,
                    { backgroundColor: theme.primary, boxShadow: theme.shadowLevel1 },
                  ]}
                >
                  <Send size={13} color={theme.primaryContent} />
                </View>
              </View>
            </View>
          </View>
        </View>
      </View>

      {/* Adaptive System Auto Card */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>ADAPTIVE</Text>
        <SpringPressable
          onPress={() => handleSelectTheme('auto')}
          scaleTo={0.98}
          style={[
            styles.autoCard,
            {
              backgroundColor: theme.surfaceRaised,
              boxShadow: theme.shadowLevel1,
              borderColor: isAuto ? theme.primary : 'transparent',
              borderWidth: isAuto ? 2 : 0,
            },
          ]}
        >
          <View style={styles.autoLeft}>
            <View style={{ flex: 1 }}>
              <View style={styles.autoTitleRow}>
                <Text style={[styles.autoTitle, { color: theme.baseContent }]}>
                  System Auto
                </Text>
                <View style={[styles.recommendedPill, { backgroundColor: theme.primary + '1A' }]}>
                  <Text style={[styles.recommendedText, { color: theme.primary }]}>
                    Recommended
                  </Text>
                </View>
              </View>
              <Text style={[styles.autoDesc, { color: theme.baseContentMuted }]}>
                Follows your device appearance: Alabaster Light & Obsidian Dark
              </Text>
            </View>
          </View>
          {isAuto ? (
            <View style={[styles.checkCircle, { backgroundColor: theme.primary }]}>
              <Check size={14} color={theme.primaryContent} strokeWidth={2.8} />
            </View>
          ) : null}
        </SpringPressable>
      </View>

      {/* Curated Theme Selection Grid */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>PALETTES</Text>
        <View style={styles.grid}>
          {manualThemeKeys.map((key) => {
            const t: ThemeColors = THEMES[key];
            const isSelected = themeName === key;

            return (
              <View key={key} style={styles.themeCell}>
                <SpringPressable
                  onPress={() => handleSelectTheme(key)}
                  scaleTo={0.96}
                  style={[
                    styles.themeCard,
                    {
                      backgroundColor: t.surfaceRaised,
                      boxShadow: t.shadowLevel1,
                      borderColor: isSelected ? theme.primary : 'transparent',
                      borderWidth: isSelected ? 2 : 0,
                    },
                  ]}
                >
                  {/* Mini Realistic Bubble Swatch */}
                  <View style={[styles.swatchStage, { backgroundColor: t.base100 }]}>
                    <View
                      style={[
                        styles.miniBubbleIn,
                        { backgroundColor: t.bubbleIncoming, boxShadow: t.shadowLevel1 },
                      ]}
                    />
                    <View
                      style={[
                        styles.miniBubbleOut,
                        { backgroundColor: t.bubbleOutgoing, boxShadow: t.shadowLevel1 },
                      ]}
                    />
                  </View>

                  <View style={styles.themeNameRow}>
                    <Text style={[styles.themeName, { color: t.baseContent }]} numberOfLines={1}>
                      {t.name}
                    </Text>
                    {isSelected ? (
                      <View style={[styles.miniCheck, { backgroundColor: theme.primary }]}>
                        <Check size={11} color={theme.primaryContent} strokeWidth={3} />
                      </View>
                    ) : null}
                  </View>
                </SpringPressable>
              </View>
            );
          })}
        </View>
      </View>
    </SettingsScreenShell>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.7,
    paddingHorizontal: 6,
  },
  previewOuter: {
    borderRadius: 24,
    padding: 10,
  },
  mockChat: {
    borderRadius: 18,
    overflow: 'hidden',
  },
  mockHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 10,
  },
  mockAvatar: {
    width: 34,
    height: 34,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  mockAvatarText: {
    fontSize: 14,
    fontWeight: '700',
  },
  mockName: {
    fontSize: 14,
    fontWeight: '700',
  },
  mockStatus: {
    fontSize: 11,
    fontWeight: '600',
  },
  mockMessages: {
    padding: 12,
    gap: 8,
  },
  incomingRow: {
    alignItems: 'flex-start',
  },
  outgoingRow: {
    alignItems: 'flex-end',
  },
  mockBubbleIncoming: {
    maxWidth: '80%',
    paddingHorizontal: 13,
    paddingVertical: 9,
    borderRadius: 18,
    borderBottomLeftRadius: 5,
  },
  mockBubbleOutgoing: {
    maxWidth: '82%',
    paddingHorizontal: 13,
    paddingVertical: 9,
    borderRadius: 18,
    borderBottomRightRadius: 5,
  },
  bubbleText: {
    fontSize: 13,
    lineHeight: 18,
  },
  timeText: {
    fontSize: 10,
    marginTop: 4,
    alignSelf: 'flex-end',
  },
  mockInputWrap: {
    paddingHorizontal: 10,
    paddingBottom: 10,
    paddingTop: 2,
  },
  mockComposerPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 40,
    borderRadius: 20,
    paddingLeft: 14,
    paddingRight: 5,
  },
  mockComposerPlaceholder: {
    fontSize: 12.5,
  },
  mockSendBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    justifyContent: 'center',
    alignItems: 'center',
  },
  autoCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 20,
    padding: 16,
    gap: 12,
  },
  autoLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  autoTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
  },
  autoTitle: {
    fontSize: 15.5,
    fontWeight: '700',
  },
  recommendedPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
  },
  recommendedText: {
    fontSize: 10.5,
    fontWeight: '700',
  },
  autoDesc: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  checkCircle: {
    width: 24,
    height: 24,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    rowGap: 10,
  },
  themeCell: {
    width: '48.4%',
  },
  themeCard: {
    width: '100%',
    borderRadius: 20,
    padding: 10,
    gap: 10,
  },
  swatchStage: {
    borderRadius: 14,
    padding: 10,
    gap: 6,
    height: 64,
    justifyContent: 'center',
  },
  miniBubbleIn: {
    width: '62%',
    height: 16,
    borderRadius: 8,
    borderBottomLeftRadius: 3,
  },
  miniBubbleOut: {
    width: '68%',
    height: 16,
    borderRadius: 8,
    borderBottomRightRadius: 3,
    alignSelf: 'flex-end',
  },
  themeNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  themeName: {
    fontSize: 13.5,
    fontWeight: '700',
    flex: 1,
    marginRight: 6,
  },
  miniCheck: {
    width: 18,
    height: 18,
    borderRadius: 9,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
