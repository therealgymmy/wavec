/**
 * Podcast home Resume button (the owner, Dec 22, 2026): the old top
 * Continue/Now-Playing card duplicated the floating dock, so it is
 * gone. A small Resume pill sits left of + Add instead, shown only
 * when a podcast is NOT actively playing (music playing, podcast
 * paused, or nothing playing) and a most-recent episode exists.
 * While a podcast is playing the pill disappears — the floating
 * dock is the now-playing surface.
 */
export function showPodcastResumeButton(opts: {
  hasLastPlayed: boolean;
  podcastPlaying: boolean;
}): boolean {
  return opts.hasLastPlayed && !opts.podcastPlaying;
}

/** Resume at the saved position, unless the episode was effectively
 *  finished (within 30s of the end), in which case start over —
 *  same rule the old Continue card's PLAY AGAIN used. */
export function podcastResumeFromStart(opts: {
  progressSec: number;
  durationSec: number;
}): boolean {
  return opts.durationSec > 0 && opts.progressSec >= opts.durationSec - 30;
}
