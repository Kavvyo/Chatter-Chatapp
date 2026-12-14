import React, { useEffect, useRef, useState } from 'react';
import { Animated, AppState, Easing, Keyboard, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Phone, PhoneOff, Video } from 'lucide-react-native';
import { useCallStore } from '../../store/useCallStore';
import { SpringPressable } from '../ui/LiquidPrimitives';
import { CallFullScreenBackdrop } from './CallFullScreenBackdrop';

export const IncomingCallModal = React.memo(function IncomingCallModal() {
  const insets = useSafeAreaInsets();
  const receivingCall = useCallStore((s) => s.receivingCall);
  const caller = useCallStore((s) => s.caller);
  const callerName = useCallStore((s) => s.callerName);
  const callerAvatar = useCallStore((s) => s.callerAvatar);
  const callType = useCallStore((s) => s.callType);
  const callAccepted = useCallStore((s) => s.callAccepted);
  const nativeCallActive = useCallStore((s) => s.nativeCallActive);
  const answerCall = useCallStore((s) => s.answerCall);
  const rejectCall = useCallStore((s) => s.rejectCall);

  const ringAnim = useRef(new Animated.Value(0)).current;
  const wasRingingRef = useRef(false);
  const [holdingForNative, setHoldingForNative] = useState(false);

  const isRinging = Boolean(receivingCall && !callAccepted);
  if (isRinging) {
    wasRingingRef.current = true;
  }

  useEffect(() => {
    if (isRinging) {
      setHoldingForNative(false);
      return;
    }
    if (wasRingingRef.current && callAccepted && nativeCallActive) {
      wasRingingRef.current = false;
      setHoldingForNative(true);
      const timer = setTimeout(() => setHoldingForNative(false), 550);
      const sub = AppState.addEventListener('change', (state) => {
        if (state !== 'active') {
          setHoldingForNative(false);
        }
      });
      return () => {
        clearTimeout(timer);
        sub.remove();
      };
    }
    wasRingingRef.current = false;
    setHoldingForNative(false);
  }, [isRinging, callAccepted, nativeCallActive]);

  const visible = isRinging || holdingForNative;

  useEffect(() => {
    if (!visible) return;
    Keyboard.dismiss();
    ringAnim.setValue(0);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(ringAnim, {
          toValue: 1,
          duration: 1200,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.delay(250),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [visible, ringAnim]);

  if (!visible) return null;

  const isVoice = callType === 'voice';
  const ringScale = ringAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 1.38],
  });
  const ringOpacity = ringAnim.interpolate({
    inputRange: [0, 0.25, 1],
    outputRange: [0, 0.45, 0],
  });

  return (
    <View style={styles.overlay}>
      <StatusBar style="light" />

      {/* Full-screen obsidian portrait backdrop + Liquid Glass caller header */}
      <CallFullScreenBackdrop
        peerId={caller}
        avatarUri={callerAvatar}
        name={callerName || 'Incoming Caller'}
        subtitle={holdingForNative ? 'Connecting...' : isVoice ? 'Incoming Audio Call' : 'Incoming Video Call'}
        showPhoto={true}
      />

      {/* Frosted Liquid Glass Decline / Accept Dock */}
      <View style={[styles.bottomArea, { paddingBottom: Math.max(insets.bottom, 18) + 22 }]}>
        <View style={styles.glassConsole}>
          <View style={styles.primaryRow}>
            <View style={styles.actionCol}>
              <SpringPressable
                onPress={() => rejectCall()}
                scaleTo={0.9}
                haptic="medium"
                accessibilityRole="button"
                accessibilityLabel="Decline call"
                style={[styles.primaryBtn, styles.declineBtn]}
              >
                <PhoneOff size={27} color="#ffffff" strokeWidth={2.2} />
              </SpringPressable>
              <Text style={styles.primaryLabel}>Decline</Text>
            </View>

            <View style={styles.actionCol}>
              <View style={styles.acceptWrap}>
                <Animated.View
                  pointerEvents="none"
                  style={[
                    styles.acceptPulseRing,
                    {
                      opacity: ringOpacity,
                      transform: [{ scale: ringScale }],
                    },
                  ]}
                />
                <SpringPressable
                  onPress={answerCall}
                  scaleTo={0.9}
                  haptic="success"
                  accessibilityRole="button"
                  accessibilityLabel="Accept call"
                  style={[styles.primaryBtn, styles.acceptBtn]}
                >
                  {isVoice ? (
                    <Phone size={27} color="#ffffff" strokeWidth={2.2} />
                  ) : (
                    <Video size={27} color="#ffffff" strokeWidth={2.2} />
                  )}
                </SpringPressable>
              </View>
              <Text style={styles.primaryLabel}>Accept</Text>
            </View>
          </View>
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 1000,
    backgroundColor: '#0B0D12',
    justifyContent: 'flex-end',
  },
  bottomArea: {
    zIndex: 20,
    paddingHorizontal: 22,
    alignItems: 'center',
  },
  glassConsole: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 34,
    paddingHorizontal: 32,
    paddingVertical: 22,
    backgroundColor: 'rgba(16, 19, 25, 0.72)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.42)',
  },
  primaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  actionCol: {
    alignItems: 'center',
    gap: 10,
    width: 80,
  },
  acceptWrap: {
    position: 'relative',
    justifyContent: 'center',
    alignItems: 'center',
  },
  acceptPulseRing: {
    position: 'absolute',
    width: 70,
    height: 70,
    borderRadius: 35,
    backgroundColor: '#22C55E',
  },
  primaryBtn: {
    width: 68,
    height: 68,
    borderRadius: 34,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
  declineBtn: {
    backgroundColor: '#FF3B30',
  },
  acceptBtn: {
    backgroundColor: '#22C55E',
  },
  primaryLabel: {
    color: 'rgba(255, 255, 255, 0.94)',
    fontSize: 13.5,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
});
