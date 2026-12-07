import React, { useEffect, useState } from 'react';
import { View, StyleSheet, StyleProp, ViewStyle, ImageStyle } from 'react-native';
import { Image } from 'expo-image';
import { useThemeStore } from '../../store/useThemeStore';

const DEFAULT_AVATAR = require('../../../assets/images/avatar.png');

interface AvatarProps {
  uri?: string | null;
  size?: number;
  isOnline?: boolean;
  showOnline?: boolean;
  shape?: 'squircle' | 'circle';
  style?: StyleProp<ViewStyle>;
  imageStyle?: StyleProp<ImageStyle>;
}

export const Avatar = React.memo(function Avatar({
  uri,
  size = 48,
  isOnline = false,
  showOnline = false,
  shape = 'squircle',
  style,
  imageStyle,
}: AvatarProps) {
  const theme = useThemeStore((s) => s.theme);
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    setHasError(false);
  }, [uri]);

  const radius = shape === 'circle' ? size / 2 : Math.round(size * 0.34);
  const dotSize = Math.max(10, Math.round(size * 0.24));
  const resolvedSource = !hasError && uri ? { uri } : DEFAULT_AVATAR;

  return (
    <View
      style={[
        styles.container,
        {
          width: size,
          height: size,
          borderRadius: radius,
        },
        style,
      ]}
    >
      <Image
        source={resolvedSource}
        onError={() => setHasError(true)}
        style={[
          styles.image,
          {
            width: size,
            height: size,
            borderRadius: radius,
            backgroundColor: theme.neutral,
            borderColor: theme.hairline,
            borderWidth: StyleSheet.hairlineWidth,
          },
          imageStyle,
        ]}
        contentFit="cover"
        transition={0}
        cachePolicy="memory-disk"
      />
      {showOnline && isOnline ? (
        <View
          style={[
            styles.onlineDot,
            {
              width: dotSize,
              height: dotSize,
              borderRadius: dotSize / 2,
              backgroundColor: theme.accent || '#10B981',
              borderColor: theme.base100,
              borderWidth: Math.max(2, Math.round(dotSize * 0.18)),
              bottom: shape === 'circle' ? 0 : -1,
              right: shape === 'circle' ? 0 : -1,
            },
          ]}
        />
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    position: 'relative',
  },
  image: {
    overflow: 'hidden',
  },
  onlineDot: {
    position: 'absolute',
  },
});

export default Avatar;
