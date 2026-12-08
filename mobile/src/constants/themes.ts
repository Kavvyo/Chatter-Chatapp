import { ColorSchemeName, Platform, StyleSheet, type ViewStyle } from 'react-native';

const IS_ANDROID = Platform.OS === 'android';

export interface ThemeColors {
  name: string;
  isDark: boolean;
  base100: string; // main canvas background
  base200: string; // elevated card / panel surface
  base300: string; // tertiary surface / hairline container
  baseContent: string; // primary readable ink
  baseContentMuted: string; // secondary muted ink
  primary: string; // brand accent (Calm Ocean Blue / theme accent)
  primaryContent: string; // foreground on primary
  secondary: string;
  accent: string; // live / active status accent
  neutral: string;
  neutralContent: string;
  error: string;
  success: string;
  warning: string;

  // Apple Liquid Glass & Layered Tonal Surface Tokens (1+2 Mixed UI)
  glassBg: string; // frosted floating chrome tint
  glassStrongBg: string; // modal / composer frosted glass tint
  glassBorder: string; // luminous perimeter hairline
  glassHighlight: string; // 1px specular top rim highlight
  hairline: string; // subtle list separator
  cardSurface: string; // --bg: grouped section / secondary card fill
  surfaceRaised: string; // --bg-light: Level 1 elevated cards, pills, controls
  subtleSurface: string; // recessed tonal search / segmented well
  shadowLevel1?: string; // iOS subtle depth shadow (disabled on Android to avoid costly multi-layer BlurMaskFilter lag)
  bubbleOutgoing: string; // sent message fill
  bubbleOutgoingText: string;
  bubbleIncoming: string; // received message fill
  bubbleIncomingText: string;
  bubbleOutgoingGlass: ViewStyle; // zero-lag 1px glassy specular bevel for any outgoing color
  bubbleIncomingGlass: ViewStyle; // zero-lag 1px glassy specular bevel for any incoming surface
  readReceipt: string; // blue read tick on neutral canvas / chat list / sticker pill
  readReceiptBubble: string; // high-contrast dark/blue read tick inside outgoing bubbles
  ink: string; // high-contrast monochrome pill CTA
  inkContent: string;
}

type BaseThemeInput = Omit<
  ThemeColors,
  | 'glassBg'
  | 'glassStrongBg'
  | 'glassBorder'
  | 'glassHighlight'
  | 'hairline'
  | 'cardSurface'
  | 'surfaceRaised'
  | 'subtleSurface'
  | 'shadowLevel1'
  | 'bubbleOutgoing'
  | 'bubbleOutgoingText'
  | 'bubbleIncoming'
  | 'bubbleIncomingText'
  | 'bubbleOutgoingGlass'
  | 'bubbleIncomingGlass'
  | 'readReceipt'
  | 'readReceiptBubble'
  | 'ink'
  | 'inkContent'
> &
  Partial<
    Pick<
      ThemeColors,
      | 'glassBg'
      | 'glassStrongBg'
      | 'glassBorder'
      | 'glassHighlight'
      | 'hairline'
      | 'cardSurface'
      | 'surfaceRaised'
      | 'subtleSurface'
      | 'shadowLevel1'
      | 'bubbleOutgoing'
      | 'bubbleOutgoingText'
      | 'bubbleIncoming'
      | 'bubbleIncomingText'
      | 'readReceipt'
      | 'readReceiptBubble'
      | 'ink'
      | 'inkContent'
    >
  >;

function buildTheme(t: BaseThemeInput): ThemeColors {
  const dark = t.isDark;
  return {
    ...t,
    glassBg:
      t.glassBg ??
      (IS_ANDROID
        ? dark
          ? 'rgba(18, 21, 27, 0.93)'
          : 'rgba(255, 255, 255, 0.94)'
        : dark
          ? 'rgba(18, 21, 27, 0.72)'
          : 'rgba(255, 255, 255, 0.74)'),
    glassStrongBg:
      t.glassStrongBg ??
      (IS_ANDROID
        ? dark
          ? 'rgba(22, 26, 34, 0.97)'
          : 'rgba(250, 251, 253, 0.97)'
        : dark
          ? 'rgba(22, 26, 34, 0.84)'
          : 'rgba(250, 251, 253, 0.86)'),
    glassBorder: t.glassBorder ?? (dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.085)'),
    glassHighlight: t.glassHighlight ?? (dark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.92)'),
    hairline: t.hairline ?? (dark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(15, 23, 42, 0.075)'),
    cardSurface: t.cardSurface ?? t.base200,
    surfaceRaised: t.surfaceRaised ?? t.base300,
    subtleSurface: t.subtleSurface ?? t.base200,
    shadowLevel1: IS_ANDROID
      ? undefined
      : (t.shadowLevel1 ??
        (dark
          ? 'inset 0 1px 2px #ffffff30, 0 1px 2px #00000040, 0 2px 4px #00000020'
          : 'inset 0 1px 2px #ffffffE6, 0 1px 2px #00000020, 0 2px 4px #00000010')),
    bubbleOutgoing: t.bubbleOutgoing ?? t.primary,
    bubbleOutgoingText: t.bubbleOutgoingText ?? t.primaryContent,
    bubbleIncoming: t.bubbleIncoming ?? (dark ? t.surfaceRaised ?? t.base300 : '#FFFFFF'),
    bubbleIncomingText: t.bubbleIncomingText ?? t.baseContent,
    // Keep subtle glassy perimeter bevel on BOTH Android and iOS; avoid Android BlurMaskFilter
    // `inset` boxShadow passes on every chat bubble (which stall GPU during chat open & 120fps scroll).
    bubbleOutgoingGlass: IS_ANDROID
      ? dark
        ? {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(255, 255, 255, 0.14)',
          }
        : {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(255, 255, 255, 0.28)',
          }
      : dark
        ? {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(255, 255, 255, 0.12)',
            boxShadow: 'inset 0 1px 1.5px rgba(255, 255, 255, 0.18)',
          }
        : {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(255, 255, 255, 0.22)',
            boxShadow: 'inset 0 1px 2px rgba(255, 255, 255, 0.36)',
          },
    bubbleIncomingGlass: IS_ANDROID
      ? dark
        ? {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(255, 255, 255, 0.08)',
          }
        : {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(15, 23, 42, 0.075)',
          }
      : dark
        ? {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(255, 255, 255, 0.055)',
            boxShadow: 'inset 0 1px 1.5px rgba(255, 255, 255, 0.075)',
          }
        : {
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: 'rgba(15, 23, 42, 0.045)',
            boxShadow: 'inset 0 1px 2px rgba(255, 255, 255, 0.90), 0 1px 3px rgba(15, 23, 42, 0.06)',
          },
    readReceipt: t.readReceipt ?? (dark ? '#38BDF8' : '#007AFF'),
    readReceiptBubble: t.readReceiptBubble ?? '#091426',
    ink: t.ink ?? (dark ? '#F1F2F4' : '#111318'),
    inkContent: t.inkContent ?? (dark ? '#090A0D' : '#FFFFFF'),
  };
}

export const THEMES: Record<string, ThemeColors> = {
  // Core 1+2 Flagship Themes with 3-Step Depth Hierarchy (--bg-dark -> --bg -> --bg-light)
  dark: buildTheme({
    name: 'Obsidian',
    isDark: true,
    base100: '#090A0D', // --bg-dark canvas
    base200: '#16171C', // --bg grouped surface / wells
    base300: '#262830', // --bg-light raised cards / pills
    surfaceRaised: '#262830',
    cardSurface: '#16171C',
    subtleSurface: '#16171C',
    baseContent: '#F1F2F4', // oklch(0.96 0 264)
    baseContentMuted: '#A7A9B2', // oklch(0.76 0 264)
    primary: '#0A84FF',
    primaryContent: '#FFFFFF',
    secondary: '#5AC8FA',
    accent: '#10B981',
    neutral: '#20222A',
    neutralContent: '#E2E8F0',
    error: '#FF453A',
    success: '#30D158',
    warning: '#FFD60A',
    bubbleIncoming: '#20222A',
    glassBg: 'rgba(22, 23, 28, 0.76)',
    glassStrongBg: 'rgba(32, 34, 42, 0.88)',
    shadowLevel1: 'inset 0 1px 2px #ffffff30, 0 1px 2px #00000038, 0 2px 4px #0000001A',
  }),
  light: buildTheme({
    name: 'Alabaster',
    isDark: false,
    base100: '#E5E7EC', // --bg-dark (oklch(0.92 0 264)) canvas so cards pop cleanly
    base200: '#F1F2F6', // --bg (oklch(0.96 0 264)) grouped surface / wells
    base300: '#FFFFFF', // --bg-light raised Level 1 surfaces
    surfaceRaised: '#FFFFFF',
    cardSurface: '#F1F2F6',
    subtleSurface: '#F1F2F6',
    baseContent: '#0D0E12', // oklch(0.15 0 264)
    baseContentMuted: '#4C4E56', // oklch(0.40 0 264)
    primary: '#007AFF',
    primaryContent: '#FFFFFF',
    secondary: '#0F172A',
    accent: '#10B981',
    neutral: '#ECEEF3',
    neutralContent: '#1E293B',
    error: '#FF3B30',
    success: '#16A34A',
    warning: '#F59E0B',
    bubbleIncoming: '#FFFFFF',
    glassBg: 'rgba(241, 242, 246, 0.78)',
    glassStrongBg: 'rgba(255, 255, 255, 0.90)',
    shadowLevel1: 'inset 0 1px 2px #ffffffEB, 0 1px 2px #00000024, 0 2px 4px #00000012',
  }),
  graphite: buildTheme({
    name: 'Graphite Ink',
    isDark: true,
    base100: '#0B0C0E',
    base200: '#15171B',
    base300: '#24272E',
    baseContent: '#F8FAFC',
    baseContentMuted: '#949AA6',
    primary: '#E5E7EB',
    primaryContent: '#0B0C0E',
    secondary: '#60A5FA',
    accent: '#10B981',
    neutral: '#1C1F26',
    neutralContent: '#F1F5F9',
    error: '#FF453A',
    success: '#30D158',
    warning: '#FBBF24',
    bubbleOutgoing: '#262A33',
    bubbleOutgoingText: '#F8FAFC',
    bubbleIncoming: '#15171B',
    readReceiptBubble: '#38BDF8',
  }),
  ocean: buildTheme({
    name: 'Deep Ocean',
    isDark: true,
    base100: '#071019',
    base200: '#0E1B29',
    base300: '#182C40',
    baseContent: '#F0F6FC',
    baseContentMuted: '#7F9AB5',
    primary: '#2997FF',
    primaryContent: '#FFFFFF',
    secondary: '#38BDF8',
    accent: '#10B981',
    neutral: '#122233',
    neutralContent: '#DCE8F5',
    error: '#FF453A',
    success: '#2DD4BF',
    warning: '#FBBF24',
    glassBg: 'rgba(11, 23, 36, 0.74)',
    glassStrongBg: 'rgba(14, 28, 44, 0.86)',
  }),
  sage: buildTheme({
    name: 'Sage Mist',
    isDark: false,
    base100: '#F3F6F4',
    base200: '#FFFFFF',
    base300: '#DCE5DF',
    baseContent: '#132019',
    baseContentMuted: '#5D7065',
    primary: '#0F766E',
    primaryContent: '#FFFFFF',
    secondary: '#10B981',
    accent: '#059669',
    neutral: '#E6EEE9',
    neutralContent: '#1D3227',
    error: '#DC2626',
    success: '#16A34A',
    warning: '#D97706',
    readReceiptBubble: '#BAE6FD',
    glassBg: 'rgba(248, 251, 249, 0.75)',
  }),
  retro: buildTheme({
    name: 'Warm Linen',
    isDark: false,
    base100: '#F7F3EA',
    base200: '#FFFDF8',
    base300: '#E7DEC9',
    baseContent: '#29221A',
    baseContentMuted: '#7B6E5D',
    primary: '#D95D39',
    primaryContent: '#FFFFFF',
    secondary: '#3D5A45',
    accent: '#B45309',
    neutral: '#EFE8D8',
    neutralContent: '#332A20',
    error: '#DC2626',
    success: '#15803D',
    warning: '#D97706',
    glassBg: 'rgba(255, 252, 245, 0.78)',
  }),
  coffee: buildTheme({
    name: 'Espresso',
    isDark: true,
    base100: '#120E0D',
    base200: '#1D1715',
    base300: '#2E2522',
    baseContent: '#F3ECE7',
    baseContentMuted: '#A8978E',
    primary: '#D99B66',
    primaryContent: '#140E0B',
    secondary: '#8C6249',
    accent: '#10B981',
    neutral: '#261E1B',
    neutralContent: '#EADCD3',
    error: '#F87171',
    success: '#4ADE80',
    warning: '#FBBF24',
    glassBg: 'rgba(24, 19, 17, 0.75)',
  }),
  cupcake: buildTheme({
    name: 'Rosewater',
    isDark: false,
    base100: '#FBF7F9',
    base200: '#FFFFFF',
    base300: '#EEDCE5',
    baseContent: '#231920',
    baseContentMuted: '#7A6472',
    primary: '#E11D48',
    primaryContent: '#FFFFFF',
    secondary: '#0F766E',
    accent: '#10B981',
    neutral: '#F6EBF0',
    neutralContent: '#2E1E28',
    error: '#E11D48',
    success: '#16A34A',
    warning: '#D97706',
  }),
  dracula: buildTheme({
    name: 'Midnight Plum',
    isDark: true,
    base100: '#111019',
    base200: '#1B1927',
    base300: '#2A273B',
    baseContent: '#F5F3FF',
    baseContentMuted: '#9D97B8',
    primary: '#EC4899',
    primaryContent: '#FFFFFF',
    secondary: '#38BDF8',
    accent: '#34D399',
    neutral: '#221F32',
    neutralContent: '#EAE6FA',
    error: '#FB7185',
    success: '#34D399',
    warning: '#FBBF24',
  }),
  cyberpunk: buildTheme({
    name: 'Volt Studio',
    isDark: false,
    base100: '#F4F5F0',
    base200: '#FFFFFF',
    base300: '#E0E2D8',
    baseContent: '#11120E',
    baseContentMuted: '#5C5E53',
    primary: '#0F172A',
    primaryContent: '#FACC15',
    secondary: '#007AFF',
    accent: '#10B981',
    neutral: '#E7E9DF',
    neutralContent: '#181A14',
    error: '#DC2626',
    success: '#16A34A',
    warning: '#CA8A04',
  }),
};

export const THEME_KEYS = [
  'auto',
  'light',
  'dark',
  'graphite',
  'ocean',
  'sage',
  'retro',
  'coffee',
  'cupcake',
  'dracula',
  'cyberpunk',
] as const;

export const DEFAULT_THEME = 'auto';

export function resolveTheme(
  themeName: string,
  systemScheme?: ColorSchemeName | null
): ThemeColors {
  if (themeName === 'auto') {
    return systemScheme === 'light' ? THEMES.light : THEMES.dark;
  }
  return THEMES[themeName] || (systemScheme === 'light' ? THEMES.light : THEMES.dark);
}
