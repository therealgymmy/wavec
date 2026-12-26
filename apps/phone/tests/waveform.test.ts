// Waveform peaks regression — run: npm test (node:test, no device).
// Dec 19 2026: NVDA track rendered flat uniform bars because only
// bundled demo tracks had peaks; library tracks fell back to the
// uniform rail. Peaks now travel in the manifest per track.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peaksFromSamples, waveformBars, FALLBACK_BARS, sanitizeWaveformPeaks } from '../src/logic/waveform.ts';
import { mergeFreshLibraryTracks, syncNativeQueueMetadata } from '../src/logic/artwork.ts';
import type { Track } from '../src/types.ts';

const peaks120 = (fn: (i: number) => number) => Array.from({ length: 120 }, (_, i) => fn(i));

test('waveform regression: manifest peaks render real ups and downs, not uniform', () => {
  const peaks = peaks120((i) => (i % 2 === 0 ? 90 : 10));
  const bars = waveformBars(peaks, undefined);
  assert.equal(bars.length, 120);
  assert.equal(bars[0], 0.9);
  assert.equal(bars[1], 0.1);
  assert.notDeepEqual(bars, FALLBACK_BARS);
});

test('waveform: bundled demo peaks used only when manifest has none', () => {
  const bundled = peaks120(() => 50);
  assert.deepEqual(waveformBars(undefined, bundled), peaks120(() => 0.5));
  const manifest = peaks120(() => 80);
  assert.deepEqual(waveformBars(manifest, bundled), peaks120(() => 0.8));
});

test('waveform: missing/corrupt peaks fall back to uniform rail, never NaN', () => {
  for (const bad of [undefined, null, [], peaks120(() => Number.NaN), 'loud', [1, 2, 3]]) {
    assert.deepEqual(waveformBars(bad, undefined), FALLBACK_BARS);
  }
  assert.equal(sanitizeWaveformPeaks(peaks120(() => 101))?.[0], 100);
  assert.equal(sanitizeWaveformPeaks(peaks120(() => -5))?.[0], 0);
});

test('waveform peaksFromSamples: loud/quiet sections differ, loudest is 100', () => {
  // First half loud sine-ish, second half near silence.
  const samples = new Float32Array(12000);
  for (let i = 0; i < 6000; i++) samples[i] = Math.sin(i / 10) * 0.9;
  for (let i = 6000; i < 12000; i++) samples[i] = Math.sin(i / 10) * 0.01;
  const peaks = peaksFromSamples(samples);
  assert.equal(peaks.length, 120);
  assert.equal(Math.max(...peaks), 100);
  assert.ok(peaks[10]! > 80, `loud bucket ${peaks[10]}`);
  assert.ok(peaks[110]! < 20, `quiet bucket ${peaks[110]}`);
  assert.deepEqual(peaksFromSamples(new Float32Array(0)), peaks120(() => 0));
  assert.deepEqual(peaksFromSamples(new Float32Array(1000)), peaks120(() => 0));
});

test('waveform regression: peaks survive manifest refresh merge and native snapshot sync', () => {
  const peaks = peaks120((i) => i % 100);
  const queued: Track = {
    id: 'nvda', title: 'N.V.D.A.', artist: 'x', uri: 'file:///library/nvda.mp3', source: 'local',
  };
  const fresh: Track = { ...queued, uri: 'https://example.test/nvda.mp3?sig=abc', waveformPeaks: peaks };
  const merged = mergeFreshLibraryTracks([queued], [fresh]);
  assert.deepEqual(merged[0]?.waveformPeaks, peaks);
  assert.equal(merged[0]?.uri, queued.uri); // downloaded local file kept
  const synced = syncNativeQueueMetadata([queued], [{ ...queued, waveformPeaks: peaks }]);
  assert.deepEqual(synced[0]?.waveformPeaks, peaks);
});

import { displayBars, waveformBarColor } from '../src/logic/waveform.ts';

test('waveform B: compressed peaks stretch to readable fingerprint, uniform stays uniform', () => {
  const nvdaLike = peaks120((i) => 73 + (i % 28)); // 73..100
  const bars = displayBars(waveformBars(nvdaLike, undefined));
  assert.ok(Math.min(...bars) >= 0.13 && Math.min(...bars) <= 0.15);
  assert.equal(Math.max(...bars), 1);
  assert.deepEqual(displayBars(FALLBACK_BARS), FALLBACK_BARS);
});

test('waveform B: played gradient coral->pink->violet, unplayed muted violet-gray', () => {
  assert.equal(waveformBarColor(0, 120, true), '#ff7a59');
  assert.equal(waveformBarColor(119, 120, true), '#8b5cf6');
  const mid = waveformBarColor(53, 120, true); // near pink stop
  assert.ok(mid.startsWith('#ff'));
  assert.notEqual(waveformBarColor(0, 120, false), waveformBarColor(0, 120, true));
  assert.match(waveformBarColor(60, 120, false), /^#[0-9a-f]{6}$/);
});

import { readFileSync } from 'node:fs';
import { WAVEFORM_PLAYHEAD_STYLE } from '../src/logic/waveform.ts';

test('waveform playhead A regression: slim line only, no halo circle or dot', () => {
  assert.equal(WAVEFORM_PLAYHEAD_STYLE, 'slim-line');
  const src = readFileSync(new URL('../src/ux/SwipeWorlds.tsx', import.meta.url), 'utf8');
  assert.match(src, /WAVEFORM_PLAYHEAD_STYLE === 'slim-line'/);
  assert.doesNotMatch(src, /waveGlow|waveDot/);
  assert.match(src, /waveHead: \{[\s\S]*?width: 1\.5/);
});

import { sanitizeRemoteTrack } from '../src/logic/remoteTrack.ts';

test('waveform regression Dec 21: remote set_queue sanitizer preserves peaks', () => {
  const peaks = peaks120((i) => (i % 2 === 0 ? 90 : 10));
  const t = sanitizeRemoteTrack(
    { id: 'fy-1', title: 'Example Song', artist: 'Example Artist',
      uri: 'https://example.test/fy.mp3?sig=abc', artworkKey: 'art/fy.jpg',
      key: 'audio/fy.mp3', waveformPeaks: peaks },
    0,
  );
  assert.deepEqual(t?.waveformPeaks, peaks);
  assert.equal(t?.artworkKey, 'art/fy.jpg');
  assert.equal(t?.key, 'audio/fy.mp3');
  assert.notDeepEqual(waveformBars(t?.waveformPeaks, undefined), FALLBACK_BARS);
  // Corrupt peaks are dropped, never rendered as NaN/flat-by-accident.
  const bad = sanitizeRemoteTrack(
    { id: 'x', title: 'x', uri: 'https://example.test/x.mp3', waveformPeaks: [1, 2, 3] }, 0);
  assert.equal(bad?.waveformPeaks, undefined);
});

test('waveform regression Dec 21: remote queue without peaks heals from manifest merge', () => {
  const peaks = peaks120((i) => 20 + (i % 70));
  const remote = sanitizeRemoteTrack(
    { id: 'fy-1', title: 'Example Song', artist: 'Example Artist',
      uri: 'https://example.test/fy.mp3?sig=abc' }, 0)!;
  assert.equal(remote.waveformPeaks, undefined);
  const manifest: Track = { ...remote, uri: 'https://example.test/fy.mp3?sig=def',
    artworkUrl: 'https://example.test/art.jpg?sig=def', waveformPeaks: peaks };
  const merged = mergeFreshLibraryTracks([remote], [manifest]);
  assert.deepEqual(merged[0]?.waveformPeaks, peaks);
});
