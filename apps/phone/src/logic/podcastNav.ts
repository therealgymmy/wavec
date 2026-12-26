/**
 * Podcast now-playing navigation origin (the owner Dec 19, 2026).
 *
 * Dismissing the podcast player (drag-down or the down button)
 * returns to wherever the episode was opened from:
 *   home -> episode directly  => back to podcast home (library)
 *   home -> show -> episode   => back to that show page
 * A small "Show" button in the player always goes to the episode's
 * show page regardless of origin. The screen mounted under the
 * glass sheet is the origin screen, so the drag reveals the place
 * the dismiss will land.
 */

export type PodcastPlayerOrigin =
  | { kind: 'library' }
  | { kind: 'show'; showId: string };

export type PodcastNavScreen =
  | { kind: 'library' }
  | { kind: 'add' }
  | { kind: 'show'; showId: string }
  | { kind: 'player'; origin: PodcastPlayerOrigin };

/** Origin for a player opened from `current`. Re-opening/refreshing
 * the player while it is already up (dock tap, resume, seek on an
 * unloaded episode) keeps the original origin instead of resetting
 * it to wherever the sheet happens to be. */
export function playerOriginFor(current: PodcastNavScreen): PodcastPlayerOrigin {
  if (current.kind === 'player') return current.origin;
  if (current.kind === 'show') return { kind: 'show', showId: current.showId };
  return { kind: 'library' };
}

/** Where drag-down / down-button dismiss lands. */
export function playerDismissTarget(
  origin: PodcastPlayerOrigin,
): { kind: 'library' } | { kind: 'show'; showId: string } {
  return origin.kind === 'show'
    ? { kind: 'show', showId: origin.showId }
    : { kind: 'library' };
}

/** Screen mounted under the player sheet during drag-down: the
 * origin, so the reveal matches the landing. */
export function playerBackdropKind(origin: PodcastPlayerOrigin): 'library' | 'show' {
  return origin.kind;
}
