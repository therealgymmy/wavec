import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAY_VERIFY_DELAYS_MS,
  OPTIMISTIC_EXPIRY_MS,
  shouldRetryPlay,
  optimisticExpired,
} from '../src/logic/playback.ts';
import { toggleTarget, effectivePlaying } from '../src/logic/gestures.ts';

test('handoff regression: music -> podcast -> back -> play resumes even if first play() no-ops', () => {
  // Music playing, native confirmed.
  let musicNative = true;
  let musicOptimistic: boolean | null = null;
  let intentToPlay = true;
  // Tap podcast episode: onPodcastPlaying pauses music universe.
  intentToPlay = false;
  musicOptimistic = false;
  musicNative = false; // native flip clears optimistic in the app
  musicOptimistic = null;
  assert.equal(effectivePlaying(musicOptimistic, musicNative), false);
  // Back to music, tap play: toggle targets play, optimistic true,
  // intent true — but native play() no-ops (session deactivation
  // race from the podcast player's pause).
  assert.equal(toggleTarget(musicOptimistic, musicNative), true);
  intentToPlay = true;
  musicOptimistic = true;
  // Verify steps must re-issue play while intent holds and native
  // has not started; the retry lands and native flips.
  for (const delay of PLAY_VERIFY_DELAYS_MS) {
    assert.ok(delay > 100, 'verify must be past the 100ms session-deactivation timer');
    if (shouldRetryPlay({ intentToPlay, nativePlaying: musicNative })) {
      musicNative = true; // retried play() succeeds
    }
  }
  assert.equal(musicNative, true, 'music resumed after handoff');
  musicOptimistic = null; // native flip clears optimistic
  assert.equal(toggleTarget(musicOptimistic, musicNative), false, 'next tap pauses');
});

test('dead toggle cannot stick: unconfirmed optimistic expires to native truth', () => {
  // Play requested, native never starts even after retries.
  const optimistic: boolean | null = true;
  const native = false;
  assert.equal(optimisticExpired({ optimistic, native, ageMs: OPTIMISTIC_EXPIRY_MS - 1 }), false);
  assert.equal(optimisticExpired({ optimistic, native, ageMs: OPTIMISTIC_EXPIRY_MS }), true);
  // After expiry the app clears optimistic: icon shows Play and the
  // next tap targets play again instead of "pausing" silence.
  assert.equal(effectivePlaying(null, native), false);
  assert.equal(toggleTarget(null, native), true);
});

test('verify-retry respects user pause and natural finish', () => {
  assert.equal(shouldRetryPlay({ intentToPlay: false, nativePlaying: false }), false);
  assert.equal(shouldRetryPlay({ intentToPlay: true, nativePlaying: true }), false);
  assert.equal(
    shouldRetryPlay({ intentToPlay: true, nativePlaying: false, didJustFinish: true }),
    false,
  );
  assert.equal(shouldRetryPlay({ intentToPlay: true, nativePlaying: false }), true);
});

test('confirmed optimistic never expires early', () => {
  assert.equal(optimisticExpired({ optimistic: true, native: true, ageMs: 99999 }), false);
  assert.equal(optimisticExpired({ optimistic: null, native: false, ageMs: 99999 }), false);
  // Pause direction expires symmetrically (native stuck playing).
  assert.equal(optimisticExpired({ optimistic: false, native: true, ageMs: OPTIMISTIC_EXPIRY_MS }), true);
});

// ---- Ported from the predecessor app fix (same shared logic) ----
import { podcastPlayerOptions, dockKindFor, remoteGraceStartConfirmed, watchdogDecision, watchdogRetryDelays, REMOTE_GRACE_CONFIRM_MS, REMOTE_GRACE_CONFIRM_POSITION_SEC, REMOTE_PLAY_GRACE_MS, REMOTE_WATCHDOG_RETRY_DELAYS_MS, WATCHDOG_RETRY_DELAYS_MS } from '../src/logic/playback.ts';

// Minimal model of the native session race: podcast pause schedules
// deactivation at +100ms unless keepAudioSessionActive; a rebuffering
// playlist audible after that loses the session and the start dies.
function musicResumeAfterPodcast(bufferMs: number): boolean {
  let sessionActive = true;
  let deactivateAt: number | null = null;
  if (!podcastPlayerOptions.keepAudioSessionActive) deactivateAt = 100;
  const audibleAt = 10 + bufferMs;
  if (deactivateAt !== null && deactivateAt < audibleAt) sessionActive = false;
  return sessionActive;
}
test('regression podcast->music resume: session deactivation must not kill a rebuffering playlist', () => {
  assert.equal(musicResumeAfterPodcast(0), true);
  assert.equal(musicResumeAfterPodcast(500), true);
  assert.equal(podcastPlayerOptions.keepAudioSessionActive, true);
});
test('regression watchdog: explicit play tap re-arms resume even with no status flip', () => {
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: true, msSinceAutoResume: 0,
  }), 'schedule');
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: true, msSinceAutoResume: 5000,
  }), 'schedule');
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 5000,
  }), 'clear-intent');
  assert.equal(watchdogDecision({
    statusPlaying: true, intentToPlay: true, didJustFinish: false,
    explicitPlay: true, msSinceAutoResume: 0,
  }), 'none');
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: false, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 0,
  }), 'none');
});
test('dock arbitration: playing kind owns dock across worlds, paused follows world', () => {
  assert.equal(dockKindFor({ podcastPlaying: true, musicPlaying: false, world: 0, hasPodcast: true }), 'podcast');
  assert.equal(dockKindFor({ podcastPlaying: false, musicPlaying: false, world: 0, hasPodcast: true }), 'music');
  assert.equal(dockKindFor({ podcastPlaying: false, musicPlaying: true, world: 1, hasPodcast: true }), 'music');
  assert.equal(dockKindFor({ podcastPlaying: false, musicPlaying: false, world: 1, hasPodcast: true }), 'podcast');
  assert.equal(dockKindFor({ podcastPlaying: false, musicPlaying: false, world: 1, hasPodcast: false }), 'music');
});

test('pause regression: bare external pause clears intent, never auto-resumes', () => {
  // Phone sequence Dec 20 2026: confirmed playing -> external pause
  // (no in-app toggle event) -> old watchdog resumed after 3s ->
  // second pause stuck. First pause must now stick.
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 0,
  }), 'clear-intent');
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 60000,
  }), 'clear-intent');
  // Explicit unconfirmed play still gets dead-start retries.
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: true, msSinceAutoResume: 0,
  }), 'schedule');
});

test('regression Dec 23 2026: remote podcast->music switch during glasses voice call keeps intent', () => {
  // Phone sequence: podcast playing -> remote play -> music
  // playing:true for ~50ms (optimistic confirmed, explicitPlay now
  // false) -> voice-call interruption flips playing:false. Old
  // watchdog cleared intent as a bare external pause, killing all
  // retries and forcing a phone tap. Inside remote grace it must
  // schedule retries instead; after grace, bare pause clears again.
  const interrupted = {
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 0,
  };
  assert.equal(watchdogDecision({ ...interrupted, msSinceRemotePlay: 53 }), 'schedule');
  assert.equal(watchdogDecision({ ...interrupted, msSinceRemotePlay: 60_000 }), 'schedule');
  assert.equal(
    watchdogDecision({ ...interrupted, msSinceRemotePlay: REMOTE_PLAY_GRACE_MS }),
    'clear-intent',
  );
  assert.equal(watchdogDecision(interrupted), 'clear-intent');
  // Deliberate pause clears intent at the call site: never resurrect.
  assert.equal(watchdogDecision({
    ...interrupted, intentToPlay: false, msSinceRemotePlay: 1_000,
  }), 'none');
  // Grace retries span a voice call; normal retries stay short.
  assert.deepEqual(watchdogRetryDelays(1_000), REMOTE_WATCHDOG_RETRY_DELAYS_MS);
  assert.ok(REMOTE_WATCHDOG_RETRY_DELAYS_MS.at(-1)! >= 120_000);
  assert.deepEqual(watchdogRetryDelays(undefined), WATCHDOG_RETRY_DELAYS_MS);
  assert.deepEqual(
    watchdogRetryDelays(REMOTE_PLAY_GRACE_MS), WATCHDOG_RETRY_DELAYS_MS,
  );
});

test('regression Dec 24 2026: system-remote pause after confirmed remote start sticks', () => {
  // Phone sequence: podcast_play 17:02:07Z -> interruption stops
  // 17:02:22/26Z (grace retries correct) -> sustained playing
  // 17:02:36Z->17:04:19Z (102 s, position 489->591) -> glasses/
  // lock-screen pauses 17:04:19/26/32/44/50Z each overridden ~3 s
  // later by a grace retry. The pause bypassed JS (no intent
  // event), so only the confirmed-start disarm can save it: a stop
  // ending a sustained stretch is deliberate even inside grace.
  const confirmed = remoteGraceStartConfirmed({
    continuousPlayingMs: 102_000, positionAdvancedSec: 102,
  });
  assert.equal(confirmed, true);
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 0,
    msSinceRemotePlay: 132_000, remoteGraceConfirmed: confirmed,
  }), 'clear-intent');
  // Same stop without a confirmed stretch (start never landed,
  // asking call still seizing the session) still retries.
  assert.equal(watchdogDecision({
    statusPlaying: false, intentToPlay: true, didJustFinish: false,
    explicitPlay: false, msSinceAutoResume: 0,
    msSinceRemotePlay: 132_000, remoteGraceConfirmed: false,
  }), 'schedule');
  // Confirm boundaries: brief interruption flip (0.64 s stretch in
  // the repro) and a buffering stall (playing held, position
  // frozen) must NOT confirm; 0.5x speed over the window must.
  assert.equal(remoteGraceStartConfirmed({
    continuousPlayingMs: 640, positionAdvancedSec: 0.6,
  }), false);
  assert.equal(remoteGraceStartConfirmed({
    continuousPlayingMs: REMOTE_GRACE_CONFIRM_MS - 1,
    positionAdvancedSec: 30,
  }), false);
  assert.equal(remoteGraceStartConfirmed({
    continuousPlayingMs: 60_000, positionAdvancedSec: 0,
  }), false);
  assert.equal(remoteGraceStartConfirmed({
    continuousPlayingMs: REMOTE_GRACE_CONFIRM_MS,
    positionAdvancedSec: REMOTE_GRACE_CONFIRM_POSITION_SEC,
  }), true);
});
