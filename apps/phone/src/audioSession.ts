import { setAudioModeAsync, setIsAudioActiveAsync } from 'expo-audio';
import { configureNativeAudioSession } from '../modules/wavec-audio-session/src';
import { logEvent, trackError } from './diagnostics';

/**
 * Shared background-audio session setup for the React player and the
 * headless remote-start player. Mode is set once per process; later
 * calls only re-activate. Re-categorizing an active AVAudioSession on
 * every play was a Dec 18 2026 background-suspension suspect.
 */
let audioModeConfigured = false;

export async function ensureAudioSession(): Promise<boolean> {
  try {
    if (!audioModeConfigured) {
      await setAudioModeAsync({
        shouldPlayInBackground: true,
        playsInSilentMode: true,
        interruptionMode: 'doNotMix',
        allowsRecording: false,
      });
      audioModeConfigured = true;
      logEvent('audio-mode-set');
      logEvent('native-session', await configureNativeAudioSession());
    }
    await setIsAudioActiveAsync(true);
    logEvent('audio-session-ok');
    return true;
  } catch (err) {
    logEvent('audio-session-failed', String(err).slice(0, 200));
    trackError('playback.audio_session_failed', err, { coalesceMs: 30_000 });
    return false;
  }
}
