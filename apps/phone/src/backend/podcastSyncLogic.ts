/**
 * Pure conversion between the app's local PodcastState shape and the
 * versioned sync document (shared/protocol.ts). No React Native imports,
 * so node:test covers this directly.
 *
 * The diff direction is the subtle one: `prev` is the last sync document
 * this device applied, and `local` is its descendant. Anything present
 * in prev but removed locally is a deliberate unsubscribe / un-play and
 * becomes a tombstone stamped now. Anything unchanged keeps its old
 * stamp, so a stale device cannot win last-write-wins just by syncing
 * late. First sync on a device never diffs (see podcastSync.ts): it
 * merges a migrated local state instead, so a fresh install cannot
 * tombstone the owner's library.
 */

import type { SyncStateV2 } from '../../../../shared/protocol';

export interface LocalShow {
  id: string;
  title: string;
  author: string;
  feedUrl: string;
  artworkUrl?: string;
  appleCollectionId?: number;
  lastCheckedAt?: string;
  seenEpisodeIds: string[];
}

export interface LocalEpisodeSnapshot {
  id: string;
  title: string;
  audioUrl: string;
  publishedAt: string;
  durationSec?: number;
  artworkUrl?: string;
  transcriptUrl?: string;
  transcriptType?: string;
}

export interface LocalPodcastState {
  shows: LocalShow[];
  lastPlayed?: { showId: string; episode: LocalEpisodeSnapshot } | null;
  downloads: Record<string, string>;
  progress: Record<string, number>;
  playedIds?: string[];
  mergedSeedIds?: string[];
  speed: number;
}

export function diffToSyncDoc(
  prev: SyncStateV2,
  local: LocalPodcastState,
  deviceId: string,
  now: number,
): SyncStateV2 {
  const shows: SyncStateV2['shows'] = {};
  const localIds = new Set<string>();
  for (const show of local.shows) {
    localIds.add(show.id);
    const before = prev.shows[show.id];
    const unchanged = before?.subscribed &&
      before.feedUrl === show.feedUrl &&
      before.title === show.title &&
      before.author === show.author &&
      before.artworkUrl === show.artworkUrl &&
      before.appleCollectionId === show.appleCollectionId;
    const lastCheckedAt = show.lastCheckedAt ? Date.parse(show.lastCheckedAt) : undefined;
    shows[show.id] = {
      at: unchanged ? before.at : now,
      deviceId: unchanged ? before.deviceId : deviceId,
      subscribed: true,
      feedUrl: show.feedUrl,
      title: show.title,
      author: show.author,
      artworkUrl: show.artworkUrl,
      appleCollectionId: show.appleCollectionId,
      seenEpisodeIds: [...new Set([
        ...(before?.seenEpisodeIds ?? []),
        ...show.seenEpisodeIds,
      ])].sort().slice(-150),
      lastCheckedAt: Math.max(before?.lastCheckedAt ?? 0, lastCheckedAt ?? 0) || undefined,
    };
  }
  for (const [id, before] of Object.entries(prev.shows)) {
    if (localIds.has(id)) continue;
    // Removed locally: tombstone. Already a tombstone: keep its stamp.
    shows[id] = before.subscribed
      ? { ...before, subscribed: false, at: now, deviceId }
      : before;
  }

  const playedSet = new Set(local.playedIds ?? []);
  const episodes: SyncStateV2['episodes'] = {};
  const episodeIds = new Set([
    ...Object.keys(prev.episodes),
    ...playedSet,
    ...Object.keys(local.progress),
  ]);
  for (const id of episodeIds) {
    const before = prev.episodes[id];
    const played = playedSet.has(id) ? true : before?.played === true ? false : before?.played;
    const playedChanged = played !== before?.played;
    const progressSec = local.progress[id] ?? before?.progressSec;
    const progressChanged = progressSec !== before?.progressSec;
    if (played === undefined && progressSec === undefined) continue;
    episodes[id] = {
      at: playedChanged || progressChanged ? now : (before?.at ?? now),
      deviceId: playedChanged || progressChanged ? deviceId : (before?.deviceId ?? deviceId),
      played,
      playedAt: played === undefined ? undefined
        : playedChanged ? now : (before?.playedAt ?? before?.at ?? now),
      progressSec,
      progressAt: progressSec === undefined ? undefined
        : progressChanged ? now : (before?.progressAt ?? before?.at ?? now),
    };
  }

  const localLast = local.lastPlayed
    ? {
        showId: local.lastPlayed.showId,
        episodeId: local.lastPlayed.episode.id,
        episode: {
          title: local.lastPlayed.episode.title,
          audioUrl: local.lastPlayed.episode.audioUrl,
          publishedAt: local.lastPlayed.episode.publishedAt,
          durationSec: local.lastPlayed.episode.durationSec,
          artworkUrl: local.lastPlayed.episode.artworkUrl,
          transcriptUrl: local.lastPlayed.episode.transcriptUrl,
          transcriptType: local.lastPlayed.episode.transcriptType,
        },
      }
    : null;
  const prevLast = prev.lastPlayed;
  const lastUnchanged = (prevLast?.value?.showId ?? null) === (localLast?.showId ?? null) &&
    (prevLast?.value?.episodeId ?? null) === (localLast?.episodeId ?? null);
  const lastPlayed = lastUnchanged && prevLast
    ? { ...prevLast, value: localLast ?? prevLast.value }
    : localLast || prevLast
      ? { at: now, deviceId, value: localLast }
      : null;

  const speed = prev.speed && prev.speed.value === local.speed
    ? prev.speed
    : { at: now, deviceId, value: local.speed };

  return {
    version: 2,
    shows,
    episodes,
    mergedSeedIds: [...new Set([
      ...prev.mergedSeedIds,
      ...(local.mergedSeedIds ?? []),
    ])].sort(),
    lastPlayed,
    speed,
  };
}

export function applySyncDoc<T extends LocalPodcastState>(doc: SyncStateV2, local: T): T {
  const subscribed = Object.entries(doc.shows).filter(([, s]) => s.subscribed);
  const byId = new Map(subscribed);
  const orderedIds = [
    ...local.shows.map((s) => s.id).filter((id) => byId.has(id)),
    ...subscribed.map(([id]) => id).filter((id) => !local.shows.some((s) => s.id === id)),
  ];
  const shows: LocalShow[] = orderedIds.map((id) => {
    const s = byId.get(id)!;
    return {
      id,
      title: s.title,
      author: s.author,
      feedUrl: s.feedUrl,
      artworkUrl: s.artworkUrl,
      appleCollectionId: s.appleCollectionId,
      lastCheckedAt: s.lastCheckedAt ? new Date(s.lastCheckedAt).toISOString() : undefined,
      seenEpisodeIds: s.seenEpisodeIds,
    };
  });

  const playedIds = Object.entries(doc.episodes)
    .filter(([, e]) => e.played === true)
    .sort((a, b) => (a[1].playedAt ?? a[1].at) - (b[1].playedAt ?? b[1].at))
    .map(([id]) => id)
    .slice(-2000);
  const progress: Record<string, number> = {};
  for (const [id, e] of Object.entries(doc.episodes)) {
    if (typeof e.progressSec === 'number' && e.progressSec > 0) progress[id] = e.progressSec;
  }

  let lastPlayed: LocalPodcastState['lastPlayed'] = null;
  const docLast = doc.lastPlayed?.value;
  if (docLast) {
    if (docLast.episode) {
      lastPlayed = {
        showId: docLast.showId,
        episode: { id: docLast.episodeId, ...docLast.episode },
      };
    } else if (local.lastPlayed?.episode.id === docLast.episodeId) {
      lastPlayed = local.lastPlayed;
    }
  }

  return {
    ...local,
    shows: shows as T['shows'],
    playedIds,
    progress,
    mergedSeedIds: doc.mergedSeedIds,
    speed: doc.speed?.value ?? local.speed,
    lastPlayed: lastPlayed as T['lastPlayed'],
    // downloads stay device-local, untouched by sync.
  };
}
