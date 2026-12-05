import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Animated, Easing, StyleSheet } from 'react-native';
import { Mic } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import Avatar from '../ui/Avatar';

interface TypingIndicatorProps {
  visible: boolean;
  activity?: 'typing' | 'recording' | null;
  avatarUri?: string | null;
}

const DOT_DELAYS = [0, 150, 300];

export const TypingIndicator: React.FC<TypingIndicatorProps> = React.memo(
  ({ visible, activity = 'typing', avatarUri }) => {
    const theme = useThemeStore((s) => s.theme);
    const [shouldRender, setShouldRender] = useState(visible);

    const containerOpacity = useRef(new Animated.Value(visible ? 1 : 0)).current;
    const containerScale = useRef(new Animated.Value(visible ? 1 : 0.9)).current;
    const containerTranslateY = useRef(new Animated.Value(visible ? 0 : 8)).current;
    const dotAnims = useRef(DOT_DELAYS.map(() => new Animated.Value(0))).current;

    useEffect(() => {
      if (visible) {
        setShouldRender(true);
        Animated.parallel([
          Animated.timing(containerOpacity, {
            toValue: 1,
            duration: 160,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }),
          Animated.spring(containerScale, {
            toValue: 1,
            damping: 18,
            stiffness: 240,
            mass: 0.7,
            useNativeDriver: true,
          }),
          Animated.spring(containerTranslateY, {
            toValue: 0,
            damping: 18,
            stiffness: 240,
            mass: 0.72,
            useNativeDriver: true,
          }),
        ]).start();

        const loops = dotAnims.map((anim, idx) => {
          anim.setValue(0);
          return Animated.loop(
            Animated.sequence([
              Animated.delay(DOT_DELAYS[idx]),
              Animated.timing(anim, {
                toValue: 1,
                duration: 280,
                easing: Easing.inOut(Easing.ease),
                useNativeDriver: true,
              }),
              Animated.timing(anim, {
                toValue: 0,
                duration: 280,
                easing: Easing.inOut(Easing.ease),
                useNativeDriver: true,
              }),
              Animated.delay(420 - DOT_DELAYS[idx]),
            ])
          );
        });

        loops.forEach((l) => l.start());
        return () => {
          loops.forEach((l) => l.stop());
        };
      }

      // Smooth WhatsApp-style fade & scale out instead of abrupt snap disappear
      Animated.parallel([
        Animated.timing(containerOpacity, {
          toValue: 0,
          duration: 130,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(containerScale, {
          toValue: 0.92,
          duration: 130,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(containerTranslateY, {
          toValue: 6,
          duration: 130,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished) setShouldRender(false);
      });
    }, [visible, containerOpacity, containerScale, containerTranslateY, dotAnims]);

    if (!shouldRender) return null;

    const isRecording = activity === 'recording';

    return (
      <Animated.View
        style={[
          styles.row,
          {
            opacity: containerOpacity,
            transform: [{ translateY: containerTranslateY }, { scale: containerScale }],
          },
        ]}
      >
        <Avatar uri={avatarUri} size={30} style={styles.avatar} />

        <View
          style={[
            styles.bubble,
            isRecording && styles.recordingBubble,
            { backgroundColor: theme.isDark ? theme.neutral : theme.base200 },
          ]}
        >
          {isRecording ? (
            <View style={styles.recordingRow}>
              <Mic size={14} color={theme.primary} strokeWidth={2.2} />
              <Text style={[styles.recordingText, { color: theme.baseContentMuted }]}>
                recording audio...
              </Text>
            </View>
          ) : (
            <View style={styles.dotsRow}>
              {dotAnims.map((anim, index) => {
                const translateY = anim.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0, -5],
                });
                const opacity = anim.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0.4, 1],
                });
                const scale = anim.interpolate({
                  inputRange: [0, 1],
                  outputRange: [0.88, 1.16],
                });

                return (
                  <Animated.View
                    key={index}
                    style={[
                      styles.dot,
                      {
                        backgroundColor: theme.baseContentMuted,
                        opacity,
                        transform: [{ translateY }, { scale }],
                      },
                    ]}
                  />
                );
              })}
            </View>
          )}
        </View>
      </Animated.View>
    );
  }
);

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    paddingHorizontal: 12,
    marginTop: 4,
    marginBottom: 8,
    gap: 8,
  },
  avatar: {
    marginBottom: 2,
  },
  bubble: {
    borderRadius: 20,
    borderBottomLeftRadius: 6,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  recordingBubble: {
    paddingHorizontal: 13,
    paddingVertical: 10,
  },
  recordingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  recordingText: {
    fontSize: 13,
    fontStyle: 'italic',
    fontWeight: '500',
  },
  dotsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 12,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
});
