// Podcast sync diff/apply audit — run: npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSyncState, migrateLegacyPodcastState, type SyncStateV2 } from '../../../shared/protocol.ts';
import {
  applySyncDoc, diffToSyncDoc, type LocalPodcastState,
} from '../src/backend/podcastSyncLogic.ts';

const NOW = Date.parse('2026-12-19T21:00:00Z');

const local = (patch: Partial<LocalPodcastState>): LocalPodcastState => ({
  shows: [], downloads: {}, progress: {}, playedIds: [], mergedSeedIds: [],
  speed: 1, lastPlayed: null, ...patch,
});
const show = (id: string) => ({
  id, title: `Show ${id}`, author: 'A', feedUrl: `https://x/${id}`,
  seenEpisodeIds: [] as string[],
});

test('diff: unchanged facts keep old stamps (stale device cannot win by syncing late)', () => {
  const prev = migrateLegacyPodcastState(
    { shows: [show('s1')], playedIds: ['e1'], progress: { e1: 30 }, speed: 1.5 },
    'phone-a', NOW,
  );
  const doc = diffToSyncDoc(prev, local({
    shows: [show('s1')], playedIds: ['e1'], progress: { e1: 30 }, speed: 1.5,
  }), 'phone-a', NOW + 999_000);
  assert.equal(doc.shows.s1.at, NOW);
  assert.equal(doc.episodes.e1.playedAt, NOW);
  assert.equal(doc.episodes.e1.progressAt, NOW);
  assert.equal(doc.speed?.at, NOW);
});

test('diff: unsubscribe and un-play become tombstones stamped now', () => {
  const prev = migrateLegacyPodcastState(
    { shows: [show('s1'), show('s2')], playedIds: ['e1'] }, 'phone-a', NOW,
  );
  const doc = diffToSyncDoc(prev, local({ shows: [show('s2')] }), 'phone-a', NOW + 5000);
  assert.equal(doc.shows.s1.subscribed, false);
  assert.equal(doc.shows.s1.at, NOW + 5000);
  assert.equal(doc.episodes.e1.played, false);
  assert.equal(doc.episodes.e1.playedAt, NOW + 5000);
  // Merging the tombstone doc over the old doc keeps the removal.
  const merged = mergeSyncState(prev, doc);
  assert.equal(merged.shows.s1.subscribed, false);
  assert.equal(merged.episodes.e1.played, false);
});

test('diff: progress-only change restamps progress, not played', () => {
  const prev = migrateLegacyPodcastState(
    { shows: [show('s1')], playedIds: ['e1'], progress: { e1: 30 } }, 'phone-a', NOW,
  );
  const doc = diffToSyncDoc(prev, local({
    shows: [show('s1')], playedIds: ['e1'], progress: { e1: 90 },
  }), 'phone-a', NOW + 5000);
  assert.equal(doc.episodes.e1.progressAt, NOW + 5000);
  assert.equal(doc.episodes.e1.playedAt, NOW);
});

test('apply: subscribed shows only, downloads preserved, continue restored', () => {
  const doc: SyncStateV2 = {
    version: 2,
    shows: {
      s1: { at: NOW, deviceId: 'a', subscribed: true, feedUrl: 'https://x/s1', title: 'S1', author: 'A', seenEpisodeIds: ['e1'] },
      s2: { at: NOW, deviceId: 'a', subscribed: false, feedUrl: 'https://x/s2', title: 'S2', author: 'A', seenEpisodeIds: [] },
    },
    episodes: { e1: { at: NOW, deviceId: 'a', played: true, progressSec: 12 } },
    mergedSeedIds: [],
    lastPlayed: {
      at: NOW, deviceId: 'a',
      value: {
        showId: 's1', episodeId: 'e1',
        episode: { title: 'Ep 1', audioUrl: 'https://x/e1.mp3', publishedAt: '2026-12-18T00:00:00Z' },
      },
    },
    speed: { at: NOW, deviceId: 'a', value: 1.75 },
  };
  const applied = applySyncDoc(doc, local({ downloads: { e9: 'e9.mp3' } }));
  assert.deepEqual(applied.shows.map((s) => s.id), ['s1']);
  assert.deepEqual(applied.playedIds, ['e1']);
  assert.equal(applied.progress.e1, 12);
  assert.equal(applied.speed, 1.75);
  assert.deepEqual(applied.downloads, { e9: 'e9.mp3' }); // device-local, untouched
  assert.equal(applied.lastPlayed?.episode.title, 'Ep 1');
});

test('first-sync union: fresh install cannot wipe another device library', () => {
  const server = migrateLegacyPodcastState(
    { shows: [show('s1'), show('s2')], playedIds: ['e1'] }, 'phone-a', NOW,
  );
  // Fresh device: empty local state, first-sync path merges migrated
  // local (empty) instead of diffing — server facts survive.
  const freshLocal = local({});
  const candidate = mergeSyncState(
    server,
    migrateLegacyPodcastState(freshLocal as never, 'phone-b', NOW + 1000),
  );
  assert.equal(candidate.shows.s1.subscribed, true);
  assert.equal(candidate.shows.s2.subscribed, true);
  assert.equal(candidate.episodes.e1.played, true);
});

test('two-device round trip: edits converge regardless of sync order', () => {
  const base = migrateLegacyPodcastState({ shows: [show('s1')] }, 'a', NOW);
  const aLocal = local({ shows: [show('s1'), show('s2')], playedIds: ['e1'] });
  const bLocal = local({ shows: [show('s1')], progress: { e1: 44 }, speed: 2 });
  const aDoc = diffToSyncDoc(base, aLocal, 'a', NOW + 1000);
  const bDoc = diffToSyncDoc(base, bLocal, 'b', NOW + 2000);
  const ab = mergeSyncState(mergeSyncState(base, aDoc), bDoc);
  const ba = mergeSyncState(mergeSyncState(base, bDoc), aDoc);
  assert.deepEqual(ab, ba);
  assert.equal(ab.shows.s2.subscribed, true);
  assert.equal(ab.episodes.e1.played, true);
  assert.equal(ab.episodes.e1.progressSec, 44);
  assert.equal(ab.speed?.value, 2);
});
