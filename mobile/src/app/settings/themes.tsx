import React, { useCallback } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Check, Send } from 'lucide-react-native';
import { THEMES, THEME_KEYS, ThemeColors } from '../../constants/themes';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { triggerHaptic } from '../../lib/callAudio';
import { SettingsScreenShell } from '../../components/settings/SettingsComponents';

const MANUAL_THEME_KEYS = THEME_KEYS.filter((k) => k !== 'auto');

interface ThemePaletteCardProps {
  themeKey: string;
  palette: ThemeColors;
  isSelected: boolean;
  activePrimary: string;
  activePrimaryContent: string;
  onSelect: (key: string) => void;
}

const ThemePaletteCard = React.memo(function ThemePaletteCard({
  themeKey,
  palette: t,
  isSelected,
  activePrimary,
  activePrimaryContent,
  onSelect,
}: ThemePaletteCardProps) {
  return (
    <View style={styles.themeCell}>
      <Pressable
        onPress={() => onSelect(themeKey)}
        style={({ pressed }) => [
          styles.themeCard,
          {
            backgroundColor: t.surfaceRaised,
            boxShadow: t.shadowLevel1,
            borderColor: isSelected ? activePrimary : t.hairline,
            borderWidth: isSelected ? 2 : StyleSheet.hairlineWidth,
            opacity: pressed ? 0.84 : 1,
          },
        ]}
      >
        <View style={[styles.swatchStage, { backgroundColor: t.base100 }]}>
          <View
            style={[
              styles.miniBubbleIn,
              {
                backgroundColor: t.bubbleIncoming,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: t.isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
              },
            ]}
          />
          <View
            style={[
              styles.miniBubbleOut,
              {
                backgroundColor: t.bubbleOutgoing,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: t.isDark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(255, 255, 255, 0.32)',
              },
            ]}
          />
        </View>

        <View style={styles.themeNameRow}>
          <Text style={[styles.themeName, { color: t.baseContent }]} numberOfLines={1}>
            {t.name}
          </Text>
          {isSelected ? (
            <View style={[styles.miniCheck, { backgroundColor: activePrimary }]}>
              <Check size={11} color={activePrimaryContent} strokeWidth={3} />
            </View>
          ) : null}
        </View>
      </Pressable>
    </View>
  );
});

export default function ThemesSettingsScreen() {
  const theme = useThemeStore((s) => s.theme);
  const themeName = useThemeStore((s) => s.themeName);
  const setTheme = useThemeStore((s) => s.setTheme);
  const showToast = useToastStore((s) => s.showToast);

  const handleSelectTheme = useCallback(
    (key: string) => {
      triggerHaptic('selection');
      setTheme(key);
      const label = key === 'auto' ? 'System Auto' : THEMES[key]?.name || key;
      showToast(`Theme switched to ${label}`, 'info');
    },
    [setTheme, showToast]
  );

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
              borderWidth: Platform.OS === 'android' ? StyleSheet.hairlineWidth : 0,
              borderColor: theme.hairline,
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
                    { backgroundColor: theme.bubbleIncoming },
                    theme.bubbleIncomingGlass,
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
                    { backgroundColor: theme.bubbleOutgoing },
                    theme.bubbleOutgoingGlass,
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
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.hairline,
                  },
                ]}
              >
                <Text style={[styles.mockComposerPlaceholder, { color: theme.baseContentMuted }]}>
                  Message
                </Text>
                <View
                  style={[
                    styles.mockSendBtn,
                    { backgroundColor: theme.primary },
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
        <Pressable
          onPress={() => handleSelectTheme('auto')}
          style={({ pressed }) => [
            styles.autoCard,
            {
              backgroundColor: theme.surfaceRaised,
              boxShadow: theme.shadowLevel1,
              borderColor: isAuto ? theme.primary : theme.hairline,
              borderWidth: isAuto ? 2 : StyleSheet.hairlineWidth,
              opacity: pressed ? 0.86 : 1,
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
        </Pressable>
      </View>

      {/* Curated Theme Selection Grid */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>PALETTES</Text>
        <View style={styles.grid}>
          {MANUAL_THEME_KEYS.map((key) => (
            <ThemePaletteCard
              key={key}
              themeKey={key}
              palette={THEMES[key]}
              isSelected={themeName === key}
              activePrimary={theme.primary}
              activePrimaryContent={theme.primaryContent}
              onSelect={handleSelectTheme}
            />
          ))}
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
