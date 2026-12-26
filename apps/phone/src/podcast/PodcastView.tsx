import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';
import {
  deleteEpisodeDownload,
  downloadEpisode,
  downloadedEpisodeUri,
  fetchFeed,
  fetchTranscript,
  loadEpisodeCache,
  loadPodcastState,
  recentEpisodes,
  saveEpisodeCache,
  resolvePastedLink,
  savePodcastState,
  searchPodcasts,
  showFromSearch,
  type PodcastEpisode,
  type PodcastSearchResult,
  type PodcastShow,
  type PodcastState,
  type TranscriptLine,
} from './podcast';
import { controlsTouchLock, useSwipeDownDismiss } from '../ux/useSwipeDownDismiss';
import {
  PLAY_VERIFY_DELAYS_MS,
  REMOTE_PLAY_GRACE_MS,
  REMOTE_WATCHDOG_RETRY_DELAYS_MS,
  inRemotePlayGrace,
  optimisticExpired,
  podcastPlayerOptions,
  remoteGraceStartConfirmed,
  shouldRetryPlay,
} from '../logic/playback';
import { START_PENDING_ACK_DETAIL } from '../logic/remoteStart';
import { selectPodcastRemoteTarget } from '../logic/podcastRemote';
import type { CommandAck } from '../types';
import { logEvent, trackApi, trackError, trackEvent, trackHeartbeat } from '../diagnostics';
import { schedulePodcastSync, syncPodcastNow } from '../backend/podcastSync';
import { onBackendConfigChange } from '../backend/config';
import { qualifiesWithinDays } from '../logic/recency';
import { ratioAtX, seekHoldClears, shownRatio } from '../logic/seek';
import { SHEET } from '../logic/sheet';
import { CachedArtwork } from '../ux/CachedArtwork';
import { prefetchArtwork } from '../artworkCache';
import {
  podcastEpisodeArtworkCacheId,
  podcastShowArtworkCacheId,
} from '../logic/artworkCache';
import {
  playerBackdropKind,
  playerDismissTarget,
  playerOriginFor,
  type PodcastNavScreen,
  type PodcastPlayerOrigin,
} from '../logic/podcastNav';
import { podcastResumeFromStart, showPodcastResumeButton } from '../logic/podcastResume';

/**
 * Podcasts world (Option C, chosen Dec 19 2026): own library, own
 * player, own queue-of-one. Music playlist is paused by the parent
 * when a podcast plays and vice versa; episodes can never enter the
 * music queue (branded types in podcast.ts). Episodes stream/download
 * direct from the publisher — manual download only, no auto-download.
 * Timed transcripts come from the feed's podcast:transcript tag when
 * present (~4/25 shows); otherwise episode notes, never a fake clock.
 */

const CREAM = '#fff4e0';
const INK = '#10201d';
const MUTED = 'rgba(255,244,224,0.82)';
const FAINT = 'rgba(255,244,224,0.72)';
const TEAL = '#6fd3c9';
const GLASS_BG = 'rgba(255,244,224,0.07)';
const GLASS_BORDER = 'rgba(255,244,224,0.14)';
const SPEEDS = [0.8, 1, 1.25, 1.5, 1.75, 2];

/** Played/unplayed marking applies only to episodes published
 * within the most recent two weeks (Dec 19, 2026). Older
 * episodes no longer qualify: no ○/✓ mark, no swipe toggle, no
 * auto-mark, not counted as played/unplayed. */
export const PLAYED_RECENT_DAYS=14;
export function qualifiesPlayedMark(publishedAt: string, now = Date.now()): boolean {
  return qualifiesWithinDays(publishedAt, now, PLAYED_RECENT_DAYS);
}

export type PodcastScreenKind = 'library' | 'add' | 'show' | 'player';

export interface PodcastNowPlaying {
  showTitle: string;
  episodeTitle: string;
  artworkUrl?: string;
  /** Stable disk-cache identity for the dock artwork. */
  artworkCacheId?: string;
  playing: boolean;
  speed: number;
  position: number;
  duration: number;
}

export interface PodcastControls {
  toggle: () => void;
  skipBack: () => void;
  skipForward: () => void;
  pause: () => void;
  openPlayer: () => void;
  /** Remote (assistant/glasses) podcast start: no args resumes the
   *  most recent episode, showTitle plays that show's latest,
   *  episodeId plays that episode. Acks playing only after the
   *  position advances; if the asking voice call interrupts the
   *  start, acks executed/start-pending-remote-grace and keeps
   *  retrying through the grace (symmetric with music, Dec 23
   *  2026), calling onLatePlaying once if it then starts so the
   *  backend can upgrade the ack and hold the tap-to-play fallback. */
  remotePlay: (
    opts: { showTitle?: string; episodeId?: string },
    onLatePlaying?: (ack: CommandAck) => void,
  ) => Promise<CommandAck>;
}

type Screen =
  | { kind: 'library' }
  | { kind: 'add' }
  | { kind: 'show'; show: PodcastShow }
  // Origin = where the episode was opened from; drag-down and the
  // down button return there (the owner Dec 19, 2026), and that screen
  // stays mounted under the glass sheet so the reveal matches.
  | { kind: 'player'; show: PodcastShow; episode: PodcastEpisode; origin: PodcastPlayerOrigin };

function navScreenOf(s: Screen): PodcastNavScreen {
  if (s.kind === 'show') return { kind: 'show', showId: s.show.id };
  if (s.kind === 'player') return { kind: 'player', origin: s.origin };
  return { kind: s.kind };
}

function fmtDur(sec?: number): string {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}
function fmtClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}
function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getTime() === 0) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
  });
}

/** Disk-cache identity + remote URL for show/episode artwork
 *  (Dec 20, 2026). Episode art gets its own identity only when it
 *  actually differs from the show art. */
function showArt(show: PodcastShow): { cacheId: string; remoteUrl?: string } {
  return { cacheId: podcastShowArtworkCacheId(show), remoteUrl: show.artworkUrl };
}
function episodeArt(
  show: PodcastShow,
  episode: PodcastEpisode,
): { cacheId: string; remoteUrl?: string } {
  if (episode.artworkUrl && episode.artworkUrl !== show.artworkUrl) {
    return { cacheId: podcastEpisodeArtworkCacheId(episode), remoteUrl: episode.artworkUrl };
  }
  return showArt(show);
}

function PlayGlyph({ playing, color, size = 22 }: { playing: boolean; color: string; size?: number }) {
  if (playing) {
    return (
      <View style={{ flexDirection: 'row', gap: size * 0.3 }}>
        <View style={{ width: size * 0.34, height: size, borderRadius: 2, backgroundColor: color }} />
        <View style={{ width: size * 0.34, height: size, borderRadius: 2, backgroundColor: color }} />
      </View>
    );
  }
  return (
    <View
      style={{
        width: 0, height: 0,
        borderTopWidth: size / 2, borderBottomWidth: size / 2,
        borderTopColor: 'transparent', borderBottomColor: 'transparent',
        borderLeftWidth: size * 0.88, borderLeftColor: color, marginLeft: size * 0.18,
      }}
    />
  );
}

function PodcastViewInner({

  onPodcastPlaying,
  ensureAudioSession,
  notice,
  onNowPlaying,
  onScreenChange,
  controlsRef,
  navRequest,
  homeLeftInset = 0,
  bottomInset = 0,
  onScrubChange,
}: {
  onPodcastPlaying: () => void;
  ensureAudioSession: () => Promise<boolean>;
  notice: (msg: string) => void;
  onNowPlaying: (now: PodcastNowPlaying | null) => void;
  onScreenChange: (kind: PodcastScreenKind) => void;
  controlsRef: React.MutableRefObject<PodcastControls | null>;
  /** External navigation (deep link / remote command / simulator file). */
  navRequest?: { target: string; nonce: number } | null;
  /** Extra left padding on the world home so the Music peek tab
   * never covers content. */
  homeLeftInset?: number;
  /** Height of the shared dock overlaying this world (0 when hidden),
   * so player controls never hide underneath it. */
  bottomInset?: number;
  onScrubChange?: (scrubbing: boolean) => void;
}) {
  const [state, setState] = useState<PodcastState | null>(null);
  const [screen, setScreenState] = useState<Screen>({ kind: 'library' });
  const [episodesByShow, setEpisodesByShow] = useState<Record<string, PodcastEpisode[]>>({});
  const [loadingShow, setLoadingShow] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<Record<string, string>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [outerScroll, setOuterScroll] = useState(true);
  const [confirmUnsub, setConfirmUnsub] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<Set<string>>(new Set());
  const [searchTerm, setSearchTerm] = useState('');
  const [results, setResults] = useState<PodcastSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [paste, setPaste] = useState('');
  const [current, setCurrent] = useState<{ show: PodcastShow; episode: PodcastEpisode } | null>(null);
  const [transcript, setTranscript] = useState<TranscriptLine[] | null>(null);
  const [transcriptState, setTranscriptState] = useState<'idle' | 'loading' | 'ready' | 'none'>('idle');
  const [followTranscript, setFollowTranscript] = useState(true);
  const [seekWidth, setSeekWidth] = useState(1);
  const { width: windowWidth } = useWindowDimensions();

  // podcastPlayerOptions carries keepAudioSessionActive: true —
  // see src/logic/playback.ts (handoff resume bug Dec 19 2026).
  const player = useAudioPlayer(null, podcastPlayerOptions);
  const status = useAudioPlayerStatus(player);
  // Optimistic playing state, same dead-toggle fix as music
  // (App.tsx): native status can lag/never flip, so toggle/icon
  // use optimistic state; any native flip clears it.
  const [optimisticPlaying, setOptimisticPlayingRaw] = useState<boolean | null>(null);
  const optimisticSetAtRef = useRef(0);
  const optimisticRef = useRef<boolean | null>(null);
  const setOptimisticPlaying = useCallback((v: boolean | null) => {
    optimisticRef.current = v;
    optimisticSetAtRef.current = Date.now();
    setOptimisticPlayingRaw(v);
  }, []);
  const effectivePlaying = optimisticPlaying ?? status.playing;
  // Remote-start grace, symmetric with music (App.tsx): a podcast
  // start requested via glasses can be interrupted by the very
  // voice call used to ask. Intent + timestamp survive that stop
  // and bounded retries re-issue play until the call releases the
  // session. Any deliberate pause (toggle, dock, music starting)
  // clears both, so real pauses still stick.
  const podcastIntentRef = useRef(false);
  const lastRemotePodcastPlayAtRef = useRef(0);
  const remoteRetryTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const msSinceRemotePodcastPlay = useCallback(
    () => (lastRemotePodcastPlayAtRef.current > 0
      ? Date.now() - lastRemotePodcastPlayAtRef.current
      : undefined),
    [],
  );
  const clearRemotePodcastGrace = useCallback(() => {
    podcastIntentRef.current = false;
    lastRemotePodcastPlayAtRef.current = 0;
    remoteRetryTimersRef.current.forEach(clearTimeout);
    remoteRetryTimersRef.current = [];
  }, []);
  // Grace disarm after a confirmed start (Dec 24 2026): keep intent
  // (user still wants the episode), drop only the grace timestamp +
  // pending retries so a later system-remote pause sticks.
  const disarmRemotePodcastGrace = useCallback(() => {
    lastRemotePodcastPlayAtRef.current = 0;
    remoteRetryTimersRef.current.forEach(clearTimeout);
    remoteRetryTimersRef.current = [];
  }, []);
  // Current uninterrupted playing stretch, for the confirmed-start
  // check when a stop lands.
  const podcastPlayingStretchRef = useRef<{
    episodeId: string; startedAt: number; startPos: number;
  } | null>(null);
  const prevStatusPlayingRef = useRef(status.playing);
  useEffect(() => {
    if (prevStatusPlayingRef.current !== status.playing) {
      const previous = prevStatusPlayingRef.current;
      prevStatusPlayingRef.current = status.playing;
      setOptimisticPlaying(null);
      trackEvent('podcast.state', {
        outcome: 'observed', screen: 'podcast-player',
        props: {
          playing: status.playing, previousPlaying: previous,
          episodeId: currentRef.current?.episode.id ?? 'unknown',
          showId: currentRef.current?.show.id ?? 'unknown',
          positionSec: Math.round(status.currentTime * 10) / 10,
        },
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.playing]);
  useEffect(() => {
    if (status.didJustFinish) {
      trackEvent('podcast.ended', {
        outcome: 'observed', screen: 'podcast-player',
        props: {
          episodeId: currentRef.current?.episode.id ?? 'unknown',
          showId: currentRef.current?.show.id ?? 'unknown',
          durationSec: Math.round(status.duration * 10) / 10,
        },
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.didJustFinish]);
  const prevBufferingRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (prevBufferingRef.current !== status.isBuffering) {
      if (prevBufferingRef.current !== null && optimisticRef.current === true) {
        trackEvent('podcast.buffering', {
          severity: status.isBuffering ? 'warn' : 'info',
          outcome: 'observed', screen: 'podcast-player', coalesceMs: 5_000,
          props: {
            buffering: status.isBuffering,
            episodeId: currentRef.current?.episode.id ?? 'unknown',
            positionSec: Math.round(status.currentTime * 10) / 10,
          },
        });
      }
      prevBufferingRef.current = status.isBuffering;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.isBuffering]);
  const effectivePlayingRef = useRef(effectivePlaying);
  effectivePlayingRef.current = effectivePlaying;
  const stateRef = useRef<PodcastState | null>(null);
  const currentRef = useRef(current);
  currentRef.current = current;
  const statusRef = useRef(status);
  statusRef.current = status;
  // Stale-optimistic expiry, same dead-toggle guard as music
  // (src/logic/playback.ts): unconfirmed optimistic clears to
  // native truth instead of sticking.
  useEffect(() => {
    const timer = setInterval(() => {
      if (
        optimisticExpired({
          optimistic: optimisticRef.current,
          native: statusRef.current.playing,
          ageMs: Date.now() - optimisticSetAtRef.current,
        }) &&
        !(optimisticRef.current === true && podcastIntentRef.current &&
          inRemotePlayGrace(msSinceRemotePodcastPlay()))
      ) {
        logEvent('podcast-optimistic-expired', String(optimisticRef.current));
        trackEvent('podcast.intent_unconfirmed', {
          severity: 'warn', outcome: 'failed', screen: 'podcast-player',
          props: { playing: optimisticRef.current === true },
        });
        setOptimisticPlaying(null);
      }
    }, 500);
    return () => clearInterval(timer);
  }, [setOptimisticPlaying, msSinceRemotePodcastPlay]);
  const lastCheckAllRef = useRef(0);
  const episodesRef = useRef<Record<string, PodcastEpisode[]>>({});
  episodesRef.current = episodesByShow;
  const toggleDownloadRef = useRef<(ep: PodcastEpisode) => Promise<void>>(async () => undefined);

  const sheetY = useRef(new Animated.Value(0)).current;
  const screenRef = useRef<Screen>({ kind: 'library' });
  const setScreen = useCallback(
    (s: Screen) => {
      if (s.kind === 'player') sheetY.setValue(0);
      screenRef.current = s;
      setScreenState(s);
      onScreenChange(s.kind);
    },
    [onScreenChange, sheetY],
  );
  // Open the player tracking where it was opened from, so
  // drag-down/down returns there (src/logic/podcastNav.ts).
  const openPlayerScreen = useCallback(
    (show: PodcastShow, episode: PodcastEpisode, origin?: PodcastPlayerOrigin) => {
      setScreen({
        kind: 'player',
        show,
        episode,
        origin: origin ?? playerOriginFor(navScreenOf(screenRef.current)),
      });
    },
    [setScreen],
  );
  const dismissPlayer = useCallback(
    (origin: PodcastPlayerOrigin, fallbackShow: PodcastShow) => {
      const target = playerDismissTarget(origin);
      if (target.kind === 'show') {
        const show =
          stateRef.current?.shows.find((s) => s.id === target.showId) ?? fallbackShow;
        setScreen({ kind: 'show', show });
      } else {
        setScreen({ kind: 'library' });
      }
    },
    [setScreen],
  );

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Applying a merged sync doc must not schedule another sync (loop);
  // it writes local state directly. Downloads ride along untouched.
  const applyMerged = useCallback((merged: PodcastState) => {
    const cur = stateRef.current;
    // Preserve any local edits/downloads made while sync was in flight:
    // merged wins for synced fields, current downloads always win.
    const next = cur ? { ...merged, downloads: cur.downloads } : merged;
    stateRef.current = next;
    setState(next);
    void savePodcastState(next);
  }, []);
  const persist = useCallback((next: PodcastState) => {
    stateRef.current = next;
    setState(next);
    // Coalesce writes: check-all used to write the whole state file
    // once per show (25 writes + 25 full re-renders on launch).
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void savePodcastState(next), 800);
    // Local-first sync: debounced/throttled, no-op when unpaired/offline.
    schedulePodcastSync(() => stateRef.current, applyMerged);
  }, [applyMerged]);

  // Just paired in Settings: sync immediately so shows appear.
  useEffect(() => onBackendConfigChange((config) => {
    const cur = stateRef.current;
    if (config && cur) syncPodcastNow(cur, applyMerged);
  }), [applyMerged]);

  useEffect(() => {
    void loadEpisodeCache().then((cache) => {
      if (Object.keys(cache).length > 0) setEpisodesByShow(cache);
    });
    void loadPodcastState().then((s) => {
      stateRef.current = s;
      setState(s);
      // Pull-merge-push once at launch (no-op unpaired/offline). First
      // sync union-merges, so a fresh install cannot wipe the library
      // another device built.
      syncPodcastNow(s, applyMerged);
      // Restore last-played episode (paused) so Continue + dock are real.
      if (s.lastPlayed) {
        const show = s.shows.find((sh) => sh.id === s.lastPlayed?.showId);
        if (show && s.lastPlayed.episode) {
          setCurrent({ show, episode: s.lastPlayed.episode });
        }
      }
    });
  }, [applyMerged]);

  // Warm the artwork disk cache for every followed show (and the
  // continue-listening episode) so tiles/player paint offline.
  const artworkPrefetchKey = state
    ? state.shows.map((sh) => `${sh.id}:${sh.artworkUrl ?? ''}`).join('|') +
      `|last:${state.lastPlayed?.episode.id ?? ''}:${state.lastPlayed?.episode.artworkUrl ?? ''}`
    : '';
  useEffect(() => {
    const cur = stateRef.current;
    if (!cur || !artworkPrefetchKey) return;
    const items = cur.shows.map((sh) => showArt(sh));
    if (cur.lastPlayed) {
      const show = cur.shows.find((sh) => sh.id === cur.lastPlayed?.showId);
      if (show) items.push(episodeArt(show, cur.lastPlayed.episode));
    }
    void prefetchArtwork(items);
  }, [artworkPrefetchKey]);

  const refreshShow = useCallback(
    async (show: PodcastShow, opts?: { quiet?: boolean; batch?: PodcastShow[] }): Promise<PodcastEpisode[]> => {
      const feedStartedAt = Date.now();
      setLoadingShow(show.id);
      try {
        const feed = await fetchFeed(show);
        setEpisodesByShow((prev) => {
          const next = { ...prev, [show.id]: feed.episodes };
          // Batch (check-all) saves the cache once at the end;
          // serializing all shows per feed janked taps (round 2).
          if (!opts?.batch) void saveEpisodeCache(next);
          return next;
        });
        setLoadError((prev) => ({ ...prev, [show.id]: '' }));
        const cur = stateRef.current;
        if (cur) {
          const shows = cur.shows.map((s) => {
            if (s.id !== show.id) return s;
            // First successful check baselines seen ids so the whole
            // back catalog doesn't badge as NEW; later checks badge
            // only genuinely new episodes.
            const seen = (s.seenEpisodeIds.length === 0
              ? feed.episodes.map((e) => e.id)
              : s.seenEpisodeIds).slice(0, 150);
            return { ...s, lastCheckedAt: new Date().toISOString(), seenEpisodeIds: seen };
          });
          if (opts?.batch) {
            const updated = shows.find((x) => x.id === show.id);
            if (updated) opts.batch.push(updated);
            stateRef.current = { ...cur, shows };
          } else {
            persist({ ...cur, shows });
          }
        }
        trackApi('podcast-feed', feedStartedAt, true);
        return feed.episodes;
      } catch (err) {
        trackApi('podcast-feed', feedStartedAt, false);
        const msg = `Could not load ${show.title}. Check your connection and try again.`;
        setLoadError((prev) => ({ ...prev, [show.id]: msg }));
        if (!opts?.quiet) notice(msg);
        void err;
        return [];
      } finally {
        setLoadingShow(null);
      }
    },
    [notice, persist],
  );

  const checkAll = useCallback(async (force = false) => {
    const cur = stateRef.current;
    if (!cur || checkingAll) return;
    // PERF: only stale shows (>6h) on launch/foreground. Checking all
    // 25 feeds (54 MB) every cold start made the app unusable; manual
    // Check button forces. Concurrency 3 + yield between parses so
    // taps stay responsive; one batched persist at the end.
    // Cache-miss counts as stale regardless of lastCheckedAt: the
    // pre-cache build stamped every show checked, so the first
    // cache-era launch skipped all fetches and Recent showed only
    // the one opened show (Dec 19, 2026).
    const stale = cur.shows.filter(
      (sh) =>
        force ||
        !episodesRef.current[sh.id]?.length ||
        !sh.lastCheckedAt ||
        Date.now() - Date.parse(sh.lastCheckedAt) > 6 * 3600 * 1000,
    );
    if (stale.length === 0) return;
    const checkStartedAt = Date.now();
    lastCheckAllRef.current = Date.now();
    setCheckingAll(true);
    try {
      const batch: PodcastShow[] = [];
      let i = 0;
      const workers = Array.from({ length: Math.min(3, stale.length) }, async () => {
        while (i < stale.length) {
          const show = stale[i++];
          if (show) await refreshShow(show, { quiet: true, batch });
          await new Promise((r) => setTimeout(r, 30));
        }
      });
      await Promise.all(workers);
      void saveEpisodeCache(episodesRef.current);
      const latest = stateRef.current;
      if (latest && batch.length > 0) {
        const byId = new Map(batch.map((b) => [b.id, b]));
        persist({ ...latest, shows: latest.shows.map((sh) => byId.get(sh.id) ?? sh) });
      }
      trackEvent('podcast.check_all', {
        outcome: 'succeeded', screen: 'podcast-library',
        durationMs: Date.now() - checkStartedAt,
        props: { count: stale.length, showCount: cur.shows.length },
      });
    } finally {
      setCheckingAll(false);
    }
  }, [checkingAll, refreshShow, persist]);

  // Deferred stale check: never compete with first paint / first taps.
  const initialCheckDone = useRef(false);
  useEffect(() => {
    if (!state || initialCheckDone.current) return;
    initialCheckDone.current = true;
    const t = setTimeout(() => void checkAll(), 3000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state !== null]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active') return;
      const cur = stateRef.current;
      if (cur) syncPodcastNow(cur, applyMerged);
      if (Date.now() - lastCheckAllRef.current > 30 * 60 * 1000) {
        void checkAll();
      }
    });
    return () => sub.remove();
  }, [checkAll, applyMerged]);

  // External navigation requests.
  const navDone = useRef(0);
  useEffect(() => {
    if (!state || !navRequest || navDone.current === navRequest.nonce) return;
    navDone.current = navRequest.nonce;
    const t = navRequest.target;
    if (t === 'podcast-add') {
      setScreen({ kind: 'add' });
    } else if (t === 'podcast-library' || t === 'podcasts') {
      setScreen({ kind: 'library' });
    } else if (t.startsWith('podcast-download:')) {
      const want = t.slice('podcast-download:'.length).toLowerCase();
      const show =
        state.shows.find((s) => want && s.title.toLowerCase().includes(want)) ??
        state.shows[0];
      if (!show) return;
      void refreshShow(show, { quiet: true }).then((eps) => {
        const ep = eps[0];
        if (!ep) return;
        if (stateRef.current?.downloads[ep.id]) {
          notice(`Already downloaded: ${ep.title}`);
          return;
        }
        void toggleDownloadRef.current(ep);
      });
    } else if (t === 'podcast-show' || t === 'podcast-player') {
      const show = state.shows[0];
      if (!show) return;
      // Navigate immediately; feed refresh fills episodes in place.
      // Waiting on the network left the library on screen for 15s+
      // while check-all saturated the pool (Dec 19 simulator review).
      setScreen({ kind: 'show', show });
      void refreshShow(show, { quiet: true }).then((eps) => {
        if (t === 'podcast-player' && eps[0]) {
          setCurrent({ show, episode: eps[0] });
          openPlayerScreen(show, eps[0], { kind: 'show', showId: show.id });
        }
      });
    }
  }, [state, navRequest, refreshShow, setScreen, openPlayerScreen]);

  const lastPodcastHeartbeatRef = useRef(0);
  // Persist progress while playing (5s buckets) and on pause.
  useEffect(() => {
    if (current && status.playing && Date.now() - lastPodcastHeartbeatRef.current >= 30_000) {
      lastPodcastHeartbeatRef.current = Date.now();
      // Folded into session.rollup (1/30min, kind=podcast); no
      // per-30s heartbeat events (Dec 22 2026 batch telemetry).
      trackHeartbeat('podcast', {
        state: status.isBuffering ? 'buffering' : 'playing',
        positionSec: status.currentTime,
      });
    }
    if (!current || status.currentTime <= 0) return;
    if (!status.playing && status.currentTime < 5) return;
    const cur = stateRef.current;
    if (!cur) return;
    const prev = cur.progress[current.episode.id] ?? 0;
    if (Math.abs(status.currentTime - prev) < 5) return;
    persist({
      ...cur,
      progress: { ...cur.progress, [current.episode.id]: status.currentTime },
    });
  }, [status.currentTime, status.playing, current, persist]);

  const togglePlayed = useCallback((episode: PodcastEpisode, origin: string = 'user') => {
    if (!qualifiesPlayedMark(episode.publishedAt)) return;
    const cur = stateRef.current;
    if (!cur) return;
    const played = new Set(cur.playedIds ?? []);
    const nowPlayed = !played.has(episode.id);
    if (played.has(episode.id)) played.delete(episode.id);
    else played.add(episode.id);
    persist({ ...cur, playedIds: [...played].slice(-2000) });
    trackEvent('podcast.played', {
      action: 'toggle-played', outcome: 'succeeded', screen: 'podcasts',
      props: { episodeId: episode.id, played: nowPlayed, origin },
    });
  }, [persist]);

  // Auto-mark played near end / on finish.
  useEffect(() => {
    if (!current || status.duration <= 0) return;
    const nearEnd = status.currentTime > status.duration - 60 || status.currentTime / status.duration > 0.95;
    if ((nearEnd || status.didJustFinish) && !(stateRef.current?.playedIds ?? []).includes(current.episode.id)) {
      togglePlayed(current.episode, 'system');
    }
  }, [status.currentTime, status.duration, status.didJustFinish, current, togglePlayed]);

  // Report now-playing up for the shared dock.
  useEffect(() => {
    if (!current || !state) {
      onNowPlaying(null);
      return;
    }
    onNowPlaying({
      showTitle: current.show.title,
      episodeTitle: current.episode.title,
      artworkUrl: current.episode.artworkUrl ?? current.show.artworkUrl,
      artworkCacheId: episodeArt(current.show, current.episode).cacheId,
      playing: effectivePlaying,
      speed: state.speed,
      position: status.currentTime,
      duration: status.duration || current.episode.durationSec || 0,
    });
  }, [current, effectivePlaying, status.currentTime, status.duration, state?.speed, onNowPlaying]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bounded retries inside the remote grace, capped at grace end.
  // Each retry is a no-op if playback already started, intent was
  // cancelled by a deliberate pause, or another episode took over.
  const scheduleRemotePodcastRetries = useCallback((episodeId: string) => {
    remoteRetryTimersRef.current.forEach(clearTimeout);
    const startedAt = lastRemotePodcastPlayAtRef.current;
    remoteRetryTimersRef.current = REMOTE_WATCHDOG_RETRY_DELAYS_MS
      .filter((delay) => startedAt > 0 && Date.now() + delay < startedAt + REMOTE_PLAY_GRACE_MS)
      .map((delay) => setTimeout(() => {
        if (!podcastIntentRef.current) return;
        if (currentRef.current?.episode.id !== episodeId) return;
        if (statusRef.current.playing || statusRef.current.didJustFinish) return;
        logEvent('podcast-remote-grace-retry', `${delay}ms`);
        trackEvent('podcast.retry', {
          severity: 'warn', action: 'play', outcome: 'started',
          screen: 'podcast-player',
          props: { attempt: delay, episodeId, origin: 'remote' },
        });
        void ensureAudioSession().then(() => {
          if (podcastIntentRef.current &&
              currentRef.current?.episode.id === episodeId &&
              !statusRef.current.playing) {
            try { player.play(); } catch { /* next retry */ }
            setOptimisticPlaying(true);
          }
        });
        try { player.play(); } catch { /* retry timer remains */ }
      }, delay));
  }, [ensureAudioSession, player, setOptimisticPlaying]);

  // A native stop inside the grace (asking voice call seized the
  // session ~50 ms after play, Dec 23 2026 music repro) re-arms
  // retries instead of ending intent. Outside grace a stop is a
  // deliberate external pause and sticks, as before. Dec 24 2026:
  // a system-remote pause (glasses/lock screen) also lands here as
  // a bare native stop, and grace retries overrode five pauses in
  // a row — but only because grace stayed armed for the full 3 min
  // after a start that had already played sustained for 102 s.
  // Once a playing stretch confirms the start, disarm grace: the
  // stop that ends a confirmed stretch is a deliberate pause.
  const prevPodcastPlayingRef = useRef(false);
  useEffect(() => {
    const was = prevPodcastPlayingRef.current;
    prevPodcastPlayingRef.current = status.playing;
    if (status.playing && currentRef.current &&
        podcastPlayingStretchRef.current?.episodeId !== currentRef.current.episode.id) {
      podcastPlayingStretchRef.current = {
        episodeId: currentRef.current.episode.id,
        startedAt: Date.now(),
        startPos: statusRef.current.currentTime,
      };
    }
    if (was && !status.playing) {
      const stretch = podcastPlayingStretchRef.current;
      podcastPlayingStretchRef.current = null;
      const confirmed = !!stretch &&
        stretch.episodeId === currentRef.current?.episode.id &&
        remoteGraceStartConfirmed({
          continuousPlayingMs: Date.now() - stretch.startedAt,
          positionAdvancedSec: statusRef.current.currentTime - stretch.startPos,
        });
      if (confirmed && inRemotePlayGrace(msSinceRemotePodcastPlay())) {
        logEvent('podcast-remote-grace-confirmed-disarm',
          `${Math.round((msSinceRemotePodcastPlay() ?? 0) / 1000)}s`);
        disarmRemotePodcastGrace();
        // Intent ends too: this stop was the user's pause, and no
        // other path may resurrect the episode from stale intent.
        podcastIntentRef.current = false;
        setOptimisticPlaying(false);
      } else if (podcastIntentRef.current &&
          inRemotePlayGrace(msSinceRemotePodcastPlay()) &&
          currentRef.current) {
        logEvent('podcast-watchdog-remote-grace',
          `${Math.round((msSinceRemotePodcastPlay() ?? 0) / 1000)}s`);
        scheduleRemotePodcastRetries(currentRef.current.episode.id);
      }
    }
    if (status.didJustFinish) clearRemotePodcastGrace();
  }, [status.playing, status.didJustFinish, msSinceRemotePodcastPlay,
    scheduleRemotePodcastRetries, clearRemotePodcastGrace,
    disarmRemotePodcastGrace, setOptimisticPlaying]);

  const playEpisode = useCallback(
    async (
      show: PodcastShow,
      episode: PodcastEpisode,
      opts?: { fromStart?: boolean; openPlayer?: boolean; origin?: 'user' | 'remote' },
    ) => {
      const cur = stateRef.current;
      if (!cur) return;
      podcastIntentRef.current = true;
      if (opts?.origin === 'remote') {
        lastRemotePodcastPlayAtRef.current = Date.now();
      } else {
        // A deliberate in-app start supersedes any stale remote
        // grace; its own verify-retries cover session races.
        lastRemotePodcastPlayAtRef.current = 0;
        remoteRetryTimersRef.current.forEach(clearTimeout);
        remoteRetryTimersRef.current = [];
      }
      const playStartedAt = Date.now();
      trackEvent('podcast.intent', {
        action: 'play', outcome: 'started', screen: 'podcast-player',
        props: {
          showId: show.id, episodeId: episode.id, origin: opts?.origin ?? 'user',
          downloaded: !!cur.downloads[episode.id], speed: cur.speed,
          positionSec: Math.round((cur.progress[episode.id] ?? 0) * 10) / 10,
        },
      });
      onPodcastPlaying(); // pause music universe
      await ensureAudioSession();
      const alreadyLoaded =
        currentRef.current?.episode.id === episode.id && statusRef.current.duration > 0;
      try {
        if (!alreadyLoaded || opts?.fromStart) {
          const local = downloadedEpisodeUri(cur, episode.id);
          player.replace({ uri: local ?? episode.audioUrl });
          player.setPlaybackRate(cur.speed, 'high');
          const resumeAt = opts?.fromStart ? 0 : (cur.progress[episode.id] ?? 0);
          if (resumeAt > 5) await player.seekTo(resumeAt).catch(() => undefined);
        }
        try {
          player.setActiveForLockScreen(
            true,
            {
              title: episode.title,
              artist: show.title,
              artworkUrl: episode.artworkUrl ?? show.artworkUrl,
            },
            {
              showSeekForward: true,
              showSeekBackward: true,
              seekForwardIntervalSeconds: 30,
              seekBackwardIntervalSeconds: 15,
            },
          );
        } catch {
          /* lock screen best-effort */
        }
        player.play();
        setOptimisticPlaying(true);
        // Verify-and-retry, symmetric with music safePlay: if the
        // start no-oped (session race on handoff), re-issue play
        // while the user still intends podcast playback.
        for (const delay of PLAY_VERIFY_DELAYS_MS) {
          setTimeout(() => {
            if (
              shouldRetryPlay({
                intentToPlay: optimisticRef.current === true,
                nativePlaying: statusRef.current.playing,
                didJustFinish: statusRef.current.didJustFinish,
              })
            ) {
              logEvent('podcast-play-retry', `${delay}ms`);
              trackEvent('podcast.retry', {
                severity: 'warn', action: 'play', outcome: 'started',
                screen: 'podcast-player',
                props: { attempt: delay, episodeId: episode.id },
              });
              void ensureAudioSession().then(() => {
                if (optimisticRef.current === true) {
                  try { player.play(); } catch { /* expiry tells truth */ }
                }
              });
            }
          }, delay);
        }
        if (opts?.origin === 'remote') scheduleRemotePodcastRetries(episode.id);
        setCurrent({ show, episode });
        // Resume pill resumes in place (the owner Dec 22, 2026) — the
        // floating dock is the now-playing surface, no sheet.
        if (opts?.openPlayer !== false) openPlayerScreen(show, episode);
        const shows = cur.shows.map((s) =>
          s.id === show.id && !s.seenEpisodeIds.includes(episode.id)
            ? { ...s, seenEpisodeIds: [...s.seenEpisodeIds, episode.id] }
            : s,
        );
        persist({ ...cur, shows, lastPlayed: { showId: show.id, episode } });
        trackEvent('podcast.intent', {
          action: 'play', outcome: 'succeeded', screen: 'podcast-player',
          durationMs: Date.now() - playStartedAt,
          props: { showId: show.id, episodeId: episode.id },
        });
      } catch (err) {
        trackError('podcast.play_failed', err, {
          screen: 'podcast-player', durationMs: Date.now() - playStartedAt,
          props: { showId: show.id, episodeId: episode.id },
        });
        notice(`Playback failed for ${episode.title}. Try downloading it first.`);
      }
    },
    [player, onPodcastPlaying, ensureAudioSession, notice, persist, openPlayerScreen, setOptimisticPlaying, scheduleRemotePodcastRetries],
  );

  const waitForPodcastPlaying = useCallback(async (
    episodeId: string,
    timeoutMs = 3_500,
  ): Promise<CommandAck> => {
    const deadline = Date.now() + timeoutMs;
    let firstTime: number | null = null;
    while (Date.now() < deadline) {
      const st = statusRef.current;
      if (st.playing && currentRef.current?.episode.id === episodeId) {
        if (firstTime === null) firstTime = st.currentTime;
        if (st.currentTime - firstTime >= 0.3) {
          return { result: 'playing', trackId: episodeId, currentTime: st.currentTime };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const st = statusRef.current;
    return {
      result: 'error',
      detail: st.playing ? 'playback-not-advancing' : 'playback-not-confirmed',
      trackId: episodeId,
      currentTime: st.currentTime,
    };
  }, []);

  const remotePlay = useCallback(async (
    opts: { showTitle?: string; episodeId?: string },
    onLatePlaying?: (ack: CommandAck) => void,
  ): Promise<CommandAck> => {
    // Podcast state loads async after mount/headless launch; a
    // remote start may land before it. Wait briefly, then fail
    // honestly (backend escalates to the visible Play fallback).
    const stateDeadline = Date.now() + 2_500;
    while (!stateRef.current && Date.now() < stateDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const cur = stateRef.current;
    if (!cur) return { result: 'error', detail: 'podcast-state-unavailable' };
    const select = (episodesByShow: Record<string, PodcastEpisode[]>) =>
      selectPodcastRemoteTarget({
        shows: cur.shows,
        current: currentRef.current,
        lastPlayed: cur.lastPlayed ?? null,
        episodesByShow,
        showTitle: opts.showTitle,
        episodeId: opts.episodeId,
      });
    let selection = select(episodesRef.current);
    if (selection.kind === 'needs-feed') {
      const eps = await refreshShow(selection.show, { quiet: true });
      selection = select({ ...episodesRef.current, [selection.show.id]: eps });
    }
    if (selection.kind !== 'play') {
      return {
        result: 'error',
        detail: selection.kind === 'error' ? selection.detail : 'no-episodes',
      };
    }
    const { show, episode } = selection;
    await playEpisode(show, episode, {
      openPlayer: false,
      origin: 'remote',
      fromStart: podcastResumeFromStart({
        progressSec: cur.progress[episode.id] ?? 0,
        durationSec: episode.durationSec ?? 0,
      }),
    });
    let ack = await waitForPodcastPlaying(episode.id);
    if (ack.result === 'error' && podcastIntentRef.current &&
        inRemotePlayGrace(msSinceRemotePodcastPlay())) {
      // Session interrupted (asking voice call); grace retries keep
      // intent. Ack pending, not error, so the backend holds the
      // visible Play fallback instead of demanding a tap — and
      // upgrade to playing if a retry lands inside the grace, so
      // no stale notification fires at grace end.
      ack = {
        result: 'executed',
        detail: START_PENDING_ACK_DETAIL,
        trackId: episode.id,
        currentTime: ack.currentTime,
      };
      logEvent('podcast-remote-start-pending-grace');
      if (onLatePlaying) {
        const pendingAt = statusRef.current.currentTime;
        const graceEndsAt = lastRemotePodcastPlayAtRef.current + REMOTE_PLAY_GRACE_MS;
        const timer = setInterval(() => {
          const st = statusRef.current;
          if (st.playing && currentRef.current?.episode.id === episode.id &&
              st.currentTime !== pendingAt) {
            clearInterval(timer);
            onLatePlaying({
              result: 'playing', trackId: episode.id, currentTime: st.currentTime,
            });
          } else if (Date.now() > graceEndsAt || !podcastIntentRef.current) {
            clearInterval(timer);
          }
        }, 1_000);
      }
    }
    return ack;
  }, [playEpisode, refreshShow, waitForPodcastPlaying, msSinceRemotePodcastPlay]);

  const toggleCurrent = useCallback(() => {
    const cur = currentRef.current;
    if (!cur) return;
    logEvent(
      'podcast-toggle-press',
      `effective=${effectivePlayingRef.current} status=${statusRef.current.playing}`,
    );
    trackEvent('user.transport', {
      action: 'toggle', outcome: 'started', screen: 'podcast-player',
      props: {
        source: 'player', playing: effectivePlayingRef.current,
        episodeId: cur.episode.id, showId: cur.show.id,
      },
    });
    if (effectivePlayingRef.current) {
      clearRemotePodcastGrace();
      setOptimisticPlaying(false);
      player.pause();
      trackEvent('podcast.intent', {
        action: 'pause', outcome: 'started', screen: 'podcast-player',
        props: { episodeId: cur.episode.id, showId: cur.show.id, origin: 'user' },
      });
    } else {
      setOptimisticPlaying(true);
      void playEpisode(cur.show, cur.episode);
    }
  }, [player, playEpisode, setOptimisticPlaying, clearRemotePodcastGrace]);

  // Shared dock controls.
  useEffect(() => {
    controlsRef.current = {
      toggle: toggleCurrent,
      skipBack: () => {
        trackEvent('podcast.intent', {
          action: 'seek', outcome: 'started', screen: 'podcast-player',
          props: { origin: 'user', seekFromSec: Math.round(statusRef.current.currentTime), seekToSec: Math.max(0, Math.round(statusRef.current.currentTime - 15)) },
        });
        void player.seekTo(Math.max(0, statusRef.current.currentTime - 15)).catch(() => undefined);
      },
      skipForward: () => {
        trackEvent('podcast.intent', {
          action: 'seek', outcome: 'started', screen: 'podcast-player',
          props: { origin: 'user', seekFromSec: Math.round(statusRef.current.currentTime), seekToSec: Math.round(statusRef.current.currentTime + 30) },
        });
        void player.seekTo(statusRef.current.currentTime + 30).catch(() => undefined);
      },
      pause: () => {
        // Deliberate pause (incl. music taking over): cancels any
        // remote grace so retries never resurrect the episode.
        clearRemotePodcastGrace();
        setOptimisticPlaying(false);
        try { player.pause(); } catch { /* not loaded */ }
      },
      remotePlay,
      openPlayer: () => {
        const cur = currentRef.current;
        if (cur) openPlayerScreen(cur.show, cur.episode);
      },
    };
  }, [controlsRef, player, openPlayerScreen, toggleCurrent, setOptimisticPlaying, clearRemotePodcastGrace, remotePlay]);

  // Transcript for the player-screen episode: publisher feed tag when
  // present, else episode notes. Never a bundled transcript.
  const playerEpisodeId = screen.kind === 'player' ? screen.episode.id : null;
  useEffect(() => {
    if (screen.kind !== 'player') return;
    const ep = screen.episode;
    let cancelled = false;
    setTranscript(null);
    setTranscriptState('loading');
    setFollowTranscript(true);
    void (async () => {
      const lines = await fetchTranscript(ep);
      if (cancelled) return;
      if (lines) {
        setTranscript(lines);
        setTranscriptState('ready');
      } else {
        setTranscriptState('none');
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playerEpisodeId]);

  const toggleDownload = useCallback(
    async (episode: PodcastEpisode) => {
      const cur0 = stateRef.current;
      if (!cur0) return;
      if (cur0.downloads[episode.id]) {
        trackEvent('download.episode', {
          action: 'remove', outcome: 'succeeded', screen: 'podcasts',
          props: { episodeId: episode.id, api: 'podcast-download' },
        });
        deleteEpisodeDownload(cur0, episode.id);
        const downloads = { ...cur0.downloads };
        delete downloads[episode.id];
        persist({ ...cur0, downloads });
        notice('Download removed');
        return;
      }
      const downloadStartedAt = Date.now();
      setDownloading((prev) => new Set(prev).add(episode.id));
      notice(`Downloading ${episode.title}…`);
      trackEvent('download.episode', {
        outcome: 'started', screen: 'podcasts',
        props: { episodeId: episode.id, api: 'podcast-download' },
      });
      try {
        const fileName = await downloadEpisode(episode);
        trackEvent('download.episode', {
          outcome: 'succeeded', screen: 'podcasts',
          durationMs: Date.now() - downloadStartedAt,
          props: { episodeId: episode.id, api: 'podcast-download' },
        });
        const cur = stateRef.current ?? cur0;
        persist({ ...cur, downloads: { ...cur.downloads, [episode.id]: fileName } });
        notice('Downloaded — saved for offline');
      } catch (err) {
        trackError('download.episode', err, {
          screen: 'podcasts', durationMs: Date.now() - downloadStartedAt,
          props: { episodeId: episode.id, api: 'podcast-download' },
        });
        notice(`Download failed for ${episode.title}. Try again when you're back online.`);
      } finally {
        setDownloading((prev) => {
          const next = new Set(prev);
          next.delete(episode.id);
          return next;
        });
      }
    },
    [persist, notice],
  );

  toggleDownloadRef.current = toggleDownload;

  const addShow = useCallback(
    (result: PodcastSearchResult) => {
      const cur = stateRef.current;
      if (!cur) return;
      const show = showFromSearch(result);
      if (cur.shows.some((s) => s.feedUrl === show.feedUrl)) {
        notice('Already in your podcasts');
        return;
      }
      persist({ ...cur, shows: [...cur.shows, show] });
      trackEvent('podcast.subscribe', {
        outcome: 'succeeded', screen: 'podcast-add',
        props: { showId: show.id, showCount: cur.shows.length + 1 },
      });
      notice(`Added ${show.title}`);
      setScreen({ kind: 'show', show });
      void refreshShow(show);
    },
    [persist, notice, refreshShow, setScreen],
  );

  const runPodcastSearch = useCallback(() => {
    const term = searchTerm.trim();
    if (!term) return;
    const startedAt = Date.now();
    setSearching(true);
    setResults(null);
    void searchPodcasts(term)
      .then((found) => {
        setResults(found);
        trackEvent('search.submitted', {
          screen: 'podcast-add', outcome: 'succeeded',
          durationMs: Date.now() - startedAt,
          props: {
            api: 'podcast-search', queryLength: term.length,
            resultCount: found.length,
          },
        });
      })
      .catch((err) => {
        setResults([]);
        trackError('search.submitted', err, {
          screen: 'podcast-add', durationMs: Date.now() - startedAt,
          props: { api: 'podcast-search', queryLength: term.length },
        });
        notice('Search failed. Check your connection and try again.');
      })
      .finally(() => setSearching(false));
  }, [searchTerm, notice]);

  const newCount = useCallback(
    (show: PodcastShow): number => {
      const eps = episodesByShow[show.id];
      if (!eps || show.seenEpisodeIds.length === 0) return 0;
      return eps.filter((e) => !show.seenEpisodeIds.includes(e.id)).length;
    },
    [episodesByShow],
  );

  const recentList = useMemo(
    () => recentEpisodes(episodesByShow, 30),
    [episodesByShow],
  );

  const backdropShow = useMemo(() => {
    if (current?.show) return current.show;
    return state?.shows[0];
  }, [current, state]);

  if (!state) {
    return (
      <View style={styles.root}>
        <LinearGradient colors={['#0d2b28', '#0b100f']} style={StyleSheet.absoluteFill} />
        <View style={styles.loadingWrap}>
          <ActivityIndicator color={TEAL} />
          <Text style={styles.stateText}>Loading podcasts…</Text>
        </View>
      </View>
    );
  }

  const header = (title: string, sub: string, back?: () => void) => (
    <>
      {back ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={back} style={styles.backBtn}>
          <Text style={styles.backText}>‹ Back</Text>
        </Pressable>
      ) : null}
      <Text style={styles.title} numberOfLines={2}>{title}</Text>
      {sub ? <Text style={styles.sub}>{sub}</Text> : null}
    </>
  );

  const backdrop = (
    <>
      {backdropShow ? (
        <CachedArtwork
          {...showArt(backdropShow)}
          style={StyleSheet.absoluteFill}
          blurRadius={8}
        />
      ) : null}
      <LinearGradient
        colors={['rgba(5,16,15,0.72)', 'rgba(5,12,11,0.94)', '#080d0c']}
        locations={[0, 0.5, 1]}
        style={StyleSheet.absoluteFill}
      />
    </>
  );

  if (screen.kind === 'add') {
    return (
      <View style={styles.root}>
        {backdrop}
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {header('Add a podcast', 'Search the Apple Podcasts directory, or paste a link / RSS feed. Episodes come direct from the publisher.', () =>
            setScreen({ kind: 'library' }),
          )}
          <View style={[styles.searchWrap, styles.searchRow]}>
            <TextInput
              value={searchTerm}
              onChangeText={setSearchTerm}
              placeholder="Search podcasts"
              placeholderTextColor={FAINT}
              accessibilityLabel="Search podcasts"
              returnKeyType="search"
              onSubmitEditing={runPodcastSearch}
              style={[styles.searchInput, styles.flex]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Search podcasts"
              disabled={!searchTerm.trim() || searching}
              onPress={runPodcastSearch}
              hitSlop={4}
              style={({ pressed }) => [styles.addPill, pressed && styles.pressed]}
            >
              <Text style={styles.addPillText} maxFontSizeMultiplier={1.2}>Search</Text>
            </Pressable>
          </View>
          {searching ? <ActivityIndicator color={TEAL} style={{ marginVertical: 16 }} /> : null}
          {results !== null && results.length === 0 && !searching ? (
            <View style={styles.stateCard}>
              <Text style={styles.stateText}>No shows found for “{searchTerm.trim()}”. Try another name, or paste an RSS feed below.</Text>
            </View>
          ) : null}
          {(results ?? []).slice(0, 10).map((r) => (
            <View key={`${r.collectionId}-${r.feedUrl}`} style={styles.row}>
              <CachedArtwork
                cacheId={`podcast-search:${r.feedUrl}`}
                remoteUrl={r.artworkUrl}
                style={styles.thumb}
              />
              <View style={styles.rowText}>
                <Text style={styles.rowTitle} numberOfLines={1}>{r.title}</Text>
                <Text style={styles.rowSub} numberOfLines={1}>
                  {r.author}{r.episodeCount ? ` · ${r.episodeCount} episodes` : ''}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Add ${r.title}`}
                onPress={() => addShow(r)}
                hitSlop={6}
                style={({ pressed }) => [styles.addPill, pressed && styles.pressed]}
              >
                <Text style={styles.addPillText} maxFontSizeMultiplier={1.2}>+ Add</Text>
              </Pressable>
            </View>
          ))}
          {results !== null && results.length > 10 ? (
            <Text style={styles.stateText}>
              Showing 10 of {results.length} — refine your search to see the rest.
            </Text>
          ) : null}
          <Text style={[styles.sectionTitle, styles.pasteTitle]}>Paste a link</Text>
          <View style={[styles.searchWrap, styles.searchRow]}>
            <TextInput
              value={paste}
              onChangeText={setPaste}
              placeholder="Apple Podcasts link or RSS URL"
              placeholderTextColor={FAINT}
              accessibilityLabel="Paste Apple Podcasts link or RSS URL"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onSubmitEditing={() => {
                if (!paste.trim()) return;
                void resolvePastedLink(paste)
                  .then(addShow)
                  .catch((e) => notice(String(e instanceof Error ? e.message : e).slice(0, 120)));
              }}
              style={[styles.searchInput, styles.flex]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add podcast from pasted link"
              disabled={!paste.trim()}
              onPress={() => {
                if (!paste.trim()) return;
                void resolvePastedLink(paste)
                  .then(addShow)
                  .catch((e) => notice(String(e instanceof Error ? e.message : e).slice(0, 120)));
              }}
              hitSlop={4}
              style={({ pressed }) => [styles.addPill, pressed && styles.pressed]}
            >
              <Text style={styles.addPillText} maxFontSizeMultiplier={1.2}>Add</Text>
            </Pressable>
          </View>
          <Text style={styles.sub}>
            Paid Apple Podcasts subscriptions have no public feed and can't be added — only shows with RSS (including private token feeds).
          </Text>
        </ScrollView>
      </View>
    );
  }

  // Show page content: standalone, or mounted under the player
  // sheet when the episode was opened from it, so drag-down
  // reveals the page it will land on (origin, Dec 19 2026).
  const showContent = (show: PodcastShow) => {
    const eps = episodesByShow[show.id] ?? [];
    const err = loadError[show.id];
    return (
      <>
        {backdrop}
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back to podcasts" onPress={() => setScreen({ kind: 'library' })} style={styles.backBtn}>
            <Text style={styles.backText}>‹ Podcasts</Text>
          </Pressable>
          <View style={styles.showHead}>
            <CachedArtwork {...showArt(show)} style={styles.showArt} />
            <View style={styles.flex}>
              <Text style={styles.showTitle} numberOfLines={2}>{show.title}</Text>
              <Text style={styles.rowSub} numberOfLines={1}>{show.author}</Text>
              {newCount(show) > 0 ? <Text style={styles.newText}>{newCount(show)} new</Text> : null}
            </View>
          </View>
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Check for new episodes"
              onPress={() => void refreshShow(show)}
              hitSlop={4}
              style={({ pressed }) => [styles.actionPill, pressed && styles.pressed]}
            >
              <Text style={styles.actionPillText} maxFontSizeMultiplier={1.2}>
                {loadingShow === show.id ? 'Checking…' : '↻ Check for new'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Unsubscribe from ${show.title}`}
              onPress={() => {
                // Destructive: two-tap confirm (round-2 audit: one
                // stray tap unsubscribed with no undo).
                if (confirmUnsub !== show.id) {
                  setConfirmUnsub(show.id);
                  notice(`Tap again to unsubscribe from ${show.title}`);
                  return;
                }
                setConfirmUnsub(null);
                const cur = stateRef.current;
                if (cur) persist({ ...cur, shows: cur.shows.filter((s) => s.id !== show.id) });
                setScreen({ kind: 'library' });
                notice(`Removed ${show.title}`);
              }}
              hitSlop={4}
              style={({ pressed }) => [styles.actionPill, pressed && styles.pressed]}
            >
              <Text style={[styles.actionPillText, confirmUnsub === show.id && { color: '#ff8fa3' }]} maxFontSizeMultiplier={1.2}>
                {confirmUnsub === show.id ? 'Tap again to remove' : 'Unsubscribe'}
              </Text>
            </Pressable>
          </View>
          {loadingShow === show.id && eps.length === 0 ? (
            <View style={styles.stateCard}>
              <ActivityIndicator color={TEAL} />
              <Text style={styles.stateText}>Loading episodes…</Text>
            </View>
          ) : err && eps.length === 0 ? (
            <View style={styles.stateCard}>
              <Text style={styles.stateText}>{err}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry loading episodes"
                onPress={() => void refreshShow(show)}
                hitSlop={4}
              style={({ pressed }) => [styles.actionPill, pressed && styles.pressed]}
              >
                <Text style={styles.actionPillText}>Try again</Text>
              </Pressable>
            </View>
          ) : eps.length === 0 ? (
            <View style={styles.stateCard}>
              <Text style={styles.stateText}>No episodes in this feed yet.</Text>
            </View>
          ) : null}
          {eps.slice(0, 40).map((ep) => {
            const isNew = show.seenEpisodeIds.length > 0 && !show.seenEpisodeIds.includes(ep.id);
            const downloaded = !!state.downloads[ep.id];
            const progress = state.progress[ep.id] ?? 0;
            const isCurrent = current?.episode.id === ep.id;
            const qualifies = qualifiesPlayedMark(ep.publishedAt);
            const isPlayed = qualifies && (state.playedIds ?? []).includes(ep.id);
            return (
              <SwipePlayedRow
                key={ep.id}
                played={isPlayed}
                enabled={qualifies}
                onTogglePlayed={() => togglePlayed(ep)}
                onScrubChange={onScrubChange}
              >
              <View style={[styles.episodeRow, isCurrent && styles.episodeRowCurrent]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Play ${ep.title}`}
                  accessibilityState={{ selected: isCurrent }}
                  onPress={() => void playEpisode(show, ep)}
                  style={({ pressed }) => [styles.rowMain, pressed && styles.pressed]}
                >
                  <View style={styles.rowText}>
                    <Text style={[styles.rowTitle, isPlayed && styles.rowTitlePlayed, isCurrent && { color: TEAL }]} numberOfLines={2}>
                      {ep.title}
                    </Text>
                    <Text style={styles.rowSub} numberOfLines={1}>
                      {fmtDate(ep.publishedAt)}
                      {ep.durationSec ? ` · ${fmtDur(ep.durationSec)}` : ''}
                      {progress > 5 ? ` · ${fmtClock(progress)} in` : ''}
                      {ep.transcriptUrl ? ' · Transcript' : ''}
                    </Text>
                  </View>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={downloaded ? `Remove download of ${ep.title}` : `Download ${ep.title} for offline`}
                  disabled={downloading.has(ep.id)}
                  onPress={() => void toggleDownload(ep)}
                  style={({ pressed }) => [
                    styles.downloadPill,
                    downloaded && styles.downloadPillSaved,
                    pressed && styles.pressed,
                  ]}
                >
                  {downloading.has(ep.id) ? (
                    <ActivityIndicator color={TEAL} size="small" />
                  ) : (
                    <Text style={[styles.downloadPillText, downloaded && styles.downloadPillTextSaved]}>
                      {downloaded ? '✓' : '↓'}
                    </Text>
                  )}
                </Pressable>
                {qualifies ? <PlayedMark played={isPlayed} isNew={isNew} /> : null}
              </View>
              </SwipePlayedRow>
            );
          })}
        </ScrollView>
      </>
    );
  };

  if (screen.kind === 'show') {
    return (
      <View style={styles.root}>
        <Animated.View style={styles.flex}>{showContent(screen.show)}</Animated.View>
      </View>
    );
  }

  let playerSheet: React.ReactNode = null;
  if (screen.kind === 'player') {
    const { show, episode, origin } = screen;
    const isLoaded = current?.episode.id === episode.id;
    const duration = (isLoaded ? status.duration : 0) || episode.durationSec || 0;
    const position = isLoaded ? status.currentTime : (state.progress[episode.id] ?? 0);
    const progressRatio = duration > 0 ? Math.min(1, position / duration) : 0;
    const downloaded = !!state.downloads[episode.id];
    playerSheet = (
      <PodcastPlayerScreen
        sheetY={sheetY}
        backdrop={backdrop}
        show={show}
        episode={episode}
        playing={isLoaded && effectivePlaying}
        position={position}
        duration={duration}
        progressRatio={progressRatio}
        speed={state.speed}
        downloaded={downloaded}
        downloading={downloading.has(episode.id)}
        transcript={transcript}
        transcriptState={transcriptState}
        follow={followTranscript}
        seekWidth={seekWidth}
        onSeekWidth={setSeekWidth}
        onDismiss={() => dismissPlayer(origin, show)}
        dismissLabel={
          origin.kind === 'show'
            ? `Back to ${state.shows.find((s) => s.id === origin.showId)?.title ?? show.title}`
            : 'Back to podcasts home'
        }
        onOpenShow={() => {
          setScreen({ kind: 'show', show });
          if (!episodesByShow[show.id]) void refreshShow(show);
        }}
        onToggle={() => {
          if (isLoaded) toggleCurrent();
          else void playEpisode(show, episode);
        }}
        onSkip={(delta) => {
          trackEvent('podcast.intent', {
            action: 'seek', outcome: 'started', screen: 'podcast-player',
            props: {
              origin: 'user', episodeId: episode.id,
              seekFromSec: Math.round(statusRef.current.currentTime),
              seekToSec: Math.max(0, Math.round(statusRef.current.currentTime + delta)),
            },
          });
          if (!isLoaded) {
            void playEpisode(show, episode);
            return;
          }
          void player.seekTo(Math.max(0, statusRef.current.currentTime + delta)).catch(() => undefined);
        }}
        onSeekRatio={(ratio) => {
          if (duration <= 0) return;
          trackEvent('podcast.intent', {
            action: 'seek', outcome: 'started', screen: 'podcast-player',
            coalesceMs: 2_000,
            props: {
              origin: 'user', episodeId: episode.id,
              seekFromSec: Math.round(statusRef.current.currentTime),
              seekToSec: Math.round(ratio * duration),
            },
          });
          if (!isLoaded) {
            void playEpisode(show, episode).then(() =>
              player.seekTo(ratio * duration).catch(() => undefined),
            );
            return;
          }
          void player.seekTo(ratio * duration).catch(() => undefined);
        }}
        onSeekSec={(sec) => {
          trackEvent('podcast.intent', {
            action: 'seek', outcome: 'started', screen: 'podcast-player',
            coalesceMs: 2_000,
            props: {
              origin: 'user', episodeId: episode.id,
              seekFromSec: Math.round(statusRef.current.currentTime),
              seekToSec: Math.round(sec),
            },
          });
          if (!isLoaded) {
            void playEpisode(show, episode).then(() => player.seekTo(sec).catch(() => undefined));
            return;
          }
          void player.seekTo(sec).catch(() => undefined);
        }}
        onSpeed={(s) => {
          const cur = stateRef.current;
          trackEvent('podcast.speed', {
            action: 'speed', outcome: 'succeeded', screen: 'podcast-player',
            props: { speed: s, episodeId: episode.id, showId: show.id },
          });
          if (cur) persist({ ...cur, speed: s });
          try { player.setPlaybackRate(s, 'high'); } catch { /* not loaded */ }
        }}
        onDownload={() => void toggleDownload(episode)}
        onFollow={setFollowTranscript}
        bottomInset={bottomInset}
        onScrubChange={onScrubChange}
      />
    );
  }

  // Podcasts world home, mounted under the player sheet when the
  // episode was opened from home; opened from a show page, that
  // show page is mounted under the sheet instead (origin).
  const last = current;
  const tileW = Math.floor((windowWidth - 40 - homeLeftInset - 24) / 3);
  // Resume pill replaces the old top Continue card (the owner Dec 22,
  // 2026): shown only when no podcast is actively playing.
  const showResume = showPodcastResumeButton({
    hasLastPlayed: !!last,
    podcastPlaying: effectivePlaying,
  });
  const playerOrigin = screen.kind === 'player' ? screen.origin : null;
  const originShow =
    playerOrigin?.kind === 'show'
      ? state.shows.find((s) => s.id === playerOrigin.showId) ??
        (screen.kind === 'player' ? screen.show : null)
      : null;
  const underSheet =
    originShow && playerOrigin && playerBackdropKind(playerOrigin) === 'show'
      ? showContent(originShow)
      : null;
  return (
    <View style={styles.root}>
      <Animated.View
        style={[
          styles.flex,
          playerSheet ? {
            borderRadius: SHEET.cornerRadius,
            overflow: 'hidden',
            transform: [{
              scale: sheetY.interpolate({
                inputRange: [0, SHEET.revealDistance],
                outputRange: [SHEET.backdropScale, 1],
                extrapolate: 'clamp',
              }),
            }],
          } : null,
        ]}
      >
      {underSheet ?? (
      <>
      {backdrop}
      <ScrollView
        contentContainerStyle={[styles.content, { paddingLeft: 20 + homeLeftInset }]}
        showsVerticalScrollIndicator={false}
        scrollEnabled={outerScroll}
      >
        <View style={styles.worldHead}>
          <Text style={styles.worldLabel} maxFontSizeMultiplier={1.2}>◉ PODCASTS</Text>
          <View style={styles.worldHeadPills}>
            {showResume && last ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Resume ${last.episode.title}`}
                hitSlop={6}
                onPress={() =>
                  void playEpisode(last.show, last.episode, {
                    fromStart: podcastResumeFromStart({
                      progressSec: state.progress[last.episode.id] ?? 0,
                      durationSec: last.episode.durationSec ?? 0,
                    }),
                    openPlayer: false,
                  })
                }
                style={({ pressed }) => [styles.resumeWorldPill, pressed && styles.pressed]}
              >
                <PlayGlyph playing={false} color={INK} size={11} />
                <Text style={styles.resumeWorldPillText} maxFontSizeMultiplier={1.2}>Resume</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add a podcast"
              onPress={() => setScreen({ kind: 'add' })}
              hitSlop={6}
              style={({ pressed }) => [styles.addWorldPill, pressed && styles.pressed]}
            >
              <Text style={styles.addWorldPillText} maxFontSizeMultiplier={1.2}>+ Add</Text>
            </Pressable>
          </View>
        </View>


        {(() => {
          const recent = recentList;
          if (recent.length === 0) {
            return (
              <>
                <View style={styles.sectionHead}>
                  <Text style={styles.sectionTitle}>Recent episodes</Text>
                </View>
                <View style={styles.recentEmpty}>
                  {checkingAll ? <ActivityIndicator color={TEAL} size="small" /> : null}
                  <Text style={styles.rowSub}>
                    {checkingAll ? 'Checking your shows…' : 'No recent episodes yet — tap Check below.'}
                  </Text>
                </View>
              </>
            );
          }
          const played = new Set(state.playedIds ?? []);
          return (
            <>
              <View style={styles.sectionHead}>
                <Text style={styles.sectionTitle}>Recent episodes</Text>
                <Text style={styles.rowSub}>scroll · swipe ○/✓</Text>
              </View>
              {/* Internally scrollable card, max 5 rows visible
                  (Dec 19, 2026) so Your shows grid stays on
                  screen. Touch inside locks outer scroll; horizontal
                  swipe-played is direction-gated in SwipePlayedRow. */}
              <View style={styles.recentCard}>
              <ScrollView
                style={styles.recentScroll}
                nestedScrollEnabled
                showsVerticalScrollIndicator
                onTouchStart={() => setOuterScroll(false)}
                onTouchEnd={() => setOuterScroll(true)}
                onTouchCancel={() => setOuterScroll(true)}
              >
              {recent.map((ep) => {
                const show = state.shows.find((sh) => sh.id === ep.showId);
                if (!show) return null;
                const qualifies = qualifiesPlayedMark(ep.publishedAt);
                const isPlayed = qualifies && played.has(ep.id);
                return (
                  <SwipePlayedRow
                    key={ep.id}
                    played={isPlayed}
                    enabled={qualifies}
                    onTogglePlayed={() => togglePlayed(ep)}
                    onScrubChange={onScrubChange}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={qualifies ? `${isPlayed ? 'Played' : 'Unplayed'}: ${ep.title}, ${show.title}` : `${ep.title}, ${show.title}`}
                      onPress={() => void playEpisode(show, ep)}
                      style={({ pressed }) => [styles.recentRow, pressed && styles.pressed]}
                    >
                      <CachedArtwork {...showArt(show)} style={styles.recentThumb} />
                      <View style={styles.rowText}>
                        <Text style={[styles.rowTitle, isPlayed && styles.rowTitlePlayed]} numberOfLines={1}>{ep.title}</Text>
                        <Text style={styles.rowSub} numberOfLines={1}>
                          {fmtDate(ep.publishedAt)}{ep.durationSec ? ` · ${fmtDur(ep.durationSec)}` : ''} · {show.title}
                        </Text>
                      </View>
                      {qualifies ? <PlayedMark played={isPlayed} /> : null}
                    </Pressable>
                  </SwipePlayedRow>
                );
              })}
              </ScrollView>
              </View>
            </>
          );
        })()}

        <View style={styles.sectionHead}>
          <Text style={styles.sectionTitle}>Your shows</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Check all shows for new episodes"
            disabled={checkingAll}
            onPress={() => void checkAll(true)}
            hitSlop={6}
            style={({ pressed }) => [styles.checkPill, pressed && styles.pressed]}
          >
            <Text style={styles.checkPillText} maxFontSizeMultiplier={1.2}>
              {checkingAll ? 'Checking…' : `↻ Check · ${state.shows.length}`}
            </Text>
          </Pressable>
        </View>

        {state.shows.length === 0 ? (
          <View style={styles.stateCard}>
            <Text style={styles.stateText}>No podcasts yet. Tap + Add to search or paste a feed.</Text>
          </View>
        ) : (
          <View style={styles.grid}>
            {state.shows.map((show) => {
              const n = newCount(show);
              return (
                <Pressable
                  key={show.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${show.title}${n > 0 ? `, ${n} new` : ''}`}
                  onPress={() => {
                    setScreen({ kind: 'show', show });
                    if (!episodesByShow[show.id]) void refreshShow(show);
                  }}
                  style={({ pressed }) => [{ width: tileW }, pressed && styles.pressed]}
                >
                  {show.artworkUrl ? (
                    <CachedArtwork {...showArt(show)} style={[styles.tileArt, { width: tileW, height: tileW }]} />
                  ) : (
                    <View style={[styles.tileArt, styles.tileArtEmpty, { width: tileW, height: tileW }]}>
                      <Text style={styles.tileArtEmptyText}>{show.title.slice(0, 1)}</Text>
                    </View>
                  )}
                  {n > 0 ? (
                    <View style={styles.newBadge}>
                      <Text style={styles.newBadgeText} maxFontSizeMultiplier={1.2}>{n} new</Text>
                    </View>
                  ) : null}
                  <Text style={styles.tileName} numberOfLines={2}>{show.title}</Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </ScrollView>
      </>
      )}
      </Animated.View>
      {playerSheet ? (
        <>
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, {
              backgroundColor: '#000',
              opacity: sheetY.interpolate({
                inputRange: [0, SHEET.revealDistance],
                outputRange: [SHEET.backdropDim, 0],
                extrapolate: 'clamp',
              }),
            }]}
          />
          {playerSheet}
        </>
      ) : null}
    </View>
  );
}

export const PodcastView = memo(PodcastViewInner);

/** Unified played token (Dec 19, 2026): same color/size on home
 * Recent and show episode list, always right side. */
function PlayedMark({ played, isNew }: { played: boolean; isNew?: boolean }) {
  // Unified teal for ○/✓/● (Dec 19); glyph carries the state.
  return <Text style={styles.playedMark}>{played ? '✓' : isNew ? '●' : '○'}</Text>;
}

/** Swipe horizontally to toggle played: row slides with finger,
 * reveal action behind, spring back on release; locks pager. */
function SwipePlayedRow({ children, played, enabled = true, onTogglePlayed, onScrubChange }: {
  children: React.ReactNode;
  played: boolean;
  enabled?: boolean;
  onTogglePlayed: () => void;
  onScrubChange?: (b: boolean) => void;
}) {
  const cb = useRef({ onTogglePlayed, onScrubChange, played, enabled });
  cb.current = { onTogglePlayed, onScrubChange, played, enabled };
  const tx = useRef(new Animated.Value(0)).current;
  const pan = useRef(PanResponder.create({
    onMoveShouldSetPanResponder: (_e, g) => cb.current.enabled && Math.abs(g.dx) > 16 && Math.abs(g.dx) > Math.abs(g.dy) * 1.5,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => cb.current.onScrubChange?.(true),
    onPanResponderMove: (_e, g) => {
      tx.setValue(Math.max(-96, Math.min(96, g.dx)));
    },
    onPanResponderRelease: (_e, g) => {
      cb.current.onScrubChange?.(false);
      if (Math.abs(g.dx) > 60) cb.current.onTogglePlayed();
      Animated.spring(tx, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
    },
    onPanResponderTerminate: () => {
      cb.current.onScrubChange?.(false);
      Animated.spring(tx, { toValue: 0, useNativeDriver: true }).start();
    },
  })).current;
  return (
    <View style={styles.swipeWrap}>
      <View style={[styles.swipeReveal, played ? styles.swipeRevealUndo : styles.swipeRevealDone]}>
        <Text style={styles.swipeRevealText}>{played ? '○ Unplayed' : '✓ Played'}</Text><Text style={styles.swipeRevealText}>{played ? '○ Unplayed' : '✓ Played'}</Text>
      </View>
      <Animated.View
        {...pan.panHandlers}
        style={[styles.swipeRowBg, { transform: [{ translateX: tx }] }]}
      >
        {children}
      </Animated.View>
    </View>
  );
}

// Memoized: only the previously-active and newly-active lines re-render
// on each position tick, not all 1,000+ transcript lines.
const TranscriptLineRow = memo(function TranscriptLineRow(props: {
  index: number;
  startSec: number;
  text: string;
  speaker?: string;
  active: boolean;
  past: boolean;
  onSeek: (sec: number) => void;
  onLayoutY: (i: number, y: number) => void;
}) {
  const { active, past } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Seek to ${fmtClock(props.startSec)}: ${props.text}`}
      accessibilityState={{ selected: active }}
      onPress={() => props.onSeek(props.startSec)}
      onLayout={(e) => props.onLayoutY(props.index, e.nativeEvent.layout.y)}
      style={[styles.tLine, active && styles.tLineActive]}
    >
      <Text style={[styles.tTime, active && { color: TEAL }]}>{fmtClock(props.startSec)}</Text>
      <View style={styles.flex}>
        {props.speaker ? (
          <Text style={[styles.tSpeaker, active && { color: TEAL }]}>
            {props.speaker.replace(/^SPEAKER_0*(\d+)$/i, 'Speaker $1')}
          </Text>
        ) : null}
        <Text style={[styles.tText, active && styles.tTextActive, past && !active && styles.tTextPast]}>
          {props.text}
        </Text>
      </View>
    </Pressable>
  );
});

function PodcastPlayerScreen(p: {
  sheetY: Animated.Value;
  backdrop: React.ReactNode;
  show: PodcastShow;
  episode: PodcastEpisode;
  playing: boolean;
  position: number;
  duration: number;
  progressRatio: number;
  speed: number;
  downloaded: boolean;
  downloading: boolean;
  transcript: TranscriptLine[] | null;
  transcriptState: 'idle' | 'loading' | 'ready' | 'none';
  follow: boolean;
  seekWidth: number;
  onSeekWidth: (w: number) => void;
  /** Drag-down / down button: return to the origin screen. */
  onDismiss: () => void;
  dismissLabel: string;
  /** Small header button: always go to this episode's show page. */
  onOpenShow: () => void;
  onToggle: () => void;
  onSkip: (delta: number) => void;
  onSeekRatio: (ratio: number) => void;
  onSeekSec: (sec: number) => void;
  onSpeed: (s: number) => void;
  onDownload: () => void;
  onFollow: (f: boolean) => void;
  bottomInset: number;
  onScrubChange?: (scrubbing: boolean) => void;
}) {
  const { show, episode } = p;
  const scroll = useRef<any>(null);
  const lineY = useRef<number[]>([]);
  const seekSecRef = useRef(p.onSeekSec);
  seekSecRef.current = p.onSeekSec;
  const onLineSeek = useCallback((sec: number) => seekSecRef.current(sec), []);
  const onLineLayout = useCallback((i: number, y: number) => { lineY.current[i] = y; }, []);
  const currentIdx = useMemo(() => {
    if (!p.transcript || p.transcript.length === 0) return -1;
    // Binary search: transcripts run 1,000+ lines and position ticks
    // every second (round-2 perf).
    let lo = 0;
    let hi = p.transcript.length - 1;
    let idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((p.transcript[mid]?.startSec ?? 0) <= p.position) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return idx;
  }, [p.transcript, p.position]);

  useEffect(() => {
    if (!p.follow || !p.playing || currentIdx < 0) return;
    const y = lineY.current[currentIdx];
    if (typeof y === 'number') scroll.current?.scrollTo({ y: Math.max(0, y - 120), animated: true });
  }, [currentIdx, p.follow, p.playing]);

  // Drag-scrub seek (round-2 S1: seek was tap-only, unlike Overcast/
  // Castro). PanResponder owns the touch, locks the world pager, and
  // previews the target time before committing on release.
  const [scrubRatio, setScrubRatio] = useState<number | null>(null);
  const seekRef = useRef({ width: 1, duration: p.duration, onSeekRatio: p.onSeekRatio, onScrubChange: p.onScrubChange });
  seekRef.current = { width: p.seekWidth, duration: p.duration, onSeekRatio: p.onSeekRatio, onScrubChange: p.onScrubChange };
  // locationX includes the 7pt horizontal padding; map track-only.
  const ratioAt = (x: number) => ratioAtX(x, seekRef.current.width, 7);
  // Optimistic seek hold: keep showing the scrubbed position after
  // release until the player position confirms near the target —
  // no snap-back to the old position then jump forward.
  const [pendingRatio, setPendingRatio] = useState<number | null>(null);
  useEffect(() => {
    if (pendingRatio === null) return;
    if (seekHoldClears(p.progressRatio, pendingRatio)) { setPendingRatio(null); return; }
    const t = setTimeout(() => setPendingRatio(null), 4000);
    return () => clearTimeout(t);
  }, [pendingRatio, p.progressRatio]);
  const seekLockedRef = useRef(false);
  const seekPan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => seekRef.current.duration > 0,
    onStartShouldSetPanResponderCapture: () => seekRef.current.duration > 0,
    onMoveShouldSetPanResponder: () => seekRef.current.duration > 0,
    onMoveShouldSetPanResponderCapture: () => seekRef.current.duration > 0,
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
    onPanResponderGrant: (e) => {
      seekLockedRef.current = true;
      seekRef.current.onScrubChange?.(true);
      setScrubRatio(ratioAt(e.nativeEvent.locationX));
    },
    onPanResponderMove: (e) => setScrubRatio(ratioAt(e.nativeEvent.locationX)),
    onPanResponderRelease: (e) => {
      seekLockedRef.current = false;
      const r = ratioAt(e.nativeEvent.locationX);
      setPendingRatio(r);
      setScrubRatio(null);
      seekRef.current.onScrubChange?.(false);
      seekRef.current.onSeekRatio(r);
    },
    onPanResponderTerminate: () => {
      seekLockedRef.current = false;
      setScrubRatio(null);
      seekRef.current.onScrubChange?.(false);
    },
  })).current;
  const dismiss = useSwipeDownDismiss({
    onDismiss: p.onDismiss,
    scrubLockedRef: seekLockedRef,
    onDragChange: p.onScrubChange,
    translateY: p.sheetY,
  });
  const shownRatioValue = shownRatio(scrubRatio, pendingRatio, p.progressRatio);
  const shownPosition = scrubRatio !== null || pendingRatio !== null ? shownRatioValue * p.duration : p.position;
  return (
    <Animated.View
      style={[styles.playerSheet, { transform: [{ translateY: dismiss.translateY }] }]}
      {...dismiss.panHandlers}
    >
      {p.backdrop}
      <View pointerEvents="none" style={styles.sheetGrabber} />
      <View style={styles.playerHead}>
        <Pressable accessibilityRole="button" accessibilityLabel={p.dismissLabel} hitSlop={8} onPress={p.onDismiss} style={styles.circleBtn}>
          <Text style={styles.circleBtnText}>⌄</Text>
        </Pressable>
        <Text style={[styles.worldLabel, styles.playerHeadTitle]} numberOfLines={1} maxFontSizeMultiplier={1.2}>
          ◉ {show.title.toUpperCase()}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Go to ${show.title} show page`}
          hitSlop={8}
          onPress={p.onOpenShow}
          style={({ pressed }) => [styles.showPagePill, pressed && styles.pressed]}
        >
          <Text style={styles.showPagePillText} maxFontSizeMultiplier={1.2}>Show ›</Text>
        </Pressable>
      </View>
      {p.transcriptState === 'ready' ? (
        <View style={styles.playerTitleRow}>
          <CachedArtwork {...episodeArt(show, episode)} style={styles.playerArt} />
          <View style={styles.flex}>
            <Text style={styles.playerTitle} numberOfLines={2}>{episode.title}</Text>
            <Text style={styles.rowSub}>
              {fmtDate(episode.publishedAt)}
              {p.downloaded ? ' · Downloaded' : ' · Streaming'}
              {' · Transcript'}
            </Text>
          </View>
        </View>
      ) : (
        <View style={styles.playerHero}>
          <CachedArtwork {...episodeArt(show, episode)} style={styles.playerHeroArt} />
          <Text style={[styles.playerTitle, styles.playerHeroTitle]} numberOfLines={2}>{episode.title}</Text>
          <Text style={styles.rowSub}>
            {fmtDate(episode.publishedAt)}
            {p.downloaded ? ' · Downloaded' : ' · Streaming'}
          </Text>
        </View>
      )}

      {p.transcriptState === 'ready' && p.transcript ? (
        <>
          <View style={styles.transcriptBar}>
            <Text style={styles.transcriptLabel} maxFontSizeMultiplier={1.2}>TRANSCRIPT</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={p.follow ? 'Stop following transcript' : 'Follow transcript'}
              accessibilityState={{ selected: p.follow }}
              hitSlop={8}
              onPress={() => p.onFollow(!p.follow)}
              style={({ pressed }) => [styles.followPill, p.follow && styles.followPillActive, pressed && styles.pressed]}
            >
              <Text style={[styles.followText, p.follow && styles.followTextActive]} maxFontSizeMultiplier={1.2}>
                {p.follow ? 'Following' : 'Follow'}
              </Text>
            </Pressable>
          </View>
          <ScrollView
            ref={scroll}
            style={styles.flex}
            contentContainerStyle={styles.transcriptScroll}
            showsVerticalScrollIndicator={false}
            onScroll={dismiss.onScroll}
            scrollEventThrottle={16}
            onScrollBeginDrag={() => p.onFollow(false)}
          >
            {p.transcript.map((line, i) => (
              <TranscriptLineRow
                key={`${line.startSec}-${i}`}
                index={i}
                startSec={line.startSec}
                text={line.text}
                speaker={line.speaker && line.speaker !== p.transcript?.[i - 1]?.speaker ? line.speaker : undefined}
                active={i === currentIdx}
                past={i < currentIdx}
                onSeek={onLineSeek}
                onLayoutY={onLineLayout}
              />
            ))}
          </ScrollView>
        </>
      ) : (
        <ScrollView style={styles.flex} contentContainerStyle={styles.notesScroll} showsVerticalScrollIndicator={false} onScroll={dismiss.onScroll} scrollEventThrottle={16}>
          {p.transcriptState === 'loading' ? (
            <View style={styles.stateCard}>
              <ActivityIndicator color={TEAL} />
              <Text style={styles.stateText}>Loading transcript…</Text>
            </View>
          ) : (
            <>
              <Text style={styles.transcriptLabel} maxFontSizeMultiplier={1.2}>EPISODE NOTES</Text>
              <Text style={styles.notes}>
                {episode.description || 'No notes for this episode.'}
              </Text>
              <Text style={styles.noTranscript}>
                No timed transcript in this feed — only some publishers include one.
              </Text>
            </>
          )}
        </ScrollView>
      )}

      <View style={[styles.playerControls, { paddingBottom: 34 + p.bottomInset }]} {...controlsTouchLock(seekLockedRef, p.onScrubChange)}>
        <View
          accessibilityRole="adjustable"
          accessibilityLabel="Seek"
          accessibilityValue={{ text: `${fmtClock(shownPosition)} of ${fmtClock(p.duration)}` }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) => p.onSkip(e.nativeEvent.actionName === 'increment' ? 30 : -15)}
          onLayout={(e) => p.onSeekWidth(e.nativeEvent.layout.width)}
          style={styles.seekHit}
          {...seekPan.panHandlers}
        >
          <View style={styles.seekTrack} pointerEvents="none">
            <View style={[styles.seekFill, { width: `${shownRatioValue * 100}%` }]} />
            <View style={[styles.seekThumb, scrubRatio !== null && styles.seekThumbActive, { left: `${shownRatioValue * 100}%` }]} />
          </View>
        </View>
        <View style={styles.timeRow}>
          <Text style={[styles.timeText, { color: TEAL, fontWeight: '800' }]}>{fmtClock(shownPosition)}</Text>
          <Text style={styles.timeText}>-{fmtClock(Math.max(0, p.duration - shownPosition))}</Text>
        </View>
        <View style={styles.transport}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back 15 seconds" onPress={() => p.onSkip(-15)} style={({ pressed }) => [styles.skipPill, pressed && styles.pressed]}>
            <Text style={styles.skipPillText} maxFontSizeMultiplier={1.2}>−15s</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            hitSlop={12}
            pressRetentionOffset={56}
            accessibilityLabel={p.playing ? 'Pause episode' : 'Play episode'}
            onPress={p.onToggle}
            style={({ pressed }) => [styles.playBtn, pressed && styles.pressed]}
          >
            <PlayGlyph playing={p.playing} color={INK} size={28} />
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="Forward 30 seconds" onPress={() => p.onSkip(30)} style={({ pressed }) => [styles.skipPill, pressed && styles.pressed]}>
            <Text style={styles.skipPillText} maxFontSizeMultiplier={1.2}>+30s</Text>
          </Pressable>
        </View>
        <View style={styles.speedRow}>
          {SPEEDS.map((s) => (
            <Pressable
              key={s}
              accessibilityRole="button"
              accessibilityLabel={`Playback speed ${s} times`}
              accessibilityState={{ selected: p.speed === s }}
              onPress={() => p.onSpeed(s)}
              hitSlop={4}
              style={({ pressed }) => [styles.speedPill, p.speed === s && styles.speedPillActive, pressed && styles.pressed]}
            >
              <Text style={[styles.speedText, p.speed === s && styles.speedTextActive]} maxFontSizeMultiplier={1.15}>{s}×</Text>
            </Pressable>
          ))}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={p.downloaded ? 'Remove download' : 'Download episode for offline'}
            disabled={p.downloading}
            onPress={p.onDownload}
            hitSlop={4}
            style={({ pressed }) => [styles.speedPill, styles.savePill, p.downloaded && styles.speedPillActive, pressed && styles.pressed]}
          >
            {p.downloading ? (
              <ActivityIndicator color={TEAL} size="small" />
            ) : (
              <Text style={[styles.speedText, p.downloaded && styles.speedTextActive]} numberOfLines={1} maxFontSizeMultiplier={1.15}>
                {p.downloaded ? '✓ Saved' : '↓ Save'}
              </Text>
            )}
          </Pressable>
        </View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#080d0c' },
  flex: { flex: 1 },
  pressed: { opacity: 0.7 },
  loadingWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  content: { paddingHorizontal: 20, paddingTop: 54, paddingBottom: 142 },
  worldHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  worldLabel: { color: TEAL, fontSize: 12.5, fontWeight: '800', letterSpacing: 2.6, flexShrink: 1 },
  addWorldPill: {
    minHeight: 36, paddingHorizontal: 13, borderRadius: 999, justifyContent: 'center',
    borderWidth: 1, borderColor: 'rgba(111,211,201,0.5)', backgroundColor: 'rgba(10,20,19,0.5)',
  },
  addWorldPillText: { color: TEAL, fontSize: 13, fontWeight: '800' },
  worldHeadPills: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  resumeWorldPill: {
    minHeight: 36, paddingHorizontal: 13, borderRadius: 999, justifyContent: 'center',
    flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: TEAL,
  },
  resumeWorldPillText: { color: INK, fontSize: 13, fontWeight: '800' },
  title: { color: CREAM, fontSize: 26, fontWeight: '800', letterSpacing: -0.4, marginTop: 4 },
  sub: { color: MUTED, fontSize: 13.5, lineHeight: 19, marginTop: 5, marginBottom: 14 },
  // 5 rows x 56 = 280 card viewport (RECENT_VISIBLE_ROWS=5)
  recentCard: {
    height: 280, borderRadius: 18, borderWidth: 1, borderColor: GLASS_BORDER,
    backgroundColor: '#0a1210', overflow: 'hidden', paddingHorizontal: 10,
  },
  recentEmpty: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    borderRadius: 18, borderWidth: 1, borderColor: GLASS_BORDER,
    backgroundColor: GLASS_BG, paddingHorizontal: 16, minHeight: 56,
  },
  recentScroll: { flex: 1 },
  recentRow: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 56 },
  recentThumb: { width: 44, height: 44, borderRadius: 9, backgroundColor: GLASS_BG },
  playedMark: { color: TEAL, fontSize: 17, fontWeight: '800', width: 24, textAlign: 'center' },
  swipeWrap: { position: 'relative', overflow: 'hidden' },
  swipeReveal: {
    position: 'absolute', top: 0, bottom: 0, left: 0, right: 0,
    justifyContent: 'space-between', alignItems: 'center', flexDirection: 'row', paddingHorizontal: 16,
  },
  swipeRevealDone: { backgroundColor: 'rgba(111,211,201,0.28)' },
  swipeRevealUndo: { backgroundColor: 'rgba(255,244,224,0.16)' },
  swipeRevealText: { color: CREAM, fontSize: 13, fontWeight: '800' },
  swipeRowBg: { backgroundColor: '#0a1210' },
  rowTitlePlayed: { color: 'rgba(255,244,224,0.55)' },
  sectionHead: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 20, marginBottom: 10,
  },
  pasteTitle: { marginTop: 10, marginBottom: 10 },
  sectionTitle: { color: CREAM, fontSize: 17, fontWeight: '800', letterSpacing: -0.2 },
  checkPill: {
    minHeight: 36, paddingHorizontal: 12, borderRadius: 999, justifyContent: 'center',
    borderWidth: 1, borderColor: GLASS_BORDER, backgroundColor: GLASS_BG,
  },
  checkPillText: { color: CREAM, fontSize: 12.5, fontWeight: '700' },
  backBtn: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  backText: { color: TEAL, fontSize: 15, fontWeight: '700' },
  actions: { flexDirection: 'row', gap: 8, marginBottom: 14, flexWrap: 'wrap' },
  actionPill: {
    minHeight: 38, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 999,
    backgroundColor: GLASS_BG, borderWidth: 1, borderColor: GLASS_BORDER,
  },
  actionPillText: { color: CREAM, fontSize: 13, fontWeight: '700' },
  searchWrap: {
    backgroundColor: GLASS_BG, borderWidth: 1, borderColor: GLASS_BORDER,
    borderRadius: 14, paddingHorizontal: 14, marginBottom: 12,
  },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingRight: 8 },
  searchInput: { color: CREAM, fontSize: 15, minHeight: 48 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: GLASS_BORDER,
  },
  episodeRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, paddingHorizontal: 8,
    borderRadius: 14, borderWidth: 1, borderColor: 'transparent',
  },
  episodeRowCurrent: { backgroundColor: 'rgba(111,211,201,0.08)', borderColor: 'rgba(111,211,201,0.35)' },
  rowMain: { flex: 1, minHeight: 48, justifyContent: 'center' },
  rowText: { flex: 1 },
  rowTitle: { color: CREAM, fontSize: 15, fontWeight: '600', lineHeight: 20 },
  rowSub: { color: FAINT, fontSize: 12.5, marginTop: 2 },
  thumb: { width: 52, height: 52, borderRadius: 10, backgroundColor: GLASS_BG },
  addPill: {
    minHeight: 36, justifyContent: 'center', paddingHorizontal: 13, borderRadius: 999,
    backgroundColor: TEAL,
  },
  addPillText: { color: INK, fontSize: 13, fontWeight: '800' },
  downloadPill: {
    width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
    backgroundColor: GLASS_BG, borderWidth: 1, borderColor: GLASS_BORDER,
  },
  downloadPillSaved: { backgroundColor: TEAL, borderColor: TEAL },
  downloadPillText: { color: CREAM, fontSize: 16, fontWeight: '700' },
  downloadPillTextSaved: { color: INK },
  stateCard: {
    backgroundColor: GLASS_BG, borderWidth: 1, borderColor: GLASS_BORDER, borderRadius: 16,
    padding: 16, alignItems: 'center', gap: 10, marginTop: 8,
  },
  stateText: { color: MUTED, fontSize: 14, textAlign: 'center', lineHeight: 20 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  tileArt: {
    borderRadius: 14,
    borderWidth: 1, borderColor: GLASS_BORDER, backgroundColor: GLASS_BG,
  },
  tileArtEmpty: { alignItems: 'center', justifyContent: 'center' },
  tileArtEmptyText: { color: TEAL, fontSize: 34, fontWeight: '800' },
  tileName: { color: CREAM, fontSize: 12, fontWeight: '600', lineHeight: 15, marginTop: 6, minHeight: 30 },
  newBadge: {
    position: 'absolute', top: 8, right: 8, backgroundColor: TEAL,
    borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3,
  },
  newBadgeText: { color: INK, fontSize: 11, fontWeight: '800' },
  newText: { color: TEAL, fontSize: 13, fontWeight: '800', marginTop: 4 },
  showHead: { flexDirection: 'row', gap: 14, alignItems: 'center', marginBottom: 16 },
  showArt: { width: 92, height: 92, borderRadius: 18, backgroundColor: GLASS_BG },
  showTitle: { color: CREAM, fontSize: 21, fontWeight: '800', letterSpacing: -0.3, lineHeight: 25 },
  playerSheet: {
    position: 'absolute', top: SHEET.topInset, left: 0, right: 0, bottom: 0,
    borderTopLeftRadius: SHEET.cornerRadius, borderTopRightRadius: SHEET.cornerRadius,
    borderWidth: 1, borderColor: 'rgba(255,244,224,0.22)', overflow: 'hidden',
    backgroundColor: 'rgba(8,13,12,0.92)',
    shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 24, shadowOffset: { width: 0, height: -6 },
  },
  sheetGrabber: {
    position: 'absolute', top: 8, alignSelf: 'center', width: 40, height: 5,
    borderRadius: 3, backgroundColor: 'rgba(255,244,224,0.38)', zIndex: 2,
  },
  playerHead: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 20, paddingTop: 44, gap: 12,
  },
  circleBtn: {
    width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: GLASS_BORDER, backgroundColor: 'rgba(10,18,17,0.5)',
  },
  playerHeadTitle: { color: TEAL, flex: 1, textAlign: 'center' },
  showPagePill: {
    minHeight: 36, paddingHorizontal: 12, borderRadius: 999, justifyContent: 'center',
    borderWidth: 1, borderColor: 'rgba(111,211,201,0.5)', backgroundColor: 'rgba(10,20,19,0.5)',
  },
  showPagePillText: { color: TEAL, fontSize: 13, fontWeight: '800' },
  circleBtnText: { color: CREAM, fontSize: 20, marginTop: -4 },
  playerTitleRow: {
    flexDirection: 'row', gap: 12, alignItems: 'center',
    paddingHorizontal: 20, marginTop: 14,
  },
  playerHero: { alignItems: 'center', paddingHorizontal: 20, marginTop: 14 },
  playerHeroArt: {
    width: 196, height: 196, borderRadius: 20, backgroundColor: GLASS_BG,
    borderWidth: 1, borderColor: GLASS_BORDER,
  },
  playerHeroTitle: { textAlign: 'center', marginTop: 14 },
  playerArt: { width: 64, height: 64, borderRadius: 14, backgroundColor: GLASS_BG },
  playerTitle: { color: CREAM, fontSize: 17.5, fontWeight: '800', lineHeight: 22 },
  transcriptBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 20, marginTop: 16, marginBottom: 4,
  },
  transcriptLabel: { color: TEAL, fontSize: 11, fontWeight: '800', letterSpacing: 1.6 },
  followPill: {
    minHeight: 34, paddingHorizontal: 12, borderRadius: 999, justifyContent: 'center',
    borderWidth: 1, borderColor: GLASS_BORDER, backgroundColor: GLASS_BG,
  },
  followPillActive: { backgroundColor: TEAL, borderColor: TEAL },
  followText: { color: CREAM, fontSize: 12.5, fontWeight: '700' },
  followTextActive: { color: INK },
  transcriptScroll: { paddingHorizontal: 20, paddingTop: 6, paddingBottom: 16 },
  tLine: {
    flexDirection: 'row', gap: 12, paddingVertical: 9, paddingHorizontal: 10,
    borderRadius: 14, marginHorizontal: -10, minHeight: 44,
  },
  tLineActive: { backgroundColor: 'rgba(111,211,201,0.14)', borderWidth: 1, borderColor: 'rgba(111,211,201,0.4)' },
  tTime: { color: FAINT, fontSize: 12.5, fontWeight: '700', fontVariant: ['tabular-nums'], width: 48, paddingTop: 3 },
  tSpeaker: { color: FAINT, fontSize: 11, fontWeight: '800', letterSpacing: 1.2, textTransform: 'uppercase' },
  tText: { color: 'rgba(255,244,224,0.85)', fontSize: 15.5, lineHeight: 22, marginTop: 2 },
  tTextActive: { color: CREAM, fontWeight: '700' },
  tTextPast: { color: 'rgba(255,244,224,0.55)' },
  notesScroll: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 16 },
  notes: { color: MUTED, fontSize: 14.5, lineHeight: 21, marginTop: 8 },
  noTranscript: { color: FAINT, fontSize: 13, lineHeight: 18, marginTop: 18 },
  playerControls: { paddingHorizontal: 20, paddingBottom: 30, paddingTop: 2 },
  seekHit: { height: 56, justifyContent: 'center', paddingHorizontal: 7 },
  seekTrack: {
    height: 5, borderRadius: 3, backgroundColor: 'rgba(255,244,224,0.22)', justifyContent: 'center',
  },
  seekFill: { height: '100%', borderRadius: 3, backgroundColor: TEAL },
  seekThumb: {
    position: 'absolute', width: 14, height: 14, borderRadius: 7,
    backgroundColor: CREAM, marginLeft: -7,
  },
  seekThumbActive: { width: 20, height: 20, borderRadius: 10, marginLeft: -10, backgroundColor: TEAL },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: -4 },
  timeText: { color: FAINT, fontSize: 12.5, fontVariant: ['tabular-nums'] },
  transport: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 22, marginTop: 10 },
  playBtn: {
    width: 66, height: 66, borderRadius: 33, backgroundColor: TEAL,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: TEAL, shadowOpacity: 0.3, shadowRadius: 22, shadowOffset: { width: 0, height: 8 },
  },
  skipPill: {
    minWidth: 66, minHeight: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center',
    backgroundColor: GLASS_BG, borderWidth: 1, borderColor: GLASS_BORDER,
  },
  skipPillText: { color: CREAM, fontSize: 14, fontWeight: '800' },
  speedRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 6, marginTop: 14 },
  speedPill: {
    flex: 1, minHeight: 40, borderRadius: 999, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: GLASS_BORDER, backgroundColor: GLASS_BG, paddingHorizontal: 2,
  },
  speedPillActive: { backgroundColor: TEAL, borderColor: TEAL },
  speedText: { color: CREAM, fontSize: 12.5, fontWeight: '700' },
  speedTextActive: { color: INK },
  savePill: { flex: 1.5 },
});
