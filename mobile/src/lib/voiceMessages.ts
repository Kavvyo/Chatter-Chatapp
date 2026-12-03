import { PermissionsAndroid, Platform } from 'react-native';
import { create } from 'zustand';
import {
  cancelNativeVoiceRecording,
  clearAllNativeVoiceFiles,
  deleteNativeVoiceFile,
  getNativeVoicePlaybackStatus,
  getNativeVoiceRecordingAmplitude,
  nativeVoiceFileExists,
  pauseNativeVoicePlayback,
  playNativeVoiceFile,
  readNativeVoiceBase64,
  resumeNativeVoicePlayback,
  saveNativeVoiceBase64,
  seekNativeVoicePlayback,
  setNativeVoicePlaybackSpeed,
  startNativeVoiceRecording,
  stopNativeVoicePlayback,
  stopNativeVoiceRecording,
} from './callAudio';

export type PlaybackSpeed = 1 | 1.5 | 2;

export function formatVoiceDuration(ms?: number | null): string {
  const safeMs = Math.max(0, Number(ms) || 0);
  const totalSec = Math.floor(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

export function resampleWaveform(rawSamples: number[], targetBars = 34): number[] {
  if (!Array.isArray(rawSamples) || rawSamples.length === 0) {
    // Subtle natural fallback waveform if device returned silent metering
    return Array.from({ length: targetBars }, (_, i) =>
      Math.round(24 + Math.abs(Math.sin(i * 0.65)) * 42)
    );
  }

  const out: number[] = [];
  if (rawSamples.length <= targetBars) {
    for (let i = 0; i < targetBars; i++) {
      const idx = Math.min(
        rawSamples.length - 1,
        Math.floor((i / targetBars) * rawSamples.length)
      );
      const val = Number(rawSamples[idx]) || 0;
      out.push(Math.max(12, Math.min(100, Math.round(val))));
    }
    return out;
  }

  const bucketSize = rawSamples.length / targetBars;
  for (let i = 0; i < targetBars; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    let peak = 0;
    for (let j = start; j < end && j < rawSamples.length; j++) {
      const v = Number(rawSamples[j]) || 0;
      if (v > peak) peak = v;
    }
    out.push(Math.max(12, Math.min(100, Math.round(peak))));
  }
  return out;
}

export async function requestMicrophonePermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  try {
    const granted = await PermissionsAndroid.check(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO
    );
    if (granted) return true;
    const result = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
      {
        title: 'Microphone Permission',
        message: 'Chatter needs access to your microphone to record voice messages.',
        buttonPositive: 'Allow',
        buttonNegative: 'Cancel',
      }
    );
    return result === PermissionsAndroid.RESULTS.GRANTED;
  } catch {
    return false;
  }
}

export function startVoiceRecording(messageId: string): string {
  return startNativeVoiceRecording(messageId);
}

export function sampleVoiceRecordingAmplitude(): number {
  return getNativeVoiceRecordingAmplitude();
}

export function stopVoiceRecording(): { uri: string; durationMs: number; sizeBytes: number } {
  return stopNativeVoiceRecording();
}

export function cancelVoiceRecording(): boolean {
  return cancelNativeVoiceRecording();
}

export function saveVoiceFromBase64(messageId: string, dataBase64: string): string {
  return saveNativeVoiceBase64(messageId, dataBase64);
}

export function readVoiceAsBase64(uriOrId: string): string {
  return readNativeVoiceBase64(uriOrId);
}

export function hasLocalVoiceFile(uriOrId?: string | null): boolean {
  if (!uriOrId) return false;
  return nativeVoiceFileExists(uriOrId);
}

export function deleteLocalVoiceFile(uriOrId?: string | null): boolean {
  if (!uriOrId) return false;
  const player = useVoicePlayerStore.getState();
  if (player.activeUri && (player.activeUri === uriOrId || player.activeMessageId === uriOrId)) {
    player.stop();
  }
  return deleteNativeVoiceFile(uriOrId);
}

export function clearAllLocalVoiceFiles(): boolean {
  useVoicePlayerStore.getState().stop();
  return clearAllNativeVoiceFiles();
}

interface VoicePlayerState {
  activeMessageId: string | null;
  activeUri: string | null;
  isPlaying: boolean;
  positionMs: number;
  durationMs: number;
  speed: PlaybackSpeed;
  togglePlay: (
    messageId: string,
    uri: string,
    fallbackDurationMs?: number,
    onEnded?: () => void
  ) => boolean;
  seekTo: (messageId: string, positionMs: number) => void;
  cycleSpeed: () => void;
  stop: () => void;
}

let playbackPollTimer: ReturnType<typeof setInterval> | null = null;
let onEndedCallback: (() => void) | null = null;

function stopPlaybackPolling() {
  if (playbackPollTimer) {
    clearInterval(playbackPollTimer);
    playbackPollTimer = null;
  }
}

export const useVoicePlayerStore = create<VoicePlayerState>((set, get) => ({
  activeMessageId: null,
  activeUri: null,
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  speed: 1,

  togglePlay: (messageId, uri, fallbackDurationMs = 0, onEnded) => {
    const state = get();
    if (!uri) return false;

    // Pause if currently playing this message
    if (state.activeMessageId === messageId && state.isPlaying) {
      pauseNativeVoicePlayback();
      stopPlaybackPolling();
      set({ isPlaying: false });
      return true;
    }

    // Resume if paused on the same message
    if (
      state.activeMessageId === messageId &&
      !state.isPlaying &&
      state.positionMs > 0 &&
      state.durationMs > 0 &&
      state.positionMs < state.durationMs - 150
    ) {
      const resumed = resumeNativeVoicePlayback();
      if (resumed) {
        onEndedCallback = onEnded || null;
        set({ isPlaying: true });
        stopPlaybackPolling();
        playbackPollTimer = setInterval(() => {
          const st = getNativeVoicePlaybackStatus();
          const cur = get();
          if (cur.activeMessageId !== messageId) {
            stopPlaybackPolling();
            return;
          }
          if (st.completed || (!st.isPlaying && st.durationMs > 0 && st.positionMs >= st.durationMs - 150)) {
            stopPlaybackPolling();
            const cb = onEndedCallback;
            onEndedCallback = null;
            set({ isPlaying: false, positionMs: 0 });
            cb?.();
            return;
          }
          set({
            isPlaying: st.isPlaying,
            positionMs: st.positionMs,
            durationMs: st.durationMs > 0 ? st.durationMs : cur.durationMs,
          });
        }, 90);
        return true;
      }
    }

    // Start fresh playback
    stopPlaybackPolling();
    const ok = playNativeVoiceFile(uri, 0, state.speed);
    if (!ok) {
      set({ activeMessageId: null, activeUri: null, isPlaying: false, positionMs: 0 });
      return false;
    }

    onEndedCallback = onEnded || null;
    const initStatus = getNativeVoicePlaybackStatus();
    set({
      activeMessageId: messageId,
      activeUri: uri,
      isPlaying: true,
      positionMs: 0,
      durationMs: initStatus.durationMs > 0 ? initStatus.durationMs : fallbackDurationMs,
    });

    playbackPollTimer = setInterval(() => {
      const st = getNativeVoicePlaybackStatus();
      const cur = get();
      if (cur.activeMessageId !== messageId) {
        stopPlaybackPolling();
        return;
      }
      if (st.completed || (!st.isPlaying && st.durationMs > 0 && st.positionMs >= st.durationMs - 150)) {
        stopPlaybackPolling();
        const cb = onEndedCallback;
        onEndedCallback = null;
        set({ isPlaying: false, positionMs: 0 });
        cb?.();
        return;
      }
      set({
        isPlaying: st.isPlaying,
        positionMs: st.positionMs,
        durationMs: st.durationMs > 0 ? st.durationMs : cur.durationMs,
      });
    }, 90);

    return true;
  },

  seekTo: (messageId, positionMs) => {
    const state = get();
    if (state.activeMessageId !== messageId) return;
    const clamped = Math.max(0, Math.min(positionMs, state.durationMs || positionMs));
    seekNativeVoicePlayback(clamped);
    set({ positionMs: clamped });
  },

  cycleSpeed: () => {
    const cur = get().speed;
    const next: PlaybackSpeed = cur === 1 ? 1.5 : cur === 1.5 ? 2 : 1;
    setNativeVoicePlaybackSpeed(next);
    set({ speed: next });
  },

  stop: () => {
    stopPlaybackPolling();
    onEndedCallback = null;
    stopNativeVoicePlayback();
    set({
      activeMessageId: null,
      activeUri: null,
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
    });
  },
}));
