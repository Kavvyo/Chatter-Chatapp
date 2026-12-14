import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Animated, Easing } from 'react-native';
import { Image } from 'expo-image';
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SignalBars, type ConnectionQualityLevel } from './SignalBars';
import { getCachedCallPalette } from '../../lib/callPush';

const FALLBACK_PALETTES: string[][] = [
  ['#111322', '#5865A8', '#B57B65', '#C7B8B4'],
  ['#101A1D', '#3E7C78', '#5B6AA4', '#A7BFC1'],
  ['#1B121C', '#8A5478', '#B87B5E', '#CBB8B2'],
  ['#121622', '#4C6FA8', '#7D5CA0', '#B8C0D2'],
  ['#1A1612', '#9C704A', '#7D5668', '#C8BDB2'],
  ['#13171D', '#566C84', '#876B78', '#BAC2CB'],
];

function fallbackPalette(seed: string): string[] {
  const s = seed.trim();
  if (!s) return FALLBACK_PALETTES[0];
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) | 0;
  }
  return FALLBACK_PALETTES[Math.abs(hash) % FALLBACK_PALETTES.length];
}

interface CallFullScreenBackdropProps {
  peerId?: string | null;
  avatarUri?: string | null;
  name: string;
  subtitle: string;
  showPhoto?: boolean;
  mutedBadge?: boolean;
  onHoldBadge?: boolean;
  headerOpacity?: Animated.Value;
  connectionQuality?: ConnectionQualityLevel;
}

/**
 * Style A: Pure typographic luxury ambient mesh gradient backdrop (JS fallback parity with
 * native Android `AmbientCallBackdropView`). Uses device-cached profile palette colors with
 * subtle organic breathing motion and top-header dark veil for crisp legibility.
 */
export const CallFullScreenBackdrop: React.FC<CallFullScreenBackdropProps> = React.memo(({
  peerId,
  avatarUri,
  name,
  subtitle,
  showPhoto = true,
  mutedBadge = false,
  onHoldBadge = false,
  headerOpacity,
  connectionQuality = 'unknown',
}) => {
  const insets = useSafeAreaInsets();
  const [palette, setPalette] = useState<string[]>(() => fallbackPalette(peerId || name));
  const driftA = useRef(new Animated.Value(0)).current;
  const driftB = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    let active = true;
    const seed = peerId || name;
    setPalette(fallbackPalette(seed));
    getCachedCallPalette(peerId || '', name || '', avatarUri).then((cached) => {
      if (active && cached && cached.length >= 4) {
        setPalette(cached);
      }
    });
    return () => {
      active = false;
    };
  }, [peerId, name, avatarUri]);

  useEffect(() => {
    if (!showPhoto) return;
    const loopA = Animated.loop(
      Animated.sequence([
        Animated.timing(driftA, {
          toValue: 1,
          duration: 4400,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(driftA, {
          toValue: 0,
          duration: 4400,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    const loopB = Animated.loop(
      Animated.sequence([
        Animated.timing(driftB, {
          toValue: 1,
          duration: 5600,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
        Animated.timing(driftB, {
          toValue: 0,
          duration: 5600,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true,
        }),
      ])
    );
    loopA.start();
    loopB.start();
    return () => {
      loopA.stop();
      loopB.stop();
    };
  }, [showPhoto, driftA, driftB]);

  const [c0, c1, c2, c3] = palette;

  const layerATransform = {
    transform: [
      { translateX: driftA.interpolate({ inputRange: [0, 1], outputRange: [-42, 46] }) },
      { translateY: driftA.interpolate({ inputRange: [0, 1], outputRange: [30, -34] }) },
      { scale: driftA.interpolate({ inputRange: [0, 1], outputRange: [1.12, 1.24] }) },
    ],
  };

  const layerBTransform = {
    transform: [
      { translateX: driftB.interpolate({ inputRange: [0, 1], outputRange: [44, -38] }) },
      { translateY: driftB.interpolate({ inputRange: [0, 1], outputRange: [-28, 34] }) },
      { scale: driftB.interpolate({ inputRange: [0, 1], outputRange: [1.14, 1.26] }) },
    ],
  };

  return (
    <>
      {showPhoto && (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: c0, overflow: 'hidden' }]} pointerEvents="none">
          <Animated.View style={[StyleSheet.absoluteFill, layerATransform]}>
            <Svg width="100%" height="100%" preserveAspectRatio="none" viewBox="0 0 100 100">
              <Defs>
                <RadialGradient id="glow1" cx="28%" cy="56%" r="58%">
                  <Stop offset="0%" stopColor={c1} stopOpacity="0.88" />
                  <Stop offset="55%" stopColor={c1} stopOpacity="0.45" />
                  <Stop offset="100%" stopColor={c1} stopOpacity="0" />
                </RadialGradient>
                <RadialGradient id="glow3" cx="54%" cy="88%" r="62%">
                  <Stop offset="0%" stopColor={c3} stopOpacity="0.72" />
                  <Stop offset="55%" stopColor={c3} stopOpacity="0.34" />
                  <Stop offset="100%" stopColor={c3} stopOpacity="0" />
                </RadialGradient>
              </Defs>
              <Rect x="0" y="0" width="100" height="100" fill="url(#glow1)" />
              <Rect x="0" y="0" width="100" height="100" fill="url(#glow3)" />
            </Svg>
          </Animated.View>

          <Animated.View style={[StyleSheet.absoluteFill, layerBTransform]}>
            <Svg width="100%" height="100%" preserveAspectRatio="none" viewBox="0 0 100 100">
              <Defs>
                <RadialGradient id="glow2" cx="84%" cy="52%" r="54%">
                  <Stop offset="0%" stopColor={c2} stopOpacity="0.82" />
                  <Stop offset="52%" stopColor={c2} stopOpacity="0.42" />
                  <Stop offset="100%" stopColor={c2} stopOpacity="0" />
                </RadialGradient>
              </Defs>
              <Rect x="0" y="0" width="100" height="100" fill="url(#glow2)" />
            </Svg>
          </Animated.View>

          {/* Top atmospheric dark veil for effortless white header contrast */}
          <Svg style={StyleSheet.absoluteFill} width="100%" height="100%" preserveAspectRatio="none" viewBox="0 0 100 100">
            <Defs>
              <LinearGradient id="topVeil" x1="0%" y1="0%" x2="0%" y2="42%">
                <Stop offset="0%" stopColor={c0} stopOpacity="0.86" />
                <Stop offset="60%" stopColor={c0} stopOpacity="0.42" />
                <Stop offset="100%" stopColor={c0} stopOpacity="0" />
              </LinearGradient>
            </Defs>
            <Rect x="0" y="0" width="100" height="44" fill="url(#topVeil)" />
          </Svg>
        </View>
      )}

      <Animated.View
        style={[
          styles.topHeader,
          { top: Math.max(insets.top + 56, 74) },
          headerOpacity ? { opacity: headerOpacity } : null,
        ]}
        pointerEvents="none"
      >
        <View style={styles.statusGlassPill}>
          <SignalBars quality={connectionQuality} size="sm" />
          <Text style={styles.subtitle} numberOfLines={1}>
            {subtitle}
          </Text>
        </View>

        <Text style={styles.name} numberOfLines={1}>
          {name}
        </Text>

        {onHoldBadge ? (
          <View style={styles.holdPill}>
            <Text style={styles.holdText}>On hold</Text>
          </View>
        ) : mutedBadge ? (
          <View style={styles.mutedPill}>
            <Text style={styles.mutedText}>Microphone muted</Text>
          </View>
        ) : null}

        {showPhoto && (
          <View style={styles.avatarRing}>
            {avatarUri && avatarUri.trim().length > 0 ? (
              <Image
                source={{ uri: avatarUri.trim() }}
                style={styles.avatarImg}
                contentFit="cover"
                cachePolicy="memory-disk"
                transition={140}
              />
            ) : (
              <View style={styles.avatarFallback}>
                <Text style={styles.avatarInitial}>
                  {(name || '?').trim().slice(0, 1).toUpperCase()}
                </Text>
              </View>
            )}
          </View>
        )}
      </Animated.View>
    </>
  );
});

const styles = StyleSheet.create({
  topHeader: {
    position: 'absolute',
    left: 24,
    right: 24,
    alignItems: 'center',
    zIndex: 12,
  },
  statusGlassPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 13,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: 'rgba(16, 19, 25, 0.52)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
  },
  subtitle: {
    color: 'rgba(255, 255, 255, 0.92)',
    fontSize: 13.5,
    fontWeight: '600',
    letterSpacing: 0.15,
    fontVariant: ['tabular-nums'],
  },
  name: {
    marginTop: 12,
    color: '#ffffff',
    fontSize: 32,
    fontWeight: '800',
    letterSpacing: -0.6,
    textAlign: 'center',
    textShadowColor: 'rgba(0, 0, 0, 0.35)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
  mutedPill: {
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(239, 68, 68, 0.28)',
    borderWidth: 1,
    borderColor: 'rgba(248, 113, 113, 0.35)',
  },
  mutedText: {
    color: '#fecaca',
    fontSize: 11.5,
    fontWeight: '600',
  },
  holdPill: {
    marginTop: 10,
    paddingHorizontal: 13,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(245, 158, 11, 0.28)',
    borderWidth: 1,
    borderColor: 'rgba(251, 191, 36, 0.42)',
  },
  holdText: {
    color: '#fef3c7',
    fontSize: 12,
    fontWeight: '600',
  },
  avatarRing: {
    marginTop: 22,
    width: 84,
    height: 84,
    borderRadius: 42,
    overflow: 'hidden',
  },
  avatarImg: {
    width: '100%',
    height: '100%',
    borderRadius: 42,
  },
  avatarFallback: {
    width: '100%',
    height: '100%',
    borderRadius: 42,
    backgroundColor: 'rgba(24, 28, 38, 0.65)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: {
    color: 'rgba(255, 255, 255, 0.9)',
    fontSize: 30,
    fontWeight: '700',
  },
});
