import React from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Check, Send } from 'lucide-react-native';
import { THEMES, ThemeColors } from '../../constants/themes';
import { useThemeStore } from '../../store/useThemeStore';
import { useToastStore } from '../../store/useToastStore';
import { SettingsScreenShell } from '../../components/settings/SettingsComponents';

export default function ThemesSettingsScreen() {
  const { theme, themeName, setTheme } = useThemeStore();
  const { showToast } = useToastStore();
  const themeKeys = Object.keys(THEMES);

  const handleSelectTheme = (key: string) => {
    setTheme(key as any);
    showToast(`Theme changed to ${key.charAt(0).toUpperCase() + key.slice(1)}`, 'info');
  };

  return (
    <SettingsScreenShell title="Themes" subtitle="Customize your chat appearance">
      {/* Live Chat Preview */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>PREVIEW</Text>
        <View
          style={[
            styles.previewContainer,
            { backgroundColor: theme.base200, borderColor: theme.base300 },
          ]}
        >
          <View
            style={[
              styles.mockChat,
              { backgroundColor: theme.base100, borderColor: theme.base300 },
            ]}
          >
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

            <View style={styles.mockMessages}>
              <View style={styles.incomingRow}>
                <View style={[styles.mockBubble, { backgroundColor: theme.base300 }]}>
                  <Text style={[styles.bubbleText, { color: theme.baseContent }]}>
                    Hey! How's it going?
                  </Text>
                  <Text style={[styles.timeText, { color: theme.baseContentMuted }]}>12:00 PM</Text>
                </View>
              </View>

              <View style={styles.outgoingRow}>
                <View style={[styles.mockBubble, { backgroundColor: theme.primary }]}>
                  <Text style={[styles.bubbleText, { color: theme.primaryContent }]}>
                    I'm doing great! Checking out the new chat theme.
                  </Text>
                  <Text style={[styles.timeText, { color: theme.primaryContent + '90' }]}>
                    12:01 PM
                  </Text>
                </View>
              </View>
            </View>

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

      {/* Theme Selection Grid */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>
          AVAILABLE THEMES
        </Text>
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
                <View style={[styles.swatchContainer, { backgroundColor: t.base100 }]}>
                  <View style={[styles.swatch, { backgroundColor: t.primary }]} />
                  <View style={[styles.swatch, { backgroundColor: t.secondary }]} />
                  <View style={[styles.swatch, { backgroundColor: t.accent }]} />
                  <View style={[styles.swatch, { backgroundColor: t.neutral }]} />
                </View>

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
      </View>
    </SettingsScreenShell>
  );
}

const styles = StyleSheet.create({
  sectionBlock: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: '700',
    letterSpacing: 0.4,
    paddingHorizontal: 4,
  },
  previewContainer: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 12,
  },
  mockChat: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  mockHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    gap: 10,
    borderBottomWidth: 1,
  },
  mockAvatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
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
    gap: 10,
  },
  incomingRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
  },
  outgoingRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  mockBubble: {
    maxWidth: '80%',
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  bubbleText: {
    fontSize: 13.5,
    lineHeight: 18,
  },
  timeText: {
    fontSize: 10,
    marginTop: 4,
    alignSelf: 'flex-end',
  },
  mockInputBar: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 8,
    gap: 8,
    borderTopWidth: 1,
  },
  mockInput: {
    flex: 1,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    fontSize: 13,
  },
  mockSendBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    gap: 10,
  },
  themeCard: {
    width: '48.3%',
    borderRadius: 14,
    padding: 10,
    gap: 8,
  },
  swatchContainer: {
    flexDirection: 'row',
    height: 28,
    borderRadius: 8,
    overflow: 'hidden',
    padding: 2,
    gap: 2,
  },
  swatch: {
    flex: 1,
    borderRadius: 5,
  },
  themeNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  themeName: {
    fontSize: 13,
    fontWeight: '600',
  },
});
