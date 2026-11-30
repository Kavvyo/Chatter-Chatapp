import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Lock, ShieldCheck } from 'lucide-react-native';
import { useThemeStore } from '../../store/useThemeStore';
import { authenticateBiometricsAsync } from '../../lib/callAudio';

interface BiometricLockOverlayProps {
  visible: boolean;
  onUnlock: () => void;
  onPromptStateChange?: (active: boolean) => void;
}

export const BiometricLockOverlay: React.FC<BiometricLockOverlayProps> = ({
  visible,
  onUnlock,
  onPromptStateChange,
}) => {
  const { theme } = useThemeStore();
  const [authenticating, setAuthenticating] = useState(false);
  const [errorText, setErrorText] = useState('');
  const promptInFlightRef = useRef(false);

  const triggerAuth = useCallback(async () => {
    if (promptInFlightRef.current) return;
    promptInFlightRef.current = true;
    onPromptStateChange?.(true);
    setAuthenticating(true);
    setErrorText('');
    try {
      const ok = await authenticateBiometricsAsync(
        'Unlock Chatter',
        'Verify your fingerprint, face, or device PIN'
      );
      if (ok) {
        onUnlock();
      } else {
        setErrorText('Authentication cancelled or failed. Tap Unlock to try again.');
      }
    } finally {
      promptInFlightRef.current = false;
      onPromptStateChange?.(false);
      setAuthenticating(false);
    }
  }, [onPromptStateChange, onUnlock]);

  useEffect(() => {
    if (visible) {
      const timer = setTimeout(() => {
        triggerAuth();
      }, 150);
      return () => clearTimeout(timer);
    }
    setErrorText('');
    return undefined;
  }, [visible, triggerAuth]);

  if (!visible) return null;

  return (
    <View style={[styles.overlay, { backgroundColor: theme.base100 }]}>
      <View
        style={[
          styles.badgeWrap,
          { backgroundColor: theme.primary + '1A', borderColor: theme.primary + '38' },
        ]}
      >
        <ShieldCheck size={42} color={theme.primary} />
      </View>

      <Text style={[styles.title, { color: theme.baseContent }]}>Chatter is Locked</Text>
      <Text style={[styles.subtitle, { color: theme.baseContentMuted }]}>
        Verify with biometrics or device PIN to access your chats and calls.
      </Text>

      {errorText ? (
        <Text style={[styles.errorText, { color: theme.error }]}>{errorText}</Text>
      ) : null}

      <TouchableOpacity
        activeOpacity={0.85}
        onPress={triggerAuth}
        disabled={authenticating}
        style={[
          styles.unlockBtn,
          { backgroundColor: theme.primary, opacity: authenticating ? 0.7 : 1 },
        ]}
      >
        {authenticating ? (
          <ActivityIndicator size="small" color={theme.primaryContent} />
        ) : (
          <Lock size={18} color={theme.primaryContent} />
        )}
        <Text style={[styles.unlockText, { color: theme.primaryContent }]}>
          {authenticating ? 'Verifying…' : 'Unlock Chatter'}
        </Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 9999,
    elevation: 9999,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
  },
  badgeWrap: {
    width: 88,
    height: 88,
    borderRadius: 44,
    borderWidth: 1.5,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 22,
  },
  title: {
    fontSize: 24,
    fontWeight: '800',
    marginBottom: 8,
    textAlign: 'center',
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    marginBottom: 24,
    maxWidth: 300,
  },
  errorText: {
    fontSize: 13,
    textAlign: 'center',
    marginBottom: 18,
  },
  unlockBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 28,
    paddingVertical: 14,
    borderRadius: 14,
    minWidth: 200,
  },
  unlockText: {
    fontSize: 15,
    fontWeight: '700',
  },
});
