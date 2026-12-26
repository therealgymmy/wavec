import { File, Paths } from 'expo-file-system';
import { SEED_TRACKS } from './tracks';
import type { Track } from './types';
import { sanitizeWaveformPeaks } from './logic/waveform';

/**
 * Player-state persistence across relaunch / iOS background kill.
 * Queue/current/position must survive; restore never autoplays.
 * Signed media URLs are bearer secrets with a 12h life — they are never
 * persisted. Library tracks restore by key and are re-signed on the
 * next manifest refresh (App.refreshLibrary); downloaded tracks restore
 * from local files and need no URL at all.
 */
export interface PersistedPlayer {
  queue: Track[];
  currentTrackId: string | null;
  positionSec: number;
  loopMode: 'all' | 'single' | 'none';
  shuffleOn: boolean;
  savedAt: string;
}

function stateFile(): File {
  return new File(Paths.document, 'player-state.json');
}

/** Bundled seed uri is a require() number — restore seeds by id.
 *  Signed http URLs (sig=…) and auth headers are never saved. */
function serializeTrack(t: Track): Track {
  const { headers: _h, ...rest } = t;
  const uri = typeof t.uri === 'string' && !t.uri.includes('sig=') ? t.uri : '';
  const artworkUrl = t.artworkUrl && !t.artworkUrl.includes('sig=') ? t.artworkUrl : undefined;
  return { ...rest, uri, artworkUrl };
}

function reviveTrack(raw: Track): Track | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.title !== 'string') return null;
  const t: Track = { ...raw, waveformPeaks: sanitizeWaveformPeaks(raw.waveformPeaks) };
  const seed = SEED_TRACKS.find((s) => s.id === t.id);
  if (seed && (typeof t.uri !== 'string' || t.uri === '')) return seed;
  // Library tracks restore with an empty uri until the manifest refresh
  // re-signs them by key; they stay visible in the queue meanwhile.
  if (t.source === 'library' && typeof t.key === 'string') return { ...t, uri: '' };
  if (typeof t.uri !== 'string' || t.uri === '') return null;
  return t;
}

export async function savePlayerState(p: PersistedPlayer): Promise<void> {
  try {
    const f = stateFile();
    if (!f.exists) f.create({ intermediates: true });
    await f.write(JSON.stringify({ ...p, queue: p.queue.map(serializeTrack) }));
  } catch {
    // Persistence is best-effort; never break playback.
  }
}

export async function loadPlayerState(): Promise<PersistedPlayer | null> {
  try {
    const f = stateFile();
    if (!f.exists) return null;
    const parsed = JSON.parse(await f.text()) as Partial<PersistedPlayer>;
    const queue = (Array.isArray(parsed.queue) ? parsed.queue : [])
      .map(reviveTrack)
      .filter((t): t is Track => t !== null);
    if (queue.length === 0) return null;
    return {
      queue,
      currentTrackId: typeof parsed.currentTrackId === 'string' ? parsed.currentTrackId : null,
      positionSec: Number.isFinite(parsed.positionSec) ? Math.max(0, parsed.positionSec as number) : 0,
      loopMode: parsed.loopMode === 'single' || parsed.loopMode === 'none' ? parsed.loopMode : 'all',
      shuffleOn: parsed.shuffleOn === true,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : '',
    };
  } catch {
    return null;
  }
}

/** First-run swipe hint (Option C discoverability): shown until the
 * first world swipe/tap, then never again. */
export async function loadSwipeHintSeen(): Promise<boolean> {
  try {
    return new File(Paths.document, 'swipe-hint-seen.txt').exists;
  } catch {
    return true;
  }
}

export async function saveSwipeHintSeen(): Promise<void> {
  try {
    const f = new File(Paths.document, 'swipe-hint-seen.txt');
    if (!f.exists) f.create({ intermediates: true });
    await f.write('1');
  } catch {
    // Best-effort; hint may show once more.
  }
}
