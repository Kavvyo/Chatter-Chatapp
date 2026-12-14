import { Vibration } from 'react-native';
import {
  playNativeEndCallTone,
  playNativeIncomingRingtone,
  playNativeOutgoingRingback,
  playNativeReconnectTone,
  stopNativeReconnectTone,
  stopNativeRinging,
} from './callAudio';
import { areNotificationsMuted } from './notifications';

let vibrationActive = false;
let soundSeq = 0;

/**
 * Play device ringtone audio + vibration cadence when receiving an incoming call.
 * Runs synchronously after stopping prior sounds so rapid accept/stop calls can never
 * be outraced by an awaited microtask starting a ringtone after stopCallSounds().
 */
export function playRingtone() {
  stopCallSounds();
  const seq = soundSeq;
  if (areNotificationsMuted()) return;
  if (seq !== soundSeq) return;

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
export function playOutgoingRingback() {
  stopCallSounds();
  const seq = soundSeq;
  if (seq !== soundSeq) return;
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
 * Play gentle WhatsApp-style reconnect cue while recovering a dropped network link.
 */
export function playReconnectTone() {
  playNativeReconnectTone();
}

export function stopReconnectTone() {
  stopNativeReconnectTone();
}

/**
 * Immediately stops all ringtone audio, outgoing ringback, reconnect tone, and vibration.
 */
export function stopCallSounds() {
  soundSeq += 1;
  stopNativeRinging();
  stopNativeReconnectTone();
  if (vibrationActive) {
    try {
      Vibration.cancel();
    } catch {
      // ignore
    }
    vibrationActive = false;
  }
}
