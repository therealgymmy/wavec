import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking } from 'react-native';
import { useAudioPlaylist, useAudioPlaylistStatus } from 'expo-audio';
import { ensureAudioSession } from './src/audioSession';
import * as Notifications from 'expo-notifications';
import * as Updates from 'expo-updates';
import { SEED_TRACKS } from './src/tracks';
import { PLAY_VERIFY_DELAYS_MS, inRemotePlayGrace, optimisticExpired, remoteGraceStartConfirmed, shouldRetryPlay, watchdogDecision, watchdogRetryDelays } from './src/logic/playback';
import { START_PENDING_ACK_DETAIL } from './src/logic/remoteStart';
import { mergeFreshLibraryTracks, syncNativeQueueMetadata } from './src/logic/artwork';
import { prefetchArtwork } from './src/artworkCache';
import { musicArtworkCacheId } from './src/logic/artworkCache';
import { nativeAudioSessionDiagnostics } from './modules/wavec-audio-session/src';
import { loadPlayerState, savePlayerState } from './src/persist';
import {
  consumeTelemetryDropped,
  flushTelemetry,
  flushTelemetryRollups,
  initTelemetry,
  logEvent,
  recentEvents,
  trackError,
  trackEvent,
  trackHeartbeat,
  versionInfo,
  versionLabel,
} from './src/diagnostics';
import {
  hasPlayableSource,
  lockScreenMetadata,
  sanitizeTrack,
  trackToNativeSource,
} from './src/audioSource';
import { CommandClient } from './src/commandClient';
import { postCommandAck } from './src/remoteCommands';
import BackendSettings from './src/ux/BackendSettings';
import { onBackendConfigChange } from './src/backend/config';
import {
  registerExpoPushToken,
  resetRegisteredPushToken,
  setPushWakeCommandHandler,
} from './src/pushWake';
import {
  isHeadlessPlaybackActive,
  loadHeadlessSession,
  stopHeadlessPlayback,
} from './src/headlessPlayback';
import {
  deleteStoredFile,
  downloadTrack,
  fetchLibraryTracks,
  importFromFiles,
  loadIndex,
  loadLibraryCache,
  saveIndex,
  saveLibraryCache,
  storedToTrack,
  type LibraryIndex,
} from './src/library';
import type { CommandAck, CommandEnvelope, ConnectionStatus, LibraryPlaylist, Track } from './src/types';
import { planAppendOnlySync, shuffleUpcoming, unshuffleUpcoming } from './src/shuffleQueue';
import { downloadedInLibraryCount, orphanDownloads } from './src/logic/libraryDownloads';
import {
  retryDelayMs,
  stateAfterFetchError,
  stateWhileRefreshing,
} from './src/logic/libraryCache';
import { measurePress } from './src/perf';
import SwipeWorlds, { type LibraryState, type LoopMode } from './src/ux/SwipeWorlds';
import type { PodcastControls } from './src/podcast/PodcastView';
import { File, Paths } from 'expo-file-system';

/**
 * WaveC player — dark-first Now Playing screen (forked from the predecessor app Dec 19, 2026).
 * Ambient backdrop glows from the artwork; all transport lives in one
 * floating liquid-glass dock (queue scrolls underneath it), so controls
 * are always reachable and never duplicated.
 */

const LOOP_CYCLE: Record<LoopMode, LoopMode> = { all: 'single', single: 'none', none: 'all' };
// Startup render timing (round-2 perf): JS module load -> first frame.
const JS_START_MS = Date.now();


export default function App() {
  useEffect(() => {
    initTelemetry('app');
    requestAnimationFrame(() => {
      logEvent('startup-first-frame', `${Date.now() - JS_START_MS}ms`);
      trackEvent('perf.startup', {
        outcome: 'observed',
        durationMs: Date.now() - JS_START_MS,
        props: { startupMs: Date.now() - JS_START_MS },
      });
    });
  }, []);
  // Session diagnostics for state reports (kill vs suspension vs reload).
  const appStateRef = useRef<string>(AppState.currentState ?? 'active');
  const sessionStartedAtRef = useRef(new Date().toISOString());
  // Interruption watchdog (Dec 18 2026, observed with a voice-assistant app): another app
  // (voice/dictation) taking the audio session fires iOS
  // interruption-began; expo-audio native pauses the playlist and only
  // resumes if interruption-ended carries shouldResume — if the other
  // app keeps its session active, music stays stopped and iOS then
  // suspends our JS (state report froze playing:true at 58s, sockets
  // stale). intentToPlay tracks user intent; an unexpected stop while
  // intent is true triggers bounded auto-resume attempts.
  const intentToPlayRef = useRef(false);
  // Last remote-origin (assistant/glasses) play request. Inside the
  // remote-play grace a native stop is the asking voice call's audio
  // interruption, not a deliberate pause (Dec 23 2026 podcast->music
  // repro); watchdog keeps intent and retries past the call. Any
  // deliberate pause clears this so pauses still stick.
  const lastRemotePlayAtRef = useRef(0);
  const msSinceRemotePlay = () =>
    lastRemotePlayAtRef.current > 0 ? Date.now() - lastRemotePlayAtRef.current : undefined;
  // Current uninterrupted playing stretch. Dec 24 2026 (podcast
  // repro, same flaw here): a system-remote pause bypasses JS
  // handlers and lands as a bare native stop; grace retries then
  // overrode the pause because grace stayed armed 3 min after a
  // start that had already played sustained. A stop ending a
  // confirmed stretch disarms grace — deliberate pause sticks.
  const musicPlayingStretchRef = useRef<{
    trackId: string; startedAt: number; startPos: number;
    trackChanged: boolean;
  } | null>(null);
  // Silent-push wake arrived before player-state restore finished:
  // restore must not pause the push-started session (its pendingResume
  // normally carries playing:false — restore never autoplays on its own).
  const pushResumeAfterRestoreRef = useRef(false);
  const [watchdogDiag, setWatchdogDiag] = useState<{
    stopDetectedAt: string | null;
    resumeAttempts: number;
    lastAutoResumeAt: string | null;
  }>({ stopDetectedAt: null, resumeAttempts: 0, lastAutoResumeAt: null });
  // Option C Swipe worlds is the primary (only) UX — this is the chosen design
  // Dec 19, 2026 and shipped to the phone. No segmented
  // Music|Podcasts switch; swipe / edge tabs / labeled dots move
  // between worlds. External navigation (deep links, remote commands,
  // simulator screen file) arrives as navRequest.
  const [navRequest, setNavRequest] = useState<{ target: string; nonce: number } | null>(null);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [pendingPairing, setPendingPairing] = useState<string | null>(null);
  const podcastControlsRef = useRef<PodcastControls | null>(null);
  const navigate = useCallback((target: string) => {
    setNavRequest({ target, nonce: Date.now() });
  }, []);
  useEffect(() => {
    const handle = (url: string | null | undefined) => {
      if (!url) return;
      // QR scan: wavec://pair?backend=…&code=… opens pairing
      // prefilled; BackendSettings still requires origin confirmation.
      if (url.startsWith('wavec://pair')) {
        setPendingPairing(url);
        setSettingsVisible(true);
        return;
      }
      const m = url.match(
        /:\/\/(music|library|player|podcasts|podcast-library|podcast-add|podcast-show|podcast-player)\b/,
      );
      if (m?.[1]) navigate(m[1]);
    };
    void Linking.getInitialURL().then(handle).catch(() => undefined);
    // Simulator screenshot route: simctl openurl prompts on fresh
    // install, so the sim script writes Documents/screen.txt instead.
    // The file never exists on the user's phone. Legacy ux-variant.txt
    // values (a/home etc.) map onto the production screens.
    void (async () => {
      try {
        for (const name of ['screen.txt', 'ux-variant.txt']) {
          const f = new File(Paths.document, name);
          if (!f.exists) continue;
          const raw = (await f.text()).trim();
          const legacy = raw.match(/^[abcd]\/(home|music|podcasts|search|player|podcast-player)$/);
          const target = legacy
            ? legacy[1] === 'podcasts'
              ? 'podcast-library'
              : legacy[1] === 'player' || legacy[1] === 'podcast-player'
                ? legacy[1]
                : 'music'
            : raw;
          if (target === 'backend') {
            // Backend settings sheet (unpaired/empty state on a fresh
            // simulator install; openurl deep links prompt instead).
            setSettingsVisible(true);
          } else if (/^(music|library|player|podcasts|podcast-library|podcast-add|podcast-show|podcast-player)$/.test(target)) {
            navigate(target);
          }
          return;
        }
      } catch {
        /* no screen file — Music world */
      }
    })();
    const sub = Linking.addEventListener('url', (e) => handle(e.url));
    return () => sub.remove();
  }, [navigate]);
  const [queue, setQueue] = useState<Track[]>(SEED_TRACKS);
  const [libraryTracks, setLibraryTracks] = useState<Track[]>([]);
  // Manifest playlists (music only); resolved against libraryWithLocal
  // in the library UI so downloaded tracks keep their local files.
  const [playlists, setPlaylists] = useState<LibraryPlaylist[]>([]);
  // Latest manifest, retained so queue restore can merge artwork even
  // when refresh finished first (default-cat race, Dec 19 2026).
  const libraryTracksRef = useRef<Track[]>([]);
  const [libraryState, setLibraryState] = useState<LibraryState>('loading');
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [index, setIndex] = useState<LibraryIndex>({ downloaded: [], imports: [] });
  const [indexLoaded, setIndexLoaded] = useState(false);
  const [, setBusyIds] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<{ done: number; total: number } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>('unconfigured');
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4500);
    return () => clearTimeout(t);
  }, [notice]);
  const [loopMode, setLoopMode] = useState<LoopMode>('all');
  const [shuffleOn, setShuffleOn] = useState(false);
  // Pre-shuffle queue order, restored on unshuffle.
  const originalQueueRef = useRef<Track[] | null>(null);
  // After a queue reorder (shuffle/unshuffle) the native playlist is
  // rebuilt; resume the same track at the same position/state.
  const pendingResumeRef = useRef<{ trackId: string; time: number; playing: boolean } | null>(null);

  // Only tracks with a real source can enter the native playlist: bundled
  // seed tracks carry a numeric asset id, runtime set_queue tracks carry a
  // streaming URL string. Empty string = no source (see src/tracks.ts).
  const playable = useMemo(() => queue.filter(hasPlayableSource), [queue]);

  // updateInterval 1000 (was 500 default): each tick re-renders the whole
  // tree and re-asserts Now Playing natively. 1s progress steps are the
  // background-quiet tradeoff (see EqBars note).
  const playlist = useAudioPlaylist({ sources: [], loop: 'all', updateInterval: 1000 });
  const status = useAudioPlaylistStatus(playlist);
  // Optimistic playing state (Dec 19, 2026 "play/pause button
  // not working"): native status.playing can lag seconds (sim:
  // 8.6s to flip true after play) or never flip (phone: pause
  // requested, status stayed true), so toggling off status alone
  // repeats the same direction and the icon never moves. Toggle
  // and icon use optimistic state set by every play/pause request;
  // any native status flip clears it (confirmation or external
  // lock-screen/headset change wins).
  const [optimisticPlaying, setOptimisticPlayingRaw] = useState<boolean | null>(null);
  const optimisticSetAtRef = useRef(0);
  const optimisticRef = useRef<boolean | null>(null);
  const optimisticPlayConfirmedRef = useRef(false);
  const setOptimisticPlaying = useCallback((v: boolean | null) => {
    if (v === true) optimisticPlayConfirmedRef.current = false;
    optimisticRef.current = v;
    optimisticSetAtRef.current = Date.now();
    setOptimisticPlayingRaw(v);
  }, []);
  const statusRef = useRef(status);
  statusRef.current = status;
  // Stale-optimistic expiry (handoff bug Dec 19 2026): if native
  // never confirms a play/pause request, optimistic must not stick
  // forever — a stuck optimistic=true made the next tap "pause"
  // silence. Expire to native truth; see src/logic/playback.ts.
  useEffect(() => {
    const timer = setInterval(() => {
      if (
        optimisticExpired({
          optimistic: optimisticRef.current,
          native: statusRef.current.playing,
          ageMs: Date.now() - optimisticSetAtRef.current,
        })
      ) {
        logEvent('optimistic-expired', String(optimisticRef.current));
        trackEvent('playback.intent_unconfirmed', {
          severity: 'warn', outcome: 'failed', screen: 'music',
          props: { playing: optimisticRef.current === true },
        });
        setOptimisticPlaying(null);
      }
    }, 500);
    return () => clearInterval(timer);
  }, [setOptimisticPlaying]);
  const effectivePlaying = optimisticPlaying ?? status.playing;
  const prevStatusPlayingRef = useRef(status.playing);
  useEffect(() => {
    if (status.playing && optimisticRef.current === true) {
      optimisticPlayConfirmedRef.current = true;
    }
    if (prevStatusPlayingRef.current !== status.playing) {
      prevStatusPlayingRef.current = status.playing;
      setOptimisticPlaying(null);
    }
  }, [status.playing]);
  // Tracks that actually made it into the native playlist, in native order.
  // status.currentIndex indexes THIS array — a source that fails to add
  // must not shift every later track's identity.
  const [nativeQueue, setNativeQueue] = useState<Track[]>([]);
  const nativeQueueRef = useRef<Track[]>([]);
  // During a shuffle reorder the native currentIndex shifts as items are
  // removed/inserted around the playing track; pin the displayed current
  // track so title/artwork don't flicker to a neighbor mid-reorder.
  const [currentOverride, setCurrentOverride] = useState<Track | null>(null);
  const current: Track | undefined =
    currentOverride ?? nativeQueue[status.currentIndex] ?? playable[status.currentIndex];
  const currentRef = useRef<Track | undefined>(undefined);
  currentRef.current = current;
  useEffect(() => {
    if (currentOverride && nativeQueue[status.currentIndex]?.id === currentOverride.id) {
      setCurrentOverride(null);
    }
  }, [currentOverride, nativeQueue, status.currentIndex]);
  // Artwork/metadata can arrive after the native playlist was built
  // (manifest refresh re-signs artwork; downloaded local uri never
  // changes, so playableKey does not either). Sync the snapshot the
  // player renders from — never rebuild the native playlist for art.
  useEffect(() => {
    const synced = syncNativeQueueMetadata(nativeQueueRef.current, playable);
    if (synced !== nativeQueueRef.current) {
      nativeQueueRef.current = synced;
      setNativeQueue(synced);
    }
  }, [playable]);

  // When a library row is tapped, the queue changes first and playback
  // starts at the tapped index once the native playlist has re-synced.
  const pendingStartRef = useRef<{ index: number; track: Track } | null>(null);

  // Keep the native playlist in sync with the queue. Authenticated streams
  // (library tracks) carry their headers into the native source.
  const playableKey = playable.map((t) => `${t.id}:${String(t.uri)}`).join('|');
  useEffect(() => {
    // Reorder-only change (shuffle/unshuffle: same tracks, new order):
    // rewrite ONLY the upcoming tail via remove-after-current + add.
    // Native insert() and remove() at/before the current index both
    // rebuild the AVQueuePlayer with a fresh item for the current
    // track — it restarts at 0:00 (AudioPlaylist.swift rebuildPlaylist;
    // a user hit this Dec 18: shuffle reset the song). add() appends
    // and remove(>current) are the only mutations that leave the
    // playing item untouched. See src/shuffleQueue.ts.
    const prev = nativeQueueRef.current;
    const sameSet =
      prev.length === playable.length &&
      prev.length > 0 &&
      playable.every((t) => prev.some((p) => p.id === t.id && String(p.uri) === String(t.uri)));
    if (sameSet && !pendingStartRef.current) {
      if (prev.every((t, i) => t.id === playable[i]?.id)) {
        // Restored queue identical to native queue (e.g. seed queue):
        // sync is a no-op but a pending resume seek must still apply,
        // else relaunch restores track/shuffle at 0:00 (simulator
        // verified Dec 18: position 15.1s -> 0).
        const resume = pendingResumeRef.current;
        if (resume) {
          pendingResumeRef.current = null;
          const idx = playable.findIndex((t) => t.id === resume.trackId);
          if (idx >= 0) {
            try {
              if (idx !== status.currentIndex) playlist.skipTo(idx);
              if (resume.time > 1) void playlist.seekTo(resume.time).catch(() => undefined);
              if (resume.playing) { void stopHeadlessPlayback('app-adopt'); playlist.play(); }
              else playlist.pause();
            } catch (err) {
              console.warn('WaveC: restore seek failed', err);
            }
          }
        }
        return;
      }
      const plan = planAppendOnlySync(
        prev.map((t) => t.id),
        playable.map((t) => t.id),
        status.currentIndex,
      );
      if (plan) {
        try {
          for (const i of plan.removeIndices) playlist.remove(i);
          const byId = new Map(playable.map((t) => [t.id, t]));
          const added: Track[] = prev.slice(0, status.currentIndex + 1);
          for (const id of plan.appendIds) {
            const t = byId.get(id);
            if (!t) continue;
            const source = trackToNativeSource(t);
            if (!source) continue;
            try { playlist.add(source); added.push(t); }
            catch (err) { console.warn(`WaveC: shuffle add failed for "${t.title}"`, err); }
          }
          nativeQueueRef.current = added;
          setNativeQueue(added);
          pendingResumeRef.current = null; // playback never stopped
          return;
        } catch (err) {
          console.warn('WaveC: shuffle reorder failed, rebuilding', err);
          // fall through to full rebuild below (position restored via seek)
        }
      }
      // Prefix-through-current changed: append-only impossible; full
      // rebuild below restores position via pendingResumeRef seek.
    }
    // playlist.add() is a raw native call: bare numbers/strings throw a
    // cast error (see src/audioSource.ts). Normalize every source, and
    // guard each add so one bad track can never brick startup.
    const added: Track[] = [];
    try {
      playlist.clear();
    } catch {
      // Native playlist not ready; adds below will surface any real issue.
    }
    for (const t of playable) {
      const source = trackToNativeSource(t);
      if (!source) continue;
      try {
        playlist.add(source);
        added.push(t);
      } catch (err) {
        console.warn(`WaveC: could not add "${t.title}" to playlist`, err);
      }
    }
    nativeQueueRef.current = added;
    setNativeQueue(added);
    const resume = pendingResumeRef.current;
    if (resume) {
      pendingResumeRef.current = null;
      const idx = added.findIndex((t) => t.id === resume.trackId);
      if (idx >= 0) {
        try {
          playlist.skipTo(idx);
          if (resume.time > 1) void playlist.seekTo(resume.time).catch(() => undefined);
          if (resume.playing) { void stopHeadlessPlayback('app-adopt'); playlist.play(); }
          else playlist.pause();
        } catch (err) {
          console.warn('WaveC: shuffle resume failed', err);
        }
      }
    }
    const pending = pendingStartRef.current;
    if (pending) {
      pendingStartRef.current = null;
      const nativeIndex = added.findIndex((t) => t.id === pending.track.id);
      // User tapped a track: intent + optimistic + session ensure,
      // same as safePlay — a bare playlist.play() had no watchdog
      // coverage if the start died (podcast->music race).
      intentToPlayRef.current = true;
      setOptimisticPlaying(true);
      try {
        if (nativeIndex >= 0) playlist.skipTo(nativeIndex);
        playlist.setActiveForLockScreen(true, lockScreenMetadata(pending.track), {
          showNextTrack: true,
          showPreviousTrack: true,
        });
        void stopHeadlessPlayback('app-pending-start');
        playlist.play();
        void ensureAudioSession().then(() => { if (intentToPlayRef.current) { try { playlist.play(); } catch { /* watchdog retries */ } } });
      } catch (err) {
        console.warn('WaveC: pending start failed', err);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playableKey]);

  useEffect(() => {
    logEvent('session-start', versionLabel());
    void ensureAudioSession();
  }, []);

  const activateLockScreen = useCallback(
    (track: Track | undefined) => {
      if (!track) return;
      try {
        playlist.setActiveForLockScreen(true, lockScreenMetadata(track), {
          showNextTrack: true,
          showPreviousTrack: true,
        });
        logEvent('lockscreen-ok', track.id);
      } catch (err) {
        // Never block playback on it, but never swallow silently either:
        // Now Playing registration is iOS's session-ownership signal, and
        // a silent throw here is a prime background-suspension suspect.
        logEvent('lockscreen-failed', String(err).slice(0, 200));
        trackError('playback.lockscreen_failed', err, {
          screen: 'music', props: { trackId: track.id },
        });
      }
    },
    [playlist],
  );

  // Refresh lock-screen metadata when the track changes under us
  // (auto-advance while locked, remote next/previous, queue tap).
  const prevTrackIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (current && prevTrackIdRef.current !== current.id) {
      const first = prevTrackIdRef.current === null;
      prevTrackIdRef.current = current.id;
      if (!first) {
        trackEvent('playback.track_change', {
          outcome: 'observed', screen: 'music',
          props: {
            trackId: current.id, queueIndex: status.currentIndex,
            queueLength: playable.length, playing: status.playing,
            intentToPlay: intentToPlayRef.current,
          },
        });
      }
    }
    if (current && status.playing) {
      // Full re-assert per track, not updateLockScreenMetadata: native
      // refreshActivePlayable clears NowPlayingInfo + disables remote
      // commands before re-setting — a window where iOS sees no Now
      // Playing owner. setActiveForLockScreen re-registers cleanly.
      activateLockScreen(current);
      logEvent('track-change', current.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, current?.artworkUrl]);

  // Transport wrappers: native calls can throw (empty playlist, index out
  // of range) or reject (seekTo returns a Promise). None may kill the UI.
  const safePlay = useCallback((origin: string = 'user') => {
    void stopHeadlessPlayback('app-play');
    intentToPlayRef.current = true;
    if (origin === 'remote') lastRemotePlayAtRef.current = Date.now();
    setOptimisticPlaying(true);
    logEvent('play-requested');
    const intentTrackId = currentRef.current?.id ?? 'unknown';
    trackEvent('playback.intent', {
      action: 'play', outcome: 'started', screen: 'music',
      props: {
        origin, trackId: intentTrackId,
        queueIndex: statusRef.current.currentIndex,
        positionSec: Math.round(statusRef.current.currentTime * 10) / 10,
      },
    });
    // One-shot progress confirmation (App Health #3, Dec 23 2026):
    // playback.state fires at the flip with the intent position and
    // heartbeats fold into 30min rollups, so a healthy start could
    // leave no same-track position sample inside the analyzer's 8s
    // window and read as a stall. At 3.5s (past both verify retries)
    // emit the actual position if this track is really playing;
    // paused/interrupted/superseded starts emit nothing — watchdog,
    // retry, and intent_unconfirmed carry those paths.
    setTimeout(() => {
      if (!intentToPlayRef.current || !statusRef.current.playing) return;
      const trackId = currentRef.current?.id ?? 'unknown';
      if (intentTrackId !== 'unknown' && trackId !== intentTrackId) return;
      trackEvent('playback.progress', {
        outcome: 'observed', screen: 'music',
        props: {
          origin, trackId, state: 'playing', playing: true,
          intentToPlay: true, appState: appStateRef.current,
          queueIndex: statusRef.current.currentIndex,
          positionSec: Math.round(statusRef.current.currentTime * 10) / 10,
        },
      });
    }, 3500);
    // Dual-start: play immediately on the already-active session
    // (the podcast was just playing on it), then re-assert after
    // ensure. Awaiting ensure before first play widened the
    // deactivation window (Shell fix df8a9af).
    try { playlist.play(); } catch { /* re-asserted below */ }
    const attempt = async () => {
      await ensureAudioSession();
      if (!intentToPlayRef.current) return; // pause won the async race
      try {
        playlist.play();
        // Re-assert Now Playing AFTER play starts so playbackRate=1 is
        // registered; activating while paused registers rate 0.
        activateLockScreen(currentRef.current);
      } catch {
        setNotice('Playback could not start. Try tapping the track again.');
      }
    };
    void attempt();
    // Verify-and-retry (handoff bug Dec 19 2026: music -> podcast ->
    // back -> play did not resume). Pausing the podcast player can
    // deactivate the shared session ~100 ms later under the music
    // start, and the watchdog never re-armed because status.playing
    // never changed on the tap. Bounded retries while intent holds.
    for (const delay of PLAY_VERIFY_DELAYS_MS) {
      setTimeout(() => {
        if (
          shouldRetryPlay({
            intentToPlay: intentToPlayRef.current,
            nativePlaying: statusRef.current.playing,
            didJustFinish: statusRef.current.didJustFinish,
          })
        ) {
          logEvent('play-retry', `${delay}ms`);
          trackEvent('playback.retry', {
            severity: 'warn', action: 'play', outcome: 'started',
            screen: 'music', props: { attempt: delay },
          });
          void attempt();
        }
      }, delay);
    }
  }, [playlist, activateLockScreen, setOptimisticPlaying]);
  const safePause = useCallback((origin: string = 'user') => {
    void stopHeadlessPlayback('app-pause');
    intentToPlayRef.current = false;
    lastRemotePlayAtRef.current = 0; // deliberate pause cancels remote grace
    setOptimisticPlaying(false);
    logEvent('pause-requested');
    trackEvent('playback.intent', {
      action: 'pause', outcome: 'started', screen: 'music',
      props: {
        origin, trackId: currentRef.current?.id ?? 'unknown',
        queueIndex: statusRef.current.currentIndex,
        positionSec: Math.round(statusRef.current.currentTime * 10) / 10,
      },
    });
    try {
      playlist.pause();
    } catch {
      // Already paused/stopped.
    }
  }, [playlist, setOptimisticPlaying]);
  const safeNext = useCallback((origin: string = 'user') => {
    trackEvent('playback.intent', {
      action: 'next', outcome: 'started', screen: 'music',
      props: { origin, trackId: currentRef.current?.id ?? 'unknown', queueIndex: statusRef.current.currentIndex },
    });
    measurePress('next', () => {
      try {
        playlist.next();
      } catch {
        // End of playlist with loop off.
      }
    });
  }, [playlist]);
  const safePrevious = useCallback((origin: string = 'user') => {
    trackEvent('playback.intent', {
      action: 'previous', outcome: 'started', screen: 'music',
      props: { origin, trackId: currentRef.current?.id ?? 'unknown', queueIndex: statusRef.current.currentIndex },
    });
    measurePress('previous', () => {
      try {
        playlist.previous();
      } catch {
        // Start of playlist with loop off.
      }
    });
  }, [playlist]);
  const safeSkipTo = useCallback(
    (index: number) => {
      if (index < 0) return;
      trackEvent('playback.intent', {
        action: 'skip', outcome: 'started', screen: 'music',
        props: { origin: 'user', queueIndex: index },
      });
      try {
        playlist.skipTo(index);
      } catch {
        setNotice('That track could not be loaded.');
      }
    },
    [playlist],
  );
  const safeSeekTo = useCallback(
    (seconds: number, origin: string = 'user') => {
      if (!Number.isFinite(seconds)) return;
      trackEvent('playback.intent', {
        action: 'seek', outcome: 'started', screen: 'music',
        props: {
          origin, trackId: currentRef.current?.id ?? 'unknown',
          seekFromSec: Math.round(statusRef.current.currentTime * 10) / 10,
          seekToSec: Math.round(Math.max(0, seconds) * 10) / 10,
        },
      });
      try {
        void playlist.seekTo(Math.max(0, seconds)).catch((err) => {
          trackError('playback.seek_failed', err, { screen: 'music' });
        });
      } catch {
        // Nothing loaded to seek in.
      }
    },
    [playlist],
  );

  // Watchdog: unexpected stop (interruption / route change) while the
  // user intends playback -> bounded resume attempts at 3s/10s/25s
  // (JS timers run during background grace; re-asserting the session
  // may fail while the interrupting app still holds it, hence retries).
  // A bare external stop is treated as deliberate pause and clears
  // intent (Dec 20 2026 phone repro: watchdog resumed a glasses/
  // lock-screen pause after 3s; second pause stuck). Only explicit
  // unconfirmed play requests schedule retries.
  const watchdogTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const lastAutoResumeAtRef = useRef(0);
  useEffect(() => {
    // Track the uninterrupted playing stretch for the Dec 24 2026
    // confirmed-start grace disarm (see musicPlayingStretchRef).
    let remoteGraceConfirmed = false;
    if (status.playing) {
      const trackId = currentRef.current?.id ?? 'unknown';
      const stretch = musicPlayingStretchRef.current;
      if (!stretch) {
        musicPlayingStretchRef.current = {
          trackId, startedAt: Date.now(),
          startPos: statusRef.current.currentTime, trackChanged: false,
        };
      } else if (stretch.trackId !== trackId) {
        // Gapless advance inside one stretch also proves playback.
        stretch.trackId = trackId;
        stretch.trackChanged = true;
      }
    } else if (musicPlayingStretchRef.current) {
      const stretch = musicPlayingStretchRef.current;
      musicPlayingStretchRef.current = null;
      remoteGraceConfirmed = remoteGraceStartConfirmed({
        continuousPlayingMs: Date.now() - stretch.startedAt,
        // A track advance during the stretch is position proof
        // across the boundary; otherwise use in-track advance.
        positionAdvancedSec: stretch.trackChanged
          ? Number.POSITIVE_INFINITY
          : statusRef.current.currentTime - stretch.startPos,
      });
      if (remoteGraceConfirmed && inRemotePlayGrace(msSinceRemotePlay())) {
        logEvent('watchdog-remote-grace-confirmed-disarm',
          `${Math.round((msSinceRemotePlay() ?? 0) / 1000)}s`);
        lastRemotePlayAtRef.current = 0;
      }
    }
    // optimisticPlaying dep: explicit play tap re-runs this even
    // when status.playing never flips (dead handoff start).
    const decision = watchdogDecision({
      statusPlaying: status.playing,
      intentToPlay: intentToPlayRef.current,
      didJustFinish: status.didJustFinish,
      explicitPlay: optimisticPlaying === true && !optimisticPlayConfirmedRef.current,
      msSinceAutoResume: lastAutoResumeAtRef.current > 0
        ? Date.now() - lastAutoResumeAtRef.current
        : 0,
      msSinceRemotePlay: msSinceRemotePlay(),
      remoteGraceConfirmed,
    });
    if (decision === 'none') return;
    if (decision === 'clear-intent') {
      intentToPlayRef.current = false;
      logEvent('external-pause-intent-cleared');
      trackEvent('playback.external_pause', {
        severity: 'warn', outcome: 'observed', screen: 'music',
        props: {
          trackId: currentRef.current?.id ?? 'unknown',
          queueIndex: statusRef.current.currentIndex,
          positionSec: Math.round(statusRef.current.currentTime * 10) / 10,
          appState: appStateRef.current,
        },
      });
      return;
    }
    const stopAt = new Date().toISOString();
    setWatchdogDiag((d) => ({ ...d, stopDetectedAt: stopAt }));
    watchdogTimers.current.forEach(clearTimeout);
    if (inRemotePlayGrace(msSinceRemotePlay())) {
      logEvent('watchdog-remote-grace', `${Math.round((msSinceRemotePlay() ?? 0) / 1000)}s`);
    }
    watchdogTimers.current = watchdogRetryDelays(msSinceRemotePlay()).map((delay, i) =>
      setTimeout(() => {
        if (!intentToPlayRef.current || statusRef.current.playing) return;
        void ensureAudioSession().then(() => { if (intentToPlayRef.current && !statusRef.current.playing) { try { playlist.play(); } catch { /* retry */ } } });
        try { playlist.play(); } catch { /* retry timer remains */ }
        lastAutoResumeAtRef.current = Date.now();
        trackEvent('playback.watchdog_resume', {
          severity: 'warn', action: 'play', outcome: 'started',
          screen: 'music', props: { attempt: delay },
        });
        setWatchdogDiag((d) => ({
          ...d,
          resumeAttempts: d.resumeAttempts + 1,
          lastAutoResumeAt: new Date().toISOString(),
        }));
        void i;
      }, delay),
    );
    return () => {
      watchdogTimers.current.forEach(clearTimeout);
      watchdogTimers.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.playing, status.didJustFinish, optimisticPlaying, status.currentIndex]);

  const prevPlayingRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (prevPlayingRef.current !== status.playing) {
      logEvent('playing-changed', String(status.playing));
      if (prevPlayingRef.current !== null) {
        trackEvent('playback.state', {
          outcome: 'observed', screen: 'music',
          props: {
            playing: status.playing,
            previousPlaying: prevPlayingRef.current,
            intentToPlay: intentToPlayRef.current,
            trackId: currentRef.current?.id ?? 'unknown',
            queueIndex: status.currentIndex,
            positionSec: Math.round(status.currentTime * 10) / 10,
            appState: appStateRef.current,
          },
        });
      }
      prevPlayingRef.current = status.playing;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.playing]);

  useEffect(() => {
    if (status.didJustFinish) {
      trackEvent('playback.ended', {
        outcome: 'observed', screen: 'music',
        props: {
          trackId: currentRef.current?.id ?? 'unknown',
          queueIndex: status.currentIndex,
          queueLength: playable.length,
          loopMode,
        },
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.didJustFinish]);

  const prevBufferingRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (prevBufferingRef.current !== status.isBuffering) {
      if (prevBufferingRef.current !== null && intentToPlayRef.current) {
        trackEvent('playback.buffering', {
          severity: status.isBuffering ? 'warn' : 'info',
          outcome: 'observed', screen: 'music', coalesceMs: 5_000,
          props: {
            buffering: status.isBuffering,
            trackId: currentRef.current?.id ?? 'unknown',
            positionSec: Math.round(status.currentTime * 10) / 10,
          },
        });
      }
      prevBufferingRef.current = status.isBuffering;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.isBuffering]);

  // Stall + background-heartbeat watchdog (Dec 18 2026 freeze: last
  // report playing:true ~50s after backgrounding, stopDetectedAt null,
  // watchdog never fired). Two blind spots closed:
  //  1. Stall: intent+playing but currentTime not advancing (buffer
  //     exhaustion / waitingToPlay) never flips status.playing in a
  //     report and stops the native time observer, so nothing logged
  //     and nothing retried while JS was still alive to fix it.
  //  2. bg-tick: persisted heartbeat every 15s while backgrounded with
  //     intent, so the next repro distinguishes "JS suspended/killed
  //     at ~50s" (ticks stop) from "JS alive, audio stalled" (ticks
  //     continue, stall-detected fires). 5s interval is the only
  //     background timer added; everything else got quieter.
  useEffect(() => {
    let lastTime = -1;
    let lastAdvanceAt = Date.now();
    let lastBgTickAt = 0;
    let lastHeartbeatAt = 0;
    const timer = setInterval(() => {
      const s = statusRef.current;
      const now = Date.now();
      if (!intentToPlayRef.current) {
        lastTime = s.currentTime;
        lastAdvanceAt = now;
        return;
      }
      // Telemetry heartbeat sample: at most every 30s while actually
      // playing, folded into session.rollup (1/30min) — no per-30s
      // heartbeat events (Dec 22 2026 batch-telemetry migration).
      if (s.playing && now - lastHeartbeatAt >= 30000) {
        lastHeartbeatAt = now;
        trackHeartbeat('music', {
          state: s.isBuffering ? 'buffering' : 'playing',
          positionSec: s.currentTime,
        });
      }
      if (appStateRef.current !== 'active' && now - lastBgTickAt >= 15000) {
        lastBgTickAt = now;
        logEvent('bg-tick', `t=${s.currentTime.toFixed(1)} playing=${s.playing}`);
      }
      if (s.currentTime > lastTime + 0.5 || s.currentTime < lastTime - 1) {
        lastTime = s.currentTime;
        lastAdvanceAt = now;
        return;
      }
      if (
        s.playing &&
        s.duration > 0 &&
        s.currentTime < s.duration - 2 &&
        now - lastAdvanceAt >= 12000
      ) {
        lastAdvanceAt = now; // one attempt per 12s stall window
        logEvent('stall-detected', `${s.currentTime.toFixed(1)}/${s.duration.toFixed(1)}`);
        trackEvent('playback.stall', {
          severity: 'warn', outcome: 'observed', screen: 'music',
          props: {
            trackId: currentRef.current?.id ?? 'unknown',
            positionSec: Math.round(s.currentTime * 10) / 10,
            durationSec: Math.round(s.duration * 10) / 10,
            buffering: s.isBuffering, appState: appStateRef.current,
          },
        });
        void ensureAudioSession().then(() => {
          if (intentToPlayRef.current) {
            try { playlist.play(); } catch { /* next stall window retries */ }
          }
        });
      }
    }, 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playlist]);

  // Expo push token -> backend POST /v2/push-token (pairing-token auth),
  // so the Worker can send silent-wake / visible Play pushes to this
  // principal. Deduped per token value; token never logged.
  const notifAskedRef = useRef(false);
  const askNotificationsOnce = useCallback(() => {
    // Token registration is not gated on alert permission: silent wake
    // may work where iOS allows remote registration even if banners are
    // denied. Ask for alert permission once on first play for fallback.
    void registerExpoPushToken();
    if (notifAskedRef.current) return;
    notifAskedRef.current = true;
    void (async () => {
      try {
        await Notifications.requestPermissionsAsync();
        await registerExpoPushToken({ force: true });
      } catch {
        // Denied/unavailable push never blocks playback.
      }
    })();
  }, []);

  const play = useCallback((origin: string = 'user'): boolean => {
    if (playable.length === 0) {
      trackEvent('playback.intent', {
        action: 'play', outcome: 'failed', severity: 'warn', screen: 'music',
        props: { origin, reason: 'empty-queue' },
      });
      setNotice('Nothing in the queue yet — import tracks or connect your backend.');
      return false;
    }
    setNotice(null);
    podcastControlsRef.current?.pause();
    activateLockScreen(current ?? playable[0]);
    safePlay(origin);
    askNotificationsOnce();
    return true;
  }, [activateLockScreen, current, playable, safePlay, askNotificationsOnce]);
  const playRef = useRef(play);
  playRef.current = play;
  const playableRef = useRef(playable);
  playableRef.current = playable;

  const togglePlay = useCallback(
    (source: string = 'unknown') => {
      measurePress('togglePlay', () => {
        logEvent(
          'toggle-press',
          `${source} effective=${effectivePlaying} status=${status.playing}`,
        );
        trackEvent('user.transport', {
          action: 'toggle', outcome: 'started', screen: 'music',
          props: { source: source === 'music-player' ? 'player' : source === 'music-home' || source === 'music-mini' ? 'home' : 'unknown', playing: effectivePlaying },
        });
        if (effectivePlaying) safePause();
        else play();
      });
    },
    [effectivePlaying, status.playing, safePause, play],
  );

  // Repeat is a real expo-audio playlist mode ('none' | 'single' | 'all');
  // Shuffle is app-level queue reordering (below); expo-audio has no API.
  const cycleLoop = useCallback(() => {
    const next = LOOP_CYCLE[loopMode];
    try {
      playlist.loop = next;
    } catch (err) {
      trackError('playback.repeat_failed', err, { screen: 'music' });
      return;
    }
    setLoopMode(next);
    trackEvent('playback.repeat', {
      action: 'repeat', outcome: 'succeeded', screen: 'music',
      props: { loopMode: next, origin: 'user' },
    });
  }, [loopMode, playlist]);

  // ---- Shuffle (app-level; expo-audio has no shuffle API) ----------------
  const setShuffle = useCallback(
    (enabled: boolean, origin: string = 'user') => {
      if (enabled === shuffleOn) return;
      if (queue.length < 2) {
        trackEvent('playback.shuffle', {
          action: 'shuffle', outcome: 'failed', severity: 'warn', screen: 'music',
          props: { shuffleOn: enabled, queueLength: queue.length, origin, reason: 'queue-too-small' },
        });
        setNotice('Add at least two tracks to the queue to shuffle.');
        return;
      }
      if (current) {
        pendingResumeRef.current = {
          trackId: current.id,
          time: status.currentTime,
          playing: status.playing,
        };
      }
      // Operate on the native order + current index: prefix through
      // the current track must stay byte-identical or the sync effect
      // can't use the append-only path and playback resets (see
      // src/shuffleQueue.ts). History stays history; shuffle applies
      // to upcoming tracks, like Spotify.
      const base = nativeQueueRef.current.length > 0 ? nativeQueueRef.current : playable;
      const curIdx = Math.min(status.currentIndex, Math.max(0, base.length - 1));
      if (enabled) {
        originalQueueRef.current = base;
        setQueue(shuffleUpcoming(base, curIdx));
        setNotice('Shuffle on — upcoming tracks shuffled, current track keeps playing.');
      } else {
        const original = originalQueueRef.current;
        if (original) setQueue(unshuffleUpcoming(base, curIdx, original));
        originalQueueRef.current = null;
        setNotice('Shuffle off — upcoming tracks back in original order.');
      }
      setShuffleOn(enabled);
      trackEvent('playback.shuffle', {
        action: 'shuffle', outcome: 'succeeded', screen: 'music',
        props: {
          shuffleOn: enabled, queueLength: queue.length, origin,
          trackId: current?.id ?? 'unknown', queueIndex: status.currentIndex,
        },
      });
    },
    [shuffleOn, queue, playable, current, status.currentIndex, status.currentTime, status.playing],
  );

  // ---- Library -----------------------------------------------------------
  // Consecutive manifest failures drive auto-retry backoff while
  // disconnected (Dec 22, 2026 offline cache).
  const libraryFailuresRef = useRef(0);
  const refreshLibrary = useCallback(async () => {
    const startedAt = Date.now();
    setRefreshing(true);
    setLibraryState((s) => stateWhileRefreshing(s, libraryTracksRef.current.length));
    const result = await fetchLibraryTracks();
    if (result.state === 'unconfigured') {
      // Unpaired: keep any cached library visible rather than wiping.
      setLibraryState(
        libraryTracksRef.current.length > 0 ? 'offline' : 'unconfigured',
      );
    } else if (result.state === 'error') {
      libraryFailuresRef.current += 1;
      trackEvent('library.refresh', {
        severity: 'warn', outcome: 'failed', screen: 'music',
        durationMs: Date.now() - startedAt, coalesceMs: 30_000,
        props: {
          api: 'library', reason: 'fetch-failed',
          libraryCount: libraryTracksRef.current.length,
        },
      });
      setLibraryError(result.message);
      // Never wipe visible state on error: cached/loaded tracks stay
      // on screen under a disconnected banner.
      setLibraryState(stateAfterFetchError(libraryTracksRef.current.length));
    } else {
      libraryFailuresRef.current = 0;
      void saveLibraryCache(result.tracks, result.playlists);
      libraryTracksRef.current = result.tracks;
      // Warm the persistent artwork cache while we have fresh signed
      // URLs (Dec 20, 2026): after this, art paints from disk even
      // offline / on poor data, keyed by track id.
      void prefetchArtwork(
        result.tracks.map((t) => ({ cacheId: musicArtworkCacheId(t), remoteUrl: t.artworkUrl })),
      );
      setLibraryTracks(result.tracks);
      setPlaylists(result.playlists);
      setLibraryError(null);
      setLibraryState('ready');
      // Re-sign restored queue tracks: signed URLs are never persisted,
      // so library tracks restore with an empty/expired uri and no
      // artwork until the manifest refresh mints fresh ones.
      // Downloaded local files keep their file:// uri.
      setQueue((prev) => mergeFreshLibraryTracks(prev, result.tracks));
      trackEvent('library.refresh', {
        outcome: 'succeeded', screen: 'music',
        durationMs: Date.now() - startedAt, coalesceMs: 30_000,
        props: {
          api: 'library', libraryCount: result.tracks.length,
          count: result.playlists.length,
        },
      });
    }
    setRefreshing(false);
  }, []);

  // Pairing/unpairing in Settings: refresh library + re-register push
  // token against the new principal (command channel restarts itself).
  useEffect(() => onBackendConfigChange((config) => {
    resetRegisteredPushToken();
    void refreshLibrary();
    if (config) void registerExpoPushToken({ force: true });
  }), [refreshLibrary]);

  useEffect(() => {
    void loadIndex().then((idx) => { setIndex(idx); setIndexLoaded(true); });
    // Show the last-known library immediately; the refresh below
    // re-signs URLs or flips to the disconnected banner on failure.
    void loadLibraryCache().then((cache) => {
      if (!cache || libraryTracksRef.current.length > 0) return;
      libraryTracksRef.current = cache.tracks;
      setLibraryTracks(cache.tracks);
      setPlaylists(cache.playlists);
      setLibraryState((s) => (s === 'ready' ? s : 'offline'));
      logEvent('library-cache-loaded', `${cache.tracks.length} tracks saved ${cache.savedAt}`);
    });
    void refreshLibrary();
  }, [refreshLibrary]);

  // Auto-retry with backoff while disconnected; banner clears on the
  // first successful refresh. Foregrounding also retries immediately.
  useEffect(() => {
    if (libraryState !== 'offline' && libraryState !== 'error') return;
    const timer = setTimeout(
      () => { void refreshLibrary(); },
      retryDelayMs(Math.max(1, libraryFailuresRef.current)),
    );
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshLibrary();
    });
    return () => { clearTimeout(timer); sub.remove(); };
  }, [libraryState, refreshLibrary]);

  // Restore player state after relaunch / iOS background kill (Dec 18:
  // returning reset to seed default). Never autoplays.
  const restoredRef = useRef(false);
  useEffect(() => {
    void Promise.all([loadPlayerState(), loadIndex(), loadHeadlessSession()]).then(([p, idx, headless]) => {
      restoredRef.current = true;
      setIndex(idx);
      setIndexLoaded(true);
      if (!p) return;
      setLoopMode(p.loopMode);
      try { playlist.loop = p.loopMode; } catch { /* best effort */ }
      setShuffleOn(p.shuffleOn);
      const headlessFresh = !!headless?.active && headless.playing &&
        Date.now() - headless.updatedAt <= 30_000;
      if (headlessFresh) {
        pushResumeAfterRestoreRef.current = true;
        logEvent('headless-adopt', headless.currentTrackId ?? 'unknown');
      }
      const resumeTrackId = headlessFresh && headless.currentTrackId
        ? headless.currentTrackId
        : p.currentTrackId;
      if (resumeTrackId) {
        pendingResumeRef.current = {
          trackId: resumeTrackId,
          time: headlessFresh ? headless.positionSec : p.positionSec,
          // Restore alone never autoplays; a headless remote start or a
          // push wake before restore finished is the exception.
          playing: pushResumeAfterRestoreRef.current,
        };
      }
      // Prefer downloaded local files over streaming URIs in the restored
      // queue: background playback must not depend on AVPlayer network
      // fetching / buffer refill (a stall stops the time observer, JS
      // goes idle, and iOS can then suspend us). Downloaded 14/14 yet
      // possibly streaming was the Dec 18 2026 state.
      const byId = new Map(idx.downloaded.map((d) => [d.id, d]));
      let localized = 0;
      const queue = p.queue.map((t) => {
        const stored = byId.get(t.id);
        const local = stored ? storedToTrack(stored) : null;
        if (!local) return t;
        localized += 1;
        return { ...t, uri: local.uri, headers: undefined, source: 'local' as const,
          waveformPeaks: t.waveformPeaks ?? local.waveformPeaks,
          artworkKey: t.artworkKey ?? local.artworkKey };
      });
      if (localized > 0) logEvent('queue-localized', `${localized}/${queue.length}`);
      trackEvent('session.restored', {
        outcome: 'observed', screen: 'music',
        props: {
          queueLength: queue.length, downloadedCount: localized,
          headless: headlessFresh, shuffleOn: p.shuffleOn, loopMode: p.loopMode,
          trackId: resumeTrackId ?? 'unknown',
        },
      });
      // Refresh may have finished before restore: merge the retained
      // manifest so restored tracks get artwork either way.
      setQueue(mergeFreshLibraryTracks(queue, libraryTracksRef.current));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist queue/current/position/modes (position bucket: 5s foreground,
  // 15s background — background-quiet rule).
  const positionBucket = Math.floor(
    (status.currentTime || 0) / (appStateRef.current === 'active' ? 5 : 15),
  );
  useEffect(() => {
    if (!restoredRef.current || queue.length === 0) return;
    void savePlayerState({
      queue,
      currentTrackId: current?.id ?? null,
      positionSec: status.currentTime || 0,
      loopMode,
      shuffleOn,
      savedAt: new Date().toISOString(),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queue, current?.id, loopMode, shuffleOn, positionBucket, status.playing]);

  const downloadedById = useMemo(
    () => new Map(index.downloaded.map((d) => [d.id, d])),
    [index.downloaded],
  );

  // Prune orphan downloads (Dec 20 2026, "54 tracks · 55
  // downloaded"): a track downloaded, then removed from the backend
  // (culled playlist track), left its file + index record behind and
  // inflated the count. Once a non-empty manifest is ready and the
  // index has loaded, drop stored downloads not in the manifest.
  // Never on error/unconfigured/empty manifest; imports untouched.
  const prunedForRef = useRef('');
  useEffect(() => {
    if (!indexLoaded || libraryState !== 'ready' || libraryTracks.length === 0) return;
    const signature = libraryTracks.map((t) => t.id).join(',');
    if (prunedForRef.current === signature) return;
    const orphans = orphanDownloads(index.downloaded, libraryTracks);
    prunedForRef.current = signature;
    if (orphans.length === 0) return;
    for (const orphan of orphans) deleteStoredFile(orphan);
    const orphanIds = new Set(orphans.map((o) => o.id));
    logEvent('orphan-downloads-pruned', `${orphans.length}: ${[...orphanIds].join(',')}`);
    trackEvent('library.orphan_prune', {
      outcome: 'observed', screen: 'music', props: { count: orphans.length },
    });
    void persistIndex({
      ...index,
      downloaded: index.downloaded.filter((d) => !orphanIds.has(d.id)),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [indexLoaded, libraryState, libraryTracks, index.downloaded]);

  /** Library track with local file substituted when downloaded. */
  const withLocal = useCallback(
    (track: Track): Track => {
      const stored = downloadedById.get(track.id);
      if (!stored) return track;
      const local = storedToTrack(stored);
      return local
        ? { ...track, uri: local.uri, headers: undefined, source: 'local' as const,
            waveformPeaks: track.waveformPeaks ?? local.waveformPeaks,
            artworkKey: track.artworkKey ?? local.artworkKey }
        : track;
    },
    [downloadedById],
  );

  const importedTracks = useMemo(
    () => index.imports.map(storedToTrack).filter((t): t is Track => t !== null),
    [index.imports],
  );

  /** Spotify-like: tapping a row queues the whole list from that track. */
  const playList = useCallback(
    (list: Track[], startIndex: number, context: string = 'unknown', playlistId?: string) => {
      const track = list[startIndex];
      if (!track) return;
      trackEvent('playback.queue_select', {
        action: 'play', outcome: 'started', screen: 'music',
        props: {
          context, trackId: track.id, queueIndex: startIndex,
          queueLength: list.length, origin: 'user',
          ...(playlistId ? { playlistId } : {}),
        },
      });
      setNotice(null);
      pendingStartRef.current = { index: startIndex, track };
      setShuffleOn(false);
      originalQueueRef.current = null;
      podcastControlsRef.current?.pause();
      setQueue(list);
      // If the queue is unchanged, the sync effect won't fire — start now.
      const listKey = list
        .filter(hasPlayableSource)
        .map((t) => `${t.id}:${String(t.uri)}`)
        .join('|');
      if (listKey === playableKey) {
        pendingStartRef.current = null;
        safeSkipTo(nativeQueue.findIndex((t) => t.id === track.id));
        activateLockScreen(track);
        safePlay();
      }
    },
    [playableKey, nativeQueue, safeSkipTo, safePlay, activateLockScreen],
  );

  const persistIndex = useCallback(async (next: LibraryIndex) => {
    setIndex(next);
    await saveIndex(next).catch(() => undefined);
  }, []);

  const setBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const downloadingAllRef = useRef(false);
  // No individual download/remove in the music UI (Dec 20 2026):
  // rows have no download toggle; Download all is the action. This
  // one-track path exists only for the assistant download_track
  // command and can only add a download, never remove one.
  const downloadOne = useCallback(
    async (track: Track) => {
      if (downloadedById.has(track.id)) return;
      const startedAt = Date.now();
      setBusy(track.id, true);
      try {
        const stored = await downloadTrack(track);
        trackEvent('download.track', {
          outcome: 'succeeded', screen: 'music',
          durationMs: Date.now() - startedAt,
          props: { trackId: track.id, api: 'music-download' },
        });
        await persistIndex({
          ...index,
          downloaded: [...index.downloaded.filter((d) => d.id !== track.id), stored],
        });
      } catch (err) {
        trackError('download.track', err, {
          screen: 'music', durationMs: Date.now() - startedAt,
          props: { trackId: track.id, api: 'music-download' },
        });
        setNotice(`Could not download ${track.title}. Try again when you're back online.`);
      } finally {
        setBusy(track.id, false);
      }
    },
    [downloadedById, index, persistIndex, setBusy],
  );

  // Shared bulk-download loop for Download all (library) and
  // Download all (playlist). Claims the slot + toasts before any
  // await so a slow fetch never looks like a dead button.
  const downloadTracks = useCallback(
    async (tracks: Track[]) => {
      if (downloadingAllRef.current) {
        setNotice('Already downloading for offline…');
        return;
      }
      const todo = tracks.filter((t) => !downloadedById.has(t.id));
      if (tracks.length === 0) {
        setNotice('No tracks to download yet.');
        return;
      }
      if (todo.length === 0) {
        setNotice(`All ${tracks.length} tracks already downloaded.`);
        return;
      }
      const batchStartedAt = Date.now();
      downloadingAllRef.current = true;
      setDownloadingAll(true);
      trackEvent('download.batch', {
        outcome: 'started', screen: 'music',
        props: { total: todo.length, api: 'music-download' },
      });
      setDownloadProgress({ done: 0, total: todo.length });
      setNotice(`Downloading ${todo.length} track${todo.length === 1 ? '' : 's'} for offline…`);
      let done = 0;
      let failed = 0;
      let nextIndex = [...index.downloaded];
      try {
        for (const track of todo) {
          setBusy(track.id, true);
          try {
            const stored = await downloadTrack(track);
            nextIndex = [...nextIndex.filter((d) => d.id !== track.id), stored];
            done += 1;
            await persistIndex({ ...index, downloaded: nextIndex });
            setDownloadProgress({ done, total: todo.length });
            setNotice(`Downloading… ${done}/${todo.length} saved for offline.`);
          } catch {
            failed += 1;
          } finally {
            setBusy(track.id, false);
          }
        }
        trackEvent('download.batch', {
          outcome: failed === 0 ? 'succeeded' : 'failed',
          severity: failed === 0 ? 'info' : 'warn', screen: 'music',
          durationMs: Date.now() - batchStartedAt,
          props: { done, failed, total: todo.length, api: 'music-download' },
        });
        setNotice(
          failed === 0
            ? `Done — ${done} track${done === 1 ? '' : 's'} downloaded for offline.`
            : `Downloaded ${done}/${todo.length}; ${failed} failed — try again online.`,
        );
      } finally {
        downloadingAllRef.current = false;
        setDownloadingAll(false);
        setDownloadProgress(null);
      }
    },
    [downloadedById, index, persistIndex, setBusy],
  );

  const downloadAll = useCallback(async () => {
    if (downloadingAllRef.current) {
      setNotice('Already downloading for offline…');
      return;
    }
    setNotice('Downloading library for offline…');
    try {
      const result = await fetchLibraryTracks();
      const tracks = result.state === 'ok' ? result.tracks : libraryTracks;
      if (result.state === 'ok') {
        libraryTracksRef.current = result.tracks;
        setLibraryTracks(result.tracks);
        setPlaylists(result.playlists);
        void saveLibraryCache(result.tracks, result.playlists);
        setLibraryState('ready');
      } else if (tracks.length === 0) {
        setNotice('Could not load your library to download. Check your connection and try again.');
        return;
      }
      await downloadTracks(tracks);
    } catch {
      setNotice('Download-all hit a snag. Try again when you are back online.');
    }
  }, [libraryTracks, downloadTracks]);

  const handleImport = useCallback(async () => {
    const startedAt = Date.now();
    setImporting(true);
    try {
      const imported = await importFromFiles();
      if (imported.length > 0) {
        await persistIndex({ ...index, imports: [...index.imports, ...imported] });
        setNotice(
          imported.length === 1
            ? 'Imported 1 track — it is in your Library under Imported.'
            : `Imported ${imported.length} tracks — they are in your Library under Imported.`,
        );
      }
      trackEvent('library.import', {
        outcome: imported.length > 0 ? 'succeeded' : 'cancelled',
        screen: 'music', durationMs: Date.now() - startedAt,
        props: { count: imported.length },
      });
    } catch (err) {
      trackError('library.import', err, {
        screen: 'music', durationMs: Date.now() - startedAt,
      });
      setNotice('That import did not work. Try picking the file again.');
    } finally {
      setImporting(false);
    }
  }, [index, persistIndex]);

  const deleteImport = useCallback(
    async (track: Track) => {
      const stored = index.imports.find((i) => i.id === track.id);
      if (!stored) return;
      if (current?.id === stored.id && status.playing) {
        setNotice('Pause this track before removing it.');
        return;
      }
      deleteStoredFile(stored);
      await persistIndex({ ...index, imports: index.imports.filter((i) => i.id !== stored.id) });
    },
    [current?.id, status.playing, index, persistIndex],
  );

  const lastRemoteAckRef = useRef<CommandAck | null>(null);
  const waitForMusicPlaying = useCallback(async (
    expectedTrackId?: string,
    timeoutMs = 3_500,
  ): Promise<CommandAck> => {
    const deadline = Date.now() + timeoutMs;
    let firstTime: number | null = null;
    while (Date.now() < deadline) {
      const st = statusRef.current;
      const cur = currentRef.current;
      if (st.playing && (!expectedTrackId || cur?.id === expectedTrackId)) {
        if (firstTime === null) firstTime = st.currentTime;
        if (st.currentTime - firstTime >= 0.3) {
          return { result: 'playing', trackId: cur?.id ?? null, currentTime: st.currentTime };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const st = statusRef.current;
    return {
      result: 'error',
      detail: st.playing ? 'playback-not-advancing' : 'playback-not-confirmed',
      trackId: currentRef.current?.id ?? expectedTrackId ?? null,
      currentTime: st.currentTime,
    };
  }, []);

  const handleCommand = useCallback(
    async (envelope: CommandEnvelope): Promise<CommandAck> => {
      const cmd = envelope.command;
      const commandStartedAt = Date.now();
      let ack: CommandAck;
      switch (cmd.type) {
        case 'play':
        case 'resume': {
          pushResumeAfterRestoreRef.current = true;
          ack = { result: 'error', detail: 'empty-queue' };
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (playableRef.current.length === 0) {
              // Restore/library refresh may still be landing after a
              // headless launch; wait, then refresh once before failing.
              const deadline = Date.now() + 2_500;
              while (playableRef.current.length === 0 && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 200));
              }
              if (playableRef.current.length === 0) await refreshLibrary();
            }
            if (!playRef.current('remote')) {
              ack = { result: 'error', detail: 'empty-queue' };
            } else {
              ack = await waitForMusicPlaying(undefined, 3_500);
            }
            if (ack.result === 'playing') break;
            if (attempt === 0) await refreshLibrary();
          }
          if (ack.result === 'error' && intentToPlayRef.current && inRemotePlayGrace(msSinceRemotePlay())) {
            // Session interrupted (asking voice call); watchdog retries
            // inside the grace. Ack pending, not error, so the backend
            // holds the visible Play fallback instead of demanding a tap.
            ack = { result: 'executed', detail: START_PENDING_ACK_DETAIL, trackId: ack.trackId ?? null, currentTime: ack.currentTime };
            logEvent('remote-start-pending-grace');
          }
          break;
        }
        case 'pause':
          safePause('remote');
          ack = {
            result: 'paused',
            trackId: currentRef.current?.id ?? null,
            currentTime: statusRef.current.currentTime,
          };
          break;
        case 'next': {
          const wasPlaying = statusRef.current.playing;
          safeNext('remote');
          ack = wasPlaying
            ? await waitForMusicPlaying(undefined, 3_500)
            : { result: 'executed', trackId: currentRef.current?.id ?? null };
          break;
        }
        case 'previous': {
          const wasPlaying = statusRef.current.playing;
          safePrevious('remote');
          ack = wasPlaying
            ? await waitForMusicPlaying(undefined, 3_500)
            : { result: 'executed', trackId: currentRef.current?.id ?? null };
          break;
        }
        case 'seek':
          safeSeekTo(cmd.seconds, 'remote');
          ack = {
            result: statusRef.current.playing ? 'playing' : 'paused',
            trackId: currentRef.current?.id ?? null,
            currentTime: cmd.seconds,
          };
          break;
        case 'download_all':
          void downloadAll();
          ack = { result: 'executed' };
          break;
        case 'download_track': {
          const track = libraryTracks.find((t) => t.id === cmd.trackId);
          if (track && !downloadedById.has(track.id)) void downloadOne(track);
          ack = { result: track ? 'executed' : 'error', detail: track ? undefined : 'track-not-found', trackId: cmd.trackId };
          break;
        }
        case 'shuffle':
          setShuffle(cmd.enabled ?? !shuffleOn, 'remote');
          ack = { result: 'executed' };
          break;
        case 'show_podcasts':
          navigate(
            cmd.screen === 'add'
              ? 'podcast-add'
              : cmd.screen === 'show'
                ? 'podcast-show'
                : cmd.screen === 'player'
                  ? 'podcast-player'
                  : 'podcast-library',
          );
          ack = { result: 'executed' };
          break;
        case 'podcast_play': {
          // Podcast world mounts lazily; navigate only if its
          // controls are not registered yet (avoid resetting a
          // podcast player screen he may be looking at).
          if (!podcastControlsRef.current?.remotePlay) {
            navigate('podcast-library');
          }
          const controlsDeadline = Date.now() + 3_000;
          while (!podcastControlsRef.current?.remotePlay &&
              Date.now() < controlsDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const controls = podcastControlsRef.current;
          ack = controls?.remotePlay
            ? await controls.remotePlay(
                { showTitle: cmd.showTitle, episodeId: cmd.episodeId },
                // Late start inside the grace upgrades the pending
                // ack to playing (backend holds the tap-to-play
                // fallback meanwhile; music gets this via
                // player-state inference, podcast state is not in
                // that report, so ack explicitly).
                (lateAck) => { void postCommandAck(envelope, lateAck); },
              )
            : { result: 'error', detail: 'podcast-unavailable' };
          break;
        }
        case 'podcast_download':
          // Manual download only — this is an explicit assistant request.
          navigate(`podcast-download:${cmd.showTitle ?? ''}`);
          ack = { result: 'executed' };
          break;
        case 'set_queue': {
          // Remote input is untrusted: sanitize every track, drop bad ones.
          // Merge manifest metadata by id so peaks/artwork survive even
          // when a sender omits them (Dec 21 flat-waveform regression).
          const buildTracks = () => mergeFreshLibraryTracks(
            (Array.isArray(cmd.tracks) ? cmd.tracks : [])
              .map((t, i) => sanitizeTrack(t, i))
              .filter((t): t is Track => t !== null),
            libraryTracksRef.current,
          ).map(withLocal);
          let tracks = buildTracks();
          if (tracks.length === 0) {
            ack = { result: 'error', detail: 'empty-queue' };
            break;
          }
          const startIndex =
            typeof cmd.startIndex === 'number' && Number.isFinite(cmd.startIndex)
              ? Math.min(Math.max(0, Math.floor(cmd.startIndex)), tracks.length - 1)
              : 0;
          const applyQueue = () => {
            const startTrack = tracks[startIndex];
            if (cmd.autoplay && startTrack) {
              pushResumeAfterRestoreRef.current = true;
              lastRemotePlayAtRef.current = Date.now();
              pendingStartRef.current = { index: startIndex, track: startTrack };
            }
            setShuffleOn(false);
            originalQueueRef.current = null;
            setQueue(tracks);
          };
          applyQueue();
          if (!cmd.autoplay) {
            ack = { result: 'executed', trackId: tracks[startIndex]?.id ?? null };
            break;
          }
          ack = await waitForMusicPlaying(tracks[startIndex]?.id, 3_500);
          if (ack.result === 'error' && intentToPlayRef.current && inRemotePlayGrace(msSinceRemotePlay())) {
            ack = { result: 'executed', detail: START_PENDING_ACK_DETAIL, trackId: ack.trackId ?? null, currentTime: ack.currentTime };
            logEvent('remote-start-pending-grace');
            break;
          }
          if (ack.result !== 'playing') {
            // Retry after library refresh re-signs/localizes sources.
            await refreshLibrary();
            tracks = buildTracks();
            if (tracks.length > 0) {
              applyQueue();
              ack = await waitForMusicPlaying(tracks[startIndex]?.id, 3_500);
            }
          }
          break;
        }
        default:
          ack = { result: 'error', detail: 'unsupported-command' };
      }
      lastRemoteAckRef.current = ack;
      logEvent('remote-command-executed', `${cmd.type}:${ack.result}`);
      trackEvent('remote.command_executed', {
        outcome: ack.result === 'error' ? 'failed' : 'succeeded',
        severity: ack.result === 'error' ? 'warn' : 'info',
        durationMs: Date.now() - commandStartedAt,
        props: {
          commandType: cmd.type, ackResult: ack.result,
          deliverySource: envelope.source,
          ...(typeof envelope.seq === 'number' ? { commandSeq: envelope.seq } : {}),
          ...(ack.trackId ? { trackId: ack.trackId } : {}),
          ...(ack.detail ? { reason: ack.detail } : {}),
        },
      });
      return ack;
    },
    [safePause, safeNext, safePrevious, safeSeekTo, downloadAll, libraryTracks, downloadedById, downloadOne, setShuffle, shuffleOn, withLocal, navigate, refreshLibrary, waitForMusicPlaying],
  );

  // Command channel (websocket + polling fallback).
  const clientRef = useRef<CommandClient | null>(null);
  const commandRef = useRef(handleCommand);
  commandRef.current = handleCommand;
  useEffect(() => {
    const client = new CommandClient({
      onCommand: (envelope) => commandRef.current(envelope),
      onStatus: setConnStatus,
    });
    clientRef.current = client;
    client.start();
    return () => client.stop();
  }, []);

  const prevConnRef = useRef<ConnectionStatus | null>(null);
  useEffect(() => {
    if (prevConnRef.current !== null && prevConnRef.current !== connStatus) {
      trackEvent('backend.connection', {
        outcome: 'observed', coalesceMs: 5_000,
        props: { reason: connStatus },
      });
    }
    prevConnRef.current = connStatus;
  }, [connStatus]);

  // Report state back (throttled; immediate on play/pause/track change).
  const lastReport = useRef(0);
  const lastKey = useRef('');
  useEffect(() => {
    // Key must include every reported field that can change while paused:
    // the old playing|index key suppressed download/library/shuffle
    // updates indefinitely (no currentTime ticks while paused to retry).
    const key = `${status.playing}|${status.currentIndex}|${index.downloaded.length}|${libraryTracks.length}|${shuffleOn}|${current?.id ?? ''}|${watchdogDiag.resumeAttempts}|${watchdogDiag.stopDetectedAt ?? ''}`;
    const now = Date.now();
    // Background-quiet: 15s report cadence backgrounded (bg-tick event
    // log carries the finer heartbeat), 5s foregrounded.
    const reportIntervalMs = appStateRef.current === 'active' ? 5000 : 15000;
    if (key === lastKey.current && now - lastReport.current < reportIntervalMs) return;
    lastKey.current = key;
    lastReport.current = now;
    clientRef.current?.reportState({
      playing: status.playing,
      currentIndex: status.currentIndex,
      trackId: current?.id ?? null,
      title: current?.title ?? null,
      currentTime: status.currentTime,
      duration: status.duration,
      queueLength: playable.length,
      downloadedCount: libraryTracks.length > 0
        ? downloadedInLibraryCount(libraryTracks, new Set(index.downloaded.map((d) => d.id)))
        : index.downloaded.length,
      libraryCount: libraryTracks.length,
      shuffleOn,
      appState: appStateRef.current,
      sessionStartedAt: sessionStartedAtRef.current,
      intentToPlay: intentToPlayRef.current,
      stopDetectedAt: watchdogDiag.stopDetectedAt,
      resumeAttempts: watchdogDiag.resumeAttempts,
      lastAutoResumeAt: watchdogDiag.lastAutoResumeAt,
      headlessPlaybackActive: isHeadlessPlaybackActive(),
      lastRemoteCommandAck: lastRemoteAckRef.current,
      ...versionInfo(),
      recentEvents: recentEvents(80),
      updatedAt: new Date().toISOString(),
    });
  }, [status.playing, status.currentIndex, status.currentTime, status.duration, current, playable.length, index.downloaded.length, libraryTracks.length, shuffleOn, watchdogDiag]);

  // Notifications handler/category/response listener are registered at
  // module scope in src/pushWake.ts (headless launch may mount no React).
  // Token registration here is unconditional — not gated on alert
  // permission — and the token-rotation listener lives in pushWake too.
  useEffect(() => {
    void registerExpoPushToken();
  }, []);

  // Register the React executor the push-wake task / Play tap invoke
  // when this process is alive. Headless launches use the imperative
  // player in src/headlessPlayback.ts instead.
  useEffect(
    () => setPushWakeCommandHandler((envelope) => commandRef.current(envelope)),
    [],
  );
  // OTA: check + fetch on foreground, but NEVER reload a live session.
  // Dec 18 2026: foreground reloadAsync (even paused-only) dropped the
  // socket and reset playback on return — indistinguishable from an iOS
  // background kill, and with several OTAs shipped that evening it fired
  // repeatedly. Fetched updates apply on next cold start. Gate bans
  // reloadAsync outright.
  const playingRef = useRef(false);
  playingRef.current = status.playing;
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      appStateRef.current = state;
      clientRef.current?.setBackgrounded(state !== 'active');
      logEvent('appstate', state);
      if (state === 'active') {
        const dropped = consumeTelemetryDropped();
        trackEvent('app.foreground', {
          outcome: 'observed',
          props: {
            playing: playingRef.current,
            intentToPlay: intentToPlayRef.current,
            ...(dropped > 0 ? { droppedCount: dropped } : {}),
          },
        });
        void flushTelemetry('foreground');
      } else if (state === 'background') {
        trackEvent('app.background', {
          outcome: 'observed',
          props: {
            playing: playingRef.current,
            intentToPlay: intentToPlayRef.current,
            trackId: currentRef.current?.id ?? 'unknown',
            positionSec: Math.round(statusRef.current.currentTime * 10) / 10,
          },
        });
        flushTelemetryRollups();
        void flushTelemetry('background');
      }
      if (state === 'background') {
        void nativeAudioSessionDiagnostics().then((d) => logEvent('native-session-bg', d));
      }
      if (state !== 'active') return;
      if (playingRef.current) void ensureAudioSession();
      else if (intentToPlayRef.current) {
        // Interrupted while backgrounded and watchdog timers were
        // suspended with JS: returning to the app resumes intent.
        void ensureAudioSession().then(() => { if (intentToPlayRef.current) { try { playlist.play(); } catch { /* retry */ } } });
        try { playlist.play(); } catch { /* user can tap play */ }
      }
      if (__DEV__ || !Updates.isEnabled) return;
      void (async () => {
        try {
          const check = await Updates.checkForUpdateAsync();
          if (check.isAvailable) await Updates.fetchUpdateAsync();
          trackEvent('update.check', {
            outcome: 'succeeded', coalesceMs: 60_000,
            props: { count: check.isAvailable ? 1 : 0 },
          });
        } catch (err) {
          // Offline etc. — try again next foreground.
          trackEvent('update.check', {
            severity: 'warn', outcome: 'failed', coalesceMs: 60_000,
            props: { reason: 'check-failed' },
          });
          void err;
        }
      })();
    });
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playlist]);

  // Memoized: mapping withLocal inline created a new array + track
  // objects every 1s status tick, re-rendering library/rail rows.
  const libraryWithLocal = useMemo(
    () => libraryTracks.map(withLocal),
    [libraryTracks, withLocal],
  );
  const downloadedIds = useMemo(
    () => new Set(index.downloaded.map((d) => d.id)),
    [index.downloaded],
  );

  const skipQueue = useCallback(
    (track: Track) => {
      const nativeIndex = nativeQueue.findIndex((t) => t.id === track.id);
      if (nativeIndex < 0) {
        setNotice('That track could not be loaded.');
        return;
      }
      podcastControlsRef.current?.pause();
      safeSkipTo(nativeIndex);
      activateLockScreen(track);
      safePlay();
    },
    [nativeQueue, safeSkipTo, safePlay, activateLockScreen],
  );

  return (
    <>
    <SwipeWorlds
      current={current}
      playing={effectivePlaying}
      currentTime={status.currentTime}
      duration={status.duration}
      queue={queue}
      shuffleOn={shuffleOn}
      loopMode={loopMode}
      onToggle={togglePlay}
      onNext={safeNext}
      onPrevious={safePrevious}
      onSeek={safeSeekTo}
      onShuffle={setShuffle}
      onCycleLoop={cycleLoop}
      onPlayList={playList}
      onSkipQueue={skipQueue}
      libraryTracks={libraryWithLocal}
      playlists={playlists}
      importedTracks={importedTracks}
      seedTracks={SEED_TRACKS}
      libraryState={libraryState}
      libraryError={libraryError}
      downloadedIds={downloadedIds}
      downloadingAll={downloadingAll}
      downloadProgress={downloadProgress}
      importing={importing}
      refreshing={refreshing}
      onDownloadAll={() => void downloadAll()}
      onDownloadTracks={(tracks) => void downloadTracks(tracks)}
      onImport={() => void handleImport()}
      onRefreshLibrary={() => void refreshLibrary()}
      onDeleteImport={(t) => void deleteImport(t)}
      connStatus={connStatus}
      onOpenSettings={() => {
        trackEvent('screen.view', { screen: 'settings', outcome: 'observed', props: { world: 'music' } });
        setSettingsVisible(true);
      }}
      notice={notice}
      setNotice={setNotice}
      versionLabel={versionLabel()}
      ensureAudioSession={ensureAudioSession}
      onPodcastPlaying={safePause}
      podcastControlsRef={podcastControlsRef}
      navRequest={navRequest}
    />
    <BackendSettings
      visible={settingsVisible}
      onClose={() => { setSettingsVisible(false); setPendingPairing(null); }}
      notice={setNotice}
      initialPairingInput={pendingPairing}
    />
    </>
  );
}
