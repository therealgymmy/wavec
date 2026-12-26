// Collapsible player header regression — npm test (node:test).
// Dec 19 2026: Up Next too narrow; scrolling it shrinks art +
// waveform header, scrolling back to top restores full size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  headerCollapseCap,
  headerCollapseProgress,
  headerExpandedViewportHeight,
  headerLerp,
  headerReclaimedHeight,
  headerTotalReclaimedHeight,
  HEADER_COLLAPSE_DISTANCE,
  HEADER_COLLAPSED_ART,
} from '../src/logic/playerHeader.ts';

test('player header regression: full size at top, collapsed after scrolling Up Next', () => {
  assert.equal(headerCollapseProgress(0), 0);
  assert.equal(headerCollapseProgress(-40), 0); // rubber-band overscroll
  assert.equal(headerCollapseProgress(Number.NaN), 0);
  assert.equal(headerCollapseProgress(HEADER_COLLAPSE_DISTANCE), 1);
  assert.equal(headerCollapseProgress(HEADER_COLLAPSE_DISTANCE * 4), 1);
});

test('player header: collapse tracks scroll proportionally and reverses', () => {
  const mid = headerCollapseProgress(HEADER_COLLAPSE_DISTANCE / 2);
  assert.equal(mid, 0.5);
  // Same offset => same progress either direction (no hysteresis),
  // so scrolling back up restores exactly.
  assert.equal(headerCollapseProgress(75), mid);
  assert.ok(headerCollapseProgress(30) < headerCollapseProgress(60));
});

test('player header: collapsed art/waveform hand real room to Up Next', () => {
  assert.equal(headerLerp(288, HEADER_COLLAPSED_ART, 1), HEADER_COLLAPSED_ART);
  assert.equal(headerLerp(288, HEADER_COLLAPSED_ART, 0), 288);
  const reclaimed = headerReclaimedHeight(288, 1);
  assert.ok(reclaimed >= 240, `reclaimed ${reclaimed}pt`);
  assert.equal(headerReclaimedHeight(288, 0), 0);
});

// Dec 20 2026 (the owner): flicking Up Next to the end shakes. The
// header reclaims ~306pt over 150pt of scroll (gain > 2), so on a
// short queue collapsing grows the scroll viewport, iOS clamps the
// offset back down, the header re-expands, the viewport shrinks,
// and momentum pushes the offset up again — oscillation at the
// end of the list. Collapse must be capped by the scrollable room
// so the end state is a stable fixed point: animation just stops.
test('regression: flick Up Next to end settles, no collapse feedback shake', () => {
  const art = 288;
  const total = headerTotalReclaimedHeight(art);
  assert.equal(total, 306); // art 200 + title 26 + waveform 58 + margins 22
  // iPhone 16-ish: expanded queue viewport ~194pt; 8 rows of 60pt
  // + queue head/padding 96pt = 576pt of content.
  const viewport0 = 194;
  const content = 576;
  const cap = headerCollapseCap(content, viewport0, art);
  assert.ok(cap > 0 && cap < 1, `cap ${cap}`);
  // Simulate a hard flick: momentum keeps asking for +50pt/frame,
  // iOS clamps offset to content - viewport(progress) each frame.
  let offset = 0;
  const offsets: number[] = [];
  for (let frame = 0; frame < 120; frame++) {
    const p = headerCollapseProgress(offset, cap);
    const maxOffset = Math.max(0, content - (viewport0 + total * p));
    offset = Math.min(offset + 10, maxOffset);
    offsets.push(offset);
  }
  // Converged at the end: last frames identical. At most one
  // settle drop (discrete-step overshoot); repeated up/down
  // direction changes are the shake and must not happen.
  const tail = offsets.slice(-10);
  assert.ok(tail.every((o) => Math.abs(o - tail[0]) < 0.001), `tail ${tail}`);
  let drops = 0;
  for (let i = 1; i < offsets.length; i++) {
    if (offsets[i] < offsets[i - 1] - 0.001) drops++;
  }
  assert.ok(drops <= 1, `offset dropped ${drops} times: ${offsets.join(',')}`);
  // End state is self-consistent: progress from offset == cap and
  // offset == maxOffset at that progress.
  const pEnd = headerCollapseProgress(offset, cap);
  assert.ok(Math.abs(pEnd - cap) < 0.001);
  assert.ok(Math.abs(offset - (content - (viewport0 + total * pEnd))) < 0.5);
});

test('player header: collapse cap by scrollable room', () => {
  const art = 288;
  // Long queue (33 rows): full collapse, unchanged behaviour.
  assert.equal(headerCollapseCap(96 + 33 * 60, 194, art), 1);
  // Content fits the expanded viewport: nothing to scroll, no collapse.
  assert.equal(headerCollapseCap(150, 194, art), 0);
  assert.equal(headerCollapseCap(194, 194, art), 0);
  // Unknown metrics yet (pre-layout): uncapped, layout lands before touch.
  assert.equal(headerCollapseCap(Number.NaN, 194, art), 1);
  assert.equal(headerCollapseCap(576, Number.NaN, art), 1);
  // Progress respects the cap and still restores at the top.
  assert.equal(headerCollapseProgress(10000, 0.5), 0.5);
  assert.equal(headerCollapseProgress(0, 0.5), 0);
  assert.equal(headerCollapseProgress(HEADER_COLLAPSE_DISTANCE / 4, 0.5), 0.25);
  // Expanded viewport recovered from a mid-collapse measurement.
  assert.equal(headerExpandedViewportHeight(194 + 306, 1, art), 194);
  assert.equal(headerExpandedViewportHeight(194, 0, art), 194);
});
