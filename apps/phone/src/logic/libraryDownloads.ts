// Music-library downloads are all-or-nothing in the UI (the owner,
// Dec 20 2026): the old per-track pill on the right of every row was
// too easy to tap and accidentally undownload a track, and he pretty
// much always wants everything downloaded anyway. Rows show only a
// subtle non-tappable offline indicator; the one download action is
// Download all (library or playlist). Podcast episode downloads stay
// manual per-episode in the podcast world — untouched by this.
export const LIBRARY_DOWNLOAD_UI = {
  individualToggle: false,
  downloadAll: true,
} as const;

/** Tracks from `tracks` not yet downloaded, order preserved. */
export function tracksToDownload<T extends { id: string }>(
  tracks: readonly T[],
  downloadedIds: ReadonlySet<string>,
): T[] {
  return tracks.filter((t) => !downloadedIds.has(t.id));
}

export function downloadAllLabel(opts: {
  total: number;
  downloaded: number;
  downloading: boolean;
  progress: { done: number; total: number } | null;
}): string {
  if (opts.downloading) {
    return opts.progress
      ? `Downloading… ${opts.progress.done}/${opts.progress.total}`
      : 'Downloading…';
  }
  const remaining = Math.max(0, opts.total - opts.downloaded);
  if (opts.total > 0 && remaining === 0) return 'All downloaded ✓';
  return `Download all · ${remaining}`;
}

/** Downloaded count shown next to the library size: intersection
 * only. Counting every stored download let an orphan (a track
 * removed from the backend after downloading, e.g. a culled
 * playlist track) show "54 TRACKS · 55 DOWNLOADED" (Dec 20 2026). */
export function downloadedInLibraryCount(
  libraryTracks: readonly { id: string }[],
  downloadedIds: ReadonlySet<string>,
): number {
  return libraryTracks.filter((t) => downloadedIds.has(t.id)).length;
}

/** Stored downloads whose track is no longer in the library
 * manifest — safe to prune (file + index record) once a non-empty
 * manifest has loaded successfully. Imports are a separate list
 * and never pass through here. */
export function orphanDownloads<T extends { id: string }>(
  downloaded: readonly T[],
  libraryTracks: readonly { id: string }[],
): T[] {
  if (libraryTracks.length === 0) return [];
  const ids = new Set(libraryTracks.map((t) => t.id));
  return downloaded.filter((d) => !ids.has(d.id));
}
