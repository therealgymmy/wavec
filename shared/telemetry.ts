/**
 * Telemetry schema v1 — pure logic shared by the iOS client
 * (src/diagnostics.ts), the Cloudflare backend (which re-validates and
 * re-sanitizes everything; the client is never trusted), and tests.
 * Accepted apps: 'wavec-ios', 'wavec-web' (the WaveC Web Space
 * forwards batches server-side with its paired device token),
 * 'wavec-tv' (the TV app, paired with a tv-kind code), and
 * 'wavec-watch' (standalone watchOS app, watch-kind code).
 *
 * Privacy contract (Phase 1): props are allowlisted by key, flat
 * scalars only, strings bounded and scrubbed of URLs / tokens /
 * signatures. No free-text search queries, no titles (ids only), no
 * pairing/push/device tokens, no precise location, no audio/content.
 * The same schema shape is used by the owner's other apps:
 *   { schemaVersion: 1, app, sentAt, events: [...] }
 */

export type TelemetrySeverity = 'debug' | 'info' | 'warn' | 'error';
export type TelemetryOutcome =
  | 'started' | 'succeeded' | 'failed' | 'cancelled' | 'observed';

export type TelemetryPropValue = string | number | boolean;

export interface TelemetryEvent {
  eventId: string;
  sessionId: string;
  seq: number;
  ts: string;
  type: string;
  severity: TelemetrySeverity;
  screen?: string;
  action?: string;
  outcome?: TelemetryOutcome;
  durationMs?: number;
  props?: Record<string, TelemetryPropValue>;
}

export type TelemetryApp = 'wavec-ios' | 'wavec-web' | 'wavec-tv' | 'wavec-watch';

export interface TelemetryBatch {
  schemaVersion: 1;
  app: TelemetryApp;
  sentAt: string;
  /** Whole-batch idempotency key (UUID), reused verbatim on retry of
   *  the same composed batch; server dedupes by it (and by eventId). */
  batchId?: string;
  events: TelemetryEvent[];
}

/** Default app for batches this (iOS) client builds. WaveC Web forwards
 *  its batches server-side with app 'wavec-web' through the same
 *  endpoint; the backend stores the validated app per event so the
 *  analyzer can tell the surfaces apart. */
export const TELEMETRY_APP = 'wavec-ios' as const;

export const TELEMETRY_APPS: ReadonlySet<string> = new Set([
  'wavec-ios', 'wavec-web', 'wavec-tv', 'wavec-watch',
]);

export const TELEMETRY_LIMITS = {
  /** Server rejects batches above this many events. */
  maxEventsPerBatch: 100,
  /** Client sends at most this many events per POST. */
  clientBatchSize: 50,
  maxProps: 24,
  maxPropString: 128,
  maxMessageString: 200,
  /** On-device persistent queue bounds. */
  queueMaxEvents: 500,
  queueMaxBytes: 256 * 1024,
  /** Flush when this many events are queued. */
  flushAtEvents: 50,
  /** Server retention. */
  retentionDays: 30,
  retentionMaxRows: 20_000,
} as const;

const SEVERITIES = new Set<string>(['debug', 'info', 'warn', 'error']);
const OUTCOMES = new Set<string>([
  'started', 'succeeded', 'failed', 'cancelled', 'observed',
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TYPE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const LABEL_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

/**
 * Allowlisted prop keys. Anything not listed is dropped on both the
 * client and the server. Adding a key is a deliberate privacy review:
 * ids and coarse state only, never free text a user typed.
 */
export const TELEMETRY_PROP_KEYS = new Set([
  // Version identity / environment (session.start)
  'appVersion', 'otaUpdateId', 'runtimeVersion', 'channel', 'gitCommit',
  'platform', 'osMajor', 'deviceClass', 'environment', 'isDev',
  'isEmbeddedLaunch', 'startupMs', 'launchKind',
  // Navigation / context
  'world', 'fromScreen', 'toScreen', 'origin', 'source', 'context',
  'playlistId', 'queueContext',
  // Playback (ids + coarse state only)
  'trackId', 'episodeId', 'showId', 'queueIndex', 'queueLength',
  'positionSec', 'durationSec', 'playing', 'intentToPlay', 'appState',
  'buffering', 'loaded', 'loopMode', 'shuffleOn', 'speed', 'played',
  'downloaded', 'seekFromSec', 'seekToSec', 'previousPlaying',
  'headless', 'attempt', 'duplicate', 'stale',
  // Actions / outcomes
  'resultCount', 'queryLength', 'count', 'done', 'failed', 'total',
  'commandType', 'commandSeq', 'ackResult', 'deliverySource',
  'libraryCount', 'downloadedCount', 'showCount', 'syncVersion',
  // WaveC Watch download sync (counts/bytes only, never titles/URLs)
  'totalCount', 'bytesDownloaded', 'totalBytes', 'percent',
  'errorCode', 'activeCount', 'queuedCount',
  // Network / api
  'api', 'httpStatus', 'latencyBucket',
  // Errors / perf (scrubbed, bounded)
  'errorName', 'message', 'reason', 'label', 'task', 'driftMs', 'pressMs',
  // Telemetry self-diagnostics
  'droppedCount', 'flushReason', 'batchSize', 'queueLengthAtFlush',
  // session.rollup (1/30min/session heartbeat rollup, ts = window
  // start; Dec 22 2026 batch-telemetry migration)
  'windowSec', 'heartbeatCount', 'uptimeSec', 'stateTransitions',
  'playingSec', 'pausedSec', 'positionFirstSec', 'positionLastSec',
  'positionMaxSec', 'errorCount',
  // WaveC Web (app 'wavec-web'; coarse state/ids/counts only, same
  // contract). 'name' is deliberately absent: the web client emits it
  // as an error name, so forwarders must rename it to 'errorName'
  // rather than allowlisting a key that could carry a title.
  'bundleVersion', 'viewport', 'paired', 'inIframe', 'baseKind',
  'locationKind', 'rawUrlKind', 'view', 'expanded',
  'trackCount', 'importedCount', 'playlistCount',
  'kind', 'itemId', 'intentPlaying', 'hadError', 'ended', 'state',
  'repeat', 'repeatMode', 'shuffle', 'hasNext', 'queueEnded',
  'errorVisible', 'pausedForSec', 'resumeSec', 'fromSec', 'toSec',
  'volumeBucket', 'tries', 'mediaErrorCode', 'reasserts', 'stall',
  'action', 'errorClass',
  // Media Session / artwork diagnosis (presence + coarse shape only,
  // never the artwork URL itself)
  'hasArtwork', 'artworkSource', 'artworkEntries', 'artworkWidth',
  'artworkHeight', 'artworkType', 'entries', 'width', 'height',
  'contentType', 'scheme', 'playbackState', 'osState', 'expectedState',
  'hasMetadata',
]);

/** Enum-valued props: values outside the set are dropped. */
const ENUM_PROPS: Record<string, ReadonlySet<string>> = {
  platform: new Set(['ios', 'android', 'web', 'watchos', 'unknown']),
  deviceClass: new Set(['phone', 'tablet', 'watch', 'unknown']),
  environment: new Set(['device', 'simulator', 'dev', 'unknown']),
  launchKind: new Set(['app', 'headless', 'unknown']),
  world: new Set(['music', 'podcasts']),
  appState: new Set(['active', 'background', 'inactive', 'unknown']),
  loopMode: new Set(['all', 'single', 'none']),
  context: new Set([
    'library', 'playlist', 'queue', 'imported', 'seed', 'search',
    'remote', 'podcast', 'home', 'show', 'player', 'unknown',
  ]),
  queueContext: new Set([
    'library', 'playlist', 'queue', 'imported', 'seed', 'search',
    'remote', 'podcast', 'unknown',
  ]),
  origin: new Set(['user', 'remote', 'lock-screen', 'system', 'headless', 'unknown']),
  source: new Set([
    'user', 'remote', 'lock-screen', 'system', 'headless', 'dock',
    'player', 'library', 'queue', 'home', 'unknown',
    // WaveC Web transport sources
    'in_app', 'auto', 'media_session', 'media_session_stop',
  ]),
  viewport: new Set(['phone', 'tablet', 'desktop']),
  baseKind: new Set(['none', 'data', 'blob', 'absolute_http', 'other_scheme', 'relative']),
  locationKind: new Set(['none', 'data', 'blob', 'absolute_http', 'other_scheme', 'relative']),
  rawUrlKind: new Set(['none', 'data', 'blob', 'absolute_http', 'other_scheme', 'relative']),
  view: new Set(['all_songs', 'playlist', 'home', 'recent', 'show']),
  kind: new Set(['music', 'podcast', 'none', 'watch']),  // 'watch': backend.paired device kind
  state: new Set(['playing', 'paused', 'buffering', 'ended', 'idle', 'error']),
  repeat: new Set(['off', 'all', 'one']),
  repeatMode: new Set(['off', 'all', 'one']),
  stall: new Set(['old_track_continuing', 'load_stalled']),
  artworkSource: new Set(['data', 'url', 'none']),
  scheme: new Set(['https', 'http']),
  playbackState: new Set(['playing', 'paused', 'none']),
  osState: new Set(['playing', 'paused', 'none']),
  expectedState: new Set(['playing', 'paused', 'none']),
  ackResult: new Set(['playing', 'paused', 'executed', 'error']),
  deliverySource: new Set(['socket', 'poll', 'silent', 'response']),
  commandType: new Set([
    'play', 'pause', 'resume', 'next', 'previous', 'seek', 'set_queue',
    'download_all', 'download_track', 'shuffle', 'show_podcasts',
    'podcast_download', 'podcast_play',
  ]),
  api: new Set([
    'library', 'podcast-sync', 'podcast-feed', 'podcast-search',
    'podcast-download', 'music-download', 'command-pending',
    'command-ack', 'command-poll', 'push-token', 'player-state',
    'telemetry', 'pairing', 'transcript', 'unknown',
  ]),
  latencyBucket: new Set(['<100', '100-499', '500-1999', '2000-4999', '5000+']),
  flushReason: new Set([
    'launch', 'foreground', 'background', 'interval', 'error',
    'threshold', 'paired', 'manual',
  ]),
  // perf.long_task task name: fixed vocabulary, never free text.
  task: new Set(['js_timer_drift', 'unknown']),
};

/**
 * Scrub a string prop: strip URLs (signed media URLs are bearer
 * secrets), bearer/push/pairing tokens, and long opaque blobs, then
 * bound the length. Returns null when nothing safe remains.
 */
export function scrubTelemetryString(
  value: string,
  maxLength: number = TELEMETRY_LIMITS.maxPropString,
): string | null {
  let s = value
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/ExponentPushToken\[[^\]]*\]/g, '[push-token]')
    .replace(/ExpoPushToken\[[^\]]*\]/g, '[push-token]')
    .replace(/\bsnd1\.[A-Za-z0-9_.-]+/g, '[token]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [token]')
    .replace(/\b(sig|signature|token|code|secret|password)=[^\s&]+/gi, '$1=[redacted]')
    // Long opaque blobs (hex/base64 secrets, hashes used as credentials).
    .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return null;
  if (s.length > maxLength) s = s.slice(0, maxLength);
  return s;
}

function sanitizePropValue(
  key: string,
  value: unknown,
): TelemetryPropValue | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    const clamped = Math.max(-1e9, Math.min(1e9, value));
    return Math.round(clamped * 1000) / 1000;
  }
  if (typeof value === 'string') {
    // WaveC Web reports a coarse "<os>/<browser>" class (e.g.
    // "macos/safari"); both halves must be from the known vocabulary,
    // so this stays a device class, never a user-agent string.
    if (key === 'platform' && value.includes('/')) {
      const [os, browser] = value.split('/');
      const osOk = ['ios', 'android', 'macos', 'windows', 'linux', 'other'].includes(os ?? '');
      const browserOk = ['safari', 'chrome', 'firefox', 'edge', 'other'].includes(browser ?? '');
      return osOk && browserOk ? value : undefined;
    }
    const allowed = ENUM_PROPS[key];
    if (allowed) return allowed.has(value) ? value : undefined;
    // Content ids: normally slugs. An id embedding a URL (podcast
    // episode ids can carry the audio URL as guid) is hashed so it
    // stays stable/distinct without leaking the URL.
    if (
      key === 'trackId' || key === 'episodeId' ||
      key === 'showId' || key === 'playlistId' || key === 'itemId'
    ) {
      if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) return value;
      let hash = 0x811c9dc5;
      for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return `id-${hash.toString(16).padStart(8, '0')}`;
    }
    // Version identity: opaque ids by design (OTA update id, runtime
    // fingerprint). Charset-bound instead of blob-scrubbed, or the
    // fingerprint would redact itself.
    if (
      key === 'appVersion' || key === 'bundleVersion' || key === 'otaUpdateId' ||
      key === 'runtimeVersion' || key === 'channel' || key === 'gitCommit'
    ) {
      return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : undefined;
    }
    const max = key === 'message'
      ? TELEMETRY_LIMITS.maxMessageString
      : TELEMETRY_LIMITS.maxPropString;
    return scrubTelemetryString(value, max) ?? undefined;
  }
  return undefined; // objects/arrays/null never pass: flat scalars only
}

/** Keep only allowlisted, scalar, bounded props. */
export function sanitizeTelemetryProps(
  raw: unknown,
): Record<string, TelemetryPropValue> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, TelemetryPropValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= TELEMETRY_LIMITS.maxProps) break;
    if (!TELEMETRY_PROP_KEYS.has(key)) continue;
    const clean = sanitizePropValue(key, value);
    if (clean !== undefined) out[key] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface TelemetryEventInput {
  type: string;
  /** Explicit event timestamp (session.rollup carries window start). */
  ts?: string;
  severity?: TelemetrySeverity;
  screen?: string;
  action?: string;
  outcome?: TelemetryOutcome;
  durationMs?: number;
  props?: Record<string, unknown>;
}

/**
 * Validate + sanitize one event. `nowMs`, when given (server side),
 * bounds timestamps: queued events may be up to retention-old, and a
 * clock-skewed future stamp beyond a day is rejected.
 */
export function sanitizeTelemetryEvent(
  raw: unknown,
  nowMs?: number,
): TelemetryEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.eventId !== 'string' || !UUID_RE.test(e.eventId)) return null;
  if (typeof e.sessionId !== 'string' || !UUID_RE.test(e.sessionId)) return null;
  if (typeof e.seq !== 'number' || !Number.isInteger(e.seq) || e.seq < 0 || e.seq > 1e9) {
    return null;
  }
  if (typeof e.ts !== 'string') return null;
  const tsMs = Date.parse(e.ts);
  if (!Number.isFinite(tsMs)) return null;
  if (nowMs !== undefined) {
    const maxAge = (TELEMETRY_LIMITS.retentionDays + 1) * 24 * 60 * 60_000;
    if (tsMs < nowMs - maxAge || tsMs > nowMs + 24 * 60 * 60_000) return null;
  }
  if (typeof e.type !== 'string' || !TYPE_RE.test(e.type)) return null;
  const severity = typeof e.severity === 'string' && SEVERITIES.has(e.severity)
    ? (e.severity as TelemetrySeverity)
    : null;
  if (!severity) return null;

  const event: TelemetryEvent = {
    eventId: e.eventId.toLowerCase(),
    sessionId: e.sessionId.toLowerCase(),
    seq: e.seq,
    ts: new Date(tsMs).toISOString(),
    type: e.type,
    severity,
  };
  if (typeof e.screen === 'string' && LABEL_RE.test(e.screen)) {
    event.screen = e.screen;
  }
  if (typeof e.action === 'string' && LABEL_RE.test(e.action)) {
    event.action = e.action;
  }
  if (typeof e.outcome === 'string' && OUTCOMES.has(e.outcome)) {
    event.outcome = e.outcome as TelemetryOutcome;
  }
  if (
    typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) &&
    e.durationMs >= 0 && e.durationMs <= 24 * 60 * 60_000
  ) {
    event.durationMs = Math.round(e.durationMs);
  }
  const props = sanitizeTelemetryProps(e.props);
  if (props) event.props = props;
  return event;
}

export type TelemetryBatchResult =
  | { ok: true; app: TelemetryApp; events: TelemetryEvent[]; dropped: number;
      batchId?: string }
  | { ok: false; error: string };

/** Envelope validation. Invalid events are dropped (counted), not fatal:
 *  one bad event must not poison a whole offline queue. */
export function validateTelemetryBatch(
  raw: unknown,
  nowMs: number,
): TelemetryBatchResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'batch-must-be-object' };
  }
  const b = raw as Record<string, unknown>;
  if (b.schemaVersion !== 1) return { ok: false, error: 'bad-schema-version' };
  if (typeof b.app !== 'string' || !TELEMETRY_APPS.has(b.app)) {
    return { ok: false, error: 'bad-app' };
  }
  const app = b.app as TelemetryApp;
  if (typeof b.sentAt !== 'string' || !Number.isFinite(Date.parse(b.sentAt))) {
    return { ok: false, error: 'bad-sent-at' };
  }
  if (!Array.isArray(b.events) || b.events.length === 0) {
    return { ok: false, error: 'events-must-be-nonempty-array' };
  }
  if (b.events.length > TELEMETRY_LIMITS.maxEventsPerBatch) {
    return { ok: false, error: 'too-many-events' };
  }
  const events: TelemetryEvent[] = [];
  let dropped = 0;
  for (const entry of b.events) {
    const clean = sanitizeTelemetryEvent(entry, nowMs);
    if (clean) events.push(clean);
    else dropped += 1;
  }
  if (events.length === 0) return { ok: false, error: 'no-valid-events' };
  const batchId = typeof b.batchId === 'string' && UUID_RE.test(b.batchId)
    ? b.batchId.toLowerCase()
    : undefined;
  return { ok: true, app, events, dropped, ...(batchId ? { batchId } : {}) };
}

export function makeTelemetryBatch(
  events: TelemetryEvent[],
  sentAt: Date = new Date(),
  app: TelemetryApp = TELEMETRY_APP,
  batchId?: string,
): TelemetryBatch {
  return {
    schemaVersion: 1,
    app,
    sentAt: sentAt.toISOString(),
    ...(batchId ? { batchId } : {}),
    events,
  };
}

/** Approximate serialized size (JSON chars; conservative byte proxy). */
export function telemetryQueueBytes(events: TelemetryEvent[]): number {
  try {
    return JSON.stringify(events).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

const SEVERITY_DROP_ORDER: TelemetrySeverity[] = ['debug', 'info', 'warn', 'error'];

/**
 * Bound the on-device queue: drop oldest debug first, then info,
 * warn, and error last, until both the count and byte caps hold.
 * Order of survivors is preserved.
 */
export function trimTelemetryQueue(
  events: TelemetryEvent[],
  maxEvents: number = TELEMETRY_LIMITS.queueMaxEvents,
  maxBytes: number = TELEMETRY_LIMITS.queueMaxBytes,
): { events: TelemetryEvent[]; dropped: number } {
  let out = events;
  let dropped = 0;
  const over = () =>
    out.length > maxEvents || telemetryQueueBytes(out) > maxBytes;
  for (const severity of SEVERITY_DROP_ORDER) {
    while (over()) {
      const idx = out.findIndex((e) => e.severity === severity);
      if (idx < 0) break;
      out = [...out.slice(0, idx), ...out.slice(idx + 1)];
      dropped += 1;
    }
    if (!over()) break;
  }
  return { events: out, dropped };
}

/**
 * JS long-task proxy validity (Dec 23 2026 App Health #9): the
 * monitor is a 1s interval whose drift is reported as a long task.
 * Drift measured while the app is backgrounded/inactive — or across
 * an AppState transition — is iOS timer throttling/suspension, not
 * evidence the JS thread blocked the UI: all four Dec 23 events
 * (353/1890/543/762ms) landed on/after app.background. Only
 * foreground drift with no transition inside the measured interval
 * is reportable; the 2s cap additionally excludes suspension gaps.
 */
export function shouldReportLongTaskDrift(input: {
  driftMs: number;
  appState: string;
  transitionedDuringInterval: boolean;
}): boolean {
  return (
    input.driftMs > 250 &&
    input.driftMs <= 2000 &&
    input.appState === 'active' &&
    !input.transitionedDuringInterval
  );
}

export function latencyBucket(ms: number): string {
  if (ms < 100) return '<100';
  if (ms < 500) return '100-499';
  if (ms < 2000) return '500-1999';
  if (ms < 5000) return '2000-4999';
  return '5000+';
}

/** Exponential retry backoff for failed flushes (jitter added by caller). */
export function telemetryBackoffMs(attempt: number): number {
  const exp = Math.max(0, Math.min(attempt, 10));
  return Math.min(5 * 60_000, 5_000 * 2 ** exp);
}

/** UUID for event/session ids. Not a credential; Math.random fallback is
 *  acceptable where Hermes lacks crypto.randomUUID. */
export function telemetryUuid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') {
    try {
      return c.randomUUID();
    } catch {
      /* fall through */
    }
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    try {
      c.getRandomValues(bytes);
    } catch {
      for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Safe error props: name + scrubbed bounded message, never a stack. */
export function telemetryErrorProps(
  err: unknown,
): Record<string, TelemetryPropValue> {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  const props: Record<string, TelemetryPropValue> = {};
  const cleanName = scrubTelemetryString(String(name), 64);
  if (cleanName) props.errorName = cleanName;
  const cleanMessage = scrubTelemetryString(message, TELEMETRY_LIMITS.maxMessageString);
  if (cleanMessage) props.message = cleanMessage;
  return props;
}

// ---------------------------------------------------------------------------
// Heartbeat rollup accumulator (Dec 22 2026 batch-telemetry migration).
// Call sample() at the old heartbeat cadence (30s while playing) INSTEAD
// of emitting playback/podcast heartbeat events: samples fold into one
// session.rollup per 30min per accumulator. ts = window START; the
// analyzer counts coverage to ts+windowSec and position progress as
// positionFirstSec -> positionMaxSec (track changes only raise the max,
// so sustained playingSec with no advance is a stuck player). Flush on
// background/session end so a partial window still lands.
// Pure + clock-injected for unit tests; diagnostics.ts owns emission.
// ---------------------------------------------------------------------------

export const ROLLUP_WINDOW_MS = 30 * 60_000;

export interface RollupSample {
  state?: 'playing' | 'paused' | 'buffering' | 'ended' | 'idle' | 'error';
  positionSec?: number;
  error?: boolean;
}

export interface RollupEventInput {
  type: 'session.rollup';
  ts: string;
  props: Record<string, TelemetryPropValue>;
}

export class RollupAccumulator {
  private readonly sessionStartMs: number;
  private window: {
    startMs: number; lastMs: number; count: number; state?: string;
    transitions: number; playingSec: number; pausedSec: number;
    posFirst?: number; posLast?: number; posMax?: number; errors: number;
  } | null = null;

  constructor(sessionStartMs: number) {
    this.sessionStartMs = sessionStartMs;
  }

  /** Fold one heartbeat sample in. Returns a completed rollup when the
   *  sample crosses the 30min window boundary, else null. */
  sample(nowMs: number, sample: RollupSample = {}): RollupEventInput | null {
    let completed: RollupEventInput | null = null;
    if (this.window && nowMs - this.window.startMs >= ROLLUP_WINDOW_MS) {
      completed = this.flush();
    }
    if (!this.window) {
      this.window = {
        startMs: nowMs, lastMs: nowMs, count: 0, transitions: 0,
        playingSec: 0, pausedSec: 0, errors: 0,
      };
    }
    const w = this.window;
    // Attribute elapsed time to the PREVIOUS sample's state, capped at
    // 120s so a suspension gap never counts as playing time.
    const dt = Math.min(Math.max((nowMs - w.lastMs) / 1000, 0), 120);
    if (w.state === 'playing') w.playingSec += dt;
    else if (w.state === 'paused') w.pausedSec += dt;
    w.lastMs = nowMs;
    w.count += 1;
    if (sample.state && w.state && sample.state !== w.state) {
      w.transitions += 1;
    }
    if (sample.state) w.state = sample.state;
    if (typeof sample.positionSec === 'number' &&
        Number.isFinite(sample.positionSec)) {
      if (w.posFirst === undefined) w.posFirst = sample.positionSec;
      w.posLast = sample.positionSec;
      w.posMax = Math.max(w.posMax ?? sample.positionSec, sample.positionSec);
    }
    if (sample.error) w.errors += 1;
    return completed;
  }

  /** Emit the current (possibly partial) window, or null if empty. */
  flush(): RollupEventInput | null {
    if (!this.window || this.window.count === 0) {
      this.window = null;
      return null;
    }
    const w = this.window;
    this.window = null;
    const props: Record<string, TelemetryPropValue> = {
      windowSec: Math.round((w.lastMs - w.startMs) / 1000),
      heartbeatCount: w.count,
      uptimeSec: Math.round((w.lastMs - this.sessionStartMs) / 1000),
      stateTransitions: w.transitions,
      playingSec: Math.round(w.playingSec),
      pausedSec: Math.round(w.pausedSec),
      errorCount: w.errors,
    };
    if (w.state) props.state = w.state;
    if (w.posFirst !== undefined) {
      props.positionFirstSec = Math.round(w.posFirst);
      props.positionLastSec = Math.round(w.posLast ?? w.posFirst);
      props.positionMaxSec = Math.round(w.posMax ?? w.posFirst);
    }
    return {
      type: 'session.rollup',
      ts: new Date(w.startMs).toISOString(),
      props,
    };
  }
}

/**
 * Telemetry preference resolution (build 14 phone / Dec 26 2026):
 * ON by default — events go only to the instance owner's own
 * backend, never to a project/third-party collector. Only an
 * explicit stored "0" (user toggled it off) disables it; a
 * missing/garbled marker means no choice was ever made, so the
 * default applies. An explicit off persists across updates.
 */
export function resolveTelemetryEnabled(
  markerText: string | null | undefined,
): boolean {
  return markerText?.trim() !== '0';
}
