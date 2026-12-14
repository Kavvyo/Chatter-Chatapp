import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Animated, Easing, StyleSheet } from 'react-native';
import { Mic } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';

interface TypingIndicatorProps {
  visible: boolean;
  instantHide?: boolean;
  activity?: 'typing' | 'recording' | null;
  avatarUri?: string | null;
}

const DOT_DELAYS = [0, 140, 280];
const INDICATOR_SLOT_HEIGHT = 44;
const SILK_EASE = Easing.bezier(0.22, 1, 0.36, 1);

export const TypingIndicator: React.FC<TypingIndicatorProps> = React.memo(
  ({ visible, instantHide = false, activity = 'typing' }) => {
    const theme = useThemeStore((s) => s.theme);
    const [shouldRender, setShouldRender] = useState(visible);

    const slotHeight = useRef(new Animated.Value(visible ? INDICATOR_SLOT_HEIGHT : 0)).current;
    const containerOpacity = useRef(new Animated.Value(visible ? 1 : 0)).current;
    const containerScale = useRef(new Animated.Value(visible ? 1 : 0.92)).current;
    const containerTranslateY = useRef(new Animated.Value(visible ? 0 : 10)).current;
    const dotAnims = useRef(DOT_DELAYS.map(() => new Animated.Value(0))).current;

    useEffect(() => {
      if (visible) {
        setShouldRender(true);
        const enterAnim = Animated.parallel([
          Animated.timing(slotHeight, {
            toValue: INDICATOR_SLOT_HEIGHT,
            duration: 190,
            easing: SILK_EASE,
            useNativeDriver: false,
          }),
          Animated.timing(containerOpacity, {
            toValue: 1,
            duration: 180,
            easing: SILK_EASE,
            useNativeDriver: true,
          }),
          Animated.spring(containerScale, {
            toValue: 1,
            stiffness: 380,
            damping: 26,
            mass: 0.65,
            useNativeDriver: true,
          }),
          Animated.spring(containerTranslateY, {
            toValue: 0,
            stiffness: 380,
            damping: 26,
            mass: 0.65,
            useNativeDriver: true,
          }),
        ]);
        enterAnim.start();

        const loops = dotAnims.map((anim, idx) => {
          anim.setValue(0);
          return Animated.loop(
            Animated.sequence([
              Animated.delay(DOT_DELAYS[idx]),
              Animated.timing(anim, {
                toValue: 1,
                duration: 240,
                easing: Easing.out(Easing.cubic),
                useNativeDriver: true,
              }),
              Animated.timing(anim, {
                toValue: 0,
                duration: 260,
                easing: Easing.in(Easing.cubic),
                useNativeDriver: true,
              }),
              Animated.delay(420 - DOT_DELAYS[idx]),
            ])
          );
        });

        loops.forEach((l) => l.start());
        return () => {
          enterAnim.stop();
          loops.forEach((l) => l.stop());
        };
      }

      // When hidden because the peer's incoming message just arrived, unmount immediately at 0ms
      // so the incoming bubble blooms seamlessly into the exact same slot with ZERO vertical jump!
      if (instantHide) {
        slotHeight.setValue(0);
        containerOpacity.setValue(0);
        containerScale.setValue(0.92);
        containerTranslateY.setValue(10);
        setShouldRender(false);
        return undefined;
      }

      // Smooth fade, scale, and height collapse when peer stops typing without sending
      const exitAnim = Animated.parallel([
        Animated.timing(slotHeight, {
          toValue: 0,
          duration: 165,
          easing: SILK_EASE,
          useNativeDriver: false,
        }),
        Animated.timing(containerOpacity, {
          toValue: 0,
          duration: 130,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(containerScale, {
          toValue: 0.92,
          duration: 145,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(containerTranslateY, {
          toValue: 8,
          duration: 145,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
      ]);
      exitAnim.start(({ finished }) => {
        if (finished) setShouldRender(false);
      });
      return () => exitAnim.stop();
    }, [visible, instantHide, slotHeight, containerOpacity, containerScale, containerTranslateY, dotAnims]);

    // Synchronous instant hide on the exact render frame an incoming message replaces typing!
    if (!visible && instantHide) return null;
    if (!shouldRender) return null;

    const isRecording = activity === 'recording';

    return (
      <Animated.View style={{ height: slotHeight, overflow: 'hidden', justifyContent: 'flex-end' }}>
        <Animated.View
          style={[
            styles.row,
            {
              opacity: containerOpacity,
              transform: [{ translateY: containerTranslateY }, { scale: containerScale }],
            },
          ]}
        >
          <View
            style={[
              styles.bubble,
              isRecording && styles.recordingBubble,
              { backgroundColor: theme.bubbleIncoming, boxShadow: theme.shadowLevel1 },
              theme.bubbleIncomingGlass,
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
                    outputRange: [0, -4],
                  });
                  const opacity = anim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0.38, 1],
                  });
                  const scale = anim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [0.85, 1.12],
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
    borderRadius: 18,
    borderBottomLeftRadius: 5,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  recordingBubble: {
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
  recordingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  recordingText: {
    fontSize: 12.5,
    fontStyle: 'italic',
    fontWeight: '500',
  },
  dotsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    height: 10,
  },
  dot: {
    width: 5.5,
    height: 5.5,
    borderRadius: 3,
  },
});
