import Constants from 'expo-constants';
import { File, Paths } from 'expo-file-system';
import * as Updates from 'expo-updates';
import { AppState, Dimensions, Platform } from 'react-native';
import {
  RollupAccumulator,
  TELEMETRY_LIMITS,
  latencyBucket,
  shouldReportLongTaskDrift,
  makeTelemetryBatch,
  resolveTelemetryEnabled,
  sanitizeTelemetryEvent,
  telemetryBackoffMs,
  telemetryErrorProps,
  telemetryUuid,
  trimTelemetryQueue,
  type TelemetryBatch,
  type RollupSample,
  type TelemetryEvent,
  type TelemetryEventInput,
} from './logic/telemetry';

/**
 * Version identity + persisted event log (Dec 18 2026 background stops).
 * User report: "Add some sort of version in the diagnostic logging so we know
 * which version the app is running." Every state report and event-log
 * entry carries this, and the Library footer shows it.
 *
 * Native build number: expo-application is NOT a direct dependency and
 * its native module may not be in the installed binary — importing it
 * OTA could crash. Constants.expoConfig.version is baked at build/OTA
 * bundle time and safe. Add expo-application at next native rebuild.
 */
export interface VersionInfo {
  appVersion: string;
  otaUpdateId: string | null;
  runtimeVersion: string | null;
  channel: string | null;
  gitCommit: string;
  isEmbeddedLaunch: boolean | null;
}

export function versionInfo(): VersionInfo {
  let otaUpdateId: string | null = null;
  let runtimeVersion: string | null = null;
  let channel: string | null = null;
  let isEmbeddedLaunch: boolean | null = null;
  try {
    otaUpdateId = Updates.updateId ?? null;
    runtimeVersion = Updates.runtimeVersion ?? null;
    channel = Updates.channel ?? null;
    isEmbeddedLaunch = Updates.isEmbeddedLaunch ?? null;
  } catch {
    // Updates module unavailable (dev) — version fields stay null.
  }
  return {
    appVersion: Constants.expoConfig?.version ?? 'unknown',
    otaUpdateId,
    runtimeVersion,
    channel,
    gitCommit: (process.env.EXPO_PUBLIC_GIT_COMMIT ?? '').slice(0, 12) || 'dev',
    isEmbeddedLaunch,
  };
}

export function versionLabel(v: VersionInfo = versionInfo()): string {
  const ota = v.otaUpdateId ? v.otaUpdateId.slice(0, 8) : 'embedded';
  return `v${v.appVersion} · OTA ${ota} · ${v.channel ?? 'no-channel'} · ${v.gitCommit}`;
}

export interface DiagEvent {
  at: string;
  type: string;
  detail?: string;
}

const MAX_EVENTS = 200;
let events: DiagEvent[] = [];
let loaded = false;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

function logFile(): File {
  return new File(Paths.document, 'event-log.json');
}

async function loadEvents(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const f = logFile();
    if (f.exists) {
      const parsed = JSON.parse(await f.text()) as DiagEvent[];
      if (Array.isArray(parsed)) {
        // Keep prior-session events (attribution across kills), newest last.
        events = [...parsed.slice(-MAX_EVENTS), ...events].slice(-MAX_EVENTS);
      }
    }
  } catch {
    // Best-effort diagnostics; never break playback.
  }
}

function scheduleWrite(): void {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    void (async () => {
      try {
        const f = logFile();
        if (!f.exists) f.create({ intermediates: true });
        await f.write(JSON.stringify(events.slice(-MAX_EVENTS)));
      } catch {
        // Best-effort.
      }
    })();
  }, 1000);
}

/** Record a diagnostic event; persisted on device, tail rides in state reports. */
export function logEvent(type: string, detail?: string): void {
  events = [...events, { at: new Date().toISOString(), type, ...(detail ? { detail } : {}) }]
    .slice(-MAX_EVENTS);
  void loadEvents().then(scheduleWrite);
}

export function recentEvents(n = 20): DiagEvent[] {
  return events.slice(-n);
}

// ---------------------------------------------------------------------------
// Telemetry (Phase 1): structured, allowlisted events queued on device
// and batch-uploaded to the owner's paired backend
// (POST /v2/telemetry/batch, schema v1 — see src/logic/telemetry.ts).
//
// Invariants: trackEvent() is synchronous, cheap, and never throws;
// uploading is opportunistic (launch / foreground / background /
// 5min interval / error-immediate / 50 queued) with backoff, and never
// blocks playback or UI. Heartbeats fold into session.rollup
// (1/30min/kind) instead of per-30s events. Unpaired =
// queue stays on device (bounded, oldest debug dropped first). A
// simulator pairs as its own principal and its events carry
// environment=simulator, so test data never pollutes the phone's.
// ---------------------------------------------------------------------------

export type { TelemetryEvent, TelemetryEventInput } from './logic/telemetry';

export type TelemetrySendStatus = 'sent' | 'unpaired' | 'retry' | 'drop';
export interface TelemetrySendResult {
  status: TelemetrySendStatus;
  httpStatus?: number;
}
type TelemetrySender = (batch: TelemetryBatch) => Promise<TelemetrySendResult>;

let telemetrySender: TelemetrySender | null = null;

/** Telemetry is ON by default (Dec 26 2026): events go only to
 *  the household's own backend — never to a project/third-party
 *  collector — and the backend also refuses unless
 *  TELEMETRY_ENABLED=true (its deploy default). Only an explicit
 *  toggle-off in Backend settings disables it; that choice
 *  persists in a small marker file in Documents ("0" = off,
 *  absent/"1" = on) and survives updates. Until the marker has
 *  loaded, nothing is recorded, so a stored off is never
 *  raced at startup. */
let telemetryOptedIn = true;
let telemetryOptInLoaded = false;
export function telemetryEnabled(): boolean {
  return telemetryOptInLoaded && telemetryOptedIn;
}
export async function loadTelemetryOptIn(): Promise<boolean> {
  if (telemetryOptInLoaded) return telemetryOptedIn;
  try {
    const marker = new File(Paths.document, 'telemetry-opt-in.txt');
    telemetryOptedIn = resolveTelemetryEnabled(
      marker.exists ? await marker.text() : null);
  } catch { telemetryOptedIn = true; }
  telemetryOptInLoaded = true;
  return telemetryOptedIn;
}
export async function setTelemetryOptIn(enabled: boolean): Promise<void> {
  telemetryOptedIn = enabled;
  telemetryOptInLoaded = true;
  try {
    const marker = new File(Paths.document, 'telemetry-opt-in.txt');
    if (!marker.exists) marker.create({ intermediates: true });
    await marker.write(enabled ? '1' : '0');
  } catch { /* in-memory choice still applies this session */ }
  if (!enabled) {
    telemetryQueue = [];
    try { telemetryFile().delete(); } catch { /* best effort */ }
  }
}

/** Registered by src/backend/config.ts (the credential owner) so this
 *  module never imports the Keychain config — no import cycle, and the
 *  token never passes through diagnostics. */
export function registerTelemetrySender(sender: TelemetrySender): void {
  telemetrySender = sender;
}

const telemetrySessionId = telemetryUuid();
let telemetrySeq = 0;
let telemetryQueue: TelemetryEvent[] = [];
let telemetryLoaded = false;
let telemetryLoadPromise: Promise<void> | null = null;
let telemetryWriteTimer: ReturnType<typeof setTimeout> | null = null;
let telemetryFlushInFlight = false;
let telemetryFlushAttempt = 0;
let telemetryNextFlushAt = 0;
let telemetryDropped = 0;
/** Composed-but-unacked batch: batchId is reused verbatim on retry of
 *  the exact same event set (server dedupes whole-batch + per-event). */
let telemetryPendingBatch: { batchId: string; idsKey: string } | null = null;
let telemetryInitialized = false;
const telemetryCoalesce = new Map<string, number>();

export function telemetrySession(): string {
  return telemetrySessionId;
}

function telemetryFile(): File {
  return new File(Paths.document, 'telemetry-queue.json');
}

function environmentLabel(): string {
  try {
    const isDevice = (Constants as { isDevice?: boolean }).isDevice;
    if (isDevice === false) return 'simulator';
  } catch {
    /* fall through */
  }
  return typeof __DEV__ !== 'undefined' && __DEV__ ? 'dev' : 'device';
}

function sessionProps(launchKind: string): Record<string, unknown> {
  const v = versionInfo();
  const props: Record<string, unknown> = {
    appVersion: v.appVersion,
    gitCommit: v.gitCommit,
    platform: Platform.OS,
    environment: environmentLabel(),
    isDev: typeof __DEV__ !== 'undefined' ? !!__DEV__ : false,
    launchKind,
  };
  if (v.otaUpdateId) props.otaUpdateId = v.otaUpdateId;
  if (v.runtimeVersion) props.runtimeVersion = v.runtimeVersion;
  if (v.channel) props.channel = v.channel;
  if (v.isEmbeddedLaunch !== null) props.isEmbeddedLaunch = v.isEmbeddedLaunch;
  const osMajor = Number.parseInt(String(Platform.Version), 10);
  if (Number.isFinite(osMajor)) props.osMajor = osMajor;
  try {
    props.deviceClass = Dimensions.get('window').width >= 600 ? 'tablet' : 'phone';
  } catch {
    props.deviceClass = 'unknown';
  }
  return props;
}

async function loadTelemetryQueue(): Promise<void> {
  if (telemetryLoaded) return;
  if (!telemetryLoadPromise) {
    telemetryLoadPromise = (async () => {
      try {
        const f = telemetryFile();
        if (f.exists) {
          const parsed = JSON.parse(await f.text()) as unknown;
          if (Array.isArray(parsed)) {
            const restored = parsed
              .map((e) => sanitizeTelemetryEvent(e))
              .filter((e): e is TelemetryEvent => e !== null);
            // Prior-session events first (attribution across kills),
            // then anything tracked before the load finished.
            const seen = new Set(telemetryQueue.map((e) => e.eventId));
            telemetryQueue = [
              ...restored.filter((e) => !seen.has(e.eventId)),
              ...telemetryQueue,
            ];
            const trimmed = trimTelemetryQueue(telemetryQueue);
            telemetryQueue = trimmed.events;
            telemetryDropped += trimmed.dropped;
          }
        }
      } catch {
        // Corrupt queue file: start fresh; diagnostics never break the app.
      }
      telemetryLoaded = true;
    })();
  }
  return telemetryLoadPromise;
}

function persistTelemetryQueue(): void {
  if (telemetryWriteTimer) return;
  telemetryWriteTimer = setTimeout(() => {
    telemetryWriteTimer = null;
    void (async () => {
      try {
        await loadTelemetryQueue();
        const f = telemetryFile();
        if (!f.exists) f.create({ intermediates: true });
        await f.write(JSON.stringify(telemetryQueue));
      } catch {
        // Best-effort; in-memory queue still flushes this session.
      }
    })();
  }, 1000);
}

export interface TrackOptions extends Omit<TelemetryEventInput, 'type'> {
  /** Drop repeats of the same type/action/screen/id within this window. */
  coalesceMs?: number;
}

/** Record one structured telemetry event. Never throws, never blocks. */
export function trackEvent(type: string, opts: TrackOptions = {}): void {
  if (!telemetryEnabled()) return;
  try {
    const now = Date.now();
    if (opts.coalesceMs && opts.coalesceMs > 0) {
      const idProp = opts.props?.trackId ?? opts.props?.episodeId ?? '';
      const key = `${type}|${opts.action ?? ''}|${opts.screen ?? ''}|${String(idProp)}`;
      const last = telemetryCoalesce.get(key) ?? 0;
      if (now - last < opts.coalesceMs) return;
      telemetryCoalesce.set(key, now);
      if (telemetryCoalesce.size > 200) telemetryCoalesce.clear();
    }
    const event = sanitizeTelemetryEvent({
      eventId: telemetryUuid(),
      sessionId: telemetrySessionId,
      seq: telemetrySeq++,
      ts: opts.ts ?? new Date(now).toISOString(),
      type,
      severity: opts.severity ?? 'info',
      screen: opts.screen,
      action: opts.action,
      outcome: opts.outcome,
      durationMs: opts.durationMs,
      props: opts.props,
    });
    if (!event) return;
    const trimmed = trimTelemetryQueue([...telemetryQueue, event]);
    telemetryQueue = trimmed.events;
    telemetryDropped += trimmed.dropped;
    persistTelemetryQueue();
    if (event.severity === 'error') {
      void flushTelemetry('error');
    } else if (telemetryQueue.length >= TELEMETRY_LIMITS.flushAtEvents) {
      void flushTelemetry('threshold');
    }
  } catch {
    // Telemetry must never take down playback/UI.
  }
}

/** API outcome helper: failures always, successes only when slow —
 *  fast routine successes (polling, state reports) would be spam. */
export function trackApi(
  api: string,
  startedAtMs: number,
  ok: boolean,
  httpStatus?: number,
): void {
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  if (ok && durationMs < 2000) return;
  trackEvent('api.request', {
    severity: ok ? 'warn' : 'error',
    outcome: ok ? 'succeeded' : 'failed',
    durationMs,
    coalesceMs: ok ? 0 : 30_000,
    props: {
      api,
      latencyBucket: latencyBucket(durationMs),
      ...(httpStatus ? { httpStatus } : {}),
    },
  });
}

export function trackError(
  type: string,
  err: unknown,
  opts: TrackOptions = {},
): void {
  trackEvent(type, {
    severity: 'error',
    outcome: 'failed',
    ...opts,
    props: { ...telemetryErrorProps(err), ...(opts.props ?? {}) },
  });
}

/**
 * Upload queued events in bounded batches. Safe to call from anywhere,
 * any time: unpaired/offline/backoff all resolve quietly with the
 * queue intact (except a server-rejected poison batch, which drops so
 * it cannot block the queue forever).
 */
export async function flushTelemetry(
  reason: string = 'manual',
): Promise<void> {
  if (!telemetryEnabled()) return;
  if (telemetryFlushInFlight || !telemetrySender) return;
  if (Date.now() < telemetryNextFlushAt && reason === 'interval') return;
  telemetryFlushInFlight = true;
  try {
    await loadTelemetryQueue();
    // Bound work per flush; the interval/next trigger continues.
    for (let round = 0; round < 4 && telemetryQueue.length > 0; round++) {
      const batchEvents = telemetryQueue.slice(0, TELEMETRY_LIMITS.clientBatchSize);
      const idsKey = batchEvents.map((e) => e.eventId).join(',');
      if (!telemetryPendingBatch || telemetryPendingBatch.idsKey !== idsKey) {
        telemetryPendingBatch = { batchId: telemetryUuid(), idsKey };
      }
      const result = await telemetrySender(
        makeTelemetryBatch(batchEvents, new Date(), undefined,
          telemetryPendingBatch.batchId),
      );
      if (result.status === 'sent' || result.status === 'drop') {
        telemetryPendingBatch = null;
        const sentIds = new Set(batchEvents.map((e) => e.eventId));
        telemetryQueue = telemetryQueue.filter((e) => !sentIds.has(e.eventId));
        telemetryFlushAttempt = 0;
        telemetryNextFlushAt = 0;
        persistTelemetryQueue();
        if (result.status === 'drop') break;
      } else if (result.status === 'unpaired') {
        break; // stays queued until pairing; no retry spin
      } else {
        telemetryFlushAttempt += 1;
        const jitter = Math.floor(Math.random() * 1000);
        telemetryNextFlushAt =
          Date.now() + telemetryBackoffMs(telemetryFlushAttempt) + jitter;
        break;
      }
    }
  } catch {
    telemetryFlushAttempt += 1;
    telemetryNextFlushAt = Date.now() + telemetryBackoffMs(telemetryFlushAttempt);
  } finally {
    telemetryFlushInFlight = false;
  }
}

function installUnhandledHandlers(): void {
  try {
    const g = globalThis as unknown as {
      ErrorUtils?: {
        getGlobalHandler?: () => ((err: Error, isFatal?: boolean) => void) | null;
        setGlobalHandler?: (h: (err: Error, isFatal?: boolean) => void) => void;
      };
      addEventListener?: (name: string, fn: (e: unknown) => void) => void;
    };
    const previous = g.ErrorUtils?.getGlobalHandler?.();
    g.ErrorUtils?.setGlobalHandler?.((err, isFatal) => {
      trackError('error.unhandled', err, {
        props: { reason: isFatal ? 'fatal' : 'non-fatal' },
      });
      void flushTelemetry('error');
      previous?.(err, isFatal);
    });
    g.addEventListener?.('unhandledrejection', (e) => {
      const reason = (e as { reason?: unknown })?.reason ?? e;
      trackError('error.unhandled_rejection', reason, { coalesceMs: 10_000 });
    });
  } catch {
    // Handler installation is best-effort.
  }
}

let perfTimer: ReturnType<typeof setInterval> | null = null;

/** JS long-task monitor: 1s interval drift, foreground only.
 *  Drift across backgrounding is iOS timer throttling/suspension,
 *  not a UI block (Dec 23 2026: all four 'unknown' long tasks landed
 *  on/after app.background) — shouldReportLongTaskDrift excludes
 *  non-active states and intervals containing an AppState
 *  transition. Events are named (action + task/label) so future
 *  cards identify the measurement instead of 'unknown'; action and
 *  label survive even a backend that predates the `task` allowlist. */
let perfAppStateChangedAt = 0;
function startPerfMonitor(): void {
  if (perfTimer) return;
  AppState.addEventListener('change', () => {
    perfAppStateChangedAt = Date.now();
  });
  let expected = Date.now() + 1000;
  perfTimer = setInterval(() => {
    const now = Date.now();
    const drift = now - expected;
    const intervalStart = expected - 1000;
    expected = now + 1000;
    const appState = AppState.currentState ?? 'unknown';
    if (
      shouldReportLongTaskDrift({
        driftMs: drift,
        appState,
        transitionedDuringInterval:
          perfAppStateChangedAt >= intervalStart,
      })
    ) {
      trackEvent('perf.long_task', {
        severity: 'warn',
        outcome: 'observed',
        action: 'js_timer_drift',
        durationMs: drift,
        coalesceMs: 30_000,
        props: {
          task: 'js_timer_drift',
          label: 'js_timer_drift',
          appState: 'active',
          driftMs: drift,
        },
      });
    }
  }, 1000);
}

// Heartbeat rollup: one accumulator per playback kind so music and
// podcast positions never mix in one window. Samples arrive at the old
// 30s heartbeat cadence; a session.rollup lands per 30min window and
// on background (partial window) via flushTelemetryRollups().
const telemetrySessionStartMs = Date.now();
const rollupAccumulators = new Map<string, RollupAccumulator>();

export function trackHeartbeat(
  kind: 'music' | 'podcast',
  sample: RollupSample,
): void {
  try {
    let acc = rollupAccumulators.get(kind);
    if (!acc) {
      acc = new RollupAccumulator(telemetrySessionStartMs);
      rollupAccumulators.set(kind, acc);
    }
    const completed = acc.sample(Date.now(), sample);
    if (completed) {
      trackEvent(completed.type, {
        severity: 'debug', outcome: 'observed', ts: completed.ts,
        props: { ...completed.props, kind },
      });
    }
  } catch {
    // Telemetry must never take down playback/UI.
  }
}

/** Emit partial rollup windows (call on background before flushing). */
export function flushTelemetryRollups(): void {
  try {
    for (const [kind, acc] of rollupAccumulators) {
      const partial = acc.flush();
      if (partial) {
        trackEvent(partial.type, {
          severity: 'debug', outcome: 'observed', ts: partial.ts,
          props: { ...partial.props, kind },
        });
      }
    }
  } catch {
    // Best effort.
  }
}

/**
 * Start telemetry for this JS process: session.start with version
 * identity, queue load, interval flush, error/perf monitors.
 * Idempotent — App and the headless push task both call it; whichever
 * runs first owns the session, the other is a no-op.
 */
export function initTelemetry(launchKind: 'app' | 'headless' = 'app'): void {
  if (telemetryInitialized) return;
  telemetryInitialized = true;
  try {
    installUnhandledHandlers();
    startPerfMonitor();
    setInterval(() => void flushTelemetry('interval'), 300_000);
    // Load the stored preference first: default-on must never
    // record ahead of a stored explicit off.
    void (async () => {
      await loadTelemetryOptIn();
      trackEvent('session.start', {
        outcome: 'observed',
        props: sessionProps(launchKind),
      });
      await loadTelemetryQueue();
      await flushTelemetry('launch');
    })();
  } catch {
    // Never block startup.
  }
}

/** Dropped-event count since last read (queue trims), for foreground
 *  events. Reading resets it. */
export function consumeTelemetryDropped(): number {
  const n = telemetryDropped;
  telemetryDropped = 0;
  return n;
}
