// Scrolling playlist-name regression — run: npm test (node:test).
// Dec 19 2026 screenshot: "A Very Long Playlist Title Indeed" truncated
// to "A Dance of Poem an..." in the library playlist card. Long
// names must scroll; fitting names must stay perfectly still.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  marqueePlan,
  MARQUEE_MIN_GLIDE_MS,
  MARQUEE_PAUSE_MS,
} from '../src/logic/marquee.ts';

test('marquee regression: overflowing playlist name scrolls its full overflow', () => {
  // Card text column ~190pt, "A Very Long Playlist Title Indeed" at 16pt
  // bold measures well past that.
  const plan = marqueePlan(190, 262);
  assert.equal(plan.scrolls, true);
  assert.equal(plan.distance, 72);
  assert.ok(plan.glideMs >= MARQUEE_MIN_GLIDE_MS);
  assert.equal(plan.pauseMs, MARQUEE_PAUSE_MS);
});

test('marquee regression: fitting playlist name never scrolls', () => {
  for (const [container, text] of [
    [190, 120], // "The Fire Year"
    [190, 190], // exact fit
    [190, 190.6], // sub-pixel rounding, not real overflow
    [0, 262], // unmeasured container
    [190, 0], // unmeasured text
    [Number.NaN, 262],
    [190, Number.NaN],
  ] as const) {
    const plan = marqueePlan(container, text);
    assert.equal(plan.scrolls, false, `${container}/${text}`);
    assert.equal(plan.distance, 0);
    assert.equal(plan.glideMs, 0);
  }
});

test('marquee: glide duration scales with distance at a readable speed', () => {
  const short = marqueePlan(190, 230); // 40pt overflow
  const long = marqueePlan(190, 470); // 280pt overflow
  assert.equal(short.scrolls, true);
  assert.equal(long.scrolls, true);
  assert.ok(long.glideMs > short.glideMs);
  // ~28pt/s: 280pt takes about ten seconds, not a blur.
  assert.equal(long.glideMs, 10000);
});
