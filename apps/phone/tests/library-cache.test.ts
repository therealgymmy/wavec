import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SEED_LIBRARY_CACHE_JSON } from '../src/seedLibrary.ts';
// Synthetic seed fixture (the shipped seed is empty by design).
const SYNTH_SEED = serializeLibraryCache(
  [0, 1].map((i) => ({
    id: `seed-${i}`, title: `Seed ${i}`, artist: 'Fixture', uri: '',
    key: `tracks/seed-${i}.mp3`, artworkKey: `artwork/seed-${i}.jpg`,
    source: 'library' as const,
    waveformPeaks: Array.from({ length: 120 }, (_, j) => (j * 7 + i * 13) % 101),
  })),
  [{ id: 'sp', title: 'Seed mix', trackIds: ['seed-0', 'seed-1'] }],
  '2026-01-01T00:00:00Z',
);
import {
  parseLibraryCache,
  pickLibraryCache,
  retryDelayMs,
  serializeLibraryCache,
  stateAfterFetchError,
  stateWhileRefreshing,
} from '../src/logic/libraryCache.ts';
import type { Track } from '../src/types.ts';

const signed: Track = {
  id: 't1',
  title: 'Song One',
  artist: 'Artist',
  uri: 'https://backend.example/v2/media/tracks%2Fone.mp3?sig=secret&exp=1',
  artworkUrl: 'https://backend.example/v2/media/art%2Fone.jpg?sig=secret&exp=1',
  artworkKey: 'art/one.jpg',
  key: 'tracks/one.mp3',
  durationSec: 200,
  source: 'library',
  headers: { Authorization: 'Bearer nope' },
};

test('cache round-trip keeps metadata/playlists, strips signed URLs', () => {
  const text = serializeLibraryCache(
    [signed, { ...signed, id: 't2', title: 'Two', key: 'tracks/two.mp3' }],
    [{ id: 'p1', title: 'Mix', trackIds: ['t1', 't2', 'ghost'] }],
    '2026-12-22T16:00:00Z',
  );
  assert.ok(!text.includes('sig='), 'signed URLs must never persist');
  assert.ok(!text.includes('Bearer'), 'auth headers must never persist');
  const cache = parseLibraryCache(text);
  assert.ok(cache);
  assert.equal(cache.tracks.length, 2);
  assert.equal(cache.tracks[0].title, 'Song One');
  assert.equal(cache.tracks[0].uri, '');
  assert.equal(cache.tracks[0].key, 'tracks/one.mp3');
  assert.deepEqual(cache.playlists[0].trackIds, ['t1', 't2']);
  assert.equal(cache.savedAt, '2026-12-22T16:00:00Z');
});

test('corrupt/empty cache parses to null, never throws', () => {
  assert.equal(parseLibraryCache(null), null);
  assert.equal(parseLibraryCache(''), null);
  assert.equal(parseLibraryCache('{nope'), null);
  assert.equal(parseLibraryCache('{"tracks":[]}'), null);
  assert.equal(parseLibraryCache('{"tracks":[{"id":1}]}'), null);
});

test('fetch error with visible tracks goes offline, never wipes', () => {
  assert.equal(stateAfterFetchError(72), 'offline');
  assert.equal(stateAfterFetchError(1), 'offline');
  assert.equal(stateAfterFetchError(0), 'error');
});

test('refresh over visible tracks keeps ready/offline, no blanking', () => {
  assert.equal(stateWhileRefreshing('ready', 72), 'ready');
  assert.equal(stateWhileRefreshing('offline', 72), 'offline');
  assert.equal(stateWhileRefreshing('loading', 0), 'loading');
  assert.equal(stateWhileRefreshing('error', 0), 'loading');
});

test('retry backoff doubles from 15s to a 5min cap', () => {
  assert.equal(retryDelayMs(1), 15_000);
  assert.equal(retryDelayMs(2), 30_000);
  assert.equal(retryDelayMs(3), 60_000);
  assert.equal(retryDelayMs(5), 240_000);
  assert.equal(retryDelayMs(6), 300_000);
  assert.equal(retryDelayMs(50), 300_000);
});

test('seed backfills only when no saved cache; saved wins', () => {
  const seed = pickLibraryCache(null, SYNTH_SEED);
  assert.ok(seed);
  assert.equal(seed.tracks.length, 2);
  assert.deepEqual(seed.playlists.map((p) => p.trackIds.length), [2]);
  assert.ok(seed.tracks.every((t) => t.uri === '' && t.key.startsWith('tracks/')));
  assert.ok(!SYNTH_SEED.includes('sig='));
  assert.equal(pickLibraryCache(null, SEED_LIBRARY_CACHE_JSON), null, 'shipped seed is empty');
  const saved = serializeLibraryCache([signed], [], '2026-12-22T19:00:00Z');
  assert.equal(pickLibraryCache(saved, SYNTH_SEED)?.tracks.length, 1);
  assert.equal(pickLibraryCache('{corrupt', SYNTH_SEED)?.tracks.length, 2);
});

test('seed carries waveform peaks for every track; cache round-trip preserves them', () => {
  const seed = parseLibraryCache(SYNTH_SEED);
  assert.ok(seed);
  assert.ok(seed.tracks.every((t) => t.waveformPeaks?.length === 120));
  assert.ok(seed.tracks.every((t) => t.waveformPeaks?.some((v) => v > 50)));
  const roundTrip = parseLibraryCache(
    serializeLibraryCache(seed.tracks, seed.playlists, '2026-12-22T23:00:00Z'),
  );
  assert.deepEqual(roundTrip?.tracks[0].waveformPeaks, seed.tracks[0].waveformPeaks);
});

test('saved cache without peaks heals from seed by track id', () => {
  const seed = parseLibraryCache(SYNTH_SEED);
  assert.ok(seed);
  const peakless = seed.tracks.map(({ waveformPeaks: _p, artworkKey: _a, ...rest }) => rest);
  const savedText = serializeLibraryCache(peakless as Track[], seed.playlists, '2026-12-22T20:00:00Z');
  const healed = pickLibraryCache(savedText, SYNTH_SEED);
  assert.ok(healed);
  assert.ok(healed.tracks.every((t) => t.waveformPeaks?.length === 120 && t.artworkKey));
  assert.deepEqual(healed.tracks[0].waveformPeaks, seed.tracks[0].waveformPeaks);
});
