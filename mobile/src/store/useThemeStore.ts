import { create } from 'zustand';
import { Appearance } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { THEMES, ThemeColors, DEFAULT_THEME, resolveTheme } from '../constants/themes';

const isNodeSSR = typeof window === 'undefined';

interface ThemeState {
  themeName: string;
  theme: ThemeColors;
  setTheme: (themeName: string) => Promise<void>;
  loadTheme: () => Promise<void>;
}

const getSystemScheme = () => (isNodeSSR ? 'dark' : Appearance.getColorScheme());

export const useThemeStore = create<ThemeState>((set, get) => {
  if (!isNodeSSR) {
    Appearance.addChangeListener(({ colorScheme }) => {
      if (get().themeName === 'auto') {
        set({ theme: resolveTheme('auto', colorScheme) });
      }
    });
  }

  return {
    themeName: DEFAULT_THEME,
    theme: resolveTheme(DEFAULT_THEME, getSystemScheme()),

    setTheme: async (themeName: string) => {
      const validName = themeName === 'auto' || THEMES[themeName] ? themeName : DEFAULT_THEME;
      if (get().themeName === validName) return;
      const selected = resolveTheme(validName, getSystemScheme());
      // Update UI immediately at 0ms — persist to AsyncStorage asynchronously in background!
      set({ themeName: validName, theme: selected });
      if (!isNodeSSR) {
        AsyncStorage.setItem('chat-theme', validName).catch(() => {});
      }
    },

    loadTheme: async () => {
      if (isNodeSSR) return;
      try {
        const saved = await AsyncStorage.getItem('chat-theme');
        if (saved && (saved === 'auto' || THEMES[saved])) {
          set({ themeName: saved, theme: resolveTheme(saved, getSystemScheme()) });
        }
      } catch {
        // ignore storage errors
      }
    },
  };
});
