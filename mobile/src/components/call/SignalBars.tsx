import React from 'react';
import { StyleSheet, View } from 'react-native';

export type ConnectionQualityLevel = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

interface SignalBarsProps {
  quality?: ConnectionQualityLevel;
  size?: 'sm' | 'md';
}

const BAR_LEVELS = [1, 2, 3, 4] as const;

export const SignalBars: React.FC<SignalBarsProps> = ({
  quality = 'unknown',
  size = 'sm',
}) => {
  const { activeBars, activeColor } = getQualityStyle(quality);
  const heights = size === 'sm' ? [5, 8, 11, 14] : [6, 10, 14, 18];
  const barWidth = size === 'sm' ? 3 : 3.5;

  return (
    <View
      style={styles.container}
      accessibilityLabel={`Connection quality: ${quality}`}
    >
      {BAR_LEVELS.map((level, index) => {
        const isActive = level <= activeBars;
        return (
          <View
            key={level}
            style={[
              styles.bar,
              {
                width: barWidth,
                height: heights[index],
                backgroundColor: isActive ? activeColor : 'rgba(255, 255, 255, 0.25)',
              },
            ]}
          />
        );
      })}
    </View>
  );
};

function getQualityStyle(quality: ConnectionQualityLevel): {
  activeBars: number;
  activeColor: string;
} {
  switch (quality) {
    case 'excellent':
      return { activeBars: 4, activeColor: '#34d399' };
    case 'good':
      return { activeBars: 3, activeColor: '#4ade80' };
    case 'poor':
      return { activeBars: 2, activeColor: '#fbbf24' };
    case 'lost':
      return { activeBars: 1, activeColor: '#f87171' };
    default:
      return { activeBars: 0, activeColor: 'rgba(255, 255, 255, 0.35)' };
  }
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 2,
    paddingHorizontal: 5,
    paddingVertical: 3,
    borderRadius: 8,
    backgroundColor: 'rgba(0, 0, 0, 0.28)',
  },
  bar: {
    borderRadius: 1.5,
  },
});
