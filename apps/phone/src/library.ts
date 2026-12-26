import { Directory, File, Paths } from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import { authHeaders, loadBackendConfig } from './backend/config';
import type { LibraryManifest, LibraryPlaylist, Track } from './types';
import { sanitizePlaylists, sanitizeTrackSourceMeta } from '../../../shared/protocol';
import { sanitizeWaveformPeaks } from './logic/waveform';
import { unsignArtworkUrl } from './logic/artwork';
import {
  pickLibraryCache,
  serializeLibraryCache,
  type CachedLibrary,
} from './logic/libraryCache';
import { SEED_LIBRARY_CACHE_JSON } from './seedLibrary';
import { trackApi } from './diagnostics';

/**
 * Music library: the owner's assistant syncs tracks/artwork into the
 * private R2 bucket of their own backend and publishes manifest.json
 * (apps/phone/scripts/sync-library.mjs, from the repo root). The app fetches GET /v2/library with its
 * pairing token and receives short-lived signed stream/artwork URLs —
 * R2 is never public and no credential is baked into the app. Tracks can
 * be downloaded for offline into documentDirectory/library/; Files
 * imports land in imports/. Unpaired, only imports + bundled tracks play.
 */

export interface StoredTrack {
  id: string;
  title: string;
  artist: string;
  albumTitle?: string;
  durationSec?: number;
  artworkUrl?: string;
  artworkKey?: string;
  sourceId?: string;
  sourceUrl?: string;
  publishedAt?: string;
  waveformPeaks?: number[];
  /** File name inside library/ or imports/. */
  fileName: string;
  source: 'library' | 'local';
}

export interface LibraryIndex {
  downloaded: StoredTrack[];
  imports: StoredTrack[];
}

const EMPTY_INDEX: LibraryIndex = { downloaded: [], imports: [] };

function libraryDir(): Directory {
  return new Directory(Paths.document, 'library');
}
function importsDir(): Directory {
  return new Directory(Paths.document, 'imports');
}
function indexFile(): File {
  return new File(Paths.document, 'library-index.json');
}

function ensureDir(dir: Directory): Directory {
  try {
    if (!dir.exists) dir.create({ intermediates: true });
  } catch {
    // Already exists (race) — fine.
  }
  return dir;
}

export async function loadIndex(): Promise<LibraryIndex> {
  try {
    const f = indexFile();
    if (!f.exists) return EMPTY_INDEX;
    const parsed = JSON.parse(await f.text()) as Partial<LibraryIndex>;
    const clean = (list: unknown): StoredTrack[] =>
      Array.isArray(list)
        ? list.filter(
            (s): s is StoredTrack =>
              !!s &&
              typeof s === 'object' &&
              typeof (s as StoredTrack).id === 'string' &&
              typeof (s as StoredTrack).fileName === 'string' &&
              ((s as StoredTrack).source === 'library' || (s as StoredTrack).source === 'local'),
          )
        : [];
    return { downloaded: clean(parsed.downloaded), imports: clean(parsed.imports) };
  } catch {
    return EMPTY_INDEX;
  }
}

export async function saveIndex(index: LibraryIndex): Promise<void> {
  const f = indexFile();
  if (!f.exists) f.create({ intermediates: true });
  await f.write(JSON.stringify(index));
}

/** Local file URI for a stored track, or null if the file vanished. */
export function storedTrackUri(stored: StoredTrack): string | null {
  // Called during render (storedToTrack in useMemo) — must never throw.
  try {
    const dir = stored.source === 'library' ? libraryDir() : importsDir();
    const f = new File(dir, stored.fileName);
    return f.exists ? f.uri : null;
  } catch {
    return null;
  }
}

export function storedToTrack(stored: StoredTrack): Track | null {
  const uri = storedTrackUri(stored);
  if (!uri) return null;
  return {
    id: stored.id,
    title: stored.title,
    artist: stored.artist,
    albumTitle: stored.albumTitle,
    durationSec: stored.durationSec,
    artworkUrl: unsignArtworkUrl(stored.artworkUrl),
    artworkKey: stored.artworkKey,
    sourceId: stored.sourceId,
    sourceUrl: stored.sourceUrl,
    publishedAt: stored.publishedAt,
    waveformPeaks: sanitizeWaveformPeaks(stored.waveformPeaks),
    uri,
    source: 'local',
  };
}

function cacheFile(): File {
  return new File(Paths.document, 'library-cache.json');
}

/**
 * Last-known manifest (metadata + playlists, signed URLs stripped),
 * persisted on every successful fetch so a backend outage shows the
 * saved library instead of an empty screen (Dec 22, 2026).
 */
export async function loadLibraryCache(): Promise<CachedLibrary | null> {
  try {
    const f = cacheFile();
    const saved = f.exists ? await f.text() : null;
    // Bundled seed backfills a phone with no saved cache yet; a real
    // saved cache always wins, first successful fetch overwrites.
    return pickLibraryCache(saved, SEED_LIBRARY_CACHE_JSON);
  } catch {
    return pickLibraryCache(null, SEED_LIBRARY_CACHE_JSON);
  }
}

export async function saveLibraryCache(
  tracks: Track[],
  playlists: LibraryPlaylist[],
): Promise<void> {
  try {
    const f = cacheFile();
    if (!f.exists) f.create({ intermediates: true });
    await f.write(serializeLibraryCache(tracks, playlists, new Date().toISOString()));
  } catch {
    // Best-effort; a failed cache write must not break refresh.
  }
}

export type ManifestResult =
  | { state: 'unconfigured' }
  | { state: 'ok'; tracks: Track[]; playlists: LibraryPlaylist[] }
  | { state: 'error'; message: string };

/** Fetch the library manifest and map it to playable streaming tracks. */
export async function fetchLibraryTracks(): Promise<ManifestResult> {
  const config = await loadBackendConfig();
  if (!config) return { state: 'unconfigured' };
  const startedAt = Date.now();
  try {
    // Timeout: a hung manifest fetch must surface as an error, not look
    // like a dead command / empty library forever.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    let res: Response;
    try {
      res = await fetch(`${config.backendUrl}/v2/library`, {
        headers: authHeaders(config),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      trackApi('library', startedAt, false, res.status);
      return { state: 'error', message: `Library request failed (${res.status}).` };
    }
    trackApi('library', startedAt, true, res.status);
    const manifest = (await res.json()) as LibraryManifest;
    const rawTracks = Array.isArray(manifest.tracks) ? manifest.tracks : [];
    const tracks: Track[] = rawTracks
      .filter(
        (t) =>
          !!t &&
          typeof t.id === 'string' &&
          typeof t.title === 'string' &&
          typeof t.key === 'string' &&
          t.key.length > 0 &&
          typeof t.streamUrl === 'string' &&
          t.streamUrl.startsWith('http'),
      )
      .map((t) => ({
        id: t.id,
        title: t.title,
        artist: typeof t.artist === 'string' && t.artist ? t.artist : 'Unknown artist',
        albumTitle: t.albumTitle,
        durationSec: t.durationSec,
        // Signed URL (12h). Stored copies expire; the manifest refresh
        // re-signs, and downloaded tracks play from local files anyway.
        artworkUrl: t.artworkUrl,
        artworkKey: t.artworkKey,
        waveformPeaks: sanitizeWaveformPeaks(t.waveformPeaks),
        ...sanitizeTrackSourceMeta(t),
        key: t.key,
        uri: t.streamUrl!,
        source: 'library' as const,
      }));
    // Playlists resolve against the playable tracks only: an id whose
    // track was filtered out above is dropped here, not in the UI.
    const playlists = sanitizePlaylists(manifest.playlists, tracks.map((t) => t.id));
    return { state: 'ok', tracks, playlists };
  } catch {
    trackApi('library', startedAt, false);
    return { state: 'error', message: 'Could not reach your library. Check your connection and try again.' };
  }
}

function safeFileName(id: string, hint: string): string {
  const extMatch = hint.match(/\.[a-z0-9]{2,5}(?:\?|$)/i);
  const ext = extMatch ? extMatch[0].replace('?', '').toLowerCase() : '.mp3';
  const base = id.replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'track';
  return `${base}${ext}`;
}

/** Download a library track for offline playback. Returns the stored record. */
export async function downloadTrack(track: Track): Promise<StoredTrack> {
  if (typeof track.uri !== 'string' || !track.uri.startsWith('http')) {
    throw new Error('Only streaming library tracks can be downloaded.');
  }
  const dir = ensureDir(libraryDir());
  const fileName = safeFileName(track.id, track.key ?? track.uri);
  const dest = new File(dir, fileName);
  // Signed URL carries its own authorization; no headers needed.
  await File.downloadFileAsync(track.uri, dest, { idempotent: true });
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    albumTitle: track.albumTitle,
    durationSec: track.durationSec,
    artworkUrl: unsignArtworkUrl(track.artworkUrl),
    artworkKey: track.artworkKey,
    sourceId: track.sourceId,
    sourceUrl: track.sourceUrl,
    publishedAt: track.publishedAt,
    waveformPeaks: sanitizeWaveformPeaks(track.waveformPeaks),
    fileName,
    source: 'library',
  };
}

export function deleteStoredFile(stored: StoredTrack): void {
  try {
    const dir = stored.source === 'library' ? libraryDir() : importsDir();
    const f = new File(dir, stored.fileName);
    if (f.exists) f.delete();
  } catch {
    // Best-effort cleanup; index removal still proceeds.
  }
}

function cleanTitle(fileName: string): string {
  return fileName
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Imported track';
}

/** Pick audio files from Files/iCloud Drive and copy them into imports/. */
export async function importFromFiles(): Promise<StoredTrack[]> {
  const result = await DocumentPicker.getDocumentAsync({
    type: 'audio/*',
    multiple: true,
    copyToCacheDirectory: true,
  });
  if (result.canceled) return [];
  const dir = ensureDir(importsDir());
  const imported: StoredTrack[] = [];
  for (const asset of result.assets) {
    const title = cleanTitle(asset.name);
    const id = `import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const fileName = safeFileName(id, asset.name);
    const dest = new File(dir, fileName);
    await new File(asset.uri).copy(dest, { overwrite: true });
    imported.push({ id, title, artist: 'Imported', fileName, source: 'local' });
  }
  return imported;
}
