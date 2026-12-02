import { Vibration } from 'react-native';
import {
  playNativeEndCallTone,
  playNativeIncomingRingtone,
  playNativeOutgoingRingback,
  stopNativeRinging,
} from './callAudio';
import { areNotificationsMuted } from './notifications';

let vibrationActive = false;

/**
 * Play device ringtone audio + vibration cadence when receiving an incoming call.
 */
export async function playRingtone() {
  await stopCallSounds();
  if (areNotificationsMuted()) return;

  playNativeIncomingRingtone();
  try {
    vibrationActive = true;
    // Phone ring vibration pattern: wait 0ms, vibrate 1000ms, pause 1200ms (repeats)
    Vibration.vibrate([0, 1000, 1200, 1000], true);
  } catch {
    // Graceful fallback for devices without vibration hardware
  }
}

/**
 * Play dual-tone telephone ringback while awaiting callee pickup.
 */
export async function playOutgoingRingback() {
  await stopCallSounds();
  playNativeOutgoingRingback();
}

/**
 * Play crisp hangup tone when an active/ringing call disconnects.
 */
export function playEndCallTone() {
  stopCallSounds();
  playNativeEndCallTone();
}

/**
 * Immediately stops all ringtone audio, outgoing ringback, and vibration.
 */
export async function stopCallSounds() {
  stopNativeRinging();
  if (vibrationActive) {
    try {
      Vibration.cancel();
    } catch {
      // ignore
    }
    vibrationActive = false;
  }
}
