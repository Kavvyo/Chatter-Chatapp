import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  LayoutChangeEvent,
  Platform,
  Pressable,
  PressableProps,
  StyleProp,
  StyleSheet,
  Text,
  View,
  ViewStyle,
} from 'react-native';
import { BlurView } from 'expo-blur';
import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect';
import { useThemeStore } from '../../store/useThemeStore';
import { HapticStyle, triggerHaptic } from '../../lib/callAudio';

export type BlurTargetRef = React.RefObject<React.ComponentRef<typeof View> | null>;

interface TabBlurRegistry {
  getTargetRef: (routeName: string) => BlurTargetRef;
}

const TabBlurContext = createContext<TabBlurRegistry | null>(null);

export function TabBlurProvider({ children }: { children: React.ReactNode }) {
  const indexRef = useRef<React.ComponentRef<typeof View> | null>(null);
  const friendsRef = useRef<React.ComponentRef<typeof View> | null>(null);
  const settingsRef = useRef<React.ComponentRef<typeof View> | null>(null);

  const registry = useRef<TabBlurRegistry>({
    getTargetRef: (name: string) => {
      if (name === 'friends') return friendsRef;
      if (name === 'settings') return settingsRef;
      return indexRef;
    },
  }).current;

  return (
    <TabBlurContext.Provider value={registry}>
      {children}
    </TabBlurContext.Provider>
  );
}

export function useTabBlurTarget(routeName: string): BlurTargetRef | undefined {
  const ctx = useContext(TabBlurContext);
  return ctx?.getTargetRef(routeName);
}

interface LiquidGlassViewProps {
  blurTarget?: BlurTargetRef;
  intensity?: number;
  strong?: boolean;
  borderRadius?: number;
  isInteractive?: boolean;
  showHighlight?: boolean;
  tintOverlayColor?: string;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  children?: React.ReactNode;
}

/**
 * Unified Apple Liquid Glass surface:
 * - iOS 26+: native UIVisualEffect / GlassView refraction
 * - iOS <26: BlurView system material
 * - Android: BlurView (dimezisBlurView) when blurTarget is provided,
 *   plus translucent tinted surface + 1px specular rim highlight
 */
export const LiquidGlassView = React.memo(function LiquidGlassView({
  blurTarget,
  intensity,
  strong = false,
  borderRadius = 24,
  isInteractive = false,
  showHighlight = true,
  tintOverlayColor,
  style,
  contentStyle,
  children,
}: LiquidGlassViewProps) {
  const theme = useThemeStore((s) => s.theme);
  const canUseIOSGlass = Platform.OS === 'ios' && isLiquidGlassAvailable();

  const overlayColor =
    tintOverlayColor ?? (strong ? theme.glassStrongBg : theme.glassBg);

  const blurIntensity =
    intensity ?? (Platform.OS === 'ios' ? (strong ? 68 : 48) : 0);

  // Skip per-frame offscreen Android dimezisBlurView (re-draws the entire underlying list
  // into a software/blur bitmap every frame during scroll & transitions, causing severe jank).
  // Android renders a crisp frosted tinted surface + hairline rim at locked 60/120fps.
  const shouldBlurAndroid = false;
  const shouldBlurIOS = Platform.OS === 'ios' && !canUseIOSGlass;

  return (
    <View
      style={[
        styles.glassContainer,
        {
          borderRadius,
          boxShadow: showHighlight ? theme.shadowLevel1 : undefined,
          overflow: Platform.OS === 'android' && borderRadius > 0 ? 'hidden' : undefined,
          elevation: Platform.OS === 'android' && showHighlight && !theme.isDark ? 2 : 0,
          backgroundColor:
            canUseIOSGlass || shouldBlurAndroid || shouldBlurIOS
              ? 'transparent'
              : overlayColor,
        },
        style,
      ]}
    >
      {canUseIOSGlass || shouldBlurIOS ? (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            styles.blurClip,
            { borderRadius },
          ]}
        >
          {canUseIOSGlass ? (
            <GlassView
              glassEffectStyle="regular"
              tintColor={overlayColor}
              colorScheme={theme.isDark ? 'dark' : 'light'}
              isInteractive={isInteractive}
              style={[StyleSheet.absoluteFill, { borderRadius }]}
            />
          ) : null}

          {shouldBlurIOS ? (
            <BlurView
              intensity={blurIntensity}
              tint={theme.isDark ? 'systemMaterialDark' : 'systemMaterialLight'}
              style={[StyleSheet.absoluteFill, { borderRadius }]}
            />
          ) : null}

          <View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              {
                borderRadius,
                backgroundColor: overlayColor,
              },
            ]}
          />
        </View>
      ) : null}

      <View style={contentStyle}>{children}</View>
    </View>
  );
});

interface SpringPressableProps extends Omit<PressableProps, 'style'> {
  scaleTo?: number;
  haptic?: HapticStyle | false;
  style?: StyleProp<ViewStyle>;
  containerStyle?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

/**
 * UI-thread spring pressable button/row with optional tactile OS haptic.
 */
export const SpringPressable = React.memo(function SpringPressable({
  scaleTo = 0.965,
  haptic = 'light',
  style,
  containerStyle,
  onPressIn,
  onPressOut,
  onPress,
  disabled,
  children,
  ...rest
}: SpringPressableProps) {
  const scale = useRef(new Animated.Value(1)).current;
  const flat = style ? (Array.isArray(style) ? StyleSheet.flatten(style) : (style as ViewStyle)) : undefined;
  const hasPositionHoist = Boolean(
    flat &&
      (flat.position !== undefined ||
        flat.top !== undefined ||
        flat.right !== undefined ||
        flat.bottom !== undefined ||
        flat.left !== undefined ||
        flat.zIndex !== undefined ||
        flat.elevation !== undefined)
  );
  const outerLayoutStyle: ViewStyle | undefined =
    flat &&
    (hasPositionHoist ||
      flat.flex !== undefined ||
      flat.flexGrow !== undefined ||
      flat.flexShrink !== undefined ||
      flat.flexBasis !== undefined ||
      flat.minWidth !== undefined ||
      flat.alignSelf !== undefined)
      ? {
          ...(flat.position !== undefined ? { position: flat.position } : {}),
          ...(flat.top !== undefined ? { top: flat.top } : {}),
          ...(flat.right !== undefined ? { right: flat.right } : {}),
          ...(flat.bottom !== undefined ? { bottom: flat.bottom } : {}),
          ...(flat.left !== undefined ? { left: flat.left } : {}),
          ...(flat.zIndex !== undefined ? { zIndex: flat.zIndex } : {}),
          ...(flat.elevation !== undefined ? { elevation: flat.elevation } : {}),
          ...(flat.flex !== undefined ? { flex: flat.flex } : {}),
          ...(flat.flexGrow !== undefined ? { flexGrow: flat.flexGrow } : {}),
          ...(flat.flexShrink !== undefined ? { flexShrink: flat.flexShrink } : {}),
          ...(flat.flexBasis !== undefined ? { flexBasis: flat.flexBasis } : {}),
          ...(flat.minWidth !== undefined ? { minWidth: flat.minWidth } : {}),
          ...(flat.alignSelf !== undefined ? { alignSelf: flat.alignSelf } : {}),
        }
      : undefined;
  const innerStyle = hasPositionHoist && flat
    ? {
        ...flat,
        position: undefined,
        top: undefined,
        right: undefined,
        bottom: undefined,
        left: undefined,
        zIndex: undefined,
        elevation: undefined,
      }
    : style;

  const handlePressIn = useCallback(
    (e: any) => {
      if (!disabled) {
        Animated.timing(scale, {
          toValue: scaleTo,
          duration: 60,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }).start();
        if (haptic) triggerHaptic(haptic);
      }
      onPressIn?.(e);
    },
    [disabled, scale, scaleTo, haptic, onPressIn]
  );

  const handlePressOut = useCallback(
    (e: any) => {
      Animated.spring(scale, {
        toValue: 1,
        stiffness: 440,
        damping: 26,
        mass: 0.6,
        useNativeDriver: true,
      }).start();
      onPressOut?.(e);
    },
    [scale, onPressOut]
  );

  return (
    <Pressable
      disabled={disabled}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      onPress={onPress}
      style={[outerLayoutStyle, containerStyle]}
      {...rest}
    >
      <Animated.View style={[innerStyle, { transform: [{ scale }] }]}>
        {children}
      </Animated.View>
    </Pressable>
  );
});

export interface SegmentedOption {
  key: string;
  label: string;
  badge?: number;
}

interface SlidingSegmentedControlProps {
  options: SegmentedOption[];
  selectedKey: string;
  onSelect: (key: string) => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * Apple Liquid-Motion segmented control with UI-thread sliding capsule
 * and soft stretch spring on switch.
 */
export const SlidingSegmentedControl = React.memo(function SlidingSegmentedControl({
  options,
  selectedKey,
  onSelect,
  style,
}: SlidingSegmentedControlProps) {
  const theme = useThemeStore((s) => s.theme);
  const [trackWidth, setTrackWidth] = useState(0);
  const translateX = useRef(new Animated.Value(0)).current;

  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.key === selectedKey)
  );
  const padding = 3;
  const segmentWidth =
    trackWidth > padding * 2 && options.length > 0
      ? (trackWidth - padding * 2) / options.length
      : 0;

  useEffect(() => {
    if (segmentWidth <= 0) return;
    Animated.spring(translateX, {
      toValue: selectedIndex * segmentWidth,
      stiffness: 420,
      damping: 32,
      mass: 0.65,
      useNativeDriver: true,
    }).start();
  }, [selectedIndex, segmentWidth, translateX]);

  const handleLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w !== trackWidth) {
      setTrackWidth(w);
      if (w > padding * 2 && options.length > 0) {
        const segW = (w - padding * 2) / options.length;
        translateX.setValue(selectedIndex * segW);
      }
    }
  };

  return (
    <View
      onLayout={handleLayout}
      style={[
        styles.segmentTrack,
        {
          backgroundColor: theme.subtleSurface,
        },
        style,
      ]}
    >
      {segmentWidth > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.segmentIndicator,
            {
              width: segmentWidth,
              backgroundColor: theme.surfaceRaised,
              boxShadow: theme.shadowLevel1,
              borderWidth: Platform.OS === 'android' ? StyleSheet.hairlineWidth : 0,
              borderColor: theme.hairline,
              transform: [{ translateX }],
            },
          ]}
        />
      ) : null}

      {options.map((opt) => {
        const active = opt.key === selectedKey;
        return (
          <Pressable
            key={opt.key}
            style={styles.segmentItem}
            onPress={() => {
              if (opt.key !== selectedKey) {
                triggerHaptic('selection');
                onSelect(opt.key);
              }
            }}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.segmentLabel,
                {
                  color: active ? theme.baseContent : theme.baseContentMuted,
                  fontWeight: active ? '700' : '600',
                },
              ]}
            >
              {opt.label}
              {opt.badge && opt.badge > 0 ? `  ${opt.badge}` : ''}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

/**
 * Lightweight 60fps native opacity-pulse skeleton row for instant perceived speed.
 */
export const LiquidSkeletonRow = React.memo(function LiquidSkeletonRow({ index = 0 }: { index?: number }) {
  const theme = useThemeStore((s) => s.theme);
  const pulse = useRef(new Animated.Value(0.42)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          toValue: 0.85,
          duration: 750,
          delay: (index % 4) * 90,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          toValue: 0.42,
          duration: 750,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [index, pulse]);

  const fill = theme.isDark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.07)';

  return (
    <Animated.View style={[styles.skeletonRow, { opacity: pulse }]}>
      <View style={[styles.skeletonAvatar, { backgroundColor: fill }]} />
      <View style={styles.skeletonLines}>
        <View style={[styles.skeletonTitle, { backgroundColor: fill }]} />
        <View style={[styles.skeletonSub, { backgroundColor: fill }]} />
      </View>
    </Animated.View>
  );
});

interface LiquidSwitchProps {
  value: boolean;
  onValueChange: (val: boolean) => void;
  disabled?: boolean;
}

/**
 * Apple-style tactile spring toggle switch (52x30 capsule with Level 1 Depth thumb).
 */
export const LiquidSwitch = React.memo(function LiquidSwitch({
  value,
  onValueChange,
  disabled = false,
}: LiquidSwitchProps) {
  const theme = useThemeStore((s) => s.theme);
  const slideAnim = useRef(new Animated.Value(value ? 1 : 0)).current;

  useEffect(() => {
    Animated.timing(slideAnim, {
      toValue: value ? 1 : 0,
      duration: 105,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [value, slideAnim]);

  const translateX = slideAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 22],
  });

  return (
    <Pressable
      disabled={disabled}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      onPress={() => {
        if (disabled) return;
        triggerHaptic('selection');
        onValueChange(!value);
      }}
      style={[
        styles.switchTrack,
        {
          backgroundColor: value ? theme.primary : theme.surfaceRaised,
          boxShadow: theme.shadowLevel1,
          borderWidth: Platform.OS === 'android' && !value ? StyleSheet.hairlineWidth : 0,
          borderColor: theme.hairline,
          opacity: disabled ? 0.5 : 1,
        },
      ]}
    >
      <Animated.View
        style={[
          styles.switchThumb,
          {
            backgroundColor: '#FFFFFF',
            boxShadow: Platform.OS === 'android' ? undefined : '0 2px 5px rgba(0, 0, 0, 0.28)',
            elevation: Platform.OS === 'android' ? 2 : 0,
            transform: [{ translateX }],
          },
        ]}
      />
    </Pressable>
  );
});

const styles = StyleSheet.create({
  glassContainer: {
    position: 'relative',
  },
  blurClip: {
    overflow: 'hidden',
  },
  segmentTrack: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 16,
    padding: 3,
    position: 'relative',
  },
  segmentIndicator: {
    position: 'absolute',
    top: 3,
    bottom: 3,
    left: 3,
    borderRadius: 13,
  },
  segmentItem: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  segmentLabel: {
    fontSize: 13,
    letterSpacing: 0.1,
  },
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 13,
    gap: 14,
  },
  skeletonAvatar: {
    width: 52,
    height: 52,
    borderRadius: 18,
  },
  skeletonLines: {
    flex: 1,
    gap: 8,
  },
  skeletonTitle: {
    height: 14,
    width: '46%',
    borderRadius: 7,
  },
  skeletonSub: {
    height: 11,
    width: '76%',
    borderRadius: 6,
  },
  switchTrack: {
    width: 52,
    height: 30,
    borderRadius: 15,
    padding: 3,
    justifyContent: 'center',
  },
  switchThumb: {
    width: 24,
    height: 24,
    borderRadius: 12,
  },
});
