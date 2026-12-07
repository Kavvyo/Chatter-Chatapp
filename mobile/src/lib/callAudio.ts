import React from 'react';
import { Platform, View, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

interface NativeCallAudioModule {
  startCallAudio(speakerOn: boolean, proximityEnabled: boolean): boolean;
  setSpeakerphoneOn(enabled: boolean): boolean;
  setProximityEnabled(enabled: boolean): boolean;
  stopCallAudio(): boolean;
  playIncomingRingtone(): boolean;
  playOutgoingRingback(): boolean;
  playEndCallTone(): boolean;
  stopRinging(): boolean;
  playReconnectTone(): boolean;
  stopReconnectTone(): boolean;
  performHaptic?(style: string): boolean;
  setNavigationBarAppearance?(navColorHex: string, isDark: boolean): boolean;
  setScreenshotProtection(enabled: boolean): boolean;
  canAuthenticateBiometrics(): boolean;
  authenticateBiometricsAsync(title: string, subtitle: string): Promise<boolean>;
  getFullScreenCallsEnabled(): boolean;
  setFullScreenCallsEnabled(enabled: boolean): boolean;
  canUseFullScreenIntent(): boolean;
  openFullScreenIntentSettings(): boolean;
  canDrawOverlays(): boolean;
  openOverlaySettings(): boolean;
  getActiveAppPreset(): string;
  setAppLauncherPreset(presetId: string): boolean;
  enterPictureInPicture(widthRatio: number, heightRatio: number): boolean;
  isInPictureInPictureMode(): boolean;
  startVoiceRecording(messageId: string): string;
  getVoiceRecordingAmplitude(): number;
  stopVoiceRecording(): { uri: string; durationMs: number; sizeBytes: number };
  cancelVoiceRecording(): boolean;
  playVoiceFile(uriOrId: string, startPositionMs: number, speed: number): boolean;
  pauseVoicePlayback(): boolean;
  resumeVoicePlayback(): boolean;
  seekVoicePlayback(positionMs: number): boolean;
  setVoicePlaybackSpeed(speed: number): boolean;
  stopVoicePlayback(): boolean;
  getVoicePlaybackStatus(): {
    isPlaying: boolean;
    positionMs: number;
    durationMs: number;
    uri: string;
    completed: boolean;
  };
  saveVoiceBase64(messageId: string, dataBase64: string): string;
  readVoiceBase64(uriOrId: string): string;
  voiceFileExists(uriOrId: string): boolean;
  deleteVoiceFile(uriOrId: string): boolean;
  clearAllVoiceFiles(): boolean;
}

const CallAudioNative: NativeCallAudioModule | null =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<NativeCallAudioModule>('CallAudio')
    : null;

/** True when running in a compiled APK/Dev Client with native audio routing & proximity lock. */
export const isNativeCallAudioAvailable = Boolean(CallAudioNative);

export interface RoundedVideoClipProps extends ViewProps {
  cornerRadius: number;
  children?: React.ReactNode;
}

const NativeRoundedVideoClipView: React.ComponentType<RoundedVideoClipProps> | null = (() => {
  if (Platform.OS !== 'android' || !CallAudioNative) return null;
  try {
    return requireNativeViewManager<RoundedVideoClipProps>('CallAudio', 'RoundedVideoClipView');
  } catch {
    return null;
  }
})();

export function RoundedVideoClipContainer({
  cornerRadius,
  style,
  children,
  ...rest
}: RoundedVideoClipProps) {
  if (NativeRoundedVideoClipView) {
    return React.createElement(
      NativeRoundedVideoClipView,
      { cornerRadius, style, ...rest },
      children
    );
  }
  return React.createElement(
    View,
    {
      style: [
        style,
        cornerRadius > 0 ? { borderRadius: cornerRadius, overflow: 'hidden' as const } : undefined,
      ],
      ...rest,
    },
    children
  );
}

export function startCallAudio(speakerOn: boolean, proximityEnabled: boolean) {
  try {
    CallAudioNative?.startCallAudio(speakerOn, proximityEnabled);
  } catch {
    // Safe no-op in Expo Go or unsupported platforms
  }
}

export function setSpeakerphoneOn(enabled: boolean) {
  try {
    CallAudioNative?.setSpeakerphoneOn(enabled);
  } catch {
    // Safe no-op
  }
}

export function setProximityEnabled(enabled: boolean) {
  try {
    CallAudioNative?.setProximityEnabled(enabled);
  } catch {
    // Safe no-op
  }
}

export function stopCallAudio() {
  try {
    CallAudioNative?.stopCallAudio();
  } catch {
    // Safe no-op
  }
}

export function playNativeIncomingRingtone() {
  try {
    CallAudioNative?.playIncomingRingtone?.();
  } catch {
    // Safe fallback
  }
}

export function playNativeOutgoingRingback() {
  try {
    CallAudioNative?.playOutgoingRingback?.();
  } catch {
    // Safe fallback
  }
}

export function playNativeEndCallTone() {
  try {
    CallAudioNative?.playEndCallTone?.();
  } catch {
    // Safe fallback
  }
}

export function stopNativeRinging() {
  try {
    CallAudioNative?.stopRinging?.();
  } catch {
    // Safe fallback
  }
}

export function playNativeReconnectTone() {
  try {
    CallAudioNative?.playReconnectTone?.();
  } catch {
    // Safe fallback
  }
}

export function stopNativeReconnectTone() {
  try {
    CallAudioNative?.stopReconnectTone?.();
  } catch {
    // Safe fallback
  }
}

export type HapticStyle = 'light' | 'medium' | 'selection' | 'success';

/**
 * Triggers a zero-bloat native OS tactile haptic pulse via CallAudioModule.
 * Silently no-ops on older builds or unsupported environments.
 */
export function triggerHaptic(style: HapticStyle = 'light') {
  try {
    if (Platform.OS === 'android') {
      CallAudioNative?.performHaptic?.(style);
    }
  } catch {
    // Safe fallback
  }
}

export function setAndroidNavigationBarAppearance(navColorHex: string, isDark: boolean) {
  try {
    if (Platform.OS === 'android') {
      CallAudioNative?.setNavigationBarAppearance?.(navColorHex, isDark);
    }
  } catch {
    // Safe fallback
  }
}

export function setScreenshotProtection(enabled: boolean) {
  try {
    CallAudioNative?.setScreenshotProtection?.(enabled);
  } catch {
    // Safe fallback in Expo Go or unsupported platforms
  }
}

export function canAuthenticateBiometrics(): boolean {
  try {
    return CallAudioNative?.canAuthenticateBiometrics?.() ?? false;
  } catch {
    return false;
  }
}

export async function authenticateBiometricsAsync(
  title = 'Unlock Chatter',
  subtitle = 'Verify your identity to open Chatter'
): Promise<boolean> {
  try {
    if (!CallAudioNative?.authenticateBiometricsAsync) return false;
    return await CallAudioNative.authenticateBiometricsAsync(title, subtitle);
  } catch {
    return false;
  }
}

export function getFullScreenCallsEnabled(): boolean {
  try {
    return CallAudioNative?.getFullScreenCallsEnabled?.() ?? true;
  } catch {
    return true;
  }
}

export function setFullScreenCallsEnabled(enabled: boolean): boolean {
  try {
    return CallAudioNative?.setFullScreenCallsEnabled?.(enabled) ?? false;
  } catch {
    return false;
  }
}

export function canUseFullScreenIntent(): boolean {
  try {
    return CallAudioNative?.canUseFullScreenIntent?.() ?? true;
  } catch {
    return true;
  }
}

export function openFullScreenIntentSettings(): boolean {
  try {
    return CallAudioNative?.openFullScreenIntentSettings?.() ?? false;
  } catch {
    return false;
  }
}

export function canDrawOverlays(): boolean {
  try {
    return CallAudioNative?.canDrawOverlays?.() ?? true;
  } catch {
    return true;
  }
}

export function openOverlaySettings(): boolean {
  try {
    return CallAudioNative?.openOverlaySettings?.() ?? false;
  } catch {
    return false;
  }
}

export type AppLauncherPresetId = 'chatter' | 'notes' | 'calculator' | 'study';

export function getActiveAppPreset(): AppLauncherPresetId {
  try {
    const val = CallAudioNative?.getActiveAppPreset?.();
    if (val === 'notes' || val === 'calculator' || val === 'study' || val === 'chatter') {
      return val;
    }
  } catch {
    // ignore
  }
  return 'chatter';
}

export function setAppLauncherPreset(presetId: AppLauncherPresetId): boolean {
  try {
    return CallAudioNative?.setAppLauncherPreset?.(presetId) ?? false;
  } catch {
    return false;
  }
}

export function enterSystemPictureInPicture(widthRatio = 9, heightRatio = 16): boolean {
  try {
    return CallAudioNative?.enterPictureInPicture(widthRatio, heightRatio) ?? false;
  } catch {
    return false;
  }
}

export function isInSystemPictureInPicture(): boolean {
  try {
    return CallAudioNative?.isInPictureInPictureMode() ?? false;
  } catch {
    return false;
  }
}

export function startNativeVoiceRecording(messageId: string): string {
  try {
    return CallAudioNative?.startVoiceRecording?.(messageId) ?? '';
  } catch {
    return '';
  }
}

export function getNativeVoiceRecordingAmplitude(): number {
  try {
    return CallAudioNative?.getVoiceRecordingAmplitude?.() ?? 0;
  } catch {
    return 0;
  }
}

export function stopNativeVoiceRecording(): { uri: string; durationMs: number; sizeBytes: number } {
  try {
    const res = CallAudioNative?.stopVoiceRecording?.();
    if (res && typeof res.uri === 'string') {
      return {
        uri: res.uri,
        durationMs: Number(res.durationMs) || 0,
        sizeBytes: Number(res.sizeBytes) || 0,
      };
    }
  } catch {
    // ignore
  }
  return { uri: '', durationMs: 0, sizeBytes: 0 };
}

export function cancelNativeVoiceRecording(): boolean {
  try {
    return CallAudioNative?.cancelVoiceRecording?.() ?? false;
  } catch {
    return false;
  }
}

export function playNativeVoiceFile(uriOrId: string, startPositionMs = 0, speed = 1): boolean {
  try {
    return CallAudioNative?.playVoiceFile?.(uriOrId, Math.max(0, Math.round(startPositionMs)), speed) ?? false;
  } catch {
    return false;
  }
}

export function pauseNativeVoicePlayback(): boolean {
  try {
    return CallAudioNative?.pauseVoicePlayback?.() ?? false;
  } catch {
    return false;
  }
}

export function resumeNativeVoicePlayback(): boolean {
  try {
    return CallAudioNative?.resumeVoicePlayback?.() ?? false;
  } catch {
    return false;
  }
}

export function seekNativeVoicePlayback(positionMs: number): boolean {
  try {
    return CallAudioNative?.seekVoicePlayback?.(Math.max(0, Math.round(positionMs))) ?? false;
  } catch {
    return false;
  }
}

export function setNativeVoicePlaybackSpeed(speed: number): boolean {
  try {
    return CallAudioNative?.setVoicePlaybackSpeed?.(speed) ?? false;
  } catch {
    return false;
  }
}

export function stopNativeVoicePlayback(): boolean {
  try {
    return CallAudioNative?.stopVoicePlayback?.() ?? false;
  } catch {
    return false;
  }
}

export function getNativeVoicePlaybackStatus(): {
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  uri: string;
  completed: boolean;
} {
  try {
    const res = CallAudioNative?.getVoicePlaybackStatus?.();
    if (res) {
      return {
        isPlaying: Boolean(res.isPlaying),
        positionMs: Number(res.positionMs) || 0,
        durationMs: Number(res.durationMs) || 0,
        uri: typeof res.uri === 'string' ? res.uri : '',
        completed: Boolean(res.completed),
      };
    }
  } catch {
    // ignore
  }
  return { isPlaying: false, positionMs: 0, durationMs: 0, uri: '', completed: false };
}

export function saveNativeVoiceBase64(messageId: string, dataBase64: string): string {
  try {
    return CallAudioNative?.saveVoiceBase64?.(messageId, dataBase64) ?? '';
  } catch {
    return '';
  }
}

export function readNativeVoiceBase64(uriOrId: string): string {
  try {
    return CallAudioNative?.readVoiceBase64?.(uriOrId) ?? '';
  } catch {
    return '';
  }
}

export function nativeVoiceFileExists(uriOrId: string): boolean {
  try {
    return CallAudioNative?.voiceFileExists?.(uriOrId) ?? false;
  } catch {
    return false;
  }
}

export function deleteNativeVoiceFile(uriOrId: string): boolean {
  try {
    return CallAudioNative?.deleteVoiceFile?.(uriOrId) ?? false;
  } catch {
    return false;
  }
}

export function clearAllNativeVoiceFiles(): boolean {
  try {
    return CallAudioNative?.clearAllVoiceFiles?.() ?? false;
  } catch {
    return false;
  }
}
