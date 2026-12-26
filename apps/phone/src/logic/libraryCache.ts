import type { LibraryPlaylist, Track } from '../types';
import { sanitizePlaylists } from '../../../../shared/protocol.ts';
import { sanitizeWaveformPeaks } from './waveform.ts';
import { unsignArtworkUrl } from './artwork.ts';

/**
 * Offline library cache (Dec 22, 2026, the owner: backend outage made all
 * songs disappear). Audio downloads and podcast state already persist
 * locally; the music manifest (track metadata + playlists) did not —
 * library state started empty and only filled on a successful fetch,
 * so any backend failure emptied the library screen.
 *
 * The last-known manifest is cached on disk (signed stream/artwork
 * URLs stripped — they are 12h bearer secrets, never persisted).
 * Cached tracks restore with an empty uri: downloaded ones play from
 * local files via withLocal, the rest re-sign on the next successful
 * refresh. A fetch failure NEVER wipes visible state: with cached
 * tracks the app shows 'offline' (disconnected banner + saved
 * library), without them it shows 'error'.
 */

export interface CachedLibrary {
  tracks: Track[];
  playlists: LibraryPlaylist[];
  savedAt: string;
}

export type LibraryConnState = 'loading' | 'unconfigured' | 'ready' | 'offline' | 'error';

/** Strip signed URLs/headers before persisting a manifest track. */
export function serializeCachedTrack(t: Track): Track {
  const { headers: _h, ...rest } = t;
  return {
    ...rest,
    uri: '',
    artworkUrl: unsignArtworkUrl(t.artworkUrl),
    source: 'library',
  };
}

function reviveCachedTrack(raw: unknown): Track | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Track;
  if (typeof t.id !== 'string' || !t.id) return null;
  if (typeof t.title !== 'string' || !t.title) return null;
  if (typeof t.key !== 'string' || !t.key) return null;
  return {
    id: t.id,
    title: t.title,
    artist: typeof t.artist === 'string' && t.artist ? t.artist : 'Unknown artist',
    albumTitle: typeof t.albumTitle === 'string' ? t.albumTitle : undefined,
    durationSec: Number.isFinite(t.durationSec) ? t.durationSec : undefined,
    artworkUrl: unsignArtworkUrl(typeof t.artworkUrl === 'string' ? t.artworkUrl : undefined),
    artworkKey: typeof t.artworkKey === 'string' ? t.artworkKey : undefined,
    sourceId: typeof t.sourceId === 'string' ? t.sourceId : undefined,
    sourceUrl: typeof t.sourceUrl === 'string' ? t.sourceUrl : undefined,
    publishedAt: typeof t.publishedAt === 'string' ? t.publishedAt : undefined,
    waveformPeaks: sanitizeWaveformPeaks(t.waveformPeaks),
    key: t.key,
    uri: '',
    source: 'library',
  };
}

export function serializeLibraryCache(
  tracks: Track[],
  playlists: LibraryPlaylist[],
  savedAt: string,
): string {
  return JSON.stringify({
    version: 1,
    savedAt,
    tracks: tracks.map(serializeCachedTrack),
    playlists,
  });
}

/** Parse a cached manifest; null when absent/corrupt/empty. */
export function parseLibraryCache(text: string | null | undefined): CachedLibrary | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as {
      tracks?: unknown;
      playlists?: unknown;
      savedAt?: unknown;
    };
    const tracks = (Array.isArray(parsed.tracks) ? parsed.tracks : [])
      .map(reviveCachedTrack)
      .filter((t): t is Track => t !== null);
    if (tracks.length === 0) return null;
    return {
      tracks,
      playlists: sanitizePlaylists(parsed.playlists, tracks.map((t) => t.id)),
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * Saved cache wins; bundled seed only when no saved cache exists
 * (Dec 22, 2026 backfill for a phone that never fetched since the
 * cache shipped). First successful fetch overwrites via save.
 */
export function pickLibraryCache(
  savedText: string | null | undefined,
  seedText: string,
): CachedLibrary | null {
  const saved = parseLibraryCache(savedText);
  if (!saved) return parseLibraryCache(seedText);
  // Heal a saved cache written before peaks/artworkKey were embedded
  // (Dec 22, 2026: seed shipped without waveformPeaks, so the player
  // showed the flat fallback rail offline). Fill only what's missing,
  // by track id, from the bundled seed; saved values always win.
  if (saved.tracks.every((t) => t.waveformPeaks && t.artworkKey)) return saved;
  const seed = parseLibraryCache(seedText);
  if (!seed) return saved;
  const seedById = new Map(seed.tracks.map((t) => [t.id, t]));
  return {
    ...saved,
    tracks: saved.tracks.map((t) => {
      const s = seedById.get(t.id);
      if (!s) return t;
      return {
        ...t,
        waveformPeaks: t.waveformPeaks ?? s.waveformPeaks,
        artworkKey: t.artworkKey ?? s.artworkKey,
      };
    }),
  };
}

/**
 * State after a failed refresh: keep whatever is on screen. Cached or
 * previously-loaded tracks -> 'offline' (banner over saved library);
 * nothing to show -> 'error'. Never returns a state that hides tracks.
 */
export function stateAfterFetchError(visibleTrackCount: number): LibraryConnState {
  return visibleTrackCount > 0 ? 'offline' : 'error';
}

/**
 * State while a refresh is in flight: only show 'loading' when there
 * is nothing on screen yet; a background refresh over visible tracks
 * (ready or offline) must not blank or churn the UI.
 */
export function stateWhileRefreshing(
  current: LibraryConnState,
  visibleTrackCount: number,
): LibraryConnState {
  if (visibleTrackCount > 0 && (current === 'ready' || current === 'offline')) return current;
  return 'loading';
}

/** Auto-retry backoff while disconnected: 15s doubling to a 5min cap. */
export function retryDelayMs(consecutiveFailures: number): number {
  const n = Math.max(1, Math.floor(consecutiveFailures));
  return Math.min(15_000 * 2 ** (n - 1), 300_000);
}
