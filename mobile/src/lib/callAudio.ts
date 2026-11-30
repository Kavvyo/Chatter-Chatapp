import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

interface NativeCallAudioModule {
  startCallAudio(speakerOn: boolean, proximityEnabled: boolean): boolean;
  setSpeakerphoneOn(enabled: boolean): boolean;
  setProximityEnabled(enabled: boolean): boolean;
  stopCallAudio(): boolean;
  playIncomingRingtone(): boolean;
  playOutgoingRingback(): boolean;
  playEndCallTone(): boolean;
  stopRinging(): boolean;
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
}

const CallAudioNative: NativeCallAudioModule | null =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<NativeCallAudioModule>('CallAudio')
    : null;

/** True when running in a compiled APK/Dev Client with native audio routing & proximity lock. */
export const isNativeCallAudioAvailable = Boolean(CallAudioNative);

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
