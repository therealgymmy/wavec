import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { BlurView } from 'expo-blur';
import { LinearGradient } from 'expo-linear-gradient';
import { StatusBar } from 'expo-status-bar';
import type { ConnectionStatus, LibraryPlaylist, Track } from '../types';
import fallbackArtwork from '../../assets/artwork.png';
import { WAVEFORM_BARS120 } from './waveformPeaks';
import { controlsTouchLock, useSwipeDownDismiss } from './useSwipeDownDismiss';
import { beginPlan, settlePlan } from '../logic/sidebar';
import { seekHoldClears, shownRatio } from '../logic/seek';
import { loadSwipeHintSeen, saveSwipeHintSeen } from '../persist';
import { logEvent, trackEvent } from '../diagnostics';
import {
  PodcastView,
  type PodcastControls,
  type PodcastNowPlaying,
  type PodcastScreenKind,
} from '../podcast/PodcastView';
import { dockKindFor } from '../logic/playback';
import { SHEET } from '../logic/sheet';
import { formatPublishedDate, resolvePlaylists, type ResolvedPlaylist } from '../logic/playlists';
import { ScrollingTitle } from './ScrollingTitle';
import { downloadAllLabel, downloadedInLibraryCount, tracksToDownload } from '../logic/libraryDownloads';
import { waveformBars, displayBars, waveformBarColor, WAVEFORM_PLAYHEAD_STYLE } from '../logic/waveform';
import { CachedArtwork } from './CachedArtwork';
import { musicArtworkCacheId } from '../logic/artworkCache';
import {
  headerCollapseCap, headerCollapseProgress, headerExpandedViewportHeight,
  HEADER_COLLAPSE_DISTANCE, HEADER_COLLAPSED_ART,
  HEADER_WAVEFORM_COLLAPSED, HEADER_WAVEFORM_EXPANDED,
} from '../logic/playerHeader';

/**
 * Option C — Swipe worlds (the chosen design, Dec 19 2026). Two full-bleed
 * worlds, horizontal paging: Music (orange) <-> Podcasts (teal), dark
 * and artwork-forward, content flowing under one liquid-glass dock.
 * Discoverability without stealing width (Dec 19 screenshot
 * review): no permanent edge peek, no separate dots pill. A first-run
 * hint dismisses after the first swipe, a slim label appears only
 * mid-swipe, and Music|Podcasts live as a quiet row inside the dock.
 * Queues never mix: the dock shows whichever queue is playing (or the
 * current world's queue when paused), music plays the music queue with
 * the SoundCloud-style waveform player, podcasts play in their own
 * player with synced transcript when the feed carries one.
 */

export type LoopMode = 'all' | 'single' | 'none';
export type LibraryState = 'loading' | 'unconfigured' | 'ready' | 'offline' | 'error';

export interface SwipeWorldsProps {
  // Music playback
  current: Track | undefined;
  playing: boolean;
  currentTime: number;
  duration: number;
  queue: Track[];
  shuffleOn: boolean;
  loopMode: LoopMode;
  onToggle: (source: string) => void;
  onNext: () => void;
  onPrevious: () => void;
  onSeek: (seconds: number) => void;
  onShuffle: (enabled: boolean) => void;
  onCycleLoop: () => void;
  onPlayList: (list: Track[], index: number, context?: string, playlistId?: string) => void;
  onSkipQueue: (track: Track) => void;
  // Library
  libraryTracks: Track[];
  playlists: LibraryPlaylist[];
  importedTracks: Track[];
  seedTracks: Track[];
  libraryState: LibraryState;
  libraryError: string | null;
  downloadedIds: Set<string>;
  downloadingAll: boolean;
  downloadProgress: { done: number; total: number } | null;
  importing: boolean;
  refreshing: boolean;
  onDownloadAll: () => void;
  onDownloadTracks: (tracks: Track[]) => void;
  onImport: () => void;
  onRefreshLibrary: () => void;
  onDeleteImport: (track: Track) => void;
  // Shell
  connStatus: ConnectionStatus;
  onOpenSettings: () => void;
  notice: string | null;
  setNotice: (msg: string) => void;
  versionLabel: string;
  ensureAudioSession: () => Promise<boolean>;
  onPodcastPlaying: () => void;
  podcastControlsRef: React.MutableRefObject<PodcastControls | null>;
  navRequest: { target: string; nonce: number } | null;
}

const CREAM = '#fff4e0';
const INK = '#241407';
const MUTED = 'rgba(255,244,224,0.82)';
const FAINT = 'rgba(255,244,224,0.72)';
const ACCENT = '#ff5a76'; // vibrant coral-pink (Dec 19: away from muddy brown/orange)
const ORANGE = '#ff4d6d'; // saturated music accent, distinct from podcast teal
const TEAL = '#6fd3c9';
const BORDER = 'rgba(255,244,224,0.14)';
const GLASS_BG = 'rgba(255,244,224,0.07)';

/** Track artwork from the persistent disk cache (Dec 20, 2026):
 *  keyed by track id, paints synchronously offline, cat fallback on
 *  a miss. Never points Image at the expiring signed URL. */
function TrackArt({ track, style }: { track: Track | undefined; style?: object }) {
  return (
    <CachedArtwork
      cacheId={track ? musicArtworkCacheId(track) : undefined}
      remoteUrl={track?.artworkUrl}
      fallback={fallbackArtwork}
      style={style}
    />
  );
}

/** Album art with edges faded into the gradient backdrop (Dec 19, 2026):
 * four gradient veils melt the sharp art's edges into the purple
 * backdrop — no hard rectangle, no frame. The sharp art itself stays centered
 * and capped at 288pt; the blurred backdrop behind stays recognizable. */
function FadedArt({
  track,
  size,
  radius = 24,
  style,
}: {
  track: Track | undefined;
  size: number;
  radius?: number;
  style?: object;
}) {
  const fade = Math.round(size * 0.18);
  const veil = { position: 'absolute' as const, pointerEvents: 'none' as const };
  return (
    <View style={[{ width: size, height: size, alignSelf: 'center' }, style]}>
      <View style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: 'hidden' }]}>
        <TrackArt track={track} style={{ width: size, height: size }} />
        <LinearGradient
          colors={['rgba(43,16,84,0.62)', 'rgba(43,16,84,0)']}
          style={{ ...veil, top: 0, left: 0, right: 0, height: fade }}
        />
        <LinearGradient
          colors={['rgba(18,8,31,0)', 'rgba(18,8,31,0.72)']}
          style={{ ...veil, bottom: 0, left: 0, right: 0, height: fade }}
        />
        <LinearGradient
          colors={['rgba(42,15,74,0.55)', 'rgba(42,15,74,0)']}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={{ ...veil, top: 0, bottom: 0, left: 0, width: fade }}
        />
        <LinearGradient
          colors={['rgba(42,15,74,0)', 'rgba(42,15,74,0.55)']}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={{ ...veil, top: 0, bottom: 0, right: 0, width: fade }}
        />
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { borderRadius: radius, borderWidth: 1, borderColor: 'rgba(255,244,224,0.10)' },
          ]}
        />
      </View>
    </View>
  );
}

function fmt(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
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

/** Sidebar label + glass chevron pointing toward the other world
 * (Dec 19, 2026, round-2 correction): Podcasts lives to the
 * right, so the right panel's chevron points right; Music lives to
 * the left, so the left panel's chevron points left. */
function PeekLabel({ label, color, dir }: { label: string; color: string; dir: 'left' | 'right' }) {
  return (
    <View style={{ alignItems: 'center', gap: 18 }}>
      {/* Plain translucent disc, not BlurView: a blur surface
          mounting/animating mid-swipe costs frames (Dec 19 jank). */}
      <View
        style={{
          width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center',
          borderWidth: 1, borderColor: 'rgba(255,244,224,0.28)',
          backgroundColor: 'rgba(255,244,224,0.12)',
        }}
      >
        <View
          style={{
            width: 11, height: 11,
            borderTopWidth: 2.5, borderRightWidth: 2.5, borderColor: color,
            transform: [{ rotate: dir === 'left' ? '-135deg' : '45deg' }],
            marginLeft: dir === 'left' ? 4 : -4,
          }}
        />
      </View>
      <View style={{ height: 170, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={[s.peekText, { color }]} maxFontSizeMultiplier={1.15}>{label}</Text>
      </View>
    </View>
  );
}

type SidebarSide = 'left' | 'right';
interface SidebarController {
  begin: (originWorld: number, frac: number) => void;
  settle: (changed: boolean, landedWorld: number, frac: number) => void;
}

/**
 * THE sidebar — exactly one panel node, ever, showing the world you
 * are scrolling TO (Dec 19, 2026 exact spec):
 *   Music (left world):  swipe left  -> Podcasts bar, right side.
 *                        swipe right -> nothing beyond, no bar.
 *   Podcasts (right):    swipe right -> Music bar, left side.
 *                        swipe left  -> nothing beyond, no bar.
 * The old code mounted left+right panels with identical opacity
 * (both bars all swipe) plus a third linger panel on landing
 * (both -> none -> one). Here the one bar's side is fixed by the
 * origin world for the whole swipe — no midpoint flip — and its
 * opacity/slide are tied to the pager offset on the native driver
 * (Animated.event on scrollX): it rises as you swipe toward the
 * other world, falls as you swipe back, and is 0 beyond the edge.
 * On landing the destination bar fades/slides out, the same panel
 * swaps side/label/chevron at opacity 0, and returns as a gentle
 * opposite-world reminder on the way-back edge: starting the
 * moment the world settles (no gap — landing on Music the
 * destination bar is already offset-invisible, so the side swap
 * is immediate; landing on Podcasts it fades in 180ms), it
 * GLIDES in continuously from fully off-edge to only ~65% of
 * its width (lingerAnim peaks at 0.65, driving opacity+slide)
 * over 0.75s ease-in-out (quad — cubic slow start read as lag) (slow start — an ease-out fast start
 * read as popping out of nowhere, Dec 19, 2026), then
 * IMMEDIATELY glides back out over 0.95s ease-in-out — no
 * pause/hold at the peak, ~1.7s total (1.4+1.6s after a 450ms
 * handoff read as taking too long after settling, the user Dec
 * 19 2026). Tappable while shown. One bar at
 * every frame, never two.
 * Side/phase state lives here so flips re-render only this panel.
 */
const WorldSidebar = memo(function WorldSidebar({
  scrollX,
  width,
  controllerRef,
  onTap,
}: {
  scrollX: Animated.Value;
  width: number;
  controllerRef: React.MutableRefObject<SidebarController | null>;
  onTap: (side: SidebarSide) => void;
}) {
  // Single-envelope-owner state machine (Dec 19, 2026, popup
  // still intermittent on 04ac338). The previous union-of-envelopes
  // design had three pop paths, all from a value being read in a
  // state it was not written for:
  //  1. settle() FLIPPED sideRef assuming it held the destination
  //     bar. An interrupted settle (grabbed mid-handoff, swiped
  //     back, landed origin) flipped to the wrong side, whose
  //     offset factor at that endpoint is 1 -> full bar instantly,
  //     then glide-out. Fix: reminder side is DERIVED from the
  //     landed world, never flipped.
  //  2. begin() mid-handoff swapped side while the new side's
  //     offset factor was already >0 and reset handoffAnim to 1
  //     -> visible jumped 0 -> offset factor. Fix: after any side
  //     swap handoffAnim restarts at 0 and ramps to 1, so the
  //     offset factor is always revealed gradually.
  //  3. The reminder glide started in the same tick as the side
  //     setState; if that render committed late (heavy world
  //     mount on landing), the first frame with the new side
  //     already had lingerAnim advanced -> bar appeared partway
  //     in with no glide. Fix: the glide starts in an effect
  //     AFTER the reminder mode/side render commits, envelope
  //     pinned at 0 until then.
  // Mode gates which envelope may show the bar: reminder/fading
  // read ONLY lingerAnim (offset factor ignored, so a stale side
  // or non-endpoint scroll can never pop it); handoff reads only
  // the offset factor; swipe reads the union so grabbing the
  // reminder mid-glide hands off continuously. Panel is always
  // mounted (opacity 0 at rest) so a begin() during a fast swipe
  // never waits on a mount render. Every transition is logged to
  // diagnostics (rides state reports) so a phone recurrence is
  // attributable instead of guessed at.
  type Mode = 'hidden' | 'swipe' | 'handoff' | 'reminder' | 'fading';
  const [side, setSide] = useState<SidebarSide>('right');
  const [mode, setMode] = useState<Mode>('hidden');
  const sideRef = useRef<SidebarSide>('right');
  const modeRef = useRef<Mode>('hidden');
  const generationRef = useRef(0);
  const handoffAnim = useRef(new Animated.Value(1)).current;
  const lingerAnim = useRef(new Animated.Value(0)).current;
  const animRef = useRef<Animated.CompositeAnimation | null>(null);
  const tappable = mode === 'reminder';

  const transition = useCallback((nextMode: Mode, nextSide: SidebarSide, why: string, frac: number) => {
    modeRef.current = nextMode;
    sideRef.current = nextSide;
    setMode(nextMode);
    setSide(nextSide);
    logEvent('sidebar', `${why} mode=${nextMode} side=${nextSide} frac=${frac.toFixed(3)} gen=${generationRef.current}`);
  }, []);

  const begin = useCallback(
    (originWorld: number, frac: number) => {
      ++generationRef.current;
      const plan = beginPlan(sideRef.current, originWorld, frac);
      const destSide: SidebarSide = plan.side;
      animRef.current?.stop();
      // Missing mid-swipe bar (Dec 19, 2026): the old
      // mid-handoff path faded out 100ms, swapped side, then
      // ramped 180ms — a fast swipe was over before the bar
      // appeared. Swap IMMEDIATELY. At an endpoint the dest
      // offset factor is ~0, so handoffAnim=1 reveals nothing
      // instantly and the native-driver offset grows the bar
      // with the swipe, no render commit needed (visible graph
      // is always the union, below). Only a mid-pager grab
      // (dest offset already high) ramps, to avoid a pop.
      const destOffset = plan.destOffset;
      const swapped = plan.swapped;
      transition('swipe', destSide, swapped ? 'begin-swap-immediate' : 'begin', frac);
      if (swapped) {
        lingerAnim.setValue(0);
        if (plan.handoff === 'one') {
          handoffAnim.setValue(1);
        } else {
          handoffAnim.setValue(0);
          animRef.current = Animated.timing(handoffAnim, {
            toValue: 1, duration: 120, easing: Easing.inOut(Easing.quad), useNativeDriver: true,
          });
          animRef.current.start();
        }
      } else {
        handoffAnim.setValue(1);
        // Linger envelope hands off to the offset factor as the
        // swipe moves; abort settle finishes the fade.
        animRef.current = Animated.timing(lingerAnim, {
          toValue: 0, duration: 700, easing: Easing.inOut(Easing.cubic), useNativeDriver: true,
        });
        animRef.current.start();
      }
    },
    [handoffAnim, lingerAnim, transition],
  );

  const settle = useCallback(
    (changed: boolean, landedWorld: number, frac: number) => {
      // Never early-return on reminder/handoff (dropped settle
      // popped the reminder, Dec 19, 2026). Reminder side
      // derives from the landed world (pop path 1): Music ->
      // Podcasts bar right, Podcasts -> Music bar left.
      const gen = ++generationRef.current;
      animRef.current?.stop();
      const sPlan = settlePlan(changed, landedWorld, sideRef.current);
      if (!changed) {
        // Aborted swipe: at the endpoint the offset factor is 0,
        // so fading the linger envelope alone is continuous.
        handoffAnim.setValue(0);
        transition(sPlan.mode, sPlan.side, 'settle-abort', frac);
        animRef.current = Animated.timing(lingerAnim, {
          toValue: 0, duration: 250, easing: Easing.out(Easing.cubic), useNativeDriver: true,
        });
        animRef.current.start(({ finished }) => {
          if (!finished || gen !== generationRef.current) return;
          transition('hidden', sideRef.current, 'hidden', frac);
        });
        return;
      }
      const reminderSide: SidebarSide = landedWorld === 0 ? 'right' : 'left';
      lingerAnim.setValue(0);
      if (landedWorld === 0) {
        // Landing on Music: destination bar already offset-
        // invisible; reminder starts at settle, no dead handoff.
        // handoffAnim=0: reminder reads lingerAnim only via the
        // always-union graph, offset can never pop it.
        handoffAnim.setValue(0);
        transition('reminder', reminderSide, 'settle-reminder', frac);
      } else {
        // Landing on Podcasts: destination bar still offset-
        // visible; fade it out 150ms in handoff mode (offset
        // envelope only), then reminder mode. If interrupted,
        // begin()/settle() generation-bump kills this callback.
        transition('handoff', 'right', 'settle-handoff', frac);
        animRef.current = Animated.timing(handoffAnim, {
          toValue: 0, duration: 150, easing: Easing.inOut(Easing.cubic), useNativeDriver: true,
        });
        animRef.current.start(({ finished }) => {
          if (!finished || gen !== generationRef.current) return;
          lingerAnim.setValue(0);
          handoffAnim.setValue(0);
          transition('reminder', reminderSide, 'settle-reminder', frac);
        });
      }
    },
    [handoffAnim, lingerAnim, transition],
  );

  // Reminder glide starts only after the reminder mode/side
  // render has committed (pop path 3): envelope is 0 in that
  // first frame by construction, whatever JS jank preceded it.
  useEffect(() => {
    if (mode !== 'reminder') return;
    const gen = generationRef.current;
    lingerAnim.setValue(0);
    const anim = Animated.sequence([
      Animated.timing(lingerAnim, { toValue: 0.65, duration: 750, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      Animated.timing(lingerAnim, { toValue: 0, duration: 950, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
    ]);
    animRef.current = anim;
    logEvent('sidebar', `reminder-glide-start side=${sideRef.current} gen=${gen}`);
    anim.start(({ finished }) => {
      if (!finished || gen !== generationRef.current) return;
      transition('hidden', sideRef.current, 'reminder-done', -1);
    });
    return () => anim.stop();
  }, [mode, side, lingerAnim, transition]);

  useEffect(() => {
    controllerRef.current = { begin, settle };
    return () => {
      animRef.current?.stop();
      if (controllerRef.current?.begin === begin) controllerRef.current = null;
    };
  }, [controllerRef, begin, settle]);

  // Offset factor: 0 at the origin edge (and beyond it — swipe
  // past the last world shows nothing), 1 once swiped 8% toward
  // the other world, 1 all the way to landing. No midpoint flip.
  // Memoized per side/mode: recreating the native animated graph
  // every render can flicker a frame at a stale value.
  const visible = useMemo(() => {
    const offsetVisible =
      side === 'right'
        ? scrollX.interpolate({
            inputRange: [0, width * 0.08, width],
            outputRange: [0, 1, 1],
            extrapolate: 'clamp',
          })
        : scrollX.interpolate({
            inputRange: [0, width * 0.92, width],
            outputRange: [1, 1, 0],
            extrapolate: 'clamp',
          });
    const offsetShown = Animated.multiply(handoffAnim, offsetVisible);
    // ALWAYS the union graph, never mode-swapped (missing
    // mid-swipe bar, Dec 19, 2026): mode-gating meant the
    // bar only appeared after the begin() render committed —
    // JS jank + a fast swipe = swipe over before the graph
    // switched, no bar at all. Envelope ownership is via
    // handoffAnim instead: 1 in swipe/handoff, 0 in
    // reminder/fading/hidden, so offset still cannot pop the
    // reminder, and the native-driver offset shows the bar
    // from the first scroll frame with no commit needed.
    return Animated.add(
      offsetShown,
      Animated.multiply(lingerAnim, Animated.subtract(1, offsetShown)),
    );
  }, [side, mode, scrollX, width, handoffAnim, lingerAnim]);
  const translateX = useMemo(
    () => Animated.multiply(Animated.subtract(1, visible), side === 'left' ? -64 : 64),
    [visible, side],
  );
  return (
    <Animated.View
      pointerEvents={tappable ? 'auto' : 'none'}
      accessibilityElementsHidden={!tappable}
      importantForAccessibility={tappable ? 'auto' : 'no-hide-descendants'}
      style={[
        s.peekPanel,
        side === 'left' ? s.peekLeft : s.peekRight,
        { opacity: visible, transform: [{ translateX }] },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Go to ${side === 'left' ? 'Music' : 'Podcasts'}`}
        disabled={!tappable}
        onPress={() => onTap(side)}
        style={s.lingerTap}
      >
        <PeekLabel
          label={side === 'left' ? '♫ MUSIC' : '◉ PODCASTS'}
          color={side === 'left' ? ACCENT : TEAL}
          dir={side}
        />
      </Pressable>
    </Animated.View>
  );
});

function SkipGlyph({ dir, color, size = 22 }: { dir: 'left' | 'right'; color: string; size?: number }) {
  const bar = <View style={{ width: 3.5, height: size * 0.95, borderRadius: 2, backgroundColor: color }} />;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
      {dir === 'left' ? bar : null}
      <View
        style={{
          width: 0, height: 0,
          borderTopWidth: size / 2, borderBottomWidth: size / 2,
          borderTopColor: 'transparent', borderBottomColor: 'transparent',
          ...(dir === 'right'
            ? { borderLeftWidth: size * 0.86, borderLeftColor: color }
            : { borderRightWidth: size * 0.86, borderRightColor: color }),
        }}
      />
      {dir === 'right' ? bar : null}
    </View>
  );
}

function ShuffleGlyph({ color }: { color: string }) {
  // Two crossing arrows (round-2 audit: old glyph read as ">>").
  return (
    <View style={s.shuffleGlyphWrap}>
      <View style={[s.shuffleLine, s.shuffleLineA, { backgroundColor: color }]} />
      <View style={[s.shuffleLine, s.shuffleLineB, { backgroundColor: color }]} />
      <View style={[s.shuffleHead, s.shuffleHeadTop, { borderLeftColor: color }]} />
      <View style={[s.shuffleHead, s.shuffleHeadBottom, { borderLeftColor: color }]} />
    </View>
  );
}

function RepeatGlyph({ color, single }: { color: string; single: boolean }) {
  return (
    <View style={s.repeatGlyphWrap}>
      <View style={[s.repeatRing, { borderColor: color }]} />
      <View style={s.repeatArrow}>
        <View
          style={{
            width: 0, height: 0,
            borderTopWidth: 4.5, borderBottomWidth: 4.5,
            borderTopColor: 'transparent', borderBottomColor: 'transparent',
            borderLeftWidth: 7.7, borderLeftColor: color,
          }}
        />
      </View>
      {single ? <Text style={[s.repeatOne, { color }]}>1</Text> : null}
    </View>
  );
}

/** Full-bleed music backdrop: the track's own artwork, or a clean orange
 * gradient when it has none (bundled seeds) — never another world's art. */
function MusicBackdrop({ track, blurRadius = 0 }: { track: Track | undefined; blurRadius?: number }) {
  // Cached art paints even when the signed URL was stripped on
  // restore (artworkUrl undefined) — identity is the track id.
  return (
    <>
      <LinearGradient
        colors={['#5b21b6', '#9d174d', '#12081f']}
        locations={[0, 0.55, 1]}
        style={StyleSheet.absoluteFill}
      />
      <CachedArtwork
        cacheId={track ? musicArtworkCacheId(track) : undefined}
        remoteUrl={track?.artworkUrl}
        style={[StyleSheet.absoluteFill, { opacity: 0.85 }]}
        blurRadius={Math.min(Math.max(blurRadius, 4), 8)} // light blur: art still recognizable, not mud (Dec 19)
      />
      <LinearGradient
        colors={['rgba(88,28,135,0.08)', 'rgba(190,24,93,0.14)', 'rgba(10,4,20,0.92)']}
        locations={[0, 0.5, 1]}
        style={StyleSheet.absoluteFill}
      />
    </>
  );
}

function statusPill(status: ConnectionStatus): { label: string; dot: string } {
  switch (status) {
    case 'connected': return { label: 'Connected', dot: '#8fd18b' };
    case 'connecting': return { label: 'Connecting', dot: '#f0b24a' };
    case 'polling': return { label: 'Reconnecting', dot: '#f0b24a' };
    case 'offline': return { label: 'Offline', dot: '#e06c5a' };
    default: return { label: 'Local', dot: 'rgba(255,244,224,0.55)' };
  }
}

type MusicScreen = 'home' | 'library' | 'player';

export default function SwipeWorlds(p: SwipeWorldsProps) {
  const { width, height } = useWindowDimensions();
  const [world, setWorld] = useState(0);
  const [musicScreen, setMusicScreen] = useState<MusicScreen>('home');
  // Shared sheet drag value: player translates, home behind scales/dims.
  const musicSheetY = useRef(new Animated.Value(0)).current;
  const openMusicPlayer = useCallback(() => {
    musicSheetY.setValue(0);
    setMusicScreen('player');
  }, [musicSheetY]);
  const [podcastScreen, setPodcastScreen] = useState<PodcastScreenKind>('library');
  // Screen/world/player telemetry: one event per settled screen
  // change (player open/close included), never per swipe frame.
  const prevScreenRef = useRef<string | null>(null);
  useEffect(() => {
    const screen = world === 0 ? `music-${musicScreen}` : `podcast-${podcastScreen}`;
    if (prevScreenRef.current !== screen) {
      const from = prevScreenRef.current;
      prevScreenRef.current = screen;
      if (from !== null) {
        trackEvent('screen.view', {
          screen, outcome: 'observed',
          props: { world: world === 0 ? 'music' : 'podcasts', fromScreen: from, toScreen: screen },
        });
      }
    }
  }, [world, musicScreen, podcastScreen]);
  const [hintSeen, setHintSeen] = useState(true); // until loaded; no flash
  const [podcastNow, setPodcastNow] = useState<PodcastNowPlaying | null>(null);
  // Gesture arbitration (Dec 19): waveform scrub / rail scroll /
  // podcast seek must never page worlds. Interactive horizontal
  // surfaces lock the pager for the duration of the touch.
  const [pagerLocked, setPagerLocked] = useState(false);
  const pager = useRef<any>(null);
  // Pager offset on the native driver (Animated.event below): the
  // single WorldSidebar is driven from this, so no JS setValue and
  // no setState run per scroll frame (Dec 19 swipe jank).
  const scrollX = useRef(new Animated.Value(0)).current;
  const sidebarRef = useRef<SidebarController | null>(null);
  const settledWorldRef = useRef(0);
  const swipingRef = useRef(false);
  const fracRef = useRef(0);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleSettleCheckRef = useRef<() => void>(() => {});
  // Round-2 perf: podcast world (subscribed shows + episode cache parse)
  // mounts after first paint, not on the launch path. Visiting the
  // world mounts it immediately. Ref guard: mount once, never a
  // setState attempt per scroll event.
  const [podcastMounted, setPodcastMounted] = useState(false);
  const podcastMountedRef = useRef(false);
  const mountPodcast = useCallback(() => {
    if (podcastMountedRef.current) return;
    podcastMountedRef.current = true;
    setPodcastMounted(true);
  }, []);
  useEffect(() => {
    const t = setTimeout(mountPodcast, 1200);
    return () => clearTimeout(t);
  }, [mountPodcast]);
  useEffect(() => () => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
  }, []);

  useEffect(() => {
    void loadSwipeHintSeen().then(setHintSeen);
  }, []);

  const dismissHint = useCallback(() => {
    setHintSeen((seen) => {
      if (!seen) void saveSwipeHintSeen();
      return true;
    });
  }, []);

  const goWorld = useCallback(
    (w: number) => {
      // settledWorldRef stays at the origin until landing, so a tap
      // on the linger bar counts as a world change and the same bar
      // lingers on the new world's way-back edge.
      if (w !== settledWorldRef.current) {
        swipingRef.current = true;
        sidebarRef.current?.begin(settledWorldRef.current, fracRef.current);
      }
      setWorld(w);
      dismissHint();
      if (w === 1) mountPodcast();
      pager.current?.scrollTo({ x: w * width, animated: true });
    },
    [width, dismissHint, mountPodcast],
  );

  // Origin for a drag: nearest endpoint when at one (immune to
  // a stale settledWorldRef from a dropped settle), else the
  // settled world for a mid-pager grab.
  const originWorld = useCallback(() => {
    const f = fracRef.current;
    if (f <= 0.02) return 0;
    if (f >= 0.98) return 1;
    return settledWorldRef.current;
  }, []);

  const onSidebarTap = useCallback(
    (side: SidebarSide) => goWorld(side === 'left' ? 0 : 1),
    [goWorld],
  );

  // Landing, from momentum end or the settle detector below
  // (programmatic scrollTo does not reliably fire momentum end).
  // Duplicate signals for one landing are ignored.
  const settleWorld = useCallback(
    (w: number, eventFrac?: number) => {
      // Momentum-end carries the exact landing offset; fracRef
      // can lag a throttled scroll frame (0.97 at Podcasts).
      // Trusting fracRef there dropped the settle entirely:
      // settledWorldRef stayed stale, so the NEXT swipe began
      // with the wrong origin/side and its bar never appeared
      // on the expected edge (Dec 19, 2026).
      if (eventFrac !== undefined) fracRef.current = eventFrac;
      // Endpoint guard (intermittent pop): momentum-end can fire
      // mid-pager on programmatic/interrupted scrolls. Settling
      // there swaps the reminder side while its offset factor is
      // still 1, so the bar pops in full with no glide-in, then
      // glides out. Only settle at an actual endpoint; the scroll
      // listener's settle check fires when we truly land.
      const f = fracRef.current;
      if (swipingRef.current && f > 0.002 && f < 0.998) {
        scheduleSettleCheckRef.current();
        return;
      }
      const changed = w !== settledWorldRef.current;
      if (!changed && !swipingRef.current) return;
      swipingRef.current = false;
      if (settleTimer.current) {
        clearTimeout(settleTimer.current);
        settleTimer.current = null;
      }
      if (changed) dismissHint();
      settledWorldRef.current = w;
      setWorld(w);
      sidebarRef.current?.settle(changed, w, fracRef.current);
    },
    [dismissHint],
  );

  // At an endpoint: if still there in 16ms, we landed (covers slow
  // snaps, programmatic scrolls, and touch-release with no movement,
  // where momentum end may never fire).
  const scheduleSettleCheck = useCallback(() => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = null;
      const f = fracRef.current;
      if (swipingRef.current && (f <= 0.1 || f >= 0.9)) {
        settleWorld(Math.round(f));
      }
    }, 16);
  }, [settleWorld]);
  scheduleSettleCheckRef.current = scheduleSettleCheck;

  // Native-driver pager offset; the JS listener only does threshold
  // checks (mount podcasts once, begin/settle transitions) — no
  // per-frame setState, no per-frame re-render of either world.
  const onPagerScroll = useMemo(
    () =>
      Animated.event(
        [{ nativeEvent: { contentOffset: { x: scrollX } } }],
        {
          useNativeDriver: true,
          listener: (e: { nativeEvent: { contentOffset: { x: number } } }) => {
            const frac = e.nativeEvent.contentOffset.x / width;
            fracRef.current = frac;
            if (frac > 0.02) mountPodcast();
            if (frac > 0.001 && frac < 0.999) {
              if (settleTimer.current) {
                clearTimeout(settleTimer.current);
                settleTimer.current = null;
              }
              if (!swipingRef.current) {
                swipingRef.current = true;
                sidebarRef.current?.begin(originWorld(), fracRef.current);
              }
            } else if (swipingRef.current && (frac <= 0.001 || frac >= 0.999)) {
              scheduleSettleCheck();
            }
          },
        },
      ),
    [scrollX, width, mountPodcast, scheduleSettleCheck, originWorld],
  );

  // External navigation (deep links / remote commands / simulator file).
  const navDone = useRef(0);
  useEffect(() => {
    if (!p.navRequest || navDone.current === p.navRequest.nonce) return;
    navDone.current = p.navRequest.nonce;
    const t = p.navRequest.target;
    if (t === 'music') { setMusicScreen('home'); goWorld(0); }
    else if (t === 'library') { setMusicScreen('library'); goWorld(0); }
    else if (t === 'player') { openMusicPlayer(); goWorld(0); }
    else if (t.startsWith('podcast')) goWorld(1);
  }, [p.navRequest, goWorld, openMusicPlayer]);

  const onPodcastScreen = useCallback((kind: PodcastScreenKind) => setPodcastScreen(kind), []);
  const onNowPlaying = useCallback((now: PodcastNowPlaying | null) => {
    setPodcastNow((prev) => {
      if (
        prev?.episodeTitle === now?.episodeTitle &&
        prev?.playing === now?.playing &&
        prev?.speed === now?.speed &&
        Math.round(prev?.position ?? -1) === Math.round(now?.position ?? -1)
      ) return prev;
      return now;
    });
  }, []);

  const atWorldHome =
    (world === 0 && musicScreen === 'home') || (world === 1 && podcastScreen === 'library');
  // Dock shows whichever queue is playing; paused, the current world's.
  const dockKind = dockKindFor({
    podcastPlaying: !!podcastNow?.playing,
    musicPlaying: p.playing,
    world,
    hasPodcast: !!podcastNow,
  });
  // Hide the dock only when its own full player is already on screen.
  const dockHidden =
    (dockKind === 'music' && world === 0 && musicScreen === 'player') ||
    (dockKind === 'podcast' && world === 1 && podcastScreen === 'player');

  const pill = statusPill(p.connStatus);
  const hero = p.current ?? p.libraryTracks[0] ?? p.seedTracks[0];
  const heroSize = Math.min(width - 84, 288, Math.max(180, height - 560));
  const progress = p.duration > 0 ? Math.min(1, p.currentTime / p.duration) : 0;

  return (
    <View style={s.root}>
      <StatusBar style="light" />
      <Animated.ScrollView
        ref={pager}
        horizontal
        pagingEnabled
        directionalLockEnabled
        scrollEnabled={!pagerLocked}
        showsHorizontalScrollIndicator={false}
        scrollEventThrottle={16}
        onScroll={onPagerScroll}
        onScrollBeginDrag={() => {
          swipingRef.current = true;
          sidebarRef.current?.begin(originWorld(), fracRef.current);
        }}
        onScrollEndDrag={() => {
          const f = fracRef.current;
          if (f <= 0.001 || f >= 0.999) scheduleSettleCheck();
        }}
        onMomentumScrollEnd={(e) => {
          settleWorld(Math.round(e.nativeEvent.contentOffset.x / width), e.nativeEvent.contentOffset.x / width);
        }}
      >
        {/* ============ Music world ============ */}
        <View style={{ width, height }}>
          {/* Home stays mounted under the now-playing sheet (the user
              Dec 19 2026): dragging the sheet down reveals home
              scaled/dimmed like a native iOS sheet, never black. */}
          <Animated.View
            style={[
              s.flex,
              musicScreen === 'player' && {
                borderRadius: SHEET.cornerRadius,
                overflow: 'hidden',
                transform: [{
                  scale: musicSheetY.interpolate({
                    inputRange: [0, SHEET.revealDistance],
                    outputRange: [SHEET.backdropScale, 1],
                    extrapolate: 'clamp',
                  }),
                }],
              },
            ]}
          >
          {musicScreen === 'library' ? (
            <MusicLibrary p={p} onBack={() => setMusicScreen('home')} onOpenPlayer={() => openMusicPlayer()} />
          ) : (
            <View style={s.flex}>
              <MusicBackdrop track={hero} blurRadius={6} />
              <LinearGradient
                colors={['rgba(20,6,32,0.42)', 'rgba(20,6,32,0.02)', 'rgba(10,4,20,0.94)']}
                locations={[0, 0.45, 1]}
                style={StyleSheet.absoluteFill}
              />
              <View style={s.cTop}>
                <Text style={s.cWorldLabel} maxFontSizeMultiplier={1.2}>♫ MUSIC</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Backend: ${pill.label}. Open backend settings`}
                  onPress={p.onOpenSettings}
                  hitSlop={8}
                  style={({ pressed }) => pressed && s.pressed}
                >
                  <BlurView
                    intensity={40}
                    tint="systemThinMaterialDark"
                    style={s.statusPill}
                  >
                    <View style={[s.statusDot, { backgroundColor: pill.dot }]} />
                    <Text style={s.statusText} maxFontSizeMultiplier={1.2}>{pill.label} ⚙</Text>
                  </BlurView>
                </Pressable>
              </View>

              {/* Centered sharp hero art over blurred backdrop
                  (Dec 19, 2026: home was blur/color only, huge
                  empty top). Tap opens player. */}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open player for ${hero?.title ?? 'current track'}`}
                onPress={() => openMusicPlayer()}
                style={({ pressed }) => [s.homeHeroWrap, pressed && s.pressed]}
              >
                <FadedArt track={hero} size={heroSize} radius={26} />
              </Pressable>
              <View style={s.cBottom}>
                <Text style={s.eyebrow} maxFontSizeMultiplier={1.3}>
                  {p.libraryTracks.length > 0
                    ? `${p.libraryTracks.length} TRACKS · ${downloadedInLibraryCount(p.libraryTracks, p.downloadedIds)} DOWNLOADED${p.libraryState === 'offline' ? ' · DISCONNECTED' : ''}`
                    : 'NOW PLAYING'}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open player for ${hero?.title ?? 'current track'}`}
                  onPress={() => openMusicPlayer()}
                >
                  <Text style={s.cTitle} numberOfLines={2} maxFontSizeMultiplier={1.3}>
                    {hero?.title ?? 'Nothing playing'}
                  </Text>
                  <Text style={s.cArtist} numberOfLines={1}>
                    {hero ? hero.artist : 'Pick something from your library'}
                  </Text>
                </Pressable>

                {p.libraryState === 'loading' ? (
                  <View style={s.homeStateRow}>
                    <ActivityIndicator color={ACCENT} size="small" />
                    <Text style={s.homeStateText}>Loading your library…</Text>
                  </View>
                ) : p.libraryState === 'error' || p.libraryState === 'offline' ? (
                  <View style={s.homeStateRow}>
                    <Text style={s.homeStateText} numberOfLines={2}>
                      {p.libraryState === 'offline'
                        ? 'Disconnected — showing your saved library. Downloaded songs still play.'
                        : 'Library unavailable. Bundled tracks still play.'}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Retry loading library"
                      onPress={p.onRefreshLibrary}
                      hitSlop={8}
                      style={({ pressed }) => [s.smallPill, pressed && s.pressed]}
                    >
                      <Text style={s.smallPillText} maxFontSizeMultiplier={1.2}>Retry</Text>
                    </Pressable>
                  </View>
                ) : null}

                <View style={s.homeActions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={p.playing ? 'Pause' : 'Play'}
                    onPress={() => p.onToggle('music-home')}
                    style={({ pressed }) => [s.homePlayPill, pressed && s.pressed]}
                  >
                    <PlayGlyph playing={p.playing} color={INK} size={16} />
                    <Text style={s.homePlayText} maxFontSizeMultiplier={1.2}>
                      {p.playing ? 'Pause' : 'Play'}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Open music library"
                    onPress={() => { setMusicScreen('library'); p.onRefreshLibrary(); }}
                    style={({ pressed }) => [s.homeGlassPill, pressed && s.pressed]}
                  >
                    <Text style={s.homeGlassText} maxFontSizeMultiplier={1.2}>Library</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={p.shuffleOn ? 'Shuffle on' : 'Shuffle off'}
                    accessibilityState={{ selected: p.shuffleOn }}
                    onPress={() => p.onShuffle(!p.shuffleOn)}
                    style={({ pressed }) => [
                      s.homeGlassPill,
                      p.shuffleOn && s.homeGlassPillActive,
                      pressed && s.pressed,
                    ]}
                  >
                    <ShuffleGlyph color={p.shuffleOn ? INK : CREAM} />
                    <Text style={[s.homeGlassText, p.shuffleOn && { color: INK }]} maxFontSizeMultiplier={1.2}>
                      Shuffle
                    </Text>
                  </Pressable>
                </View>

                {p.libraryTracks.length > 0 ? (
                  <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={s.hRow}
                      onTouchStart={() => setPagerLocked(true)}
                      onTouchEnd={() => setPagerLocked(false)}
                      onTouchCancel={() => setPagerLocked(false)}
                    >
                    {p.libraryTracks.map((t, i) => (
                      <Pressable
                        key={t.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Play ${t.title} by ${t.artist}`}
                        onPress={() => { p.onPlayList(p.libraryTracks, i, 'home'); openMusicPlayer(); }}
                        style={({ pressed }) => [s.railTile, pressed && s.pressed]}
                      >
                        <TrackArt track={t} style={s.railArt} />
                        <Text style={[s.railName, p.current?.id === t.id && { color: ACCENT }]} numberOfLines={2}>
                          {t.title}
                        </Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                ) : null}
              </View>

            </View>
          )}
          </Animated.View>
          {musicScreen === 'player' ? (
            <>
              <Animated.View
                pointerEvents="none"
                style={[StyleSheet.absoluteFill, {
                  backgroundColor: '#000',
                  opacity: musicSheetY.interpolate({
                    inputRange: [0, SHEET.revealDistance],
                    outputRange: [SHEET.backdropDim, 0],
                    extrapolate: 'clamp',
                  }),
                }]}
              />
              <MusicPlayer p={p} sheetY={musicSheetY} onBack={() => setMusicScreen('home')} onScrubChange={setPagerLocked} />
            </>
          ) : null}
        </View>

        {/* ============ Podcasts world ============ */}
        <View style={{ width, height }}>
          {podcastMounted ? (
          <PodcastView
            onPodcastPlaying={p.onPodcastPlaying}
            ensureAudioSession={p.ensureAudioSession}
            notice={p.setNotice}
            onNowPlaying={onNowPlaying}
            onScreenChange={onPodcastScreen}
            controlsRef={p.podcastControlsRef}
            navRequest={p.navRequest}
            homeLeftInset={0}
            bottomInset={dockHidden ? 0 : 118}
            onScrubChange={setPagerLocked}
          />
          ) : (
            <View style={s.podcastPlaceholder}>
              <Text style={[s.cWorldLabel, { color: TEAL }]} maxFontSizeMultiplier={1.2}>◉ PODCASTS</Text>
            </View>
          )}
        </View>
      </Animated.ScrollView>

      {!hintSeen && atWorldHome ? (
        <View style={s.cHint} pointerEvents="none">
          <Text style={s.cHintText} maxFontSizeMultiplier={1.2}>
            {world === 0 ? 'Swipe left for Podcasts ›' : '‹ Swipe right for Music'}
          </Text>
        </View>
      ) : null}

      {/* One sidebar for swipe + linger — see WorldSidebar. */}
      <WorldSidebar
        scrollX={scrollX}
        width={width}
        controllerRef={sidebarRef}
        onTap={onSidebarTap}
      />

      {p.notice ? (
        <BlurView intensity={55} tint="systemThinMaterialDark" style={s.toast}>
          <Text style={s.noticeText} numberOfLines={2}>{p.notice}</Text>
        </BlurView>
      ) : null}

      {!dockHidden ? (
        <View style={s.cTransportWrap}>
          <BlurView
            intensity={60}
            tint="systemThinMaterialDark"
            style={[s.cTransport, dockKind === 'podcast' && { borderColor: 'rgba(111,211,201,0.45)' }]}
          >
          <View style={s.cTransportRow}>
            {dockKind === 'podcast' && podcastNow ? (
              <>
                <CachedArtwork
                  cacheId={podcastNow.artworkCacheId}
                  remoteUrl={podcastNow.artworkUrl}
                  style={s.dockArt}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open podcast player: ${podcastNow.episodeTitle}`}
                  onPress={() => { goWorld(1); p.podcastControlsRef.current?.openPlayer(); }}
                  style={s.flex}
                >
                  <Text style={s.miniTitle} numberOfLines={1}>{podcastNow.episodeTitle}</Text>
                  <Text style={[s.miniSub, { color: TEAL }]} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                    {podcastNow.showTitle} · {podcastNow.speed}×
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Back 15 seconds"
                  onPress={() => p.podcastControlsRef.current?.skipBack()}
                  style={({ pressed }) => [s.dockSkipPill, pressed && s.pressed]}
                >
                  <Text style={s.dockSkipText} maxFontSizeMultiplier={1.15}>−15</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={podcastNow.playing ? 'Pause episode' : 'Play episode'}
                  onPress={() => p.podcastControlsRef.current?.toggle()}
                  style={({ pressed }) => [s.cPlay, { backgroundColor: TEAL }, pressed && s.pressed]}
                >
                  <PlayGlyph playing={podcastNow.playing} color={INK} size={20} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Forward 30 seconds"
                  onPress={() => p.podcastControlsRef.current?.skipForward()}
                  style={({ pressed }) => [s.dockSkipPill, pressed && s.pressed]}
                >
                  <Text style={s.dockSkipText} maxFontSizeMultiplier={1.15}>+30</Text>
                </Pressable>
                <View
                  style={[
                    s.dockProgress,
                    {
                      backgroundColor: TEAL,
                      width: `${podcastNow.duration > 0 ? Math.min(100, (podcastNow.position / podcastNow.duration) * 100) : 0}%`,
                    },
                  ]}
                />
              </>
            ) : (
              <>
                <TrackArt track={p.current} style={s.dockArt} />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open music player: ${p.current?.title ?? 'nothing playing'}`}
                  onPress={() => { goWorld(0); openMusicPlayer(); }}
                  style={s.flex}
                >
                  <Text style={s.miniTitle} numberOfLines={1}>{p.current?.title ?? 'Nothing playing'}</Text>
                  <Text style={s.miniSub} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                    {p.current ? p.current.artist : 'Tap to open player'}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Previous track"
                  onPress={p.onPrevious}
                  style={({ pressed }) => [s.miniBtn, pressed && s.pressed]}
                >
                  <SkipGlyph dir="left" color={CREAM} size={20} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={p.playing ? 'Pause' : 'Play'}
                  onPress={() => p.onToggle('music-mini')}
                  style={({ pressed }) => [s.cPlay, pressed && s.pressed]}
                >
                  <PlayGlyph playing={p.playing} color={INK} size={20} />
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Next track"
                  onPress={p.onNext}
                  style={({ pressed }) => [s.miniBtn, pressed && s.pressed]}
                >
                  <SkipGlyph dir="right" color={CREAM} size={20} />
                </Pressable>
                <View style={[s.dockProgress, { width: `${progress * 100}%` }]} />
              </>
            )}
          </View>
          </BlurView>
        </View>
      ) : null}
    </View>
  );
}

/** Waveform B (the owner picked the mockup Dec 19 2026): mirrored
 * fingerprint, played bars coral->pink->violet, unplayed muted
 * violet-gray, faded reflection below the axis, slim-line playhead
 * (A, Dec 20 2026: no halo circle/dot).
 * RN Views + PanResponder, tap/drag seek. Bars are the playing
 * track's real peaks
 * from the library manifest (computed from the audio at sync time;
 * bundled demo tracks use waveformPeaks.ts). Only tracks with no
 * peaks anywhere (imports, pre-peaks manifests) get the uniform
 * seek rail. */
function Waveform({
  trackId, peaks, progress, duration, onSeek, onScrubChange,
}: {
  trackId: string | undefined;
  peaks: number[] | undefined;
  progress: number;
  duration: number;
  onSeek: (sec: number) => void;
  onScrubChange?: (scrubbing: boolean) => void;
}) {
  const [w, setW] = useState(1);
  const [scrub, setScrub] = useState<number | null>(null);
  // Optimistic seek hold (reported bug): on release keep showing the
  // scrubbed position until player progress confirms near target.
  const [pending, setPending] = useState<number | null>(null);
  useEffect(() => {
    if (pending === null) return;
    if (seekHoldClears(progress, pending)) { setPending(null); return; }
    const t = setTimeout(() => setPending(null), 4000);
    return () => clearTimeout(t);
  }, [pending, progress]);
  const bars = useMemo(
    () => displayBars(waveformBars(peaks, trackId ? WAVEFORM_BARS120[trackId] : undefined)),
    [peaks, trackId],
  );
  const ratioAtRef = useRef<(x: number) => number>(() => 0);
  ratioAtRef.current = (x: number) => Math.min(1, Math.max(0, x / w));
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const scrubCbRef = useRef(onScrubChange);
  scrubCbRef.current = onScrubChange;
  const pan = useRef(
    PanResponder.create({
      // Capture phase + refuse termination: the waveform owns the
      // touch from grant to release; pager/vertical scroll must not
      // steal it mid-scrub.
      onStartShouldSetPanResponder: () => true,
      onStartShouldSetPanResponderCapture: () => true,
      onMoveShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponderCapture: () => true,
      onPanResponderTerminationRequest: () => false,
      onShouldBlockNativeResponder: () => true,
      onPanResponderGrant: (e) => {
        scrubCbRef.current?.(true);
        setScrub(ratioAtRef.current(e.nativeEvent.locationX));
      },
      onPanResponderMove: (e) => setScrub(ratioAtRef.current(e.nativeEvent.locationX)),
      onPanResponderRelease: (e) => {
        const r = ratioAtRef.current(e.nativeEvent.locationX);
        setPending(r);
        setScrub(null);
        scrubCbRef.current?.(false);
        if (durationRef.current > 0) onSeekRef.current(r * durationRef.current);
      },
      onPanResponderTerminate: () => {
        setScrub(null);
        scrubCbRef.current?.(false);
      },
    }),
  ).current;
  const shown = shownRatio(scrub, pending, progress);
  const playedCount = Math.round(shown * 120);
  return (
    <View>
      <View
        accessibilityRole="adjustable"
        accessibilityLabel="Waveform seek bar"
        accessibilityValue={{ text: `${fmt(shown * duration)} of ${fmt(duration)}` }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={(e) => {
          const delta = e.nativeEvent.actionName === 'increment' ? 15 : -15;
          onSeek(Math.min(duration, Math.max(0, shown * duration + delta)));
        }}
        onLayout={(e) => setW(e.nativeEvent.layout.width)}
        style={s.waveWrap}
        {...pan.panHandlers}
      >
        <View pointerEvents="none" style={s.waveTop}>
          {bars.map((peak, i) => (
            <View
              key={i}
              style={[
                s.waveBar,
                {
                  height: Math.max(3, peak * 60),
                  backgroundColor: waveformBarColor(i, bars.length, i < playedCount),
                },
              ]}
            />
          ))}
        </View>
        <View pointerEvents="none" style={s.waveAxis} />
        <View pointerEvents="none" style={s.waveBottom}>
          {bars.map((peak, i) => (
            <View
              key={i}
              style={[
                s.waveBar,
                {
                  height: Math.max(2, peak * 30),
                  opacity: i < playedCount ? 0.55 : 0.35,
                  backgroundColor: waveformBarColor(i, bars.length, i < playedCount),
                },
              ]}
            />
          ))}
        </View>
        {WAVEFORM_PLAYHEAD_STYLE === 'slim-line' ? (
          <View pointerEvents="none" style={[s.waveHead, { left: `${shown * 100}%` }]} />
        ) : null}
      </View>
      <View style={s.timeRow}>
        <Text style={[s.timeText, { color: ORANGE, fontWeight: '800' }]}>{fmt(shown * duration)}</Text>
        <Text style={s.timeText}>-{fmt(Math.max(0, duration - shown * duration))}</Text>
      </View>
    </View>
  );
}

function MusicPlayer({ p, sheetY, onBack, onScrubChange }: { p: SwipeWorldsProps; sheetY: Animated.Value; onBack: () => void; onScrubChange?: (b: boolean) => void }) {
  const { width } = useWindowDimensions();
  const duration = p.duration > 0 ? p.duration : (p.current?.durationSec ?? 0);
  const progress = duration > 0 ? Math.min(1, p.currentTime / duration) : 0;
  const artSize = Math.min(288, width - 96); // native-ish, never enlarged full-screen (low-res)
  const loopLabel = p.loopMode === 'all' ? 'All' : p.loopMode === 'single' ? 'One' : 'Off';
  const currentIdx = p.queue.findIndex((t) => t.id === p.current?.id);
  const upNext = currentIdx >= 0 ? p.queue.slice(currentIdx + 1) : p.queue;
  // Swipe down -> Music homepage (Dec 19, 2026). Waveform scrub
  // sets the lock so seek drags are never stolen.
  const scrubLockedRef = useRef(false);
  const dismiss = useSwipeDownDismiss({
    onDismiss: onBack,
    scrubLockedRef,
    onDragChange: onScrubChange,
    translateY: sheetY,
  });
  const onWaveScrub = useCallback((b: boolean) => {
    scrubLockedRef.current = b;
    onScrubChange?.(b);
  }, [onScrubChange]);
  // Collapsible header (Dec 19 2026): scrolling Up Next shrinks
  // art + title + waveform to hand the queue ~250pt; back at the
  // top everything is full size. Progress is the scroll offset
  // itself (logic/playerHeader.ts), interpolated on the JS driver
  // because heights animate; transport never shrinks.
  // End-of-list shake fix (Dec 20 2026): collapse reclaims ~306pt
  // over 150pt of scroll, so on a short queue the growing viewport
  // makes iOS clamp the offset down, the header re-expands, and
  // momentum shakes the list at the bottom. Cap progress by the
  // scrollable room (measured content/viewport) so the end state
  // is a stable fixed point and the animation just stops.
  const queueScrollY = useRef(new Animated.Value(0)).current;
  const [collapseCap, setCollapseCap] = useState(1);
  const queueMetricsRef = useRef({ contentH: Number.NaN, viewportH: Number.NaN, scrollY: 0 });
  const collapseCapRef = useRef(1);
  const updateCollapseCap = useCallback(() => {
    const m = queueMetricsRef.current;
    const progress = headerCollapseProgress(m.scrollY, collapseCapRef.current);
    const expandedViewport = headerExpandedViewportHeight(m.viewportH, progress, artSize);
    const cap = headerCollapseCap(m.contentH, expandedViewport, artSize);
    // Quantize so mid-collapse layout events don't re-render the
    // player every frame; cap is constant once metrics land.
    const quantized = Math.round(cap * 64) / 64;
    if (Math.abs(quantized - collapseCapRef.current) > 0.001) {
      collapseCapRef.current = quantized;
      setCollapseCap(quantized);
    }
  }, [artSize]);
  const collapse = queueScrollY.interpolate({
    inputRange: [0, Math.max(1, HEADER_COLLAPSE_DISTANCE * collapseCap)],
    outputRange: [0, collapseCap],
    extrapolate: 'clamp',
  });
  const artHeight = collapse.interpolate({
    inputRange: [0, 1], outputRange: [artSize, HEADER_COLLAPSED_ART],
  });
  const artScale = collapse.interpolate({
    inputRange: [0, 1], outputRange: [1, HEADER_COLLAPSED_ART / artSize],
  });
  const artMarginTop = collapse.interpolate({
    inputRange: [0, 1], outputRange: [16, 6],
  });
  const titleMaxHeight = collapse.interpolate({
    inputRange: [0, 1], outputRange: [72, 46],
  });
  const waveHeight = collapse.interpolate({
    inputRange: [0, 1],
    outputRange: [HEADER_WAVEFORM_EXPANDED, HEADER_WAVEFORM_COLLAPSED],
  });
  const waveScaleY = collapse.interpolate({
    inputRange: [0, 1],
    outputRange: [1, HEADER_WAVEFORM_COLLAPSED / HEADER_WAVEFORM_EXPANDED],
  });
  const waveMarginTop = collapse.interpolate({
    inputRange: [0, 1], outputRange: [18, 6],
  });
  const onQueueScroll = Animated.event(
    [{ nativeEvent: { contentOffset: { y: queueScrollY } } }],
    {
      useNativeDriver: false,
      listener: (e: { nativeEvent: { contentOffset: { y: number } } }) => {
        queueMetricsRef.current.scrollY = e.nativeEvent.contentOffset.y;
        dismiss.onScroll(e);
      },
    },
  );
  return (
    <Animated.View
      style={[s.playerSheet, { transform: [{ translateY: dismiss.translateY }] }]}
      {...dismiss.panHandlers}
    >
      <MusicBackdrop track={p.current} blurRadius={8} />
      <LinearGradient
        colors={['rgba(20,6,32,0.48)', 'rgba(16,5,28,0.80)', 'rgba(13,5,24,0.96)']}
        locations={[0, 0.55, 1]}
        style={StyleSheet.absoluteFill}
      />
      {/* Transport fixed outside ScrollView (Dec 19, 2026
          dead play/pause): header/art/waveform/transport never
          scroll — a ScrollView cancels Pressable taps on any
          finger movement (sim: 12pt drag-tap dead in player,
          alive on mini-bar). Only the queue below scrolls. */}
      <View pointerEvents="none" style={s.sheetGrabber} />
      <View style={s.playerFixed}>
        <View style={s.playerHead}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back to Music world" hitSlop={8} onPress={onBack} style={s.circleBtn}>
            <Text style={s.circleBtnText}>⌄</Text>
          </Pressable>
          <Text style={[s.cWorldLabel, { color: ACCENT }]} maxFontSizeMultiplier={1.2}>♫ MUSIC QUEUE</Text>
          <View style={s.circleBtnSpacer} />
        </View>

        <Animated.View
          style={{ height: artHeight, marginTop: artMarginTop, alignItems: 'center', overflow: 'hidden' }}
        >
          <Animated.View style={{ transform: [{ scale: artScale }], transformOrigin: 'top center' }}>
            <FadedArt track={p.current} size={artSize} radius={20} />
          </Animated.View>
        </Animated.View>
        <Animated.View style={{ maxHeight: titleMaxHeight, overflow: 'hidden' }}>
          {/* Song title: single line, marquee when it overflows. */}
          <ScrollingTitle
            text={p.current?.title ?? 'Nothing playing'}
            style={s.playerTitle}
            containerStyle={s.playerTitleWrap}
            centerWhenFits
          />
          <Text style={s.playerArtist} numberOfLines={1}>
            {p.current
              ? p.current.albumTitle
                ? `${p.current.artist} · ${p.current.albumTitle}`
                : p.current.artist
              : 'Pick something from your library'}
          </Text>
        </Animated.View>

        <Animated.View style={{ marginTop: waveMarginTop, height: waveHeight, overflow: 'hidden' }}>
          <Animated.View style={{ transform: [{ scaleY: waveScaleY }], transformOrigin: 'top center' }}>
            <Waveform trackId={p.current?.id} peaks={p.current?.waveformPeaks} progress={progress} duration={duration} onSeek={p.onSeek} onScrubChange={onWaveScrub} />
          </Animated.View>
        </Animated.View>

        <View style={s.transport} {...controlsTouchLock(scrubLockedRef, onScrubChange)}>
          <Pressable
            accessibilityRole="button"
            pressRetentionOffset={48}
            accessibilityLabel={p.shuffleOn ? 'Shuffle on' : 'Shuffle off'}
            accessibilityHint="Shuffles upcoming tracks; current track keeps playing"
            accessibilityState={{ selected: p.shuffleOn }}
            onPress={() => p.onShuffle(!p.shuffleOn)}
            style={({ pressed }) => [s.sideBtn, pressed && s.pressed]}
          >
            <ShuffleGlyph color={p.shuffleOn ? ORANGE : FAINT} />
            <Text style={[s.sideLabel, p.shuffleOn && { color: ORANGE }]} maxFontSizeMultiplier={1.15}>Shuffle</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            pressRetentionOffset={48}
            accessibilityLabel="Previous track"
            onPress={p.onPrevious}
            style={({ pressed }) => [s.skipBtn, pressed && s.pressed]}
          >
            <SkipGlyph dir="left" color={CREAM} size={30} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            hitSlop={12}
            pressRetentionOffset={56}
            accessibilityLabel={p.playing ? 'Pause' : 'Play'}
            onPress={() => p.onToggle('music-player')}
            style={({ pressed }) => [s.bigPlay, pressed && s.pressed]}
          >
            <PlayGlyph playing={p.playing} color="#fff" size={30} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            pressRetentionOffset={48}
            accessibilityLabel="Next track"
            onPress={p.onNext}
            style={({ pressed }) => [s.skipBtn, pressed && s.pressed]}
          >
            <SkipGlyph dir="right" color={CREAM} size={30} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            pressRetentionOffset={48}
            accessibilityLabel={`Repeat ${loopLabel.toLowerCase()}`}
            accessibilityHint="Cycles repeat all, repeat one, repeat off"
            onPress={p.onCycleLoop}
            style={({ pressed }) => [s.sideBtn, pressed && s.pressed]}
          >
            <RepeatGlyph color={p.loopMode === 'none' ? FAINT : ORANGE} single={p.loopMode === 'single'} />
            <Text style={[s.sideLabel, p.loopMode !== 'none' && { color: ORANGE }]} maxFontSizeMultiplier={1.15}>
              {loopLabel}
            </Text>
          </Pressable>
        </View>
      </View>
      <ScrollView
        style={s.flex}
        contentContainerStyle={s.queueContent}
        showsVerticalScrollIndicator={false}
        onScroll={onQueueScroll}
        scrollEventThrottle={16}
        onLayout={(e) => {
          queueMetricsRef.current.viewportH = e.nativeEvent.layout.height;
          updateCollapseCap();
        }}
        onContentSizeChange={(_w, h) => {
          queueMetricsRef.current.contentH = h;
          updateCollapseCap();
        }}
      >
        <View style={s.queueHead}>
          <Text style={s.queueTitle}>Up next</Text>
          <Text style={s.queueMeta} maxFontSizeMultiplier={1.2}>
            {p.queue.length} {p.queue.length === 1 ? 'track' : 'tracks'}{p.shuffleOn ? ' · shuffled' : ''}
          </Text>
        </View>
        {upNext.length === 0 ? (
          <View style={s.stateCard}>
            <Text style={s.stateText}>
              {p.queue.length === 0
                ? 'Queue is empty — pick something from the Library.'
                : 'End of the queue. Repeat all brings it back around.'}
            </Text>
          </View>
        ) : (
          upNext.map((t, i) => (
            <Pressable
              key={`${t.id}-${i}`}
              accessibilityRole="button"
              accessibilityLabel={`Play ${t.title} by ${t.artist}`}
              onPress={() => p.onSkipQueue(t)}
              style={({ pressed }) => [s.row, pressed && s.rowPressed]}
            >
              <TrackArt track={t} style={s.rowArt} />
              <View style={s.flex}>
                <Text style={s.rowTitle} numberOfLines={1}>{t.title}</Text>
                <Text style={s.rowSub} numberOfLines={1}>
                  {t.artist}{t.durationSec ? ` · ${fmt(t.durationSec)}` : ''}
                  {p.downloadedIds.has(t.id) ? ' · ✓' : ''}
                </Text>
              </View>
            </Pressable>
          ))
        )}
      </ScrollView>
    </Animated.View>
  );
}

function MusicLibrary({
  p, onBack, onOpenPlayer,
}: {
  p: SwipeWorldsProps;
  onBack: () => void;
  onOpenPlayer: () => void;
}) {
  const [search, setSearch] = useState('');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const query = search.trim().toLowerCase();
  const matches = (t: Track) =>
    !query || `${t.title} ${t.artist} ${t.albumTitle ?? ''}`.toLowerCase().includes(query);
  const visibleLibrary = p.libraryTracks.filter(matches);
  const visibleImports = p.importedTracks.filter(matches);
  const visibleSeeds = p.seedTracks.filter(matches);
  const allSaved =
    p.libraryTracks.length > 0 && p.libraryTracks.every((t) => p.downloadedIds.has(t.id));
  // Manifest order is authoritative (chronological as published); the
  // resolved tracks are the library objects, so downloaded local files
  // and artwork carry into the playlist queue.
  const resolvedPlaylists = useMemo(
    () => resolvePlaylists(p.playlists, p.libraryTracks),
    [p.playlists, p.libraryTracks],
  );
  const visiblePlaylists = resolvedPlaylists.filter(
    (r) => !query || `${r.playlist.title} ${r.playlist.description ?? ''}`.toLowerCase().includes(query),
  );
  const selectedPlaylist =
    resolvedPlaylists.find((r) => r.playlist.id === selectedPlaylistId) ?? null;

  const row = (
    track: Track, list: Track[], listIndex: number, trailing: React.ReactNode,
    context: string = 'library', playlistId?: string,
  ) => {
    const isCurrent = p.current?.id === track.id;
    return (
      <View key={track.id} style={[s.row, isCurrent && s.rowCurrent]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Play ${track.title} by ${track.artist}`}
          accessibilityState={{ selected: isCurrent }}
          onPress={() => { p.onPlayList(list, listIndex, context, playlistId); onOpenPlayer(); }}
          style={({ pressed }) => [s.rowMain, pressed && s.rowPressed]}
        >
          <TrackArt track={track} style={s.rowArt} />
          <View style={s.flex}>
            <Text style={[s.rowTitle, isCurrent && { color: ACCENT }]} numberOfLines={1}>{track.title}</Text>
            <Text style={s.rowSub} numberOfLines={1}>
              {track.artist}
              {formatPublishedDate(track.publishedAt) ? ` · ${formatPublishedDate(track.publishedAt)}` : ''}
              {track.durationSec ? ` · ${fmt(track.durationSec)}` : ''}
              {p.downloadedIds.has(track.id) ? ' · ✓ offline' : ''}
            </Text>
          </View>
          {isCurrent ? (
            <Text style={s.nowMark} maxFontSizeMultiplier={1.2}>{p.playing ? '▶' : '❚❚'}</Text>
          ) : null}
        </Pressable>
        {trailing}
      </View>
    );
  };

  // Playlist detail: manifest (chronological) order; Play queues the
  // whole playlist from the top, a row tap queues it from that track.
  // Both go through onPlayList, which turns shuffle off.
  if (selectedPlaylist) {
    const { playlist, tracks, missingIds } = selectedPlaylist;
    const updated = formatPublishedDate(playlist.updatedAt);
    return (
      <View style={s.flex}>
        <LinearGradient colors={['#2a1245', '#1a0b2e', '#0d0518']} locations={[0, 0.45, 1]} style={StyleSheet.absoluteFill} />
        <ScrollView
          contentContainerStyle={s.libraryContent}
          showsVerticalScrollIndicator={false}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to library"
            onPress={() => setSelectedPlaylistId(null)}
            style={s.backBtn}
          >
            <Text style={s.backText}>‹ Library</Text>
          </Pressable>
          <ScrollingTitle text={playlist.title} style={s.libraryTitle} />
          {playlist.description ? (
            <Text style={s.librarySub}>{playlist.description}</Text>
          ) : null}
          <Text style={s.playlistMeta}>
            {tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}
            {missingIds.length > 0 ? ` · ${missingIds.length} unavailable` : ''}
            {updated ? ` · Updated ${updated}` : ''}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Play playlist ${playlist.title}`}
            accessibilityState={{ disabled: tracks.length === 0 }}
            disabled={tracks.length === 0}
            onPress={() => { p.onPlayList(tracks, 0, 'playlist', playlist.id); onOpenPlayer(); }}
            style={({ pressed }) => [
              s.homePlayPill, s.playlistPlayAll,
              tracks.length === 0 && s.playlistPlayDisabled,
              pressed && s.pressed,
            ]}
          >
            <PlayGlyph playing={false} color={INK} size={16} />
            <Text style={s.homePlayText} maxFontSizeMultiplier={1.2}>Play playlist</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Download all tracks in playlist ${playlist.title} for offline`}
            accessibilityState={{ disabled: p.downloadingAll || tracks.length === 0 || tracksToDownload(tracks, p.downloadedIds).length === 0 }}
            disabled={p.downloadingAll || tracks.length === 0 || tracksToDownload(tracks, p.downloadedIds).length === 0}
            onPress={() => p.onDownloadTracks(tracks)}
            style={({ pressed }) => [s.actionPill, s.playlistDownloadAll, pressed && s.pressed]}
          >
            <Text style={s.actionPillText} maxFontSizeMultiplier={1.2}>
              {downloadAllLabel({
                total: tracks.length,
                downloaded: tracks.length - tracksToDownload(tracks, p.downloadedIds).length,
                downloading: p.downloadingAll,
                progress: p.downloadProgress,
              })}
            </Text>
          </Pressable>
          {tracks.length === 0 ? (
            <View style={s.stateCard}>
              <Text style={s.stateTitle}>No tracks available yet</Text>
              <Text style={s.stateText}>
                This playlist's tracks are not in your library right now.
                Refresh the library or ask your assistant to re-sync.
              </Text>
            </View>
          ) : (
            tracks.map((t, i) => row(t, tracks, i, null, 'playlist', playlist.id))
          )}
          <Text style={s.versionFooter}>{p.versionLabel}</Text>
        </ScrollView>
      </View>
    );
  }

  const playlistCard = (r: ResolvedPlaylist) => {
    const { playlist, tracks, missingIds } = r;
    const updated = formatPublishedDate(playlist.updatedAt);
    return (
      <View key={playlist.id} style={s.playlistCard}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open playlist ${playlist.title}, ${tracks.length} tracks`}
          onPress={() => {
            trackEvent('playlist.open', {
              screen: 'music-library', outcome: 'observed',
              props: { playlistId: playlist.id, queueLength: tracks.length },
            });
            setSelectedPlaylistId(playlist.id);
          }}
          style={({ pressed }) => [s.playlistMain, pressed && s.rowPressed]}
        >
          <TrackArt track={tracks[0]} style={s.playlistArt} />
          <View style={s.flex}>
            <ScrollingTitle text={playlist.title} style={s.playlistTitle} />
            {playlist.description ? (
              <Text style={s.playlistDesc} numberOfLines={2}>{playlist.description}</Text>
            ) : null}
            <Text style={s.playlistMeta} numberOfLines={1}>
              {tracks.length} {tracks.length === 1 ? 'track' : 'tracks'}
              {missingIds.length > 0 ? ` · ${missingIds.length} unavailable` : ''}
              {updated ? ` · Updated ${updated}` : ''}
            </Text>
          </View>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Play playlist ${playlist.title}`}
          accessibilityState={{ disabled: tracks.length === 0 }}
          disabled={tracks.length === 0}
          onPress={() => { p.onPlayList(tracks, 0, 'playlist', playlist.id); onOpenPlayer(); }}
          style={({ pressed }) => [
            s.playlistPlayPill,
            tracks.length === 0 && s.playlistPlayDisabled,
            pressed && s.pressed,
          ]}
        >
          <PlayGlyph playing={false} color={INK} size={14} />
          <Text style={s.playlistPlayText} maxFontSizeMultiplier={1.2}>Play</Text>
        </Pressable>
      </View>
    );
  };

  return (
    <View style={s.flex}>
      <LinearGradient colors={['#2a1245', '#1a0b2e', '#0d0518']} locations={[0, 0.45, 1]} style={StyleSheet.absoluteFill} />
      <ScrollView
        contentContainerStyle={s.libraryContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <Pressable accessibilityRole="button" accessibilityLabel="Back to Music world" onPress={onBack} style={s.backBtn}>
          <Text style={s.backText}>‹ Music</Text>
        </Pressable>
        <Text style={s.libraryTitle}>Library</Text>
        <Text style={s.librarySub}>Sync music from your backend library.</Text>

        <View style={s.searchWrap}>
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="Search your library"
            placeholderTextColor={FAINT}
            accessibilityLabel="Search your library"
            returnKeyType="search"
            onSubmitEditing={() => {
              trackEvent('search.submitted', {
                screen: 'music-library', outcome: 'observed',
                props: {
                  queryLength: search.trim().length,
                  resultCount: visibleLibrary.length + visibleImports.length +
                    visibleSeeds.length + visiblePlaylists.length,
                },
              });
            }}
            style={s.searchInput}
          />
          {search ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              hitSlop={4}
              onPress={() => setSearch('')}
              style={({ pressed }) => [s.searchClear, pressed && s.pressed]}
            >
              <Text style={s.searchClearText}>✕</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={s.libraryActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Download all library tracks for offline"
            accessibilityState={{ disabled: p.downloadingAll || p.libraryTracks.length === 0 || allSaved }}
            disabled={p.downloadingAll || p.libraryTracks.length === 0 || allSaved}
            onPress={p.onDownloadAll}
            hitSlop={4}
            style={({ pressed }) => [s.downloadAllPill, (p.downloadingAll || allSaved) && s.downloadAllPillMuted, pressed && s.pressed]}
          >
            <Text style={s.downloadAllPillText} maxFontSizeMultiplier={1.2}>
              {downloadAllLabel({
                total: p.libraryTracks.length,
                downloaded: p.libraryTracks.length - tracksToDownload(p.libraryTracks, p.downloadedIds).length,
                downloading: p.downloadingAll,
                progress: p.downloadProgress,
              })}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Import music from Files"
            disabled={p.importing}
            onPress={p.onImport}
            hitSlop={4}
            style={({ pressed }) => [s.actionPill, pressed && s.pressed]}
          >
            <Text style={s.actionPillText} maxFontSizeMultiplier={1.2}>
              {p.importing ? 'Importing…' : '+ Import'}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh library"
            disabled={p.refreshing}
            onPress={p.onRefreshLibrary}
            hitSlop={4}
            style={({ pressed }) => [s.actionPill, pressed && s.pressed]}
          >
            <Text style={s.actionPillText} maxFontSizeMultiplier={1.2}>
              {p.refreshing ? 'Refreshing…' : 'Refresh'}
            </Text>
          </Pressable>
        </View>

        {p.libraryState === 'loading' ? (
          <View style={s.stateCard}>
            <ActivityIndicator color={ACCENT} />
            <Text style={s.stateText}>Loading your library…</Text>
          </View>
        ) : p.libraryState === 'unconfigured' ? (
          <View style={s.stateCard}>
            <Text style={s.stateTitle}>Connect your backend for your library</Text>
            <Text style={s.stateText}>
              WaveC is local-first: bundled and imported tracks below already
              work. Tap the Local pill on the Music home to connect your own
              self-hosted backend for streaming, downloads, and sync.
            </Text>
          </View>
        ) : p.libraryState === 'error' || p.libraryState === 'offline' ? (
          <View style={s.stateCard}>
            <Text style={s.stateTitle}>
              {p.libraryState === 'offline' ? 'Disconnected' : 'Library unavailable'}
            </Text>
            <Text style={s.stateText}>
              {p.libraryState === 'offline'
                ? 'Showing your saved library. Downloaded songs still play; streaming resumes when the backend is back.'
                : (p.libraryError ?? 'Check your connection and try again.')}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Retry loading library"
              onPress={p.onRefreshLibrary}
              hitSlop={4}
            style={({ pressed }) => [s.actionPill, pressed && s.pressed]}
            >
              <Text style={s.actionPillText}>Try again</Text>
            </Pressable>
          </View>
        ) : visibleLibrary.length === 0 && !query ? (
          <View style={s.stateCard}>
            <Text style={s.stateTitle}>No library tracks yet</Text>
            <Text style={s.stateText}>
              Ask your assistant to sync music into your backend, or import
              files below — they will show up here.
            </Text>
          </View>
        ) : null}

        {visiblePlaylists.length > 0 ? (
          <>
            <View style={s.queueHead}>
              <Text style={s.queueTitle}>Playlists</Text>
              <Text style={s.queueMeta}>{visiblePlaylists.length}</Text>
            </View>
            {visiblePlaylists.map(playlistCard)}
          </>
        ) : null}

        {visibleLibrary.length > 0 ? (
          <>
            <View style={s.queueHead}>
              <Text style={s.queueTitle}>Your library</Text>
              <Text style={s.queueMeta}>{visibleLibrary.length} tracks</Text>
            </View>
            {visibleLibrary.map((t, i) => row(t, visibleLibrary, i, null))}
          </>
        ) : null}

        {visibleImports.length > 0 ? (
          <>
            <View style={s.queueHead}>
              <Text style={s.queueTitle}>Imported</Text>
              <Text style={s.queueMeta}>{visibleImports.length} tracks</Text>
            </View>
            {visibleImports.map((t, i) =>
              row(
                t,
                visibleImports,
                i,
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Remove imported track ${t.title}`}
                  onPress={() => p.onDeleteImport(t)}
                  style={({ pressed }) => [s.rowActionPill, pressed && s.pressed]}
                >
                  <Text style={s.rowActionPillText}>✕</Text>
                </Pressable>,
                'imported',
              ),
            )}
          </>
        ) : null}

        {visibleSeeds.length > 0 ? (
          <>
            <View style={s.queueHead}>
              <Text style={s.queueTitle}>Bundled</Text>
              <Text style={s.queueMeta}>Always offline</Text>
            </View>
            {visibleSeeds.map((t, i) => row(t, visibleSeeds, i, null, 'seed'))}
          </>
        ) : null}

        {query && visiblePlaylists.length === 0 && visibleLibrary.length === 0 && visibleImports.length === 0 && visibleSeeds.length === 0 ? (
          <View style={s.stateCard}>
            <Text style={s.stateTitle}>No matches for “{search.trim()}”</Text>
            <Text style={s.stateText}>Try another title or artist.</Text>
          </View>
        ) : null}

        <Text style={s.versionFooter}>{p.versionLabel}</Text>
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0d0518' },
  podcastPlaceholder: {
    flex: 1, backgroundColor: '#080d0c', paddingTop: 62, paddingHorizontal: 20,
  },
  flex: { flex: 1 },
  pressed: { opacity: 0.7 },
  eyebrow: { color: '#ffc2cd', fontSize: 11, fontWeight: '800', letterSpacing: 1.6 },
  cTop: {
    position: 'absolute', top: 56, left: 20, right: 20,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  cWorldLabel: { color: CREAM, fontSize: 12.5, fontWeight: '800', letterSpacing: 2.6 },
  statusPill: {
    flexDirection: 'row', alignItems: 'center', gap: 7,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999,
    borderWidth: 1, borderColor: BORDER, overflow: 'hidden',
  },
  statusDot: { width: 7, height: 7, borderRadius: 4 },
  statusText: { color: CREAM, fontSize: 12, fontWeight: '600' },
  cBottom: { position: 'absolute', left: 20, right: 20, bottom: 124 },
  homeHeroWrap: { position: 'absolute', top: 140, left: 0, right: 0, alignItems: 'center' },
  homeHeroArt: {
    borderRadius: 26, borderWidth: 1, borderColor: 'rgba(255,244,224,0.22)',
    shadowColor: '#000', shadowOpacity: 0.55, shadowRadius: 28, shadowOffset: { width: 0, height: 14 },
  },
  cTitle: { color: CREAM, fontSize: 31, fontWeight: '800', letterSpacing: -0.7, lineHeight: 35, marginTop: 8 },
  cArtist: { color: MUTED, fontSize: 15, marginTop: 5 },
  homeStateRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 14 },
  homeStateText: { color: MUTED, fontSize: 13.5, flex: 1 },
  smallPill: {
    minHeight: 38, paddingHorizontal: 13, borderRadius: 999, justifyContent: 'center',
    borderWidth: 1, borderColor: BORDER, backgroundColor: GLASS_BG,
  },
  smallPillText: { color: CREAM, fontSize: 13, fontWeight: '700' },
  homeActions: { flexDirection: 'row', gap: 8, marginTop: 16, flexWrap: 'nowrap' },
  homePlayPill: {
    minHeight: 44, paddingHorizontal: 16, borderRadius: 999,
    flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: CREAM,
  },
  homePlayText: { color: INK, fontSize: 13.5, fontWeight: '800' },
  homeGlassPill: {
    minHeight: 44, paddingHorizontal: 14, borderRadius: 999,
    flexDirection: 'row', alignItems: 'center', gap: 6,
    borderWidth: 1, borderColor: BORDER, backgroundColor: 'rgba(15,10,7,0.45)',
  },
  homeGlassPillActive: { backgroundColor: ACCENT, borderColor: ACCENT },
  homeGlassText: { color: CREAM, fontSize: 13.5, fontWeight: '700' },
  hRow: { gap: 12, paddingRight: 8, marginTop: 18 },
  railTile: { width: 84 },
  railArt: { width: 84, height: 84, borderRadius: 12, borderWidth: 1, borderColor: BORDER },
  railName: { color: CREAM, fontSize: 12, fontWeight: '600', marginTop: 6, lineHeight: 15, minHeight: 30 },
  swipeLabel: {
    position: 'absolute', top: 104, alignSelf: 'center', paddingHorizontal: 12, paddingVertical: 7,
    borderRadius: 999, backgroundColor: 'rgba(10,8,6,0.66)', borderWidth: 1, borderColor: BORDER,
  },
  swipeLabelText: { fontSize: 11.5, fontWeight: '800', letterSpacing: 2 },
  lingerTap: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'center' },
  peekPanel: {
    position: 'absolute', top: 0, bottom: 0, width: 56,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(10,10,10,0.55)',
  },
  peekRight: { right: 0, borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: 'rgba(111,211,201,0.4)' },
  peekLeft: { left: 0, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: 'rgba(255,90,118,0.4)' },
  peekText: { fontSize: 11.5, fontWeight: '800', letterSpacing: 2.4, transform: [{ rotate: '-90deg' }], width: 180, textAlign: 'center' },
  cHint: {
    position: 'absolute', top: 98, alignSelf: 'center', paddingHorizontal: 14, paddingVertical: 8,
    borderRadius: 999, backgroundColor: 'rgba(10,8,6,0.66)', borderWidth: 1, borderColor: BORDER,
  },
  cHintText: { color: CREAM, fontSize: 13, fontWeight: '700' },
  toast: {
    position: 'absolute', left: 20, right: 20, top: 100,
    borderWidth: 1, borderColor: 'rgba(255,90,118,0.45)', borderRadius: 16,
    paddingHorizontal: 16, paddingVertical: 12, overflow: 'hidden',
  },
  noticeText: { color: '#ffc79b', fontSize: 13.5, lineHeight: 18 },
  cTransportWrap: { position: 'absolute', left: 12, right: 12, bottom: 18 },
  cTransport: {
    borderRadius: 26, borderWidth: 1, borderColor: BORDER, overflow: 'hidden',
  },
  cTransportRow: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingHorizontal: 10, paddingTop: 7, paddingBottom: 7,
  },
  dockArt: { width: 40, height: 40, borderRadius: 10, backgroundColor: GLASS_BG },
  miniTitle: { color: CREAM, fontSize: 14, fontWeight: '700' },
  miniSub: { color: FAINT, fontSize: 12, marginTop: 1 },
  miniBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  cPlay: {
    width: 44, height: 44, borderRadius: 22, backgroundColor: CREAM,
    alignItems: 'center', justifyContent: 'center',
  },
  dockSkipPill: {
    minWidth: 44, minHeight: 44, borderRadius: 999, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: BORDER, backgroundColor: GLASS_BG,
  },
  dockSkipText: { color: CREAM, fontSize: 12.5, fontWeight: '800' },
  dockProgress: { position: 'absolute', left: 0, bottom: 0, height: 2.5, backgroundColor: ORANGE },
  playerSheet: {
    position: 'absolute', top: SHEET.topInset, left: 0, right: 0, bottom: 0,
    borderTopLeftRadius: SHEET.cornerRadius, borderTopRightRadius: SHEET.cornerRadius,
    borderWidth: 1, borderColor: 'rgba(255,244,224,0.22)', overflow: 'hidden',
    backgroundColor: 'rgba(13,5,24,0.92)',
    shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 24, shadowOffset: { width: 0, height: -6 },
  },
  sheetGrabber: {
    position: 'absolute', top: 8, alignSelf: 'center', width: 40, height: 5,
    borderRadius: 3, backgroundColor: 'rgba(255,244,224,0.38)', zIndex: 2,
  },
  playerFixed: { paddingHorizontal: 20, paddingTop: 44 },
  queueContent: { paddingHorizontal: 20, paddingBottom: 44 },
  playerHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  circleBtn: {
    width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: BORDER, backgroundColor: 'rgba(20,14,10,0.45)',
  },
  circleBtnSpacer: { width: 40, height: 40 },
  circleBtnText: { color: CREAM, fontSize: 20, marginTop: -4 },
  playerArt: {
    alignSelf: 'center', borderRadius: 20, marginTop: 16,
    borderWidth: 1, borderColor: BORDER,
  },
  playerTitleWrap: { marginTop: 18 },
  playerTitle: {
    color: CREAM, fontSize: 23, fontWeight: '800', letterSpacing: -0.4,
    lineHeight: 28,
  },
  playerArtist: { color: MUTED, fontSize: 14.5, marginTop: 4, textAlign: 'center' },
  waveWrap: { height: 104, paddingHorizontal: 2, justifyContent: 'center' },
  waveTop: { height: 62, flexDirection: 'row', alignItems: 'flex-end', gap: 1.6 },
  waveBottom: { height: 32, flexDirection: 'row', alignItems: 'flex-start', gap: 1.6 },
  waveAxis: { height: 1, backgroundColor: 'rgba(255,244,224,0.14)', marginVertical: 1.5 },
  waveBar: { flex: 1, borderRadius: 2 },
  waveHead: {
    position: 'absolute', top: 0, bottom: 0, width: 1.5, borderRadius: 1,
    backgroundColor: '#fff', marginLeft: -0.75,
  },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  timeText: { color: FAINT, fontSize: 12.5, fontVariant: ['tabular-nums'] },
  waveNote: { color: FAINT, fontSize: 11.5, marginTop: 8, textAlign: 'center' },
  transport: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    marginTop: 16, paddingHorizontal: 2,
  },
  sideBtn: { width: 56, minHeight: 56, alignItems: 'center', justifyContent: 'center', gap: 3 },
  sideLabel: { color: FAINT, fontSize: 10.5, fontWeight: '700', letterSpacing: 0.5 },
  skipBtn: { width: 56, minHeight: 56, alignItems: 'center', justifyContent: 'center' },
  bigPlay: {
    width: 68, height: 68, borderRadius: 34, backgroundColor: ORANGE,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: ORANGE, shadowOpacity: 0.35, shadowRadius: 24, shadowOffset: { width: 0, height: 8 },
  },
  shuffleGlyphWrap: { width: 26, height: 26 },
  shuffleLine: { position: 'absolute', width: 20, height: 2.5, borderRadius: 2, left: 1 },
  shuffleLineA: { top: 7, transform: [{ rotate: '24deg' }] },
  shuffleLineB: { top: 16, transform: [{ rotate: '-24deg' }] },
  shuffleHead: {
    position: 'absolute', right: 0, width: 0, height: 0,
    borderTopWidth: 4, borderBottomWidth: 4, borderLeftWidth: 6,
    borderTopColor: 'transparent', borderBottomColor: 'transparent',
  },
  shuffleHeadTop: { top: 15 },
  shuffleHeadBottom: { top: 3 },
  repeatGlyphWrap: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center' },
  repeatRing: {
    width: 21, height: 21, borderRadius: 11, borderWidth: 2.5,
    borderTopColor: 'transparent', transform: [{ rotate: '-38deg' }],
  },
  repeatArrow: { position: 'absolute', top: -1, right: -1 },
  repeatOne: { position: 'absolute', fontSize: 10, fontWeight: '800' },
  queueHead: {
    flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between',
    marginTop: 22, marginBottom: 6,
  },
  queueTitle: { color: CREAM, fontSize: 17, fontWeight: '800', letterSpacing: -0.2 },
  queueMeta: { color: FAINT, fontSize: 12.5, fontWeight: '500' },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 8, paddingVertical: 7, borderRadius: 14,
    borderWidth: 1, borderColor: 'transparent', minHeight: 60,
  },
  rowCurrent: { backgroundColor: 'rgba(255,244,224,0.07)', borderColor: BORDER },
  rowPressed: { backgroundColor: 'rgba(255,244,224,0.1)' },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48 },
  rowArt: { width: 46, height: 46, borderRadius: 8 },
  rowTitle: { color: 'rgba(255,244,224,0.94)', fontSize: 15, fontWeight: '600' },
  rowSub: { color: MUTED, fontSize: 12.5, marginTop: 2 },
  nowMark: { color: ACCENT, fontSize: 13, fontWeight: '800' },
  stateCard: {
    marginTop: 14, padding: 14, borderRadius: 16, borderWidth: 1, borderColor: BORDER,
    backgroundColor: 'rgba(255,244,224,0.05)', gap: 8, alignItems: 'flex-start',
  },
  stateTitle: { color: CREAM, fontSize: 15.5, fontWeight: '700' },
  stateText: { color: MUTED, fontSize: 13.5, lineHeight: 19 },
  libraryContent: { paddingHorizontal: 20, paddingTop: 54, paddingBottom: 142 },
  backBtn: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  backText: { color: ACCENT, fontSize: 15, fontWeight: '700' },
  libraryTitle: { color: CREAM, fontSize: 28, fontWeight: '800', letterSpacing: -0.5, marginTop: 2 },
  librarySub: { color: MUTED, fontSize: 13.5, lineHeight: 19, marginTop: 5 },
  searchWrap: {
    flexDirection: 'row', alignItems: 'center', marginTop: 16, borderRadius: 14,
    borderWidth: 1, borderColor: BORDER, backgroundColor: GLASS_BG,
  },
  searchInput: { flex: 1, minHeight: 48, paddingHorizontal: 14, color: CREAM, fontSize: 15 },
  searchClear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  searchClearText: { color: MUTED, fontSize: 15, fontWeight: '700' },
  libraryActions: { flexDirection: 'row', flexWrap: 'nowrap', gap: 8, marginTop: 12 },
  actionPill: {
    minHeight: 38, paddingHorizontal: 13, borderRadius: 999,
    borderWidth: 1, borderColor: BORDER, backgroundColor: GLASS_BG,
    alignItems: 'center', justifyContent: 'center',
  },
  actionPillText: { color: CREAM, fontSize: 13, fontWeight: '700' },
  rowActionPill: {
    width: 44, height: 44, borderRadius: 22,
    borderWidth: 1, borderColor: BORDER, backgroundColor: GLASS_BG,
    alignItems: 'center', justifyContent: 'center',
  },
  rowActionPillText: { color: CREAM, fontSize: 16, fontWeight: '700' },
  downloadAllPill: {
    minHeight: 44, paddingHorizontal: 16, borderRadius: 999,
    backgroundColor: CREAM, alignItems: 'center', justifyContent: 'center',
  },
  downloadAllPillMuted: { opacity: 0.55 },
  downloadAllPillText: { color: INK, fontSize: 13.5, fontWeight: '800' },
  playlistDownloadAll: { alignSelf: 'flex-start', minHeight: 44, marginBottom: 8 },
  playlistCard: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 8, paddingVertical: 8, borderRadius: 16,
    borderWidth: 1, borderColor: BORDER, backgroundColor: GLASS_BG, marginBottom: 8,
  },
  playlistMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, borderRadius: 12 },
  playlistArt: { width: 56, height: 56, borderRadius: 10 },
  playlistTitle: { color: CREAM, fontSize: 16, fontWeight: '700' },
  playlistDesc: { color: MUTED, fontSize: 13, lineHeight: 17, marginTop: 2 },
  playlistMeta: { color: FAINT, fontSize: 12.5, marginTop: 4 },
  playlistPlayPill: {
    minHeight: 44, paddingHorizontal: 14, borderRadius: 999,
    flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: CREAM,
  },
  playlistPlayText: { color: INK, fontSize: 13.5, fontWeight: '800' },
  playlistPlayAll: { alignSelf: 'flex-start', marginTop: 16, marginBottom: 8 },
  playlistPlayDisabled: { opacity: 0.4 },
  versionFooter: { color: FAINT, fontSize: 12, marginTop: 30, textAlign: 'center' },
});
