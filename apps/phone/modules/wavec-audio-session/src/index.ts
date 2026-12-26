import { requireOptionalNativeModule } from 'expo-modules-core';

type NativeModule = {
  configure: () => Promise<Record<string, unknown>>;
  diagnostics: () => Promise<Record<string, unknown>>;
};

const native = requireOptionalNativeModule<NativeModule>('WaveCAudioSession');

export async function configureNativeAudioSession(): Promise<string> {
  if (!native) return 'unavailable';
  try {
    const diag = await native.configure();
    return JSON.stringify(diag).slice(0, 300);
  } catch (err) {
    return `error:${String(err).slice(0, 120)}`;
  }
}

export async function nativeAudioSessionDiagnostics(): Promise<string> {
  if (!native) return 'unavailable';
  try {
    const diag = await native.diagnostics();
    return JSON.stringify(diag).slice(0, 300);
  } catch (err) {
    return `error:${String(err).slice(0, 120)}`;
  }
}
