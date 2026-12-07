import React from 'react';
import { View, Text, StyleSheet, Animated } from 'react-native';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SignalBars, type ConnectionQualityLevel } from './SignalBars';

const DEFAULT_AVATAR = require('../../../assets/images/avatar.png');

interface CallFullScreenBackdropProps {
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
 * Full-screen profile portrait backdrop with obsidian tonal scrim,
 * frosted Liquid Glass status capsule, and centered participant typography.
 */
export const CallFullScreenBackdrop: React.FC<CallFullScreenBackdropProps> = React.memo(({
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
  const validUri =
    typeof avatarUri === 'string' && avatarUri.trim().length > 0
      ? { uri: avatarUri.trim() }
      : DEFAULT_AVATAR;

  return (
    <>
      {showPhoto && (
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          <Image
            source={validUri}
            style={StyleSheet.absoluteFill}
            contentFit="cover"
            cachePolicy="memory-disk"
            transition={120}
          />
          {/* Deep obsidian veil for legible Apple Liquid Glass contrast */}
          <View style={styles.overallDim} />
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
      </Animated.View>
    </>
  );
});

const styles = StyleSheet.create({
  overallDim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(10, 12, 16, 0.56)',
  },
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
    backgroundColor: 'rgba(16, 19, 25, 0.58)',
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
    textShadowColor: 'rgba(0, 0, 0, 0.45)',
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
});
