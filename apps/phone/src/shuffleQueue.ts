/**
 * Shuffle queue math — pure, testable, no native calls.
 *
 * Why append-only: expo-audio's iOS AudioPlaylist.insert() ALWAYS calls
 * rebuildPlaylist(startingAt:) natively — it creates a brand-new
 * AVPlayerItem for the current track, removeAllItems(), and re-inserts.
 * The new item starts at 0:00, so any insert (and any remove at/before
 * the current index, which also rebuilds) resets the playing song to
 * the beginning. Verified in node_modules/expo-audio/ios/
 * AudioPlaylist.swift (insert/remove/rebuildPlaylist), Dec 18 2026.
 *
 * The only native mutations that leave the current item untouched:
 *   - add(source)          appends after the last item
 *   - remove(index)        only when index > currentIndex
 * So shuffle/unshuffle keep the prefix through the current track
 * exactly as-is and rewrite only the upcoming tail via remove+add.
 * History (tracks before current) is immutable while playing — same
 * as Spotify: shuffle applies to what's upcoming.
 */

export interface QueueTrackRef {
  id: string;
}

/** Fisher-Yates copy; rng injectable for tests. */
export function shuffled<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

/**
 * Queue after turning shuffle ON: prefix through current unchanged,
 * upcoming tail shuffled. Current track identity + index preserved.
 */
export function shuffleUpcoming<T extends QueueTrackRef>(
  queue: readonly T[],
  currentIndex: number,
  rng: () => number = Math.random,
): T[] {
  if (currentIndex < 0 || currentIndex >= queue.length) return shuffled(queue, rng);
  const prefix = queue.slice(0, currentIndex + 1);
  const upcoming = queue.slice(currentIndex + 1);
  return [...prefix, ...shuffled(upcoming, rng)];
}

/**
 * Queue after turning shuffle OFF: prefix through current unchanged,
 * upcoming tail restored to the original (pre-shuffle) relative order.
 * Tracks not in the original order keep their relative order at the end.
 */
export function unshuffleUpcoming<T extends QueueTrackRef>(
  queue: readonly T[],
  currentIndex: number,
  originalOrder: readonly QueueTrackRef[],
): T[] {
  if (currentIndex < 0 || currentIndex >= queue.length) return [...queue];
  const prefix = queue.slice(0, currentIndex + 1);
  const upcoming = queue.slice(currentIndex + 1);
  const rank = new Map(originalOrder.map((t, i) => [t.id, i]));
  const known = upcoming
    .filter((t) => rank.has(t.id))
    .sort((a, b) => (rank.get(a.id) as number) - (rank.get(b.id) as number));
  const extras = upcoming.filter((t) => !rank.has(t.id));
  return [...prefix, ...known, ...extras];
}

export interface AppendOnlyPlan {
  /** Native indices to remove, descending; all > currentIndex. */
  removeIndices: number[];
  /** Track ids to append via add(), in order. */
  appendIds: string[];
}

/**
 * Plan transforming the native playlist from prevIds to nextIds using
 * ONLY remove-after-current + add-append, or null if impossible
 * (prefix through current differs, or track set changed) — caller
 * then falls back to a full rebuild with position restore.
 */
export function planAppendOnlySync(
  prevIds: readonly string[],
  nextIds: readonly string[],
  currentIndex: number,
): AppendOnlyPlan | null {
  if (prevIds.length !== nextIds.length || prevIds.length === 0) return null;
  if (currentIndex < 0 || currentIndex >= prevIds.length) return null;
  const prevSet = new Set(prevIds);
  if (!nextIds.every((id) => prevSet.has(id))) return null;
  // Prefix through current must be identical: touching it natively
  // (insert/remove at or before current) rebuilds and resets playback.
  for (let i = 0; i <= currentIndex; i++) {
    if (prevIds[i] !== nextIds[i]) return null;
  }
  const removeIndices: number[] = [];
  for (let i = prevIds.length - 1; i > currentIndex; i--) removeIndices.push(i);
  return { removeIndices, appendIds: nextIds.slice(currentIndex + 1) };
}
