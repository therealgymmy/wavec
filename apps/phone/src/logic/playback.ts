/** Cross-world playback handoff logic (reported bug, Dec 19 2026):
 * music playing -> tap podcast episode (music pauses) -> back to
 * music -> tap play -> music does not resume.
 *
 * Two compounding causes, both handled here + at the call sites:
 * 1. Native: expo-audio's AudioPlayer.pause() (podcast) deactivates
 *    the shared AVAudioSession ~100 ms later unless the player was
 *    created with keepAudioSessionActive. The music playlist's
 *    pause() does not. So pausing the podcast to hand off to music
 *    could deactivate the session under the just-started music
 *    (isSessionInUse checks isPlaying, which lags while a stream
 *    buffers). Fix at creation: keepAudioSessionActive: true.
 * 2. Logic: optimisticPlaying only cleared when native status
 *    FLIPPED. If play() no-oped (session race), status stayed
 *    false, optimistic stayed true, the icon showed Pause, and the
 *    next tap "paused" again — a dead toggle. The watchdog also
 *    never re-armed because its effect deps only watched
 *    status.playing, which never changed on the play tap.
 *    Fix: verify-and-retry after every play request, and expire a
 *    stale optimistic value that native status never confirmed. */

/** Delays (ms) for verify-and-retry after a play request. The first
 * is past expo-audio's 100 ms session-deactivation timer; the second
 * covers a slow stream start. Bounded: two retries, then the
 * optimistic value expires and the toggle tells the truth again. */
export const PLAY_VERIFY_DELAYS_MS = [700, 2000] as const;

/** How long an optimistic transport value may disagree with native
 * status before it is stale and must clear. Native status flips are
 * normally <1 s; 2.5 s is past both verify retries. */
export const OPTIMISTIC_EXPIRY_MS = 2500;

export interface PlayVerifyInput {
  /** User still intends playback (not paused since the request). */
  intentToPlay: boolean;
  /** Native status right now. */
  nativePlaying: boolean;
  /** Track/episode finished naturally; never resurrect it. */
  didJustFinish?: boolean;
}

/** Should a scheduled verify step re-issue play()? Only while the
 * user still wants playback and native never started. */
export function shouldRetryPlay(i: PlayVerifyInput): boolean {
  return i.intentToPlay && !i.nativePlaying && !i.didJustFinish;
}

export interface OptimisticInput {
  optimistic: boolean | null;
  native: boolean;
  /** ms since the optimistic value was set. */
  ageMs: number;
}

/** True when the optimistic value is stale: native never confirmed
 * it within the expiry window, so effective state must fall back to
 * native (icon + next toggle direction become truthful again). */
export function optimisticExpired(i: OptimisticInput): boolean {
  if (i.optimistic === null) return false;
  if (i.optimistic === i.native) return false; // confirmed; flip-clear handles it
  return i.ageMs >= OPTIMISTIC_EXPIRY_MS;
}

/** Options for the podcast episode player (useAudioPlayer).
 * keepAudioSessionActive MUST stay true: natively, AudioPlayer
 * pause()/finish schedules AVAudioSession deactivation 100 ms later
 * unless set, while music AudioPlaylist.pause() never deactivates.
 * Pausing a podcast to resume music therefore killed a rebuffering
 * playlist start, and every retry re-armed it. The app keeps the
 * session active by design (ensureAudioSession + doNotMix +
 * lock-screen ownership), so the podcast player must not tear it
 * down. Ported from the predecessor app fix. */
export const podcastPlayerOptions = {
  updateInterval: 1000,
  keepAudioSessionActive: true,
};

/** Dock arbitration: whichever queue is playing owns the dock;
 * paused, the current world's queue owns it. Switching worlds alone
 * never changes playback. */
export function dockKindFor(input: {
  podcastPlaying: boolean;
  musicPlaying: boolean;
  world: number;
  hasPodcast: boolean;
}): 'music' | 'podcast' {
  if (input.podcastPlaying) return 'podcast';
  if (input.musicPlaying) return 'music';
  return input.world === 1 && input.hasPodcast ? 'podcast' : 'music';
}

/** Watchdog decision. A bare native stop after confirmed playback
 * is a deliberate external pause (lock screen/headset/glasses)
 * until proven otherwise: clear intent, never auto-resume it.
 * Phone diagnostics Dec 20 2026 proved the old tradeoff wrong:
 * external pause 16:35:47Z, watchdog resumed ~3s later, second
 * pause finally stuck. Only an explicit, still-unconfirmed play
 * request may schedule bounded resume retries (dead-start case). */
/** Grace after a REMOTE play request (assistant/glasses) during which
 * a native stop is an interruption, not a deliberate external pause.
 * Dec 23 2026 repro: the owner was listening to a podcast, asked via
 * glasses voice to switch to music; the live voice call held the
 * audio session, music flipped playing:true then false ~50 ms later,
 * optimisticPlayConfirmed made explicitPlay false, and the watchdog
 * cleared intent as a "bare external pause" — killing every retry
 * and forcing a phone tap. The requester is by construction not
 * touching the phone, and the very call used to ask is the likely
 * interrupter, so intent must survive until the call ends. A real
 * pause (in-app, remote pause command, podcast start) clears the
 * timestamp at the call site, so deliberate pauses still stick.
 *
 * BUT a system-remote pause (glasses/headset tap, lock screen,
 * Control Center) bypasses every JS handler — native pauses and JS
 * only sees status.playing flip false, indistinguishable from an
 * interruption stop. Dec 24 2026 repro: podcast_play 17:02:07Z,
 * sustained playing 17:02:36Z->17:04:19Z, then system pauses at
 * 17:04:19/26/32/44/50Z were each overridden ~3 s later by a grace
 * retry (no podcast.intent pause events — the pause never reached
 * JS). Fix: grace only protects the START. Once playback is
 * confirmed sustained (continuous playing + position advancing),
 * the start demonstrably succeeded and the asking call released
 * the session, so grace disarms and a later stop is a deliberate
 * external pause again (Dec 20 rule). A stop inside the first
 * seconds is still treated as the call interruption. */
export const REMOTE_PLAY_GRACE_MS = 180_000;

/** Sustained-playback proof that a remote start succeeded: this
 * long continuously playing AND position advanced this far (the
 * position check rejects a buffering stall that merely holds
 * playing:true; 4 s allows 0.5x podcast speed over 10 s wall). */
export const REMOTE_GRACE_CONFIRM_MS = 10_000;
export const REMOTE_GRACE_CONFIRM_POSITION_SEC = 4;

export function remoteGraceStartConfirmed(input: {
  /** Wall ms of the uninterrupted playing stretch that just ended. */
  continuousPlayingMs: number;
  /** Position (sec) advanced during that stretch. */
  positionAdvancedSec: number;
}): boolean {
  return input.continuousPlayingMs >= REMOTE_GRACE_CONFIRM_MS &&
    input.positionAdvancedSec >= REMOTE_GRACE_CONFIRM_POSITION_SEC;
}

export const WATCHDOG_RETRY_DELAYS_MS = [3_000, 10_000, 25_000] as const;
/** Remote-grace retries span a voice call: frequent early (assistant
 * may stop speaking within seconds), then out to ~2.3 min. */
export const REMOTE_WATCHDOG_RETRY_DELAYS_MS = [
  3_000, 8_000, 15_000, 30_000, 50_000, 75_000, 105_000, 140_000,
] as const;

export function inRemotePlayGrace(msSinceRemotePlay: number | undefined): boolean {
  return typeof msSinceRemotePlay === 'number' &&
    Number.isFinite(msSinceRemotePlay) &&
    msSinceRemotePlay >= 0 &&
    msSinceRemotePlay < REMOTE_PLAY_GRACE_MS;
}

export function watchdogRetryDelays(
  msSinceRemotePlay: number | undefined,
): readonly number[] {
  return inRemotePlayGrace(msSinceRemotePlay)
    ? REMOTE_WATCHDOG_RETRY_DELAYS_MS
    : WATCHDOG_RETRY_DELAYS_MS;
}

export function watchdogDecision(input: {
  statusPlaying: boolean;
  intentToPlay: boolean;
  didJustFinish: boolean;
  explicitPlay: boolean;
  msSinceAutoResume: number;
  /** ms since the last remote-origin play request, if any. */
  msSinceRemotePlay?: number;
  /** Remote start already confirmed by sustained playback before
   * this stop: grace is disarmed, stop is a deliberate external
   * pause even inside the grace window (Dec 24 2026). */
  remoteGraceConfirmed?: boolean;
}): 'schedule' | 'clear-intent' | 'none' {
  if (input.statusPlaying || !input.intentToPlay || input.didJustFinish) return 'none';
  const graceArmed = inRemotePlayGrace(input.msSinceRemotePlay) &&
    !input.remoteGraceConfirmed;
  if (!input.explicitPlay && !graceArmed) {
    return 'clear-intent'; // bareExternalPause
  }
  return 'schedule';
}
