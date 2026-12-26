import type { LibraryPlaylist, Track } from '../types';

/**
 * Music playlist resolution. Playlists come from the library manifest
 * (shared/protocol.ts LibraryPlaylist) and reference manifest tracks by
 * id. Music only: a playlist queue is built from library tracks and
 * played through the same onPlayList path as a library row tap, which
 * turns shuffle off and queues the whole list in order.
 *
 * Order rule: manifest `trackIds` order is authoritative for display
 * and playback. The publisher orders ids chronologically (oldest
 * first, by each track's publishedAt) when that is the intent —
 * `chronologicalTrackIds` builds that order — and the app never
 * re-sorts, so an intentional non-chronological playlist stays as
 * published.
 */

export interface ResolvedPlaylist {
  playlist: LibraryPlaylist;
  /** Tracks in manifest order; duplicates and missing ids removed. */
  tracks: Track[];
  /** Referenced ids with no matching library track, in manifest order. */
  missingIds: string[];
}

/** Dedupe ids preserving first occurrence; drop empty/non-string ids. */
export function dedupeTrackIds(ids: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Resolve one playlist against the current library tracks. The track
 * objects are passed through untouched, so a downloaded track keeps
 * its local file uri in the playlist queue. Missing ids (track removed
 * from the library, or not yet synced) are dropped and reported, never
 * rendered as placeholders.
 */
export function resolvePlaylistTracks(
  playlist: LibraryPlaylist,
  libraryTracks: readonly Track[],
): ResolvedPlaylist {
  const byId = new Map(libraryTracks.map((t) => [t.id, t]));
  const tracks: Track[] = [];
  const missingIds: string[] = [];
  for (const id of dedupeTrackIds(playlist.trackIds)) {
    const track = byId.get(id);
    if (track) tracks.push(track);
    else missingIds.push(id);
  }
  return { playlist, tracks, missingIds };
}

export function resolvePlaylists(
  playlists: readonly LibraryPlaylist[],
  libraryTracks: readonly Track[],
): ResolvedPlaylist[] {
  return playlists.map((playlist) => resolvePlaylistTracks(playlist, libraryTracks));
}

/**
 * Chronological (oldest-first) track ids for building a manifest
 * playlist: valid publishedAt ascending; tracks with a missing or
 * invalid date keep their relative order after the dated ones.
 * Duplicate ids keep the first occurrence.
 */
export function chronologicalTrackIds(
  tracks: readonly { id: string; publishedAt?: string }[],
): string[] {
  const seen = new Set<string>();
  const dated: { id: string; at: number; index: number }[] = [];
  const undated: string[] = [];
  tracks.forEach((track, index) => {
    if (!track.id || seen.has(track.id)) return;
    seen.add(track.id);
    const at = track.publishedAt ? Date.parse(track.publishedAt) : NaN;
    if (Number.isFinite(at)) dated.push({ id: track.id, at, index });
    else undated.push(track.id);
  });
  dated.sort((a, b) => a.at - b.at || a.index - b.index);
  return [...dated.map((d) => d.id), ...undated];
}

/** Index a tapped playlist track starts at within the full playlist
 *  queue; -1 when the track is not in the resolved queue. */
export function playlistStartIndex(
  resolvedTracks: readonly Track[],
  trackId: string,
): number {
  return resolvedTracks.findIndex((t) => t.id === trackId);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Jan 5, 2026" for an ISO publishedAt/updatedAt, in UTC so a
 *  date-only value never shifts a day with the device timezone.
 *  Null for missing/invalid values (row simply shows no date). */
export function formatPublishedDate(iso: string | undefined): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const d = new Date(at);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}
