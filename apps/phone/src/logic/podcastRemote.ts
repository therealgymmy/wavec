/**
 * Pure target selection for the remote `podcast_play` command
 * (the owner, Dec 23 2026: "switch to playing a podcast" via glasses
 * must get the same no-phone-tap treatment as switching to music).
 *
 * No args = resume the most recent episode (current, else
 * lastPlayed). `episodeId` = that episode wherever it is known
 * (current / lastPlayed / episode cache). `showTitle` = the named
 * show's latest episode; when the cache has none for that show the
 * caller is told to refresh the feed and re-select (`needs-feed`)
 * instead of guessing.
 *
 * Structural types only: podcast.ts imports expo-file-system, and
 * this module must stay unit-testable under plain node.
 */

export interface PodcastRemoteShow {
  id: string;
  title: string;
}

export interface PodcastRemoteEpisode {
  id: string;
  showId?: string;
  title: string;
  publishedAt?: string;
  durationSec?: number;
}

export type PodcastRemoteSelection<S extends PodcastRemoteShow, E extends PodcastRemoteEpisode> =
  | { kind: 'play'; show: S; episode: E }
  | { kind: 'needs-feed'; show: S }
  | { kind: 'error'; detail: string };

export function normalizePodcastTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Exact normalized match wins; otherwise a unique substring match
 *  either way ("daily" -> "The Daily"). Ambiguous substring matches
 *  are an error, never a guess — playing the wrong show hands-free
 *  is worse than not playing. */
export function matchPodcastShow<S extends PodcastRemoteShow>(
  shows: readonly S[],
  showTitle: string,
): { show: S } | { detail: string } {
  const want = normalizePodcastTitle(showTitle);
  if (!want) return { detail: 'show-not-found' };
  const exact = shows.filter((s) => normalizePodcastTitle(s.title) === want);
  if (exact.length === 1) return { show: exact[0]! };
  if (exact.length > 1) return { detail: 'ambiguous-show' };
  const partial = shows.filter((s) => {
    const have = normalizePodcastTitle(s.title);
    return have.includes(want) || want.includes(have);
  });
  if (partial.length === 1) return { show: partial[0]! };
  return { detail: partial.length > 1 ? 'ambiguous-show' : 'show-not-found' };
}

export function selectPodcastRemoteTarget<
  S extends PodcastRemoteShow,
  E extends PodcastRemoteEpisode,
>(input: {
  shows: readonly S[];
  current?: { show: S; episode: E } | null;
  lastPlayed?: { showId: string; episode: E } | null;
  episodesByShow?: Record<string, readonly E[]>;
  showTitle?: string;
  episodeId?: string;
}): PodcastRemoteSelection<S, E> {
  const { shows, current, lastPlayed, episodesByShow } = input;
  const showById = (id: string | undefined) =>
    id ? shows.find((s) => s.id === id) : undefined;

  if (input.episodeId) {
    const id = input.episodeId;
    if (current?.episode.id === id) {
      return { kind: 'play', show: current.show, episode: current.episode };
    }
    if (lastPlayed?.episode.id === id) {
      const show = showById(lastPlayed.showId);
      if (show) return { kind: 'play', show, episode: lastPlayed.episode };
    }
    for (const [showId, episodes] of Object.entries(episodesByShow ?? {})) {
      const episode = episodes.find((e) => e.id === id);
      if (!episode) continue;
      const show = showById(episode.showId) ?? showById(showId);
      if (show) return { kind: 'play', show, episode };
    }
    return { kind: 'error', detail: 'episode-not-found' };
  }

  if (input.showTitle) {
    const matched = matchPodcastShow(shows, input.showTitle);
    if ('detail' in matched) return { kind: 'error', detail: matched.detail };
    const episodes = [...(episodesByShow?.[matched.show.id] ?? [])]
      .sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')));
    const episode = episodes[0];
    if (!episode) return { kind: 'needs-feed', show: matched.show };
    return { kind: 'play', show: matched.show, episode };
  }

  // Bare "play a podcast": resume the most recent episode.
  if (current) return { kind: 'play', show: current.show, episode: current.episode };
  if (lastPlayed?.episode) {
    const show = showById(lastPlayed.showId);
    if (show) return { kind: 'play', show, episode: lastPlayed.episode };
  }
  return { kind: 'error', detail: 'no-podcast-to-resume' };
}
