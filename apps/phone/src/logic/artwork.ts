import type { Track } from '../types';

/**
 * Album-art metadata merge (the owner Dec 19, 2026: "album art is always
 * the default cat"). Signed artwork URLs are never persisted, so a
 * restored queue starts with no artwork; the manifest refresh mints
 * fresh signed URLs. Two races used to strand the fallback forever:
 *  1. refresh finished BEFORE queue restore, so its merge hit the seed
 *     queue and the restored queue (no artwork) overwrote it;
 *  2. the native-playlist sync key is id+audio-uri only, so artwork
 *     arriving later never updated the nativeQueue snapshot the player
 *     renders `current` from (downloaded local uri never changes).
 * Both merges live here so tests cover the exact code App calls.
 */

/** Merge fresh manifest tracks into an existing queue by id. Local
 *  downloaded file URIs are kept; empty/expired signed stream URIs are
 *  re-signed; artwork/metadata always take the fresh values. */
export function mergeFreshLibraryTracks(queue: Track[], fresh: Track[]): Track[] {
  if (fresh.length === 0) return queue;
  const byId = new Map(fresh.map((t) => [t.id, t]));
  let changed = false;
  const out = queue.map((t) => {
    const f = byId.get(t.id);
    if (!f) return t;
    const needsUri = typeof t.uri === 'string' && (t.uri === '' || t.uri.includes('sig='));
    const merged: Track = {
      ...t,
      title: f.title,
      artist: f.artist,
      albumTitle: f.albumTitle ?? t.albumTitle,
      durationSec: f.durationSec ?? t.durationSec,
      key: f.key ?? t.key,
      artworkKey: f.artworkKey ?? t.artworkKey,
      artworkUrl: f.artworkUrl ?? t.artworkUrl,
      sourceId: f.sourceId ?? t.sourceId,
      sourceUrl: f.sourceUrl ?? t.sourceUrl,
      publishedAt: f.publishedAt ?? t.publishedAt,
      waveformPeaks: f.waveformPeaks ?? t.waveformPeaks,
      uri: needsUri ? f.uri : t.uri,
    };
    if (
      merged.uri !== t.uri || merged.artworkUrl !== t.artworkUrl ||
      merged.artworkKey !== t.artworkKey || merged.title !== t.title ||
      merged.publishedAt !== t.publishedAt || merged.sourceUrl !== t.sourceUrl ||
      merged.waveformPeaks !== t.waveformPeaks
    ) changed = true;
    return merged;
  });
  return changed ? out : queue;
}

/** Refresh the metadata snapshot behind the native playlist WITHOUT
 *  touching the native playlist itself: same id+uri sequence, newer
 *  artwork/title/etc. Returns the original array when nothing changed
 *  (so callers can skip setState), or when sequences differ (a real
 *  queue change is the native sync effect's job). */
export function syncNativeQueueMetadata(nativeQueue: Track[], playable: Track[]): Track[] {
  if (nativeQueue.length === 0 || nativeQueue.length !== playable.length) return nativeQueue;
  let changed = false;
  const out = nativeQueue.map((t, i) => {
    const p = playable[i]!;
    if (p.id !== t.id || String(p.uri) !== String(t.uri)) return t;
    if (
      p.artworkUrl === t.artworkUrl && p.artworkKey === t.artworkKey &&
      p.title === t.title && p.artist === t.artist &&
      p.publishedAt === t.publishedAt && p.sourceUrl === t.sourceUrl &&
      p.waveformPeaks === t.waveformPeaks
    ) return t;
    changed = true;
    return { ...t, title: p.title, artist: p.artist, albumTitle: p.albumTitle ?? t.albumTitle,
      durationSec: p.durationSec ?? t.durationSec, artworkKey: p.artworkKey ?? t.artworkKey,
      artworkUrl: p.artworkUrl ?? t.artworkUrl,
      sourceId: p.sourceId ?? t.sourceId, sourceUrl: p.sourceUrl ?? t.sourceUrl,
      publishedAt: p.publishedAt ?? t.publishedAt,
      waveformPeaks: p.waveformPeaks ?? t.waveformPeaks };
  });
  return changed ? out : nativeQueue;
}

/** Signed URLs expire (12h) — never keep one as a stored track's
 *  artwork; the manifest refresh re-signs by artworkKey/id. */
export function unsignArtworkUrl(url: string | undefined): string | undefined {
  return url && !url.includes('sig=') ? url : undefined;
}
