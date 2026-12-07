import { NativeModules, Platform } from 'react-native';
import {
  setProximityEnabled,
  setSpeakerphoneOn as legacySetSpeakerphoneOn,
  startCallAudio as legacyStartCallAudio,
  stopCallAudio as legacyStopCallAudio,
} from './callAudio';

type LiveKitRNModule = typeof import('@livekit/react-native');
let cachedLiveKitRN: LiveKitRNModule | null | undefined;

function getLiveKitRN(): LiveKitRNModule | null {
  if (cachedLiveKitRN !== undefined) return cachedLiveKitRN;
  if (!isNativeLiveKitAvailable()) {
    cachedLiveKitRN = null;
    return null;
  }
  try {
    // Lazy require avoids crashing Expo Go / clients missing LKRNWebRTCModule
    cachedLiveKitRN = require('@livekit/react-native') as LiveKitRNModule;
    return cachedLiveKitRN;
  } catch {
    cachedLiveKitRN = null;
    return null;
  }
}

let globalsRegistered = false;
let audioSessionActive = false;
let activeSpeakerPref: boolean | null = null;
let audioOpQueue: Promise<void> = Promise.resolve();
let pendingStopTimer: ReturnType<typeof setTimeout> | null = null;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueAudioOp(op: () => Promise<void>): Promise<void> {
  const next = audioOpQueue.then(op, op);
  audioOpQueue = next.catch(() => {});
  return next;
}

export function cancelPendingStopLiveKitCallAudio(): void {
  if (pendingStopTimer) {
    clearTimeout(pendingStopTimer);
    pendingStopTimer = null;
  }
}

/**
 * True when compiled with native @livekit/react-native & @livekit/react-native-webrtc modules.
 * Module names verified directly from SDK sources:
 * - @livekit/react-native -> NativeModules.LivekitReactNativeModule
 * - @livekit/react-native-webrtc -> NativeModules.LKRNWebRTCModule
 */
export function isNativeLiveKitAvailable(): boolean {
  if (Platform.OS === 'web') return false;
  return Boolean(
    NativeModules?.LivekitReactNativeModule && NativeModules?.LKRNWebRTCModule
  );
}

/**
 * Registers LiveKit WebRTC globals once at app startup (safe no-op on Web / Expo Go).
 */
export function ensureLiveKitGlobals(): boolean {
  if (Platform.OS === 'web') return false;
  if (globalsRegistered) return true;
  if (!isNativeLiveKitAvailable()) return false;
  try {
    const lk = getLiveKitRN();
    if (!lk?.registerGlobals) return false;
    lk.registerGlobals();
    globalsRegistered = true;
    return true;
  } catch (err) {
    console.warn('[LiveKit] Failed to register WebRTC globals:', err);
    return false;
  }
}

/**
 * Selects speakerphone or best available non-speaker route (Bluetooth > Wired Headset > Earpiece)
 * through LiveKit's native AudioSwitch / AVAudioSession coordinator.
 */
export async function setLiveKitSpeakerphoneOn(useSpeaker: boolean): Promise<void> {
  if (Platform.OS === 'web') return;

  if (!isNativeLiveKitAvailable()) {
    legacySetSpeakerphoneOn(useSpeaker);
    return;
  }

  try {
    const AudioSession = getLiveKitRN()?.AudioSession;
    if (!AudioSession) {
      legacySetSpeakerphoneOn(useSpeaker);
      return;
    }
    if (Platform.OS === 'ios') {
      await AudioSession.selectAudioOutput(useSpeaker ? 'force_speaker' : 'default');
      return;
    }

    const outputs = await AudioSession.getAudioOutputs().catch(() => [] as string[]);
    if (useSpeaker) {
      if (outputs.length === 0 || outputs.includes('speaker')) {
        await AudioSession.selectAudioOutput('speaker');
      }
      return;
    }

    // Prefer Bluetooth or wired headset before falling back to earpiece
    if (outputs.includes('bluetooth')) {
      await AudioSession.selectAudioOutput('bluetooth');
    } else if (outputs.includes('headset')) {
      await AudioSession.selectAudioOutput('headset');
    } else if (outputs.includes('earpiece')) {
      await AudioSession.selectAudioOutput('earpiece');
    } else {
      // Fallback when AudioSwitch hasn't enumerated yet
      await AudioSession.selectAudioOutput('earpiece');
    }
  } catch {
    // Graceful fallback to legacy Android AudioManager routing if AudioSession isn't started yet
    legacySetSpeakerphoneOn(useSpeaker);
  }
}

/**
 * Starts the native LiveKit communication audio session (owning Android AudioFocus,
 * MODE_IN_COMMUNICATION, and Bluetooth/headset/speaker/earpiece routing) via a strictly
 * serialized queue so start/stop transitions never race AudioSwitchManager's Main-thread handler.
 */
export async function startLiveKitCallAudio(
  useSpeaker: boolean,
  proximityEnabled: boolean,
  forceRestart = false
): Promise<void> {
  if (Platform.OS === 'web') return;

  cancelPendingStopLiveKitCallAudio();

  if (!isNativeLiveKitAvailable()) {
    legacyStartCallAudio(useSpeaker, proximityEnabled);
    return;
  }

  await enqueueAudioOp(async () => {
    const lk = getLiveKitRN();
    const AudioSession = lk?.AudioSession;
    const AndroidAudioTypePresets = lk?.AndroidAudioTypePresets;
    if (!AudioSession || !AndroidAudioTypePresets) {
      legacyStartCallAudio(useSpeaker, proximityEnabled);
      return;
    }
    try {
      const preferredOutputList: ('speaker' | 'earpiece' | 'headset' | 'bluetooth')[] = useSpeaker
        ? ['bluetooth', 'headset', 'speaker', 'earpiece']
        : ['bluetooth', 'headset', 'earpiece', 'speaker'];

      if (forceRestart && audioSessionActive) {
        audioSessionActive = false;
        activeSpeakerPref = null;
        try {
          await AudioSession.stopAudioSession();
        } catch {
          // ignore
        }
        // Let Android Main looper execute audioSwitch.stop() + audioSwitch = null before start()
        await sleepMs(50);
      }

      if (!audioSessionActive) {
        await AudioSession.configureAudio({
          android: {
            preferredOutputList,
            audioTypeOptions: AndroidAudioTypePresets.communication,
          },
          ios: {
            defaultOutput: useSpeaker ? 'speaker' : 'earpiece',
          },
        });
        await AudioSession.startAudioSession();
        audioSessionActive = true;
        activeSpeakerPref = useSpeaker;
        // Give AudioSwitch's Main-thread activate() runnable time to enter MODE_IN_COMMUNICATION
        // before WebRTC opens AudioRecord/AudioTrack.
        if (Platform.OS === 'android') {
          await sleepMs(75);
        }
        await setLiveKitSpeakerphoneOn(useSpeaker);
      } else if (activeSpeakerPref !== useSpeaker) {
        activeSpeakerPref = useSpeaker;
        await setLiveKitSpeakerphoneOn(useSpeaker);
      }
    } catch (err) {
      console.warn('[LiveKit] Failed to start AudioSession, falling back:', err);
      legacyStartCallAudio(useSpeaker, proximityEnabled);
      return;
    }

    setProximityEnabled(proximityEnabled);
  });
}

/**
 * Stops the active LiveKit audio session and releases proximity wake lock.
 * Serialized with startLiveKitCallAudio so rapid retries never race AudioSwitchManager.
 */
export async function stopLiveKitCallAudio(): Promise<void> {
  if (Platform.OS === 'web') return;

  cancelPendingStopLiveKitCallAudio();
  setProximityEnabled(false);

  if (!isNativeLiveKitAvailable()) {
    legacyStopCallAudio();
    return;
  }

  await enqueueAudioOp(async () => {
    const AudioSession = getLiveKitRN()?.AudioSession;
    if (audioSessionActive) {
      audioSessionActive = false;
      activeSpeakerPref = null;
      try {
        await AudioSession?.stopAudioSession();
      } catch {
        // ignore teardown errors
      }
      // Allow Android Main looper to execute audioSwitch.stop() + audioSwitch = null before any next start()
      if (Platform.OS === 'android') {
        await sleepMs(50);
      }
    }
  });
}

/**
 * Schedules a cancelable delayed stop so an end-call chime finishes cleanly,
 * while immediately aborting if a new call starts before the timer fires.
 */
export function scheduleStopLiveKitCallAudio(delayMs = 420): void {
  if (Platform.OS === 'web') return;
  cancelPendingStopLiveKitCallAudio();
  setProximityEnabled(false);
  pendingStopTimer = setTimeout(() => {
    pendingStopTimer = null;
    stopLiveKitCallAudio().catch(() => {});
  }, Math.max(0, delayMs));
}
