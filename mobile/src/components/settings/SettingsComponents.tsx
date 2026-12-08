import React, { useRef } from 'react';
import {
  Platform,
  View,
  Text,
  ScrollView,
  StyleSheet,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurTargetView } from 'expo-blur';
import { useRouter } from 'expo-router';
import { ArrowLeft, ChevronRight } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { ThemeColors } from '../../constants/themes';
import { LiquidGlassView, LiquidSwitch, SpringPressable } from '../ui/LiquidPrimitives';

interface SettingsScreenShellProps {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  rightElement?: React.ReactNode;
}

export const SettingsScreenShell: React.FC<SettingsScreenShellProps> = React.memo(({
  title,
  subtitle,
  children,
  rightElement,
}) => {
  const theme = useThemeStore((s) => s.theme);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const scrollTargetRef = useRef<React.ComponentRef<typeof View> | null>(null);

  const scrollContent = (
    <ScrollView
      contentContainerStyle={[
        styles.scrollContent,
        {
          paddingTop: insets.top + 76,
          paddingBottom: Math.max(insets.bottom, 16) + 28,
        },
      ]}
      showsVerticalScrollIndicator={false}
      removeClippedSubviews={Platform.OS === 'android'}
    >
      {children}
    </ScrollView>
  );

  return (
    <SafeAreaView style={[styles.container, { backgroundColor: theme.base100 }]} edges={['left', 'right']}>
      {Platform.OS === 'android' ? (
        <View style={styles.container}>{scrollContent}</View>
      ) : (
        <BlurTargetView ref={scrollTargetRef} style={styles.container}>
          {scrollContent}
        </BlurTargetView>
      )}

      {/* Floating Frosted Top Header sitting cleanly below Android/iOS status bar */}
      <LiquidGlassView
        blurTarget={Platform.OS === 'android' ? undefined : scrollTargetRef}
        strong
        borderRadius={0}
        showHighlight={false}
        style={[
          styles.headerOverlay,
          {
            borderBottomColor: theme.hairline,
            borderBottomWidth: StyleSheet.hairlineWidth,
          },
        ]}
        contentStyle={[styles.header, { paddingTop: insets.top + 10 }]}
      >
        <SpringPressable
          onPress={() => router.back()}
          scaleTo={0.92}
          haptic="light"
          style={[
            styles.backButton,
            {
              backgroundColor: theme.surfaceRaised,
              boxShadow: theme.shadowLevel1,
              borderWidth: Platform.OS === 'android' ? StyleSheet.hairlineWidth : 0,
              borderColor: theme.hairline,
            },
          ]}
        >
          <ArrowLeft size={19} color={theme.baseContent} strokeWidth={2.2} />
        </SpringPressable>

        <View style={styles.headerTitleWrap}>
          <Text style={[styles.headerTitle, { color: theme.baseContent }]} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={[styles.headerSubtitle, { color: theme.baseContentMuted }]} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>

        {rightElement ? rightElement : <View style={styles.headerSpacer} />}
      </LiquidGlassView>
    </SafeAreaView>
  );
});

interface SettingsSectionProps {
  label?: string;
  theme: ThemeColors;
  children: React.ReactNode;
}

export const SettingsSection: React.FC<SettingsSectionProps> = React.memo(({ label, theme, children }) => (
  <View style={styles.sectionBlock}>
    {label ? (
      <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>{label}</Text>
    ) : null}
    <View
      style={[
        styles.sectionCard,
        {
          backgroundColor: theme.cardSurface,
          boxShadow: theme.shadowLevel1,
          borderWidth: Platform.OS === 'android' ? StyleSheet.hairlineWidth : 0,
          borderColor: theme.hairline,
        },
      ]}
    >
      {children}
    </View>
  </View>
));

interface SettingsActionRowProps {
  icon?: React.ReactNode;
  iconBg?: string;
  title: string;
  subtitle?: string;
  titleColor?: string;
  onPress?: () => void;
  rightElement?: React.ReactNode;
  showChevron?: boolean;
  showDivider?: boolean;
  disabled?: boolean;
  theme: ThemeColors;
}

export const SettingsActionRow: React.FC<SettingsActionRowProps> = React.memo(({
  title,
  subtitle,
  titleColor,
  onPress,
  rightElement,
  showChevron = true,
  showDivider = false,
  disabled = false,
  theme,
}) => {
  const rowBody = (
    <View>
      {showDivider ? (
        <View style={[styles.insetDivider, { backgroundColor: theme.hairline }]} />
      ) : null}
      <View style={[styles.rowContainer, disabled && styles.rowDisabled]}>
        <View style={styles.rowTextWrap}>
          <Text
            style={[styles.rowTitle, { color: titleColor || theme.baseContent }]}
            numberOfLines={1}
          >
            {title}
          </Text>
          {subtitle ? (
            <Text style={[styles.rowSubtitle, { color: theme.baseContentMuted }]} numberOfLines={2}>
              {subtitle}
            </Text>
          ) : null}
        </View>

        {rightElement}
        {showChevron && onPress ? <ChevronRight size={17} color={theme.baseContentMuted} /> : null}
      </View>
    </View>
  );

  if (!onPress) return rowBody;

  return (
    <SpringPressable
      onPress={onPress}
      disabled={disabled}
      scaleTo={0.985}
      haptic="light"
    >
      {rowBody}
    </SpringPressable>
  );
});

interface SettingToggleRowProps {
  icon?: React.ReactNode;
  iconBg?: string;
  title: string;
  description: string;
  value: boolean;
  onValueChange: (val: boolean) => void;
  theme: ThemeColors;
  showDivider?: boolean;
}

export const SettingToggleRow: React.FC<SettingToggleRowProps> = React.memo(({
  title,
  description,
  value,
  onValueChange,
  theme,
  showDivider = false,
}) => (
  <View>
    {showDivider ? (
      <View style={[styles.insetDivider, { backgroundColor: theme.hairline }]} />
    ) : null}
    <View style={styles.rowContainer}>
      <View style={styles.rowTextWrap}>
        <Text style={[styles.rowTitle, { color: theme.baseContent }]}>{title}</Text>
        <Text style={[styles.rowSubtitle, { color: theme.baseContentMuted }]}>{description}</Text>
      </View>

      <LiquidSwitch value={value} onValueChange={onValueChange} />
    </View>
  </View>
));

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  headerOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 12,
  },
  backButton: {
    width: 38,
    height: 38,
    borderRadius: 13,
    justifyContent: 'center',
    alignItems: 'center',
  },
  headerTitleWrap: {
    flex: 1,
  },
  headerTitle: {
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  headerSubtitle: {
    fontSize: 12,
    marginTop: 1,
  },
  headerSpacer: {
    width: 38,
  },
  scrollContent: {
    paddingHorizontal: 16,
    gap: 18,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.7,
    paddingHorizontal: 6,
  },
  sectionCard: {
    borderRadius: 22,
  },
  rowContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 16,
  },
  rowDisabled: {
    opacity: 0.5,
  },
  rowTextWrap: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    fontSize: 15.5,
    fontWeight: '600',
    letterSpacing: -0.15,
  },
  rowSubtitle: {
    fontSize: 12.5,
    lineHeight: 17,
  },
});
