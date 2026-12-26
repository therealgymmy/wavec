import { File, Paths } from 'expo-file-system';
import {
  mergeSyncState,
  migrateLegacyPodcastState,
  validateSyncState,
  type SyncStateV2,
} from '../../../../shared/protocol';
import { authHeaders, loadBackendConfig } from './config';
import { applySyncDoc, diffToSyncDoc, type LocalPodcastState } from './podcastSyncLogic';
import { logEvent, trackError, trackEvent } from '../diagnostics';

/**
 * Podcast-state sync against the paired backend. Local-first: every
 * failure path returns null and the app keeps working offline; the next
 * schedule/foreground retries. Downloads never sync (device-local files,
 * manual-download rule).
 *
 * Cadence: debounced 4s after a change, at most one push per 30s while
 * playing (progress persists every ~5s bucket). A 4-hour listening day
 * is ~480 small requests — well inside Cloudflare free tier.
 */

interface SyncMeta {
  doc: SyncStateV2;
  version: number;
  principalId: string;
}

function metaFile(): File {
  return new File(Paths.document, 'podcast-sync-meta.json');
}

async function loadMeta(): Promise<SyncMeta | null> {
  try {
    const f = metaFile();
    if (!f.exists) return null;
    const parsed = JSON.parse(await f.text()) as Partial<SyncMeta>;
    const doc = validateSyncState(parsed.doc);
    if (!doc || typeof parsed.principalId !== 'string') return null;
    return { doc, version: typeof parsed.version === 'number' ? parsed.version : 0, principalId: parsed.principalId };
  } catch {
    return null;
  }
}

async function saveMeta(meta: SyncMeta): Promise<void> {
  try {
    const f = metaFile();
    if (!f.exists) f.create({ intermediates: true });
    await f.write(JSON.stringify(meta));
  } catch {
    // Losing meta only means next sync takes the first-sync union path.
  }
}

export type SyncOutcome<T> =
  | { state: 'unpaired' }
  | { state: 'offline' }
  | { state: 'synced'; podcastState: T; version: number };

let inFlight: Promise<SyncOutcome<never>> | null = null;

/**
 * One pull-merge-push round. Returns the merged local state to apply.
 * Concurrent calls coalesce onto the in-flight round.
 */
export function syncPodcastState<T extends LocalPodcastState>(local: T): Promise<SyncOutcome<T>> {
  if (inFlight) return inFlight as Promise<SyncOutcome<T>>;
  const run = (async (): Promise<SyncOutcome<T>> => {
    const config = await loadBackendConfig();
    if (!config) return { state: 'unpaired' };
    const syncStartedAt = Date.now();
    try {
      const getRes = await fetch(`${config.backendUrl}/v2/sync/podcasts`, {
        headers: authHeaders(config),
      });
      if (!getRes.ok) return { state: 'offline' };
      const server = (await getRes.json()) as { version?: number; state?: unknown };
      const serverDoc = validateSyncState(server.state);
      if (!serverDoc) return { state: 'offline' };

      const meta = await loadMeta();
      const now = Date.now();
      let candidate: SyncStateV2;
      if (meta && meta.principalId === config.principalId) {
        // Normal path: local is a descendant of the last applied doc, so
        // removals are deliberate tombstones (see podcastSyncLogic).
        candidate = mergeSyncState(serverDoc, diffToSyncDoc(meta.doc, local, config.principalId, now));
      } else {
        // First sync for this pairing: union-merge local state. A fresh
        // install must never tombstone the owner's existing library.
        candidate = mergeSyncState(
          serverDoc,
          migrateLegacyPodcastState(
            local as unknown as Parameters<typeof migrateLegacyPodcastState>[0],
            config.principalId,
            now,
          ),
        );
      }

      const putRes = await fetch(`${config.backendUrl}/v2/sync/podcasts`, {
        method: 'PUT',
        headers: { ...authHeaders(config), 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: candidate }),
      });
      if (!putRes.ok) return { state: 'offline' };
      const merged = (await putRes.json()) as { version?: number; state?: unknown };
      const mergedDoc = validateSyncState(merged.state);
      if (!mergedDoc) return { state: 'offline' };
      const version = typeof merged.version === 'number' ? merged.version : 0;
      await saveMeta({ doc: mergedDoc, version, principalId: config.principalId });
      logEvent('podcast-sync-ok', `v${version} shows=${Object.keys(mergedDoc.shows).length}`);
      trackEvent('podcast.sync', {
        outcome: 'succeeded', durationMs: Date.now() - syncStartedAt,
        coalesceMs: 60_000,
        props: {
          api: 'podcast-sync', syncVersion: version,
          showCount: Object.keys(mergedDoc.shows).length,
          count: Object.keys(mergedDoc.episodes).length,
        },
      });
      return { state: 'synced', podcastState: applySyncDoc(mergedDoc, local), version };
    } catch (err) {
      logEvent('podcast-sync-failed', String(err).slice(0, 160));
      trackError('podcast.sync', err, {
        durationMs: Date.now() - syncStartedAt, coalesceMs: 60_000,
        props: { api: 'podcast-sync' },
      });
      return { state: 'offline' };
    }
  })();
  inFlight = run as Promise<SyncOutcome<never>>;
  void run.finally(() => {
    if (inFlight === (run as Promise<SyncOutcome<never>>)) inFlight = null;
  });
  return run;
}

const DEBOUNCE_MS = 4000;
const MIN_INTERVAL_MS = 30000;
let scheduleTimer: ReturnType<typeof setTimeout> | null = null;
let lastSyncAt = 0;

/**
 * Debounced/throttled sync after a local change. `getLocal` is read at
 * fire time so bursts collapse into one round with the latest state;
 * `onMerged` applies the result (and must not itself schedule a sync
 * loop — applying an already-merged doc diffs to a no-op).
 */
export function schedulePodcastSync<T extends LocalPodcastState>(
  getLocal: () => T | null,
  onMerged: (state: T) => void,
): void {
  if (scheduleTimer) clearTimeout(scheduleTimer);
  const wait = Math.max(DEBOUNCE_MS, MIN_INTERVAL_MS - (Date.now() - lastSyncAt));
  scheduleTimer = setTimeout(() => {
    scheduleTimer = null;
    const local = getLocal();
    if (!local) return;
    lastSyncAt = Date.now();
    void syncPodcastState(local).then((outcome) => {
      if (outcome.state === 'synced') onMerged(outcome.podcastState);
    });
  }, wait);
}

/** Immediate sync (launch, foreground, just paired). */
export function syncPodcastNow<T extends LocalPodcastState>(
  local: T,
  onMerged: (state: T) => void,
): void {
  lastSyncAt = Date.now();
  void syncPodcastState(local).then((outcome) => {
    if (outcome.state === 'synced') onMerged(outcome.podcastState);
  });
}
