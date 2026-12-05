import { NativeModules, Platform } from 'react-native';
import {
  AndroidAudioTypePresets,
  AudioSession,
  registerGlobals,
} from '@livekit/react-native';
import {
  setProximityEnabled,
  setSpeakerphoneOn as legacySetSpeakerphoneOn,
  startCallAudio as legacyStartCallAudio,
  stopCallAudio as legacyStopCallAudio,
} from './callAudio';

let globalsRegistered = false;
let audioSessionActive = false;
let activeSpeakerPref: boolean | null = null;
let startSessionPromise: Promise<void> | null = null;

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
    registerGlobals();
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
 * MODE_IN_COMMUNICATION, and Bluetooth/headset/speaker/earpiece routing) while delegating
 * only the ear proximity screen-off lock to CallAudioModule so neither fights over AudioFocus.
 */
export async function startLiveKitCallAudio(
  useSpeaker: boolean,
  proximityEnabled: boolean
): Promise<void> {
  if (Platform.OS === 'web') return;

  if (!isNativeLiveKitAvailable()) {
    legacyStartCallAudio(useSpeaker, proximityEnabled);
    return;
  }

  const runStart = async () => {
    try {
      const preferredOutputList: ('speaker' | 'earpiece' | 'headset' | 'bluetooth')[] = useSpeaker
        ? ['bluetooth', 'headset', 'speaker', 'earpiece']
        : ['bluetooth', 'headset', 'earpiece', 'speaker'];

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
  };

  if (startSessionPromise) {
    await startSessionPromise.catch(() => {});
    if (activeSpeakerPref !== useSpeaker) {
      activeSpeakerPref = useSpeaker;
      await setLiveKitSpeakerphoneOn(useSpeaker);
    }
    setProximityEnabled(proximityEnabled);
    return;
  }

  startSessionPromise = runStart().finally(() => {
    startSessionPromise = null;
  });
  await startSessionPromise;
}

/**
 * Stops the active LiveKit audio session and releases proximity wake lock.
 */
export async function stopLiveKitCallAudio(): Promise<void> {
  if (Platform.OS === 'web') return;

  setProximityEnabled(false);

  if (!isNativeLiveKitAvailable()) {
    legacyStopCallAudio();
    return;
  }

  if (audioSessionActive) {
    audioSessionActive = false;
    activeSpeakerPref = null;
    try {
      await AudioSession.stopAudioSession();
    } catch {
      // ignore teardown errors
    }
  }
}
