import React from 'react';
import {
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { ArrowLeft, ChevronRight } from 'lucide-react-native';
import { ThemeColors } from '../../constants/themes';
import { useThemeStore } from '../../store/useThemeStore';

interface SettingsScreenShellProps {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  rightElement?: React.ReactNode;
}

export const SettingsScreenShell: React.FC<SettingsScreenShellProps> = ({
  title,
  subtitle,
  children,
  rightElement,
}) => {
  const { theme } = useThemeStore();
  const router = useRouter();

  return (
    <SafeAreaView
      style={[styles.shellContainer, { backgroundColor: theme.base100 }]}
      edges={['top', 'left', 'right', 'bottom']}
    >
      <View
        style={[
          styles.topBar,
          { backgroundColor: theme.base100, borderBottomColor: theme.base300 },
        ]}
      >
        <TouchableOpacity
          onPress={() => router.back()}
          style={[styles.backBtn, { backgroundColor: theme.base200 }]}
          activeOpacity={0.75}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <ArrowLeft size={20} color={theme.baseContent} />
        </TouchableOpacity>
        <View style={styles.topTitleWrap}>
          <Text style={[styles.topTitle, { color: theme.baseContent }]} numberOfLines={1}>
            {title}
          </Text>
          {subtitle ? (
            <Text style={[styles.topSubtitle, { color: theme.baseContentMuted }]} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {rightElement || <View style={styles.topBarSpacer} />}
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollBody}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {children}
      </ScrollView>
    </SafeAreaView>
  );
};

interface SettingsSectionProps {
  label?: string;
  theme: ThemeColors;
  children: React.ReactNode;
}

export const SettingsSection: React.FC<SettingsSectionProps> = ({ label, theme, children }) => (
  <View style={styles.sectionBlock}>
    {label ? (
      <Text style={[styles.sectionLabel, { color: theme.baseContentMuted }]}>{label}</Text>
    ) : null}
    <View
      style={[
        styles.sectionCard,
        { backgroundColor: theme.base200, borderColor: theme.base300 },
      ]}
    >
      {children}
    </View>
  </View>
);

interface SettingsActionRowProps {
  icon: React.ReactNode;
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

export const SettingsActionRow: React.FC<SettingsActionRowProps> = ({
  icon,
  iconBg,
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
  const Container: React.ComponentType<any> = onPress ? TouchableOpacity : View;
  return (
    <Container
      {...(onPress ? { onPress, activeOpacity: 0.7, disabled } : {})}
      style={[
        styles.rowContainer,
        showDivider && {
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: theme.base300,
        },
      ]}
    >
      <View style={[styles.iconWrap, { backgroundColor: iconBg || theme.primary + '1a' }]}>
        {icon}
      </View>
      <View style={styles.rowTextWrap}>
        <Text
          style={[styles.rowTitle, { color: titleColor || theme.baseContent }]}
          numberOfLines={1}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            style={[styles.rowSubtitle, { color: theme.baseContentMuted }]}
            numberOfLines={2}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      {rightElement ? (
        rightElement
      ) : showChevron && onPress ? (
        <ChevronRight size={18} color={theme.baseContentMuted} />
      ) : null}
    </Container>
  );
};

interface SettingToggleRowProps {
  icon: React.ReactNode;
  iconBg?: string;
  title: string;
  description: string;
  value: boolean;
  onValueChange: (val: boolean) => void;
  theme: ThemeColors;
  showDivider?: boolean;
}

export const SettingToggleRow: React.FC<SettingToggleRowProps> = ({
  icon,
  iconBg,
  title,
  description,
  value,
  onValueChange,
  theme,
  showDivider = false,
}) => (
  <View
    style={[
      styles.rowContainer,
      showDivider && {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.base300,
      },
    ]}
  >
    <View style={[styles.iconWrap, { backgroundColor: iconBg || theme.primary + '1a' }]}>
      {icon}
    </View>
    <View style={styles.rowTextWrap}>
      <Text style={[styles.rowTitle, { color: theme.baseContent }]}>{title}</Text>
      <Text style={[styles.rowSubtitle, { color: theme.baseContentMuted }]}>{description}</Text>
    </View>
    <Switch
      value={value}
      onValueChange={onValueChange}
      trackColor={{
        false: theme.base300,
        true: theme.primary + '88',
      }}
      thumbColor={value ? theme.primary : Platform.OS === 'android' ? '#f4f4f5' : undefined}
    />
  </View>
);

const styles = StyleSheet.create({
  shellContainer: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    justifyContent: 'center',
    alignItems: 'center',
  },
  topTitleWrap: {
    flex: 1,
    minWidth: 0,
  },
  topTitle: {
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  topSubtitle: {
    fontSize: 12,
    marginTop: 1,
  },
  topBarSpacer: {
    width: 38,
  },
  scrollBody: {
    padding: 16,
    paddingBottom: 36,
    gap: 18,
  },
  sectionBlock: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: '700',
    letterSpacing: 0.4,
    paddingHorizontal: 4,
    textTransform: 'uppercase',
  },
  sectionCard: {
    borderRadius: 16,
    borderWidth: 1,
    overflow: 'hidden',
  },
  rowContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 12,
    minHeight: 58,
  },
  iconWrap: {
    width: 38,
    height: 38,
    borderRadius: 11,
    justifyContent: 'center',
    alignItems: 'center',
    flexShrink: 0,
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  rowSubtitle: {
    fontSize: 12.5,
    marginTop: 2,
    lineHeight: 17,
  },
});
