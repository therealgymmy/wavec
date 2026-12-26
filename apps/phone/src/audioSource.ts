import { Asset } from 'expo-asset';
import type { Track } from './types';

/**
 * Native expo-audio source object.
 *
 * IMPORTANT (SDK 58, verified against installed expo-audio 58.0.12):
 * `AudioPlaylist.add()` / `insert()` are RAW native methods. Unlike
 * `AudioPlayer.replace()` and the `useAudioPlaylist({sources})` hook —
 * which expo-audio shims through its internal resolveSource() — add()
 * has NO JS shim, so the argument goes straight to the native
 * AudioSource record cast. Passing a bare require() number or a bare
 * URL string throws:
 *   "Calling the 'add' function has failed → The 1st argument cannot
 *    be cast to type AudioSource"
 * despite the .d.ts declaring `add(source: AudioSource)` where
 * AudioSource includes `string | number`. The native record only
 * accepts the object form. Always normalize through here.
 */
export interface NativeAudioSource {
  uri: string;
  assetId?: number;
  headers?: Record<string, string>;
  name?: string;
}

/** Pure normalization core (unit-testable; asset URI resolution injected). */
export function normalizeSource(
  input: { uri: unknown; headers?: unknown; name?: unknown },
  resolveAssetUri: (assetId: number) => string | undefined,
): NativeAudioSource | null {
  const name = typeof input.name === 'string' && input.name.length > 0 ? input.name : undefined;
  const headers =
    input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)
      ? (Object.fromEntries(
          Object.entries(input.headers as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        ) as Record<string, string>)
      : undefined;
  const cleanHeaders = headers && Object.keys(headers).length > 0 ? headers : undefined;

  if (typeof input.uri === 'number' && Number.isFinite(input.uri)) {
    const uri = resolveAssetUri(input.uri);
    if (!uri) return null;
    return { uri, assetId: input.uri, ...(name ? { name } : {}) };
  }
  if (typeof input.uri === 'string' && input.uri.trim().length > 0) {
    return {
      uri: input.uri,
      ...(cleanHeaders ? { headers: cleanHeaders } : {}),
      ...(name ? { name } : {}),
    };
  }
  return null;
}

function resolveBundledAssetUri(assetId: number): string | undefined {
  try {
    const asset = Asset.fromModule(assetId);
    return asset.localUri ?? asset.uri ?? undefined;
  } catch {
    return undefined;
  }
}

/** Track -> native playlist source, or null when the track has no usable source. */
export function trackToNativeSource(track: Track): NativeAudioSource | null {
  return normalizeSource(
    { uri: track.uri, headers: track.headers, name: track.title },
    resolveBundledAssetUri,
  );
}

/** True when a track carries a source shape we can attempt to play. */
export function hasPlayableSource(track: Track): boolean {
  return (
    (typeof track.uri === 'number' && Number.isFinite(track.uri)) ||
    (typeof track.uri === 'string' && track.uri.trim().length > 0)
  );
}

/**
 * Lock-screen metadata with undefined fields stripped. The native
 * AudioMetadata record cast is the same class of risk as AudioSource:
 * explicit `albumTitle: undefined` keys are not guaranteed to cast.
 */
export function lockScreenMetadata(track: Track): {
  title: string;
  artist: string;
  albumTitle?: string;
  artworkUrl?: string;
} {
  return {
    title: track.title,
    artist: track.artist,
    ...(track.albumTitle ? { albumTitle: track.albumTitle } : {}),
    ...(track.artworkUrl ? { artworkUrl: track.artworkUrl } : {}),
  };
}

/**
 * Sanitize an untrusted track object (remote set_queue command).
 * Pure core in src/logic/remoteTrack.ts (unit-tested; must preserve
 * waveformPeaks/artworkKey/source meta or the player renders flat).
 */
export { sanitizeRemoteTrack as sanitizeTrack } from './logic/remoteTrack';
