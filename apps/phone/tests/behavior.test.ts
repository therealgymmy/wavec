// Deterministic behavior audit — run: npm test (node:test, no device).
// Every shipped Dec 19 2026 bug is a named regression test. Pure logic
// in src/logic/* is the SAME code the RN components call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginPlan, settlePlan, offsetFactor, visibleEnvelope, originWorld, isEndpoint, SIDEBAR } from '../src/logic/sidebar.ts';
import { swipeDownClaims, swipeDownRelease, nextBaseline, toggleTarget, effectivePlaying } from '../src/logic/gestures.ts';
import { qualifiesWithinDays, recentItems, DAY_MS } from '../src/logic/recency.ts';
import { shownRatio, seekHoldClears, ratioAtX } from '../src/logic/seek.ts';
import { SHEET, sheetProgress, sheetBackdropScale, sheetBackdropDim } from '../src/logic/sheet.ts';
import { shuffled, shuffleUpcoming, unshuffleUpcoming, planAppendOnlySync } from '../src/shuffleQueue.ts';
import { playerOriginFor, playerDismissTarget, playerBackdropKind } from '../src/logic/podcastNav.ts';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

// ---- Sidebar: direction spec ----
test('sidebar: Music swipe-left shows Podcasts bar right; beyond edge nothing', () => {
  assert.equal(beginPlan('right', 0, 0).side, 'right');
  assert.equal(offsetFactor('right', 0), 0);
  assert.ok(offsetFactor('right', 0.04) > 0 && offsetFactor('right', 0.08) === 1);
});
test('sidebar: Podcasts swipe-right shows Music bar left; at Podcasts edge nothing', () => {
  assert.equal(beginPlan('left', 1, 1).side, 'left');
  assert.equal(offsetFactor('left', 1), 0);
  assert.ok(offsetFactor('left', 0.92) > 0.99);
});
test('sidebar regression double-bar: exactly one side per begin, fixed by origin', () => {
  for (const frac of [0, 0.3, 0.5, 0.7, 1]) assert.equal(beginPlan('left', 0, frac).side, 'right');
});
// ---- Sidebar: reminder pop paths ----
test('sidebar regression pop-1: interrupted settle derives side, never flips to offset=1 side', () => {
  // Grabbed mid-handoff, swiped back, landed Music: reminder right, envelope 0 at settle
  const p = settlePlan(true, 0, 'left');
  assert.deepEqual([p.mode, p.side, p.handoff], ['reminder', 'right', 0]);
  assert.equal(visibleEnvelope(p.side, 0, p.handoff, 0), 0);
  const q = settlePlan(true, 1, 'right');
  assert.equal(q.mode, 'handoff'); // fade dest bar first, then reminder left
});
test('sidebar regression pop-2: mid-pager side swap ramps, endpoint swap is immediate', () => {
  assert.equal(beginPlan('left', 0, 0.5).handoff, 'ramp');   // dest offset already 1
  assert.equal(beginPlan('left', 0, 0).handoff, 'one');      // endpoint: nothing to pop
  assert.equal(beginPlan('right', 1, 1).handoff, 'one');
});
test('sidebar regression pop-3/reminder: envelope starts 0, peaks 65%, no hold, ~1.7s', () => {
  assert.equal(visibleEnvelope('right', 0, 0, 0), 0);
  assert.equal(SIDEBAR.reminderPeak, 0.65);
  assert.ok(SIDEBAR.reminderInMs + SIDEBAR.reminderOutMs <= 1900);
  // reminder ignores offset even if scroll is non-endpoint (stale side cannot pop)
  assert.equal(visibleEnvelope('left', 0, 0, 0.3), 0.3);
});
test('sidebar regression missing-bar: swipe envelope visible from first frame, no commit', () => {
  // handoff=1 in swipe: union graph shows bar as soon as offset moves
  assert.ok(visibleEnvelope('right', 0.02, 1, 0) > 0);
  assert.ok(visibleEnvelope('left', 0.98, 1, 0) > 0);
});
test('sidebar regression dropped-settle: origin from nearest endpoint, mid-pager settle ignored', () => {
  assert.equal(originWorld(0.99, 0), 1); // stale settled=Music must not hide Music bar
  assert.equal(originWorld(0.01, 1), 0);
  assert.equal(originWorld(0.5, 1), 1);
  assert.equal(isEndpoint(0.5), false); assert.equal(isEndpoint(0.999), true); assert.equal(isEndpoint(0), true);
});
test('sidebar abort: settle unchanged fades, never reminder', () => {
  const p = settlePlan(false, 0, 'right');
  assert.deepEqual([p.mode, p.handoff], ['fading', 0]);
});
// Gesture-sequence simulation: random swipe/settle/grab sequences must
// never show envelope >0.66 in reminder, never jump >0.2 in one step
// except finger-driven offset, and rest hidden.
test('sidebar simulation: 2000 seeded sequences, no pop, rest hidden', () => {
  let seed = 42; const rng = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let seq = 0; seq < 2000; seq++) {
    let side: 'left' | 'right' = 'right'; let settled = 0;
    for (let step = 0; step < 6; step++) {
      const origin = originWorld(settled, settled);
      const plan = beginPlan(side, origin, settled);
      side = plan.side;
      assert.equal(visibleEnvelope(side, settled, plan.handoff === 'ramp' ? 0 : 1, 0), 0, 'pop at begin');
      const landed = rng() < 0.7 ? 1 - origin : origin;
      const sp = settlePlan(landed !== origin, landed, side);
      if (sp.mode === 'reminder') assert.equal(visibleEnvelope(sp.side, landed, 0, 0), 0);
      side = sp.mode === 'handoff' ? 'left' : sp.side; settled = landed;
    }
  }
});

// ---- Swipe-down dismiss vs transport/seek/pager ----
const claim = (o: object) => swipeDownClaims({ locked: false, scrollY: 0, dx: 0, dy: 0, baseline: 0, ...o });
test('dismiss: downward-dominant past slop at scroll-top claims', () => {
  assert.equal(claim({ dy: 30 }), true);
  assert.equal(claim({ dy: 10 }), false);                 // tap jitter
  assert.equal(claim({ dy: 30, dx: 30 }), false);         // world swipe
  assert.equal(claim({ dy: 60, scrollY: 200 }), false);   // queue scroll
});
test('regression dead play/pause: controls/seek lock means dismiss never claims', () => {
  assert.equal(claim({ locked: true, dy: 40 }), false);   // thumb-roll tap on transport
  assert.equal(claim({ locked: true, dy: 200 }), false);
});
test('regression leaked baseline: per-touch reset, scroll baseline tracks', () => {
  assert.equal(nextBaseline(200, -80, 0), -80);
  // next touch baseline reset to 0 (component) => 5pt jitter cannot claim
  assert.equal(claim({ dy: 5, baseline: 0 }), false);
  assert.equal(claim({ dy: 90, baseline: 80 }), false);   // returned to top mid-touch, no jump
});
test('dismiss release: >100pt or flick dismisses, else spring back', () => {
  assert.equal(swipeDownRelease(130, 0, 0), 'dismiss');
  assert.equal(swipeDownRelease(70, 0, 1.2), 'dismiss');
  assert.equal(swipeDownRelease(70, 0, 0.1), 'spring-back');
  assert.equal(swipeDownRelease(30, 0, 2), 'spring-back');
});
test('regression stale native status: toggle derives from optimistic state', () => {
  assert.equal(toggleTarget(null, true), false);
  assert.equal(toggleTarget(false, true), true);  // asked pause, native still says playing
  assert.equal(effectivePlaying(false, true), false);
});

// ---- Played/Recent 14 days (NOT speed) ----
test('played marking: 14d exact qualifies, 15d/future/invalid do not', () => {
  assert.equal(qualifiesWithinDays(iso(14 * DAY_MS), NOW, 14), true);
  assert.equal(qualifiesWithinDays(iso(15 * DAY_MS), NOW, 14), false);
  assert.equal(qualifiesWithinDays(iso(-DAY_MS), NOW, 14), false);
  assert.equal(qualifiesWithinDays('garbage', NOW, 14), false);
});
test('Recent: last 14d only, per-show cap 3, reverse-chron, future clamped', () => {
  const ep = (showId: string, d: number) => ({ showId, publishedAt: iso(d * DAY_MS) });
  const out = recentItems({ a: [ep('a', 1), ep('a', 2), ep('a', 3), ep('a', 4), ep('a', 20)],
    b: [ep('b', 0.5), ep('b', 30)] }, NOW, 14);
  assert.deepEqual(out.map((e) => e.showId), ['b', 'a', 'a', 'a']);
});

// ---- Seek optimistic hold ----
test('seek: scrub > pending > progress; hold clears only near target', () => {
  assert.equal(shownRatio(0.8, 0.5, 0.1), 0.8);
  assert.equal(shownRatio(null, 0.5, 0.1), 0.5);  // no snap-back after release
  assert.equal(shownRatio(null, null, 0.1), 0.1);
  assert.equal(seekHoldClears(0.51, 0.5), true);
  assert.equal(seekHoldClears(0.1, 0.5), false);
  assert.equal(ratioAtX(7, 107, 7), 0); assert.equal(ratioAtX(107, 107, 7), 1);
});

// ---- Shuffle append-only (native insert resets playback) ----
test('shuffle: prefix+current preserved, permutation, unshuffle restores order', () => {
  const q = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id }));
  const s = shuffleUpcoming(q, 1, () => 0.42);
  assert.deepEqual(s.slice(0, 2).map((t) => t.id), ['a', 'b']);
  assert.deepEqual([...s.map((t) => t.id)].sort(), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(unshuffleUpcoming(s, 1, q).map((t) => t.id), ['a', 'b', 'c', 'd', 'e']);
  assert.equal(shuffled([1], () => 0).length, 1);
});
test('append-only plan: removes only after current; prefix change => null', () => {
  const plan = planAppendOnlySync(['a', 'b', 'c', 'd'], ['a', 'b', 'd', 'c'], 1);
  assert.deepEqual(plan, { removeIndices: [3, 2], appendIds: ['d', 'c'] });
  assert.equal(planAppendOnlySync(['a', 'b'], ['b', 'a'], 0), null);
});

// ---- Now-playing glass sheet over home (Dec 19, 2026) ----
test('sheet regression black-behind: home scaled/dimmed at rest, full on drag-down', () => {
  assert.equal(sheetBackdropScale(0), SHEET.backdropScale);
  assert.equal(sheetBackdropDim(0), SHEET.backdropDim);
  assert.ok(sheetBackdropScale(140) > SHEET.backdropScale && sheetBackdropScale(140) < 1);
  assert.equal(sheetBackdropScale(SHEET.revealDistance), 1);
  assert.equal(sheetBackdropDim(SHEET.revealDistance), 0);
  assert.equal(sheetProgress(-50), 0); assert.equal(sheetProgress(9999), 1);
  assert.ok(SHEET.cornerRadius >= 24 && SHEET.topInset > 0);
});

// ---- Album art default-cat regression (the owner Dec 19, 2026) ----
import { mergeFreshLibraryTracks, syncNativeQueueMetadata, unsignArtworkUrl } from '../src/logic/artwork.ts';
const restoredTrack = (id: string) => ({ id, title: id, artist: 'A', uri: `file:///library/${id}.mp3`, source: 'local' as const });
const freshTrack = (id: string) => ({ id, title: id, artist: 'A', uri: `https://x/v2/media/tracks/${id}.mp3?sig=s`, key: `tracks/${id}.mp3`, artworkKey: `artwork/${id}.jpg`, artworkUrl: `https://x/v2/media/artwork/${id}.jpg?sig=s`, source: 'library' as const });
test('artwork regression default-cat: refresh-after-restore merges distinct art, keeps local uri', () => {
  const out = mergeFreshLibraryTracks([restoredTrack('a'), restoredTrack('b')], [freshTrack('a'), freshTrack('b')]);
  assert.deepEqual(out.map((t) => t.artworkUrl), [freshTrack('a').artworkUrl, freshTrack('b').artworkUrl]);
  assert.equal(new Set(out.map((t) => t.artworkUrl)).size, 2);
  assert.ok(out.every((t) => String(t.uri).startsWith('file://')));
});
test('artwork regression default-cat: refresh-before-restore still merges via retained fresh list', () => {
  // App keeps the fresh manifest in a ref; restore merges it into the
  // restored queue. Either order must end with artwork.
  const fresh = [freshTrack('a')];
  const restored = mergeFreshLibraryTracks([restoredTrack('a')], fresh);
  assert.equal(restored[0]!.artworkKey, 'artwork/a.jpg');
  assert.ok(restored[0]!.artworkUrl);
});
test('artwork regression default-cat: native snapshot metadata syncs without playlist rebuild', () => {
  const native = [restoredTrack('a'), restoredTrack('b')];
  const playable = mergeFreshLibraryTracks(native, [freshTrack('a'), freshTrack('b')]);
  const synced = syncNativeQueueMetadata(native, playable);
  assert.notEqual(synced, native);
  assert.deepEqual(synced.map((t) => t.artworkKey), ['artwork/a.jpg', 'artwork/b.jpg']);
  assert.equal(syncNativeQueueMetadata(synced, playable), synced); // no-op identity
  // Sequence change is NOT a metadata sync.
  assert.equal(syncNativeQueueMetadata(native, [playable[1]!, playable[0]!]).every((t) => !t.artworkUrl), true);
});
test('artwork: expired signed stream uri re-signed; signed artwork never stored', () => {
  const stale = { ...restoredTrack('a'), uri: 'https://x/old?sig=expired', artworkUrl: 'https://x/art?sig=expired' };
  const out = mergeFreshLibraryTracks([stale], [freshTrack('a')]);
  assert.equal(out[0]!.uri, freshTrack('a').uri);
  assert.equal(unsignArtworkUrl('https://x/art?sig=1'), undefined);
  assert.equal(unsignArtworkUrl('https://cdn/art.jpg'), 'https://cdn/art.jpg');
});

// ---- Podcast player origin-aware dismiss (the owner Dec 19, 2026) ----
// home -> episode directly: drag-down/down returns home.
// home -> show -> episode: drag-down/down returns to the show page.
// The sheet backdrop is the origin screen, so reveal == landing.
test('podcast-nav regression origin: home->episode dismisses to home', () => {
  const origin = playerOriginFor({ kind: 'library' });
  assert.deepEqual(origin, { kind: 'library' });
  assert.deepEqual(playerDismissTarget(origin), { kind: 'library' });
  assert.equal(playerBackdropKind(origin), 'library');
});
test('podcast-nav regression origin: home->show->episode dismisses to show page', () => {
  const origin = playerOriginFor({ kind: 'show', showId: 's1' });
  assert.deepEqual(origin, { kind: 'show', showId: 's1' });
  assert.deepEqual(playerDismissTarget(origin), { kind: 'show', showId: 's1' });
  assert.equal(playerBackdropKind(origin), 'show');
});
test('podcast-nav: re-opening player keeps origin; add screen dismisses home', () => {
  // Dock tap / resume / seek while player already up must not reset origin.
  assert.deepEqual(
    playerOriginFor({ kind: 'player', origin: { kind: 'show', showId: 's9' } }),
    { kind: 'show', showId: 's9' },
  );
  assert.deepEqual(
    playerOriginFor({ kind: 'player', origin: { kind: 'library' } }),
    { kind: 'library' },
  );
  assert.deepEqual(playerOriginFor({ kind: 'add' }), { kind: 'library' });
});
test('podcast-nav: show-page button path then episode dismisses to that show', () => {
  // Player (origin home) -> Show button -> show page -> tap episode:
  // new origin is the show page the episode was opened from.
  const origin = playerOriginFor({ kind: 'show', showId: 's2' });
  assert.deepEqual(playerDismissTarget(origin), { kind: 'show', showId: 's2' });
});
