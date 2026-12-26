import { createAudioPlayer, type AudioPlayer } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { ensureAudioSession } from './audioSession';
import { hasPlayableSource, lockScreenMetadata, sanitizeTrack, trackToNativeSource } from './audioSource';
import { authHeaders, loadBackendConfig } from './backend/config';
import { logEvent, trackApi, trackError, trackEvent } from './diagnostics';
import { fetchLibraryTracks, loadIndex, storedToTrack } from './library';
import { mergeFreshLibraryTracks } from './logic/artwork';
import { loadPlayerState, savePlayerState } from './persist';
import { executeRemoteCommandOnce } from './remoteCommands';
import { SEED_TRACKS } from './tracks';
import type { CommandAck, CommandEnvelope, Track } from './types';

/**
 * Headless remote-start playback.
 *
 * When iOS launches WaveC for a silent push after a system kill, no
 * React tree is guaranteed to mount. The old wake path only persisted
 * an intent and waited for the user to foreground the app. This module
 * instead owns an imperative expo-audio player at module scope: it
 * restores the persisted queue, refreshes signed library URLs, prefers
 * downloaded local files, starts the requested track, waits for native
 * playback to actually advance, and only then lets the caller ack
 * "playing".
 *
 * While headless playback is active it advances the queue itself and
 * polls for later remote commands (pause/next/seek/set_queue), because
 * the React CommandClient socket does not exist in this process state.
 * When the React app mounts, it adopts the persisted queue/position and
 * stops this player before starting its playlist, avoiding double audio.
 */

export interface HeadlessSession {
  active: boolean;
  playing: boolean;
  currentTrackId: string | null;
  positionSec: number;
  queueLength: number;
  commandSeq?: number;
  updatedAt: number;
}

const SESSION_FILE = 'headless-session.json';
const PLAY_CONFIRM_TIMEOUT_MS = 7_000;

let player: AudioPlayer | null = null;
let queue: Track[] = [];
let currentIndex = 0;
let loopMode: 'all' | 'single' | 'none' = 'all';
let shuffleOn = false;
let activeCommandSeq: number | undefined;
let lastSessionWriteAt = 0;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let polling = false;
let lastPolledSeq = 0;
let advancing = false;

function sessionFile(): File {
  return new File(Paths.document, SESSION_FILE);
}

async function writeSession(playing: boolean): Promise<void> {
  const track = queue[currentIndex];
  const session: HeadlessSession = {
    active: !!player,
    playing,
    currentTrackId: track?.id ?? null,
    positionSec: player?.currentTime ?? 0,
    queueLength: queue.length,
    ...(activeCommandSeq !== undefined ? { commandSeq: activeCommandSeq } : {}),
    updatedAt: Date.now(),
  };
  try {
    const f = sessionFile();
    if (!f.exists) f.create({ intermediates: true });
    await f.write(JSON.stringify(session));
  } catch {
    // Best-effort handoff state.
  }
}

export async function loadHeadlessSession(): Promise<HeadlessSession | null> {
  try {
    const f = sessionFile();
    if (!f.exists) return null;
    const parsed = JSON.parse(await f.text()) as Partial<HeadlessSession>;
    if (typeof parsed.updatedAt !== 'number') return null;
    return {
      active: parsed.active === true,
      playing: parsed.playing === true,
      currentTrackId: typeof parsed.currentTrackId === 'string' ? parsed.currentTrackId : null,
      positionSec: Number.isFinite(parsed.positionSec) ? Math.max(0, parsed.positionSec as number) : 0,
      queueLength: Number.isFinite(parsed.queueLength) ? Math.max(0, parsed.queueLength as number) : 0,
      ...(typeof parsed.commandSeq === 'number' ? { commandSeq: parsed.commandSeq } : {}),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

async function persistQueue(positionSec: number): Promise<void> {
  if (queue.length === 0) return;
  await savePlayerState({
    queue,
    currentTrackId: queue[currentIndex]?.id ?? null,
    positionSec,
    loopMode,
    shuffleOn,
    savedAt: new Date().toISOString(),
  });
}

function localize(tracks: Track[], downloaded: Awaited<ReturnType<typeof loadIndex>>['downloaded']): Track[] {
  const byId = new Map(downloaded.map((d) => [d.id, d]));
  return tracks.map((track) => {
    const stored = byId.get(track.id);
    const local = stored ? storedToTrack(stored) : null;
    return local
      ? {
          ...track,
          uri: local.uri,
          headers: undefined,
          source: 'local' as const,
          waveformPeaks: track.waveformPeaks ?? local.waveformPeaks,
          artworkKey: track.artworkKey ?? local.artworkKey,
        }
      : track;
  });
}

async function restoredQueue(): Promise<{
  tracks: Track[];
  index: number;
  positionSec: number;
}> {
  const [persisted, index, manifest] = await Promise.all([
    loadPlayerState(),
    loadIndex(),
    fetchLibraryTracks().catch(() => ({ state: 'error' as const, message: 'manifest fetch failed' })),
  ]);
  loopMode = persisted?.loopMode ?? 'all';
  shuffleOn = persisted?.shuffleOn ?? false;
  let tracks = persisted?.queue?.length ? persisted.queue : SEED_TRACKS;
  if (manifest.state === 'ok') tracks = mergeFreshLibraryTracks(tracks, manifest.tracks);
  tracks = localize(tracks, index.downloaded).filter(hasPlayableSource);
  if (tracks.length === 0 && manifest.state === 'ok') {
    tracks = localize(manifest.tracks, index.downloaded).filter(hasPlayableSource);
  }
  const found = persisted?.currentTrackId
    ? tracks.findIndex((t) => t.id === persisted.currentTrackId)
    : -1;
  return {
    tracks,
    index: found >= 0 ? found : 0,
    positionSec: found >= 0 ? (persisted?.positionSec ?? 0) : 0,
  };
}

async function commandQueue(envelope: CommandEnvelope): Promise<{
  tracks: Track[];
  index: number;
  positionSec: number;
} | null> {
  if (envelope.command.type !== 'set_queue') return null;
  const [index, manifest] = await Promise.all([
    loadIndex(),
    fetchLibraryTracks().catch(() => ({ state: 'error' as const, message: 'manifest fetch failed' })),
  ]);
  let tracks = (Array.isArray(envelope.command.tracks) ? envelope.command.tracks : [])
    .map((t, i) => sanitizeTrack(t, i))
    .filter((t): t is Track => t !== null);
  if (manifest.state === 'ok') tracks = mergeFreshLibraryTracks(tracks, manifest.tracks);
  tracks = localize(tracks, index.downloaded).filter(hasPlayableSource);
  if (tracks.length === 0) return null;
  const startIndex = typeof envelope.command.startIndex === 'number' &&
      Number.isFinite(envelope.command.startIndex)
    ? Math.min(Math.max(0, Math.floor(envelope.command.startIndex)), tracks.length - 1)
    : 0;
  shuffleOn = false;
  return { tracks, index: startIndex, positionSec: 0 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPlayback(startPosition: number): Promise<CommandAck> {
  const track = queue[currentIndex];
  if (!player || !track) return { result: 'error', detail: 'no-headless-player' };
  const deadline = Date.now() + PLAY_CONFIRM_TIMEOUT_MS;
  let firstPlayingAt: number | null = null;
  let firstTime = player.currentTime;
  let retry1 = false;
  let retry2 = false;
  while (Date.now() < deadline) {
    const status = player.currentStatus;
    if (status.error) {
      return { result: 'error', detail: status.error.slice(0, 200), trackId: track.id };
    }
    if (player.playing) {
      if (firstPlayingAt === null) {
        firstPlayingAt = Date.now();
        firstTime = player.currentTime;
      }
      const advanced = player.currentTime - Math.max(firstTime, startPosition);
      if (advanced >= 0.3 || (player.currentTime > startPosition + 0.3 && player.playbackRate > 0)) {
        await writeSession(true);
        await persistQueue(player.currentTime);
        return { result: 'playing', trackId: track.id, currentTime: player.currentTime };
      }
    }
    const elapsed = PLAY_CONFIRM_TIMEOUT_MS - (deadline - Date.now());
    if (!retry1 && elapsed > 1_500) {
      retry1 = true;
      await ensureAudioSession();
      try { player.play(); } catch { /* next retry */ }
    }
    if (!retry2 && elapsed > 3_500) {
      retry2 = true;
      // Retry after restore/library refresh: re-sign/localize the queue
      // and replace a stalled stream source before giving up.
      const refreshed = await restoredQueue().catch(() => null);
      const fresh = refreshed?.tracks.find((t) => t.id === track.id);
      if (fresh && String(fresh.uri) !== String(track.uri)) {
        queue[currentIndex] = fresh;
        const source = trackToNativeSource(fresh);
        if (source) {
          try {
            player.replace(source);
            if (startPosition > 1) await player.seekTo(startPosition).catch(() => undefined);
          } catch { /* play retry below */ }
        }
      }
      await ensureAudioSession();
      try { player.play(); } catch { /* timeout ack */ }
    }
    await sleep(200);
  }
  await writeSession(false);
  return {
    result: 'error',
    detail: player.isBuffering ? 'playback-buffering-timeout' : 'playback-not-confirmed',
    trackId: track.id,
    currentTime: player.currentTime,
  };
}

async function startAt(index: number, positionSec: number): Promise<CommandAck> {
  const track = queue[index];
  if (!track) return { result: 'error', detail: 'empty-queue' };
  const source = trackToNativeSource(track);
  if (!source) return { result: 'error', detail: 'no-playable-source', trackId: track.id };
  currentIndex = index;
  await ensureAudioSession();
  if (!player) {
    player = createAudioPlayer(source, { updateInterval: 500 });
    player.addListener('playbackStatusUpdate', (status) => {
      if (status.didJustFinish) void advanceAfterFinish();
      const now = Date.now();
      if (now - lastSessionWriteAt > 5_000) {
        lastSessionWriteAt = now;
        void writeSession(status.playing);
        void persistQueue(status.currentTime);
      }
    });
  } else {
    player.replace(source);
  }
  try {
    player.loop = loopMode === 'single';
    player.setActiveForLockScreen(true, lockScreenMetadata(track), {
      showNextTrack: false,
      showPreviousTrack: false,
    });
  } catch (err) {
    logEvent('headless-lockscreen-failed', String(err).slice(0, 200));
    trackError('playback.lockscreen_failed', err, {
      props: { trackId: track.id, headless: true },
    });
  }
  if (positionSec > 1) {
    await Promise.race([
      player.seekTo(positionSec).catch(() => undefined),
      sleep(2_000),
    ]);
  }
  try {
    player.play();
  } catch (err) {
    return { result: 'error', detail: String(err).slice(0, 200), trackId: track.id };
  }
  logEvent('headless-play-requested', track.id);
  trackEvent('playback.intent', {
    action: 'play', outcome: 'started', screen: 'music',
    props: {
      origin: 'headless', headless: true, trackId: track.id,
      queueIndex: currentIndex, queueLength: queue.length,
      positionSec: Math.round(positionSec * 10) / 10,
    },
  });
  const ack = await waitForPlayback(positionSec);
  trackEvent('playback.state', {
    outcome: ack.result === 'playing' ? 'observed' : 'failed',
    severity: ack.result === 'playing' ? 'info' : 'warn',
    screen: 'music',
    props: {
      headless: true, playing: ack.result === 'playing',
      trackId: track.id, queueIndex: currentIndex,
    },
  });
  if (ack.result === 'playing') startCommandPolling();
  return ack;
}

async function advanceAfterFinish(): Promise<void> {
  if (advancing || !player) return;
  advancing = true;
  try {
    if (loopMode === 'single') return; // native loop handles it
    let next = currentIndex + 1;
    if (next >= queue.length) {
      if (loopMode !== 'all') {
        await writeSession(false);
        await persistQueue(0);
        return;
      }
      next = 0;
    }
    logEvent('headless-advance', queue[next]?.id ?? String(next));
    trackEvent('playback.ended', {
      outcome: 'observed', screen: 'music',
      props: {
        headless: true, trackId: queue[next]?.id ?? 'unknown',
        queueIndex: next, queueLength: queue.length, loopMode,
      },
    });
    await startAt(next, 0);
  } finally {
    advancing = false;
  }
}

export function isHeadlessPlaybackActive(): boolean {
  return !!player;
}

export async function stopHeadlessPlayback(reason: string): Promise<void> {
  stopCommandPolling();
  const p = player;
  player = null;
  if (p) {
    try { p.pause(); } catch { /* already stopped */ }
    try { p.clearLockScreenControls(); } catch { /* best effort */ }
    try { p.remove(); } catch { /* best effort */ }
  }
  await writeSession(false);
  logEvent('headless-stopped', reason);
  if (p) {
    trackEvent('playback.headless_stopped', {
      outcome: 'observed', screen: 'music',
      props: { headless: true, reason },
    });
  }
}

async function executeHeadless(envelope: CommandEnvelope): Promise<CommandAck> {
  activeCommandSeq = envelope.seq;
  if (typeof envelope.seq === 'number') lastPolledSeq = Math.max(lastPolledSeq, envelope.seq);
  const cmd = envelope.command;
  switch (cmd.type) {
    case 'play':
    case 'resume': {
      if (player && queue.length > 0) {
        await ensureAudioSession();
        try { player.play(); } catch { /* confirmation below */ }
        const ack = await waitForPlayback(player.currentTime);
        if (ack.result === 'playing') startCommandPolling();
        return ack;
      }
      const restored = await restoredQueue();
      queue = restored.tracks;
      if (queue.length === 0) return { result: 'error', detail: 'empty-queue' };
      return startAt(restored.index, restored.positionSec);
    }
    case 'set_queue': {
      const next = await commandQueue(envelope);
      if (!next) return { result: 'error', detail: 'empty-queue' };
      queue = next.tracks;
      await persistQueue(0);
      if (cmd.autoplay) return startAt(next.index, 0);
      currentIndex = next.index;
      await writeSession(false);
      return { result: 'executed', trackId: queue[currentIndex]?.id ?? null };
    }
    case 'pause':
      if (player) {
        try { player.pause(); } catch { /* already paused */ }
        await writeSession(false);
        await persistQueue(player.currentTime);
      }
      return { result: 'paused', trackId: queue[currentIndex]?.id ?? null, currentTime: player?.currentTime };
    case 'next':
      if (queue.length === 0) return { result: 'error', detail: 'empty-queue' };
      return startAt((currentIndex + 1) % queue.length, 0);
    case 'previous':
      if (queue.length === 0) return { result: 'error', detail: 'empty-queue' };
      return startAt((currentIndex - 1 + queue.length) % queue.length, 0);
    case 'seek':
      if (!player) return { result: 'error', detail: 'no-headless-player' };
      await player.seekTo(Math.max(0, cmd.seconds)).catch(() => undefined);
      return {
        result: player.playing ? 'playing' : 'paused',
        trackId: queue[currentIndex]?.id ?? null,
        currentTime: player.currentTime,
      };
    default:
      return { result: 'error', detail: `headless-unsupported:${cmd.type}` };
  }
}

export async function executeHeadlessCommand(envelope: CommandEnvelope): Promise<CommandAck> {
  return executeRemoteCommandOnce(envelope, executeHeadless);
}

function stopCommandPolling(): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  polling = false;
}

/** While audio keeps this process alive headlessly, poll for later
 *  commands. Stops on App adoption/stop; never runs when idle. */
function startCommandPolling(): void {
  if (polling || !player) return;
  polling = true;
  const poll = async () => {
    if (!polling || !player) return;
    try {
      const config = await loadBackendConfig();
      if (config) {
        const res = await fetch(`${config.backendUrl}/v2/commands?since=${lastPolledSeq}`, {
          headers: authHeaders(config),
        });
        if (res.ok) {
          const body = (await res.json()) as {
            commands?: Array<Partial<CommandEnvelope> & { command: CommandEnvelope['command'] }>;
          };
          for (const item of Array.isArray(body.commands) ? body.commands : []) {
            if (typeof item.seq !== 'number' || item.seq <= lastPolledSeq) continue;
            lastPolledSeq = item.seq;
            await executeHeadlessCommand({
              seq: item.seq,
              commandId: item.commandId,
              issuedAt: item.issuedAt,
              expiresAt: item.expiresAt,
              fallbackExpiresAt: item.fallbackExpiresAt,
              visiblePushSentAt: item.visiblePushSentAt,
              targetPrincipalId: item.targetPrincipalId,
              source: 'poll',
              command: item.command,
            });
            if (!player) return;
          }
        }
      }
    } catch (err) {
      logEvent('headless-poll-failed', String(err).slice(0, 200));
      trackApi('command-poll', Date.now(), false);
    } finally {
      if (polling && player) pollTimer = setTimeout(() => void poll(), 5_000);
    }
  };
  pollTimer = setTimeout(() => void poll(), 5_000);
}
