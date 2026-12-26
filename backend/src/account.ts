/**
 * SoundAccount — the single account Durable Object (SQLite-backed).
 * Serialization point for identity, pairing, sync merge, commands.
 * Identity always comes from the token record, never a query parameter.
 */

import {
  EMPTY_SYNC_STATE,
  REVERSE_PAIR_KINDS,
  SCOPES_FOR_KIND,
  createPairing,
  issueToken,
  mergeSyncState,
  pairingDeepLink,
  pairingCodeHash,
  parseTokenId,
  randomId,
  randomSecret,
  randomUserCode,
  redeemPairing,
  scopesForRole,
  secretEquals,
  HOUSEHOLD_ROLES,
  type HouseholdRole,
  sha256Hex,
  timingSafeEqual,
  validateSyncState,
  verifyTokenRecord,
  type PairingRecord,
  type PrincipalKind,
  type Scope,
  type SyncStateV2,
  type TokenRecord,
} from '../../shared/protocol';
import { json, readJson, type Env } from './util';
import { qrSvg } from './qr';
import {
  ESCALATION_DELAY_MS,
  RECEIPT_CHECK_DELAY_MS,
  START_PENDING_ACK_DETAIL,
  START_PENDING_GRACE_MS,
  ackStatus,
  commandExpiry,
  expoPushMessage,
  isCommandFresh,
  isStartCommand,
  shouldAcceptAck,
  shouldEscalate,
  silentPushDecision,
  type RemoteAckResult,
} from '../../shared/remoteStart';
import {
  TELEMETRY_LIMITS,
  validateTelemetryBatch,
} from '../../shared/telemetry';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const COMMAND_TYPES = new Set([
  'play', 'pause', 'resume', 'next', 'previous', 'seek', 'set_queue',
  'download_all', 'download_track', 'shuffle', 'show_podcasts', 'podcast_download', 'podcast_play',
]);
const ASSISTANT_TOKEN_TTL_MS = 90 * 24 * 60 * 60_000;
/** Visible-fallback send attempts (incl. no-token) before giving up. */
const VISIBLE_MAX_ATTEMPTS = 3;
const VISIBLE_RETRY_MS = 60_000;
/** Expo receipt checks: first after RECEIPT_CHECK_DELAY_MS, then bounded retries. */
const RECEIPT_MAX_ATTEMPTS = 6;
const RECEIPT_RETRY_MS = 5 * 60_000;
const ACK_RESULTS = new Set(['playing', 'paused', 'executed', 'error']);

interface PrincipalRow {
  id: string; token_id: string; kind: string; name: string; scopes: string;
  token_hash: string; created_at: number; expires_at: number | null;
  revoked_at: number | null; last_used_at: number | null;
}

function rowToTokenRecord(row: PrincipalRow): TokenRecord {
  return {
    id: row.token_id,
    principalId: row.id,
    kind: row.kind as PrincipalKind,
    name: row.name,
    scopes: JSON.parse(row.scopes) as Scope[],
    tokenHash: row.token_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
    lastUsedAt: row.last_used_at ?? undefined,
  };
}

function validExpoPushToken(token: unknown): token is string {
  return typeof token === 'string' && token.length <= 200 &&
    /^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/.test(token);
}

/** One commands row. Push tokens themselves are never stored here —
 *  only a SHA-256 fingerprint, so a DeviceNotRegistered receipt can be
 *  matched to the token that was actually used before pruning. */
interface CommandRow {
  seq: number; target: string; command: string;
  issued_at: number; expires_at: number; acked_at: number | null;
  command_id: string | null; idempotency_key: string | null;
  status: string | null;
  fallback_expires_at: number | null; escalation_at: number | null;
  socket_delivered_at: number | null; socket_delivered_count: number | null;
  fetched_at: number | null;
  push_attempted_at: number | null; push_sent_at: number | null;
  push_status: string | null; push_error: string | null;
  push_ticket_id: string | null; push_attempts: number | null;
  push_token_hash: string | null;
  push_receipt_status: string | null; push_receipt_error: string | null;
  push_receipt_checked_at: number | null; push_receipt_attempts: number | null;
  visible_attempted_at: number | null; visible_push_sent_at: number | null;
  visible_status: string | null; visible_error: string | null;
  visible_ticket_id: string | null; visible_attempts: number | null;
  visible_token_hash: string | null;
  visible_receipt_status: string | null; visible_receipt_error: string | null;
  visible_receipt_checked_at: number | null; visible_receipt_attempts: number | null;
  ack_result: string | null; ack_detail: string | null;
  ack_track_id: string | null; ack_current_time: number | null;
}

interface PushResult {
  attempted: boolean; ok: boolean; mode: 'silent' | 'visible';
  wakeId: string; commandId: string; seq: number;
  status: string; throttled?: boolean; reason?: string;
  ticketId?: string; error?: string;
}

interface AckInput {
  result: RemoteAckResult; detail?: string; trackId?: string; currentTime?: number;
}

/** Idempotency keys double as the commandId (and APNs collapseId), so
 *  keep them short and header-safe. Returns null when absent/invalid. */
function cleanIdempotencyKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(key) ? key : null;
}

function parseCommand(row: CommandRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.command) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function cleanAckInput(raw: unknown): AckInput {
  const body = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  // Old clients ack with no body: that means "executed", never "playing".
  const result = typeof body.result === 'string' && ACK_RESULTS.has(body.result)
    ? body.result as RemoteAckResult : 'executed';
  return {
    result,
    ...(typeof body.detail === 'string' && body.detail
      ? { detail: body.detail.slice(0, 500) } : {}),
    ...(typeof body.trackId === 'string' && body.trackId
      ? { trackId: body.trackId.slice(0, 128) } : {}),
    ...(typeof body.currentTime === 'number' && Number.isFinite(body.currentTime) &&
        body.currentTime >= 0
      ? { currentTime: body.currentTime } : {}),
  };
}

/** Bump on ANY DDL/migrate() change: the constructor skips the whole
 *  DDL + migrate() block (incl. three full-table UPDATE scans of
 *  commands) once meta.schema_version matches, so a DO wake costs one
 *  meta read instead of ~20 statements. Free-tier rows_read meter. */
const SCHEMA_VERSION = '6';
/** cleanupExpired() full-scans commands; polling hits it every 5s.
 *  Freshness is enforced by isCommandFresh on reads, so marking
 *  'expired' at most once a minute is cosmetic-only lag. */
const CLEANUP_MIN_INTERVAL_MS = 60_000;
/** Telemetry row-cap check is a COUNT(*) over up to retentionMaxRows;
 *  run it at most this often (persisted in meta, survives hibernation).
 *  The time-based delete is index-range only and stays per-batch. */
const TELEMETRY_CAP_CHECK_INTERVAL_MS = 6 * 60 * 60_000;

export class SoundAccount {
  private sql: SqlStorage;
  private lastCleanupAt = 0;
  private telemetryCapCheckedAt: number | null = null;

  constructor(private ctx: DurableObjectState, private env: Env) {
    this.sql = ctx.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)',
    );
    if (this.meta('schema_version') === SCHEMA_VERSION) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS principals (
        id TEXT PRIMARY KEY, token_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
        name TEXT NOT NULL, scopes TEXT NOT NULL, token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER,
        revoked_at INTEGER, last_used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS pairing (
        id TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
        scopes TEXT NOT NULL, origin TEXT NOT NULL, created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        consumed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS pair_requests (
        id TEXT PRIMARY KEY, user_code TEXT NOT NULL,
        poll_hash TEXT NOT NULL, device_name TEXT NOT NULL,
        device_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        decided_at INTEGER, decided_by TEXT, principal_id TEXT,
        poll_failures INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_pair_requests_pending
        ON pair_requests (status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_pair_requests_user_code
        ON pair_requests (user_code, status);
      CREATE TABLE IF NOT EXISTS sync_docs (
        domain TEXT PRIMARY KEY, version INTEGER NOT NULL,
        doc TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commands (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL,
        command TEXT NOT NULL, issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, acked_at INTEGER,
        command_id TEXT, idempotency_key TEXT,
        status TEXT DEFAULT 'queued',
        fallback_expires_at INTEGER, escalation_at INTEGER,
        socket_delivered_at INTEGER, socket_delivered_count INTEGER DEFAULT 0,
        fetched_at INTEGER,
        push_attempted_at INTEGER, push_sent_at INTEGER, push_status TEXT,
        push_error TEXT, push_ticket_id TEXT, push_attempts INTEGER DEFAULT 0,
        push_token_hash TEXT,
        push_receipt_status TEXT, push_receipt_error TEXT,
        push_receipt_checked_at INTEGER, push_receipt_attempts INTEGER DEFAULT 0,
        visible_attempted_at INTEGER, visible_push_sent_at INTEGER,
        visible_status TEXT, visible_error TEXT, visible_ticket_id TEXT,
        visible_attempts INTEGER DEFAULT 0, visible_token_hash TEXT,
        visible_receipt_status TEXT, visible_receipt_error TEXT,
        visible_receipt_checked_at INTEGER, visible_receipt_attempts INTEGER DEFAULT 0,
        ack_result TEXT, ack_detail TEXT, ack_track_id TEXT, ack_current_time REAL
      );
      CREATE TABLE IF NOT EXISTS player_state (
        principal TEXT PRIMARY KEY, doc TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS push_tokens (
        principal TEXT PRIMARY KEY, token TEXT NOT NULL,
        platform TEXT NOT NULL, updated_at INTEGER NOT NULL,
        last_push_sent_at INTEGER, last_push_status TEXT,
        last_receipt_status TEXT, last_receipt_error TEXT,
        last_receipt_checked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS rate (
        k TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
        event TEXT NOT NULL, detail TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
        restrictions TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS telemetry_events (
        event_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL,
        app TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
        ts_ms INTEGER NOT NULL, received_at INTEGER NOT NULL,
        type TEXT NOT NULL, severity TEXT NOT NULL,
        screen TEXT, action TEXT, outcome TEXT, duration_ms INTEGER,
        props TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_telemetry_received
        ON telemetry_events (received_at);
    `);
    this.migrate();
    this.setMeta('schema_version', SCHEMA_VERSION);
  }

  /** Additive migration for DOs created before remote-start: add any
   *  missing columns in place (existing rows keep working), backfill
   *  command_id/status for legacy rows, then create the unique indexes.
   *  Idempotent; runs only when meta.schema_version != SCHEMA_VERSION
   *  (first wake after a schema deploy, or a fresh/wiped DO). */
  private migrate(): void {
    const addColumns = (table: string, columns: Record<string, string>) => {
      const existing = new Set(
        (this.sql.exec(`PRAGMA table_info(${table})`).toArray() as { name: string }[])
          .map((r) => r.name),
      );
      for (const [name, decl] of Object.entries(columns)) {
        if (!existing.has(name)) {
          this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
        }
      }
    };
    addColumns('commands', {
      command_id: 'TEXT', idempotency_key: 'TEXT', status: "TEXT DEFAULT 'queued'",
      fallback_expires_at: 'INTEGER', escalation_at: 'INTEGER',
      socket_delivered_at: 'INTEGER', socket_delivered_count: 'INTEGER DEFAULT 0',
      fetched_at: 'INTEGER',
      push_attempted_at: 'INTEGER', push_sent_at: 'INTEGER', push_status: 'TEXT',
      push_error: 'TEXT', push_ticket_id: 'TEXT', push_attempts: 'INTEGER DEFAULT 0',
      push_token_hash: 'TEXT',
      push_receipt_status: 'TEXT', push_receipt_error: 'TEXT',
      push_receipt_checked_at: 'INTEGER', push_receipt_attempts: 'INTEGER DEFAULT 0',
      visible_attempted_at: 'INTEGER', visible_push_sent_at: 'INTEGER',
      visible_status: 'TEXT', visible_error: 'TEXT', visible_ticket_id: 'TEXT',
      visible_attempts: 'INTEGER DEFAULT 0', visible_token_hash: 'TEXT',
      visible_receipt_status: 'TEXT', visible_receipt_error: 'TEXT',
      visible_receipt_checked_at: 'INTEGER', visible_receipt_attempts: 'INTEGER DEFAULT 0',
      ack_result: 'TEXT', ack_detail: 'TEXT', ack_track_id: 'TEXT',
      ack_current_time: 'REAL',
    });
    addColumns('principals', {
      profile_id: 'TEXT', role: 'TEXT', label: 'TEXT', approved_by: 'TEXT',
    });
    addColumns('pairing', { profile_id: 'TEXT', role: 'TEXT' });
    addColumns('pair_requests', { profile_id: 'TEXT', role: 'TEXT' });
    this.sql.exec(`CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL,
      restrictions TEXT, created_at INTEGER NOT NULL)`);
    addColumns('push_tokens', {
      last_push_sent_at: 'INTEGER', last_push_status: 'TEXT',
      last_receipt_status: 'TEXT', last_receipt_error: 'TEXT',
      last_receipt_checked_at: 'INTEGER',
    });
    // Legacy rows: stable commandId, acked rows read as executed acks.
    this.sql.exec("UPDATE commands SET command_id = 'cmd-' || seq WHERE command_id IS NULL");
    this.sql.exec(
      `UPDATE commands SET status = 'acked-executed', ack_result = 'executed'
       WHERE acked_at IS NOT NULL AND ack_result IS NULL AND (status IS NULL OR status = 'queued')`,
    );
    this.sql.exec("UPDATE commands SET status = 'queued' WHERE status IS NULL");
    this.sql.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_commands_target_idempotency
       ON commands (target, idempotency_key) WHERE idempotency_key IS NOT NULL`,
    );
    this.sql.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_commands_target_command_id
       ON commands (target, command_id) WHERE command_id IS NOT NULL`,
    );
    this.sql.exec(
      'CREATE INDEX IF NOT EXISTS idx_commands_target_seq ON commands (target, seq DESC)',
    );
    // Effective-expiry range for cleanupExpired's DELETE (the UPDATE
    // still scans retained rows; it is throttled instead).
    this.sql.exec(
      `CREATE INDEX IF NOT EXISTS idx_commands_effective_expiry
       ON commands (COALESCE(fallback_expires_at, expires_at))`,
    );
    // Telemetry indexes: every index costs ~1 rows_written per event
    // (the binding free-tier meter; reads have 50x the budget). Keep
    // only (received_at) for export/prune; summary severity queries
    // scan a few thousand rows occasionally, which is cheap in reads.
    this.sql.exec('DROP INDEX IF EXISTS idx_telemetry_principal_received');
    this.sql.exec('DROP INDEX IF EXISTS idx_telemetry_severity_received');
  }

  // ---- helpers -----------------------------------------------------------

  private meta(key: string): string | null {
    const rows = this.sql.exec('SELECT v FROM meta WHERE k = ?', key).toArray() as { v: string }[];
    return rows[0]?.v ?? null;
  }
  private setMeta(key: string, value: string): void {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', key, value);
  }
  private audit(event: string, detail: string): void {
    const rows = this.sql.exec(
      'INSERT INTO audit (at, event, detail) VALUES (?, ?, ?) RETURNING id',
      Date.now(), event, detail.slice(0, 300),
    ).toArray() as { id: number }[];
    // Prune by PK range every 50th insert (~500-row cap, soft). The old
    // NOT IN (SELECT ... LIMIT 500) scanned ~500 rows on every event.
    const id = rows[0]?.id ?? 0;
    if (id % 50 === 0) {
      this.sql.exec('DELETE FROM audit WHERE id <= ?', id - 500);
    }
  }
  /** Persisted fixed-window limiter; returns false when over budget. */
  private allow(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const rows = this.sql.exec('SELECT window_start, count FROM rate WHERE k = ?', key)
      .toArray() as { window_start: number; count: number }[];
    const cur = rows[0];
    if (!cur || cur.window_start !== windowStart) {
      this.sql.exec(
        'INSERT INTO rate (k, window_start, count) VALUES (?, ?, 1) ON CONFLICT(k) DO UPDATE SET window_start = excluded.window_start, count = 1',
        key, windowStart,
      );
      return true;
    }
    if (cur.count >= limit) return false;
    this.sql.exec('UPDATE rate SET count = count + 1 WHERE k = ?', key);
    return true;
  }
  private rateExceeded(key: string, limit: number, windowMs: number): boolean {
    const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
    const rows = this.sql.exec('SELECT window_start, count FROM rate WHERE k = ?', key)
      .toArray() as { window_start: number; count: number }[];
    const cur = rows[0];
    return !!cur && cur.window_start === windowStart && cur.count >= limit;
  }
  private clientIp(request: Request): string {
    return (request.headers.get('CF-Connecting-IP') ?? 'unknown').slice(0, 64);
  }
  private async pepper(): Promise<string> {
    return sha256Hex(`pairing-pepper:${this.env.MEDIA_SIGNING_SECRET ?? ''}`);
  }

  private async authenticate(
    request: Request, scope: Scope | Scope[],
  ): Promise<TokenRecord | null> {
    const header = request.headers.get('Authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const tokenId = parseTokenId(token);
    // Enforced auth-failure budget per IP (previously counted but never
    // checked): past 60 failures/10min, even well-formed tokens from
    // that IP are refused until the window rolls.
    if (this.rateExceeded(`authfail:${this.clientIp(request)}`, 60, 10 * 60_000)) {
      return null;
    }
    if (!tokenId) {
      this.allow(`authfail:${this.clientIp(request)}`, 60, 10 * 60_000);
      return null;
    }
    const rows = this.sql.exec('SELECT * FROM principals WHERE token_id = ?', tokenId)
      .toArray() as unknown as PrincipalRow[];
    const record = rows[0] ? rowToTokenRecord(rows[0]) : null;
    const verified = await verifyTokenRecord(token, record, scope, Date.now());
    if (!verified) {
      this.allow(`authfail:${this.clientIp(request)}`, 60, 10 * 60_000);
      return null;
    }
    // Throttled last-used stamp: row writes are a free-tier meter.
    if (!verified.lastUsedAt || Date.now() - verified.lastUsedAt > 60 * 60_000) {
      this.sql.exec('UPDATE principals SET last_used_at = ? WHERE id = ?', Date.now(), verified.principalId);
    }
    return verified;
  }

  private async createPairingCode(
    kind: PrincipalKind, origin: 'bootstrap' | 'admin', backendOrigin: string,
    binding?: { profileId?: string | null; role?: HouseholdRole | null },
  ): Promise<{ pairingCode: string; expiresAt: number; payload: unknown; deepLink?: string; qrSvg?: string }> {
    if (origin === 'bootstrap') {
      // A fresh claim invalidates earlier unredeemed bootstrap codes.
      this.sql.exec("DELETE FROM pairing WHERE origin = 'bootstrap' AND consumed_at IS NULL");
    }
    const { code, record } = await createPairing({
      serverPepper: await this.pepper(),
      kind, scopes: scopesForRole(kind, binding?.role), now: Date.now(),
    });
    this.sql.exec(
      'INSERT INTO pairing (id, code_hash, kind, scopes, origin, created_at, expires_at, attempts, profile_id, role) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
      record.id, record.codeHash, record.kind, JSON.stringify(record.scopes),
      origin, record.createdAt, record.expiresAt,
      binding?.profileId ?? null, binding?.role ?? null,
    );
    this.audit('pairing-created', `${kind} via ${origin}`);
    const payload = { v: 1 as const, backend: backendOrigin, pairingCode: code, kind };
    // Phone pairing gets a scannable QR (deep link into the app);
    // assistant/watch keep copy-paste payloads.
    const deepLink = kind === 'phone' ? pairingDeepLink(payload) : undefined;
    return {
      pairingCode: code,
      expiresAt: record.expiresAt,
      payload,
      ...(deepLink ? { deepLink, qrSvg: qrSvg(deepLink) } : {}),
    };
  }

  // ---- remote-start command machinery ------------------------------------
  // A start command (play/resume/set_queue autoplay) is delivered three
  // ways, deduped by commandId on the phone: websocket frame, silent
  // push wake (phone fetches /v2/commands/pending), and — if no playing
  // ack within ESCALATION_DELAY_MS — one visible Play notification the
  // user taps (fetch with source=response, valid for the 10-minute
  // fallback window). Silent expiry is short (120s) so a stale command
  // never autoplays on a later launch. DO alarms drive escalation and
  // Expo receipt checks; no timers.

  private commandBySeq(seq: number): CommandRow | null {
    const rows = this.sql.exec('SELECT * FROM commands WHERE seq = ?', seq)
      .toArray() as unknown as CommandRow[];
    return rows[0] ?? null;
  }

  private commandEnvelope(row: CommandRow): Record<string, unknown> {
    return {
      seq: row.seq,
      commandId: row.command_id,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      fallbackExpiresAt: row.fallback_expires_at,
      escalationAt: row.escalation_at,
      status: row.status,
      command: parseCommand(row),
    };
  }

  /** Diagnostics summary: every delivery/ack field, never any token. */
  private commandSummary(row: CommandRow, includeCommand = false): Record<string, unknown> {
    const command = parseCommand(row);
    const type = typeof command.type === 'string' ? command.type : null;
    return {
      seq: row.seq,
      commandId: row.command_id,
      idempotencyKey: row.idempotency_key,
      targetPrincipalId: row.target,
      type,
      commandType: type,
      status: row.status,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      fallbackExpiresAt: row.fallback_expires_at,
      escalationAt: row.escalation_at,
      socketDeliveredAt: row.socket_delivered_at,
      socketDeliveredCount: row.socket_delivered_count ?? 0,
      fetchedAt: row.fetched_at,
      ackedAt: row.acked_at,
      push: {
        attemptedAt: row.push_attempted_at, sentAt: row.push_sent_at,
        status: row.push_status, error: row.push_error,
        ticketId: row.push_ticket_id, attempts: row.push_attempts ?? 0,
        receiptStatus: row.push_receipt_status,
        receiptError: row.push_receipt_error,
        receiptCheckedAt: row.push_receipt_checked_at,
        receiptAttempts: row.push_receipt_attempts ?? 0,
      },
      visiblePush: {
        attemptedAt: row.visible_attempted_at, sentAt: row.visible_push_sent_at,
        status: row.visible_status, error: row.visible_error,
        ticketId: row.visible_ticket_id, attempts: row.visible_attempts ?? 0,
        receiptStatus: row.visible_receipt_status,
        receiptError: row.visible_receipt_error,
        receiptCheckedAt: row.visible_receipt_checked_at,
        receiptAttempts: row.visible_receipt_attempts ?? 0,
      },
      ack: {
        result: row.ack_result, detail: row.ack_detail,
        trackId: row.ack_track_id, currentTime: row.ack_current_time,
      },
      // Flat aliases for simple polling scripts.
      pushSentAt: row.push_sent_at, pushStatus: row.push_status,
      pushTicketId: row.push_ticket_id,
      pushReceiptStatus: row.push_receipt_status,
      pushReceiptError: row.push_receipt_error,
      pushReceiptCheckedAt: row.push_receipt_checked_at,
      visiblePushSentAt: row.visible_push_sent_at,
      visibleStatus: row.visible_status, visibleTicketId: row.visible_ticket_id,
      visibleReceiptStatus: row.visible_receipt_status,
      visibleReceiptError: row.visible_receipt_error,
      visibleReceiptCheckedAt: row.visible_receipt_checked_at,
      ackResult: row.ack_result, ackDetail: row.ack_detail,
      ackTrackId: row.ack_track_id, ackCurrentTime: row.ack_current_time,
      ...(includeCommand ? { command } : {}),
    };
  }

  /** Mark unacked commands past their (fallback) expiry as expired and
   *  prune rows a day past expiry. Acked playing/paused/executed rows
   *  keep their ack status; an error ack expires with the fallback. */
  private cleanupExpired(now: number): void {
    if (now - this.lastCleanupAt < CLEANUP_MIN_INTERVAL_MS) return;
    this.lastCleanupAt = now;
    this.sql.exec(
      `UPDATE commands SET status = 'expired'
       WHERE status NOT IN ('superseded', 'expired', 'acked-playing', 'acked-paused', 'acked-executed')
         AND (ack_result IS NULL OR ack_result = 'error')
         AND COALESCE(fallback_expires_at, expires_at) < ?`,
      now,
    );
    this.sql.exec(
      'DELETE FROM commands WHERE COALESCE(fallback_expires_at, expires_at) < ?',
      now - 24 * 60 * 60_000,
    );
  }

  /** A newer start (or an explicit pause / non-autoplay queue) replaces
   *  older start commands that never confirmed playing/paused, so their
   *  escalation can never fire over the newer intent. */
  private supersedeOlderStarts(target: string, beforeSeq: number, now: number): void {
    const rows = this.sql.exec(
      `SELECT * FROM commands WHERE target = ? AND seq < ?
         AND status NOT IN ('superseded', 'expired', 'acked-playing', 'acked-paused')
         AND (ack_result IS NULL OR ack_result NOT IN ('playing', 'paused'))
         AND COALESCE(fallback_expires_at, expires_at) > ?
       ORDER BY seq DESC LIMIT 50`,
      target, beforeSeq, now,
    ).toArray() as unknown as CommandRow[];
    for (const row of rows) {
      if (isStartCommand(parseCommand(row))) {
        this.sql.exec("UPDATE commands SET status = 'superseded' WHERE seq = ?", row.seq);
      }
    }
  }

  private socketDeliver(row: CommandRow): number {
    const frame = JSON.stringify({ kind: 'command', ...this.commandEnvelope(row) });
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as { principalId?: string } | null;
        if (att?.principalId !== row.target) continue;
        ws.send(frame);
        delivered += 1;
      } catch { /* dead socket; push/polling cover gaps */ }
    }
    if (delivered > 0) {
      this.sql.exec(
        `UPDATE commands SET socket_delivered_at = ?,
           socket_delivered_count = COALESCE(socket_delivered_count, 0) + ?
         WHERE seq = ?`,
        Date.now(), delivered, row.seq,
      );
      this.sql.exec(
        `UPDATE commands SET status = 'socket-delivered' WHERE seq = ?
           AND status IN ('queued')`,
        row.seq,
      );
    }
    return delivered;
  }

  private expoHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json', Accept: 'application/json',
    };
    if (this.env.EXPO_PUSH_ACCESS_TOKEN) {
      headers.Authorization = `Bearer ${this.env.EXPO_PUSH_ACCESS_TOKEN}`;
    }
    return headers;
  }

  /** Send one Expo push (silent wake or visible Play fallback) for a
   *  command row and record ticket/status/error. `*_sent_at` is set
   *  only when Expo accepts; attempts are counted separately so a
   *  failed visible send can retry (bounded) from the alarm. */
  private async sendExpoPush(row: CommandRow, mode: 'silent' | 'visible'): Promise<PushResult> {
    const now = Date.now();
    const command = parseCommand(row);
    const commandId = row.command_id ?? `cmd-${row.seq}`;
    const base: PushResult = {
      attempted: false, ok: false, mode, wakeId: commandId,
      commandId, seq: row.seq, status: 'no-token',
    };
    const cols = mode === 'silent'
      ? { attempted: 'push_attempted_at', sent: 'push_sent_at', status: 'push_status',
          error: 'push_error', ticket: 'push_ticket_id', attempts: 'push_attempts',
          hash: 'push_token_hash' }
      : { attempted: 'visible_attempted_at', sent: 'visible_push_sent_at',
          status: 'visible_status', error: 'visible_error',
          ticket: 'visible_ticket_id', attempts: 'visible_attempts',
          hash: 'visible_token_hash' };
    this.sql.exec(
      `UPDATE commands SET ${cols.attempted} = ?, ${cols.attempts} = COALESCE(${cols.attempts}, 0) + 1
       WHERE seq = ?`,
      now, row.seq,
    );
    const tokenRows = this.sql.exec('SELECT token FROM push_tokens WHERE principal = ?', row.target)
      .toArray() as { token: string }[];
    const token = tokenRows[0]?.token;
    if (!token || !validExpoPushToken(token)) {
      this.sql.exec(
        `UPDATE commands SET ${cols.status} = 'no-token', ${cols.error} = 'no push token registered'
         WHERE seq = ?`,
        row.seq,
      );
      return { ...base, error: 'no push token registered' };
    }
    const tokenHash = await sha256Hex(token);
    const message = expoPushMessage({
      token, mode, commandId, seq: row.seq,
      commandType: typeof command.type === 'string' ? command.type : 'resume',
      issuedAt: row.issued_at,
      expiresAt: mode === 'silent'
        ? row.expires_at
        : (row.fallback_expires_at ?? row.expires_at),
      targetPrincipalId: row.target,
    });
    // Silent wake must be data-only content-available or iOS will not
    // launch the background task; assert it at the send site too.
    if (mode === 'silent') Object.assign(message, { _contentAvailable: true });
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST', headers: this.expoHeaders(), body: JSON.stringify(message),
      });
      const body = (await res.json().catch(() => null)) as {
        data?: { status?: string; id?: string; message?: string; details?: { error?: string } }
          | { status?: string; id?: string; message?: string; details?: { error?: string } }[];
        errors?: { code?: string; message?: string }[];
      } | null;
      const ticket = Array.isArray(body?.data) ? body.data[0] : body?.data;
      if (ticket?.status === 'ok') {
        this.sql.exec(
          `UPDATE commands SET ${cols.sent} = ?, ${cols.status} = 'ok', ${cols.error} = NULL,
             ${cols.ticket} = ?, ${cols.hash} = ? WHERE seq = ?`,
          now, ticket.id ?? null, tokenHash, row.seq,
        );
        this.sql.exec(
          `UPDATE commands SET status = ? WHERE seq = ?
             AND status NOT IN ('acked-playing', 'acked-paused', 'superseded', 'expired')`,
          mode === 'silent' ? 'push-sent' : 'fallback-sent', row.seq,
        );
        this.sql.exec(
          `UPDATE push_tokens SET last_push_sent_at = ?, last_push_status = 'ok'
           WHERE principal = ? AND token = ?`,
          now, row.target, token,
        );
        return {
          ...base, attempted: true, ok: true, status: 'ok',
          ...(ticket.id ? { ticketId: ticket.id } : {}),
        };
      }
      const errorCode = ticket?.details?.error ?? body?.errors?.[0]?.code;
      const error = (errorCode ?? ticket?.message ?? body?.errors?.[0]?.message ??
        `expo push http ${res.status}`).slice(0, 200);
      this.sql.exec(
        `UPDATE commands SET ${cols.status} = 'error', ${cols.error} = ?, ${cols.hash} = ?
         WHERE seq = ?`,
        error, tokenHash, row.seq,
      );
      if (errorCode === 'DeviceNotRegistered') {
        this.sql.exec('DELETE FROM push_tokens WHERE principal = ? AND token = ?', row.target, token);
      } else {
        this.sql.exec(
          "UPDATE push_tokens SET last_push_status = 'error' WHERE principal = ? AND token = ?",
          row.target, token,
        );
      }
      return { ...base, attempted: true, status: 'error', error };
    } catch (err) {
      const error = String(err).slice(0, 200);
      this.sql.exec(
        `UPDATE commands SET ${cols.status} = 'error', ${cols.error} = ?, ${cols.hash} = ?
         WHERE seq = ?`,
        error, tokenHash, row.seq,
      );
      return { ...base, attempted: true, status: 'error', error };
    }
  }

  private pushResultFromRow(row: CommandRow, mode: 'silent' | 'visible'): PushResult {
    const commandId = row.command_id ?? `cmd-${row.seq}`;
    const status = (mode === 'silent' ? row.push_status : row.visible_status) ?? 'not-sent';
    const ticketId = mode === 'silent' ? row.push_ticket_id : row.visible_ticket_id;
    const error = mode === 'silent' ? row.push_error : row.visible_error;
    return {
      attempted: ((mode === 'silent' ? row.push_attempts : row.visible_attempts) ?? 0) > 0 &&
        status !== 'no-token' && status !== 'throttled',
      ok: status === 'ok',
      mode, wakeId: commandId, commandId, seq: row.seq, status,
      ...(status === 'throttled' ? { throttled: true, reason: error ?? undefined } : {}),
      ...(ticketId ? { ticketId } : {}),
      ...(error ? { error } : {}),
    };
  }

  private playerStateFor(principalId: string): {
    state: Record<string, unknown> | null; updatedAt: number | null;
    ageMs: number | null; playing: boolean | null;
  } {
    const rows = this.sql.exec(
      'SELECT doc, updated_at FROM player_state WHERE principal = ?', principalId,
    ).toArray() as { doc: string; updated_at: number }[];
    if (!rows[0]) return { state: null, updatedAt: null, ageMs: null, playing: null };
    let state: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(rows[0].doc) as unknown;
      if (parsed && typeof parsed === 'object') state = parsed as Record<string, unknown>;
    } catch { /* corrupt state doc: treat as absent */ }
    return {
      state,
      updatedAt: rows[0].updated_at,
      ageMs: Math.max(0, Date.now() - rows[0].updated_at),
      playing: typeof state?.playing === 'boolean' ? state.playing : null,
    };
  }

  /** Create (or dedupe) one command row for one target, deliver it over
   *  the socket, and run the silent-push decision for start commands —
   *  or send the visible fallback immediately when asked. Duplicate
   *  idempotency keys return the existing row with no new socket/push,
   *  except that an explicit visible request may still escalate a row
   *  whose visible fallback was never sent. */
  private async createCommand(input: {
    target: string;
    command: Record<string, unknown>;
    idempotencyKey: string | null;
    visibleImmediate?: boolean;
  }): Promise<{
    row: CommandRow; duplicate: boolean; socketDelivered: number;
    push: PushResult | null; deliveryStatus: string;
  }> {
    const now = Date.now();
    this.cleanupExpired(now);
    if (input.idempotencyKey) {
      const existing = this.sql.exec(
        'SELECT * FROM commands WHERE target = ? AND idempotency_key = ?',
        input.target, input.idempotencyKey,
      ).toArray() as unknown as CommandRow[];
      if (existing[0]) {
        let row = existing[0];
        let push: PushResult | null = null;
        if (input.visibleImmediate && isStartCommand(parseCommand(row)) &&
            !row.visible_push_sent_at && (row.visible_attempts ?? 0) < VISIBLE_MAX_ATTEMPTS &&
            row.status !== 'superseded' && row.status !== 'expired' &&
            row.ack_result !== 'playing' && row.ack_result !== 'paused' &&
            (row.fallback_expires_at ?? 0) > now) {
          push = await this.sendExpoPush(row, 'visible');
          row = this.commandBySeq(row.seq) ?? row;
        } else if (isStartCommand(input.command) || input.visibleImmediate) {
          push = this.pushResultFromRow(row, input.visibleImmediate ? 'visible' : 'silent');
        }
        await this.scheduleAlarm();
        return {
          row, duplicate: true, socketDelivered: 0, push,
          deliveryStatus: row.status ?? 'queued',
        };
      }
    }
    let commandId = input.idempotencyKey ?? randomId('cmd');
    const expiry = commandExpiry(input.command, now);
    const insert = (cid: string) => this.sql.exec(
      `INSERT INTO commands (target, command, issued_at, expires_at, command_id,
         idempotency_key, status, fallback_expires_at, escalation_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?) RETURNING seq`,
      input.target, JSON.stringify(input.command), now, expiry.expiresAt,
      cid, input.idempotencyKey, expiry.fallbackExpiresAt, expiry.escalationAt,
    ).toArray() as { seq: number }[];
    let inserted: { seq: number }[];
    try {
      inserted = insert(commandId);
    } catch {
      // commandId collided with an unrelated row for this target
      // (idempotency duplicates are handled above): mint a fresh one.
      commandId = randomId('cmd');
      inserted = insert(commandId);
    }
    const seq = inserted[0]!.seq;
    const type = input.command.type;
    if (isStartCommand(input.command) || type === 'pause' ||
        (type === 'set_queue' && input.command.autoplay !== true)) {
      this.supersedeOlderStarts(input.target, seq, now);
    }
    let row = this.commandBySeq(seq)!;
    const socketDelivered = this.socketDeliver(row);
    row = this.commandBySeq(seq) ?? row;
    let push: PushResult | null = null;
    if (input.visibleImmediate && isStartCommand(input.command)) {
      push = await this.sendExpoPush(row, 'visible');
    } else if (isStartCommand(input.command)) {
      // Silent-push budget: coalesce bursts, cap hourly, and skip when a
      // delivered socket plus a fresh state report proves JS is alive.
      // Only actual Expo attempts (ok/error) count against the budget;
      // no-token and throttled rows do not.
      const history = this.sql.exec(
        `SELECT MAX(push_attempted_at) AS last_at, COUNT(*) AS n FROM commands
         WHERE target = ? AND push_attempted_at > ? AND push_status IN ('ok', 'error')`,
        input.target, now - 60 * 60_000,
      ).toArray() as { last_at: number | null; n: number }[];
      const player = this.playerStateFor(input.target);
      const decision = silentPushDecision({
        now,
        lastSilentPushAt: history[0]?.last_at ?? null,
        silentPushesLastHour: history[0]?.n ?? 0,
        socketDelivered: socketDelivered > 0,
        playerStateAgeMs: player.ageMs,
        playerPlaying: player.playing,
      });
      if (decision.send) {
        push = await this.sendExpoPush(row, 'silent');
      } else {
        this.sql.exec(
          "UPDATE commands SET push_status = 'throttled', push_error = ? WHERE seq = ?",
          decision.reason, seq,
        );
        push = {
          attempted: false, ok: false, mode: 'silent', wakeId: commandId,
          commandId, seq, status: 'throttled', throttled: true,
          reason: decision.reason, error: decision.reason,
        };
      }
    }
    row = this.commandBySeq(seq) ?? row;
    await this.scheduleAlarm();
    return {
      row, duplicate: false, socketDelivered, push,
      deliveryStatus: push?.throttled && socketDelivered === 0
        ? 'throttled' : (row.status ?? 'queued'),
    };
  }

  /** Send the visible Play fallback if this start command is due for
   *  escalation. `forceDue` treats the escalation time as reached (an
   *  error ack means the silent path already ran and failed). A fresh
   *  playing state report after issue counts as success even if the
   *  ack itself was lost, so the user is never nagged over music that
   *  is already audible. */
  private async maybeEscalate(
    row: CommandRow, now: number, forceDue = false,
  ): Promise<PushResult | null> {
    if ((row.visible_attempts ?? 0) >= VISIBLE_MAX_ATTEMPTS) return null;
    if ((row.visible_attempts ?? 0) > 0 && row.visible_attempted_at &&
        now - row.visible_attempted_at < VISIBLE_RETRY_MS) return null;
    if (!forceDue) {
      const player = this.playerStateFor(row.target);
      if (player.playing === true && player.updatedAt !== null &&
          player.updatedAt > row.issued_at &&
          row.ack_result !== 'playing' && row.ack_result !== 'paused') {
        this.sql.exec(
          `UPDATE commands SET acked_at = ?, ack_result = 'playing',
             ack_detail = 'inferred-from-player-state', status = 'acked-playing'
           WHERE seq = ?`,
          player.updatedAt, row.seq,
        );
        return null;
      }
    }
    const due = shouldEscalate({
      isStart: isStartCommand(parseCommand(row)),
      status: row.status ?? 'queued',
      ackResult: row.ack_result,
      ackDetail: row.ack_detail,
      visiblePushSentAt: row.visible_push_sent_at,
      escalationAt: forceDue ? now : row.escalation_at,
      fallbackExpiresAt: row.fallback_expires_at,
      now,
    });
    if (!due) return null;
    return this.sendExpoPush(row, 'visible');
  }

  /** Shared HTTP/socket ack path. Playing is terminal; error may be
   *  upgraded by a later retry. An accepted error ack on a start
   *  command escalates to the visible fallback immediately. */
  private async applyAck(
    principalId: string, seq: number, input: AckInput,
  ): Promise<{ row: CommandRow; accepted: boolean; escalation: PushResult | null } | null> {
    const row = this.commandBySeq(seq);
    if (!row || row.target !== principalId) return null;
    const now = Date.now();
    const accepted = shouldAcceptAck(row.ack_result, input.result);
    if (accepted) {
      this.sql.exec(
        `UPDATE commands SET acked_at = ?, ack_result = ?, ack_detail = ?,
           ack_track_id = ?, ack_current_time = ?, status = ? WHERE seq = ?`,
        now, input.result, input.detail ?? null, input.trackId ?? null,
        input.currentTime ?? null, ackStatus(input.result), seq,
      );
    }
    let updated = this.commandBySeq(seq) ?? row;
    let escalation: PushResult | null = null;
    if (accepted && input.result === 'error' && isStartCommand(parseCommand(updated))) {
      escalation = await this.maybeEscalate(updated, now, true);
      updated = this.commandBySeq(seq) ?? updated;
    }
    await this.scheduleAlarm();
    return { row: updated, accepted, escalation };
  }

  /** (Re)schedule the single DO alarm at the earliest pending
   *  escalation, receipt check, or expiry cleanup. Called
   *  opportunistically after commands/acks/pushes/token registration;
   *  candidates are recomputed from the DB every time, so a stale
   *  alarm can never strand work and no alarm exists when idle. */
  private async scheduleAlarm(): Promise<void> {
    try {
      const now = Date.now();
      let next: number | null = null;
      const consider = (at: number | null | undefined) => {
        if (typeof at === 'number' && Number.isFinite(at)) {
          next = next === null ? at : Math.min(next, at);
        }
      };
      // One scan for both escalation and receipt candidates (was two
      // full-table SELECT * scans per command/ack), narrow columns.
      const active = this.sql.exec(
        `SELECT seq, status, expires_at, fallback_expires_at, escalation_at,
                ack_result, ack_detail, visible_push_sent_at, visible_attempts,
                visible_attempted_at, push_ticket_id, push_receipt_status,
                push_receipt_attempts, push_sent_at, push_receipt_checked_at,
                visible_ticket_id, visible_receipt_status,
                visible_receipt_attempts, visible_receipt_checked_at
         FROM commands
         WHERE status NOT IN ('superseded', 'expired', 'acked-playing', 'acked-paused')
            OR (push_ticket_id IS NOT NULL AND push_receipt_status IS NULL)
            OR (visible_ticket_id IS NOT NULL AND visible_receipt_status IS NULL)
         ORDER BY seq DESC LIMIT 200`,
      ).toArray() as unknown as CommandRow[];
      for (const row of active) {
        const end = row.fallback_expires_at ?? row.expires_at;
        if (!['superseded', 'expired', 'acked-playing', 'acked-paused'].includes(row.status ?? '') &&
            row.fallback_expires_at && !row.visible_push_sent_at &&
            (row.visible_attempts ?? 0) < VISIBLE_MAX_ATTEMPTS && row.escalation_at &&
            row.ack_result !== 'playing' && row.ack_result !== 'paused' && end > now) {
          // Pending remote start: next escalation check is grace end,
          // not escalation_at (past) — otherwise the alarm busy-loops.
          const escalationDueAt =
            row.ack_result === 'executed' && row.ack_detail === START_PENDING_ACK_DETAIL
              ? row.escalation_at - ESCALATION_DELAY_MS + START_PENDING_GRACE_MS
              : row.escalation_at;
          consider(Math.max(
            escalationDueAt,
            (row.visible_attempts ?? 0) > 0 && row.visible_attempted_at
              ? row.visible_attempted_at + VISIBLE_RETRY_MS : 0,
          ));
        }
        // No alarm solely for expiry cleanup (free-tier DO wakes):
        // cleanupExpired runs in alarm() and lazily on reads.
      }
      for (const row of active) {
        if (row.push_ticket_id && !row.push_receipt_status &&
            (row.push_receipt_attempts ?? 0) < RECEIPT_MAX_ATTEMPTS && row.push_sent_at) {
          consider(Math.max(
            row.push_sent_at + RECEIPT_CHECK_DELAY_MS,
            row.push_receipt_checked_at ? row.push_receipt_checked_at + RECEIPT_RETRY_MS : 0,
          ));
        }
        if (row.visible_ticket_id && !row.visible_receipt_status &&
            (row.visible_receipt_attempts ?? 0) < RECEIPT_MAX_ATTEMPTS &&
            row.visible_push_sent_at) {
          consider(Math.max(
            row.visible_push_sent_at + RECEIPT_CHECK_DELAY_MS,
            row.visible_receipt_checked_at
              ? row.visible_receipt_checked_at + RECEIPT_RETRY_MS : 0,
          ));
        }
      }
      if (next === null) {
        await this.ctx.storage.deleteAlarm();
      } else {
        await this.ctx.storage.setAlarm(Math.max(next, now + 1000));
      }
    } catch {
      // Alarm scheduling must never fail the request that triggered it;
      // the next command/ack/push reschedules from the DB state.
    }
  }

  /** Fetch Expo receipts for due silent+visible tickets in one bounded
   *  call, store status/error, prune DeviceNotRegistered tokens (only
   *  when the registered token is still the one that was used), and
   *  leave not-ready receipts for a bounded retry. */
  private async processReceipts(now: number): Promise<void> {
    const rows = this.sql.exec(
      `SELECT * FROM commands
       WHERE (push_ticket_id IS NOT NULL AND push_receipt_status IS NULL)
          OR (visible_ticket_id IS NOT NULL AND visible_receipt_status IS NULL)
       ORDER BY seq ASC LIMIT 50`,
    ).toArray() as unknown as CommandRow[];
    interface Entry {
      row: CommandRow; kind: 'silent' | 'visible'; ticketId: string; attempts: number;
    }
    const due: Entry[] = [];
    for (const row of rows) {
      const kinds = [
        { kind: 'silent' as const, ticket: row.push_ticket_id, sent: row.push_sent_at,
          checked: row.push_receipt_checked_at, attempts: row.push_receipt_attempts ?? 0 },
        { kind: 'visible' as const, ticket: row.visible_ticket_id,
          sent: row.visible_push_sent_at, checked: row.visible_receipt_checked_at,
          attempts: row.visible_receipt_attempts ?? 0 },
      ];
      for (const k of kinds) {
        if (!k.ticket || !k.sent || k.attempts >= RECEIPT_MAX_ATTEMPTS) continue;
        const dueAt = Math.max(
          k.sent + RECEIPT_CHECK_DELAY_MS,
          k.checked ? k.checked + RECEIPT_RETRY_MS : 0,
        );
        if (dueAt <= now) due.push({ row, kind: k.kind, ticketId: k.ticket, attempts: k.attempts });
      }
    }
    if (due.length === 0) return;
    const mark = async (
      entry: Entry, status: string | null, error: string | null,
    ): Promise<void> => {
      const attempts = entry.attempts + 1;
      const finalStatus = status ?? (attempts >= RECEIPT_MAX_ATTEMPTS ? 'unavailable' : null);
      const prefix = entry.kind === 'silent' ? 'push' : 'visible';
      this.sql.exec(
        `UPDATE commands SET ${prefix}_receipt_status = ?, ${prefix}_receipt_error = ?,
           ${prefix}_receipt_checked_at = ?, ${prefix}_receipt_attempts = ? WHERE seq = ?`,
        finalStatus, error, now, attempts, entry.row.seq,
      );
      if (!status) return;
      // Reflect the receipt on the token registry (never echoing it),
      // and prune a dead token only if it is still the registered one.
      const tokenRows = this.sql.exec(
        'SELECT token FROM push_tokens WHERE principal = ?', entry.row.target,
      ).toArray() as { token: string }[];
      const current = tokenRows[0]?.token;
      if (!current) return;
      const storedHash = entry.kind === 'silent'
        ? entry.row.push_token_hash : entry.row.visible_token_hash;
      if (storedHash && storedHash !== await sha256Hex(current)) return;
      if (error === 'DeviceNotRegistered') {
        this.sql.exec(
          'DELETE FROM push_tokens WHERE principal = ? AND token = ?',
          entry.row.target, current,
        );
      } else {
        this.sql.exec(
          `UPDATE push_tokens SET last_receipt_status = ?, last_receipt_error = ?,
             last_receipt_checked_at = ? WHERE principal = ? AND token = ?`,
          status, error, now, entry.row.target, current,
        );
      }
    };
    let receipts: Record<string, {
      status?: string; message?: string; details?: { error?: string };
    }> | null = null;
    let fetchError: string | null = null;
    try {
      const res = await fetch(EXPO_RECEIPTS_URL, {
        method: 'POST', headers: this.expoHeaders(),
        body: JSON.stringify({ ids: [...new Set(due.map((d) => d.ticketId))] }),
      });
      const body = (await res.json().catch(() => null)) as {
        data?: Record<string, { status?: string; message?: string; details?: { error?: string } }>;
      } | null;
      if (body?.data && typeof body.data === 'object') receipts = body.data;
      else fetchError = `expo receipts http ${res.status}`;
    } catch (err) {
      fetchError = String(err).slice(0, 200);
    }
    for (const entry of due) {
      const receipt = receipts?.[entry.ticketId];
      if (receipt?.status === 'ok') {
        await mark(entry, 'ok', null);
      } else if (receipt?.status === 'error') {
        await mark(entry, 'error',
          (receipt.details?.error ?? receipt.message ?? 'receipt error').slice(0, 200));
      } else {
        // Not ready yet (or the fetch failed): bounded retry via alarm.
        await mark(entry, null, fetchError ?? 'receipt-not-ready');
      }
    }
  }

  /** DO alarm: due visible escalations, Expo receipts, expiry cleanup,
   *  then reschedule at the next candidate (or delete when idle). */
  async alarm(): Promise<void> {
    const now = Date.now();
    try {
      this.cleanupExpired(now);
      const due = this.sql.exec(
        `SELECT * FROM commands
         WHERE fallback_expires_at IS NOT NULL AND fallback_expires_at > ?
           AND escalation_at IS NOT NULL AND escalation_at <= ?
           AND visible_push_sent_at IS NULL AND COALESCE(visible_attempts, 0) < ?
           AND status NOT IN ('superseded', 'expired', 'acked-playing', 'acked-paused')
           AND (ack_result IS NULL OR ack_result NOT IN ('playing', 'paused'))
         ORDER BY seq ASC LIMIT 20`,
        now, now, VISIBLE_MAX_ATTEMPTS,
      ).toArray() as unknown as CommandRow[];
      for (const row of due) {
        await this.maybeEscalate(row, Date.now());
      }
      await this.processReceipts(Date.now());
      this.cleanupExpired(Date.now());
    } catch (err) {
      this.audit('alarm-error', String(err).slice(0, 200));
    }
    await this.scheduleAlarm();
  }

  // ---- routes ------------------------------------------------------------

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    try {
      if (path === '/v2/health' && method === 'GET') {
        return json({
          ok: true, service: 'wavec', version: 2,
          instanceName: this.env.INSTANCE_NAME?.slice(0, 80) || 'WaveC',
          telemetryEnabled: this.env.TELEMETRY_ENABLED !== 'false',
          claimed: this.meta('claimed') === '1',
          bootstrapConfigured: (this.env.OWNER_BOOTSTRAP_SECRET?.length ?? 0) >= 32,
          mediaSigningConfigured: !!this.env.MEDIA_SIGNING_SECRET,
        });
      }
      if (path === '/v2/setup/claim' && method === 'POST') return this.claim(request, url);
      if (path === '/v2/pair/redeem' && method === 'POST') return this.redeem(request);
      if (path === '/v2/pair/request' && method === 'POST') return this.pairRequestCreate(request);
      if (path === '/v2/pair/requests' && method === 'GET') return this.pairRequestList(request);
      if (path === '/v2/pair/approve' && method === 'POST') return this.pairRequestDecide(request, true);
      if (path === '/v2/pair/deny' && method === 'POST') return this.pairRequestDecide(request, false);
      if (path === '/v2/pair/poll' && method === 'POST') return this.pairRequestPoll(request);
      if (path === '/v2/pair/cancel' && method === 'POST') return this.pairRequestCancel(request);
      if (path === '/v2/internal/auth' && method === 'GET') {
        const scope = (url.searchParams.get('scope') ?? '') as Scope;
        const who = await this.authenticate(request, scope);
        if (!who) return json({ error: 'unauthorized' }, 401);
        const prow = this.sql.exec(
          'SELECT profile_id, role FROM principals WHERE id = ?', who.principalId,
        ).toArray() as { profile_id: string | null; role: string | null }[];
        return json({
          principalId: who.principalId, kind: who.kind, scopes: who.scopes,
          profileId: prow[0]?.profile_id ?? null, role: prow[0]?.role ?? null,
        });
      }
      if (path === '/v2/internal/principal-status' && method === 'GET') {
        const pid = url.searchParams.get('principalId') ?? '';
        const rows = this.sql.exec(
          'SELECT revoked_at, expires_at FROM principals WHERE id = ?', pid,
        ).toArray() as { revoked_at: number | null; expires_at: number | null }[];
        const row = rows[0];
        return json({
          active: !!row && !row.revoked_at &&
            (!row.expires_at || row.expires_at > Date.now()),
        });
      }
      if (path === '/v2/internal/profile-restrictions' && method === 'GET') {
        const profileId = url.searchParams.get('profileId') ?? '';
        const rows = this.sql.exec(
          'SELECT restrictions FROM profiles WHERE id = ?', profileId,
        ).toArray() as { restrictions: string | null }[];
        if (!rows[0]) return json({ error: 'not-found' }, 404);
        let restrictions: unknown = null;
        try { restrictions = rows[0].restrictions ? JSON.parse(rows[0].restrictions) : null; }
        catch { restrictions = { playlistIds: [], trackIds: [] }; }
        return json({ restrictions });
      }
      if (path === '/v2/internal/wipe' && method === 'POST') {
        for (const table of ['principals', 'pairing', 'pair_requests', 'sync_docs', 'commands', 'player_state', 'push_tokens', 'rate', 'audit', 'meta', 'telemetry_events', 'profiles']) {
          this.sql.exec(`DELETE FROM ${table}`);
        }
        for (const ws of this.ctx.getWebSockets()) {
          try { ws.close(4001, 'backend wiped'); } catch { /* dead */ }
        }
        try { await this.ctx.storage.deleteAlarm(); } catch { /* none set */ }
        return json({ ok: true });
      }
      if (path === '/v2/ws' && method === 'GET') return this.websocket(request);
      if (path === '/v2/sync/podcasts' && method === 'GET') return this.syncGet(request);
      if (path === '/v2/sync/podcasts' && method === 'PUT') return this.syncPut(request);
      if (path === '/v2/commands' && method === 'POST') return this.commandPost(request);
      if (path === '/v2/commands' && method === 'GET') return this.commandsGet(request, url);
      if (path === '/v2/commands/pending' && method === 'GET') {
        return this.commandPending(request, url);
      }
      const ack = /^\/v2\/commands\/(\d+)\/ack$/.exec(path);
      if (ack && method === 'POST') return this.commandAck(request, Number(ack[1]));
      const status = /^\/v2\/commands\/(\d+)\/status$/.exec(path);
      if (status && method === 'GET') return this.commandStatus(request, Number(status[1]));
      if (path === '/v2/player-state' && method === 'POST') return this.playerStatePost(request);
      if (path === '/v2/player-state' && method === 'GET') return this.playerStateGet(request);
      if (path === '/v2/push-token' && method === 'POST') return this.pushTokenPost(request);
      if (path === '/v2/telemetry/batch' && method === 'POST') return this.telemetryBatchPost(request);
      if (path === '/v2/telemetry/events' && method === 'GET') return this.telemetryEventsGet(request, url);
      if (path === '/v2/telemetry/summary' && method === 'GET') return this.telemetrySummaryGet(request);
      if (path === '/v2/push-wake' && method === 'POST') return this.pushWakePost(request);
      if (path === '/v2/admin/pairing-codes' && method === 'POST') return this.adminPairing(request, url);
      if (path === '/v2/admin/principals' && method === 'GET') return this.adminPrincipals(request);
      if (path === '/v2/admin/revoke' && method === 'POST') return this.adminRevoke(request);
      if (path === '/v2/admin/export' && method === 'GET') return this.adminExport(request);
      if (path === '/v2/admin/profiles' && method === 'GET') return this.adminProfilesList(request);
      if (path === '/v2/admin/profiles' && method === 'POST') return this.adminProfileCreate(request);
      if (path === '/v2/admin/profiles/delete' && method === 'POST') return this.adminProfileDelete(request);
      if (path === '/v2/admin/recovery-code' && method === 'POST') return this.adminRecoveryCode(request);
      if (path === '/v2/setup/recover' && method === 'POST') return this.recoverWithCode(request, url);
      return json({ error: 'not-found' }, 404);
    } catch (err) {
      if (err instanceof Error && err.message === 'too-large') return json({ error: 'too-large' }, 413);
      return json({ error: 'internal' }, 500);
    }
  }

  private async claim(request: Request, url: URL): Promise<Response> {
    if (!this.allow(`claim:${this.clientIp(request)}`, 10, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    if (!this.env.OWNER_BOOTSTRAP_SECRET) return json({ error: 'bootstrap-not-configured' }, 503);
    if (this.env.OWNER_BOOTSTRAP_SECRET.length < 32) {
      return json({ error: 'bootstrap-secret-too-weak' }, 503);
    }
    if (!this.env.MEDIA_SIGNING_SECRET) return json({ error: 'media-signing-not-configured' }, 503);
    let body: { bootstrapSecret?: unknown; kind?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    const presented = typeof body?.bootstrapSecret === 'string' ? body.bootstrapSecret : '';
    if (!(await secretEquals(presented, this.env.OWNER_BOOTSTRAP_SECRET))) {
      this.audit('claim-failed', this.clientIp(request));
      return json({ error: 'unauthorized' }, 401);
    }
    const claimed = this.meta('claimed') === '1';
    if (claimed && this.env.ALLOW_BOOTSTRAP_RECLAIM !== 'true') {
      return json({ error: 'already-claimed' }, 409);
    }
    // Bootstrap claim mints the admin anchor only: always a phone.
    // Other kinds are paired afterwards from the admin phone, so a
    // leaked bootstrap secret during setup cannot directly mint an
    // assistant/library-write token.
    const kind = 'phone' as PrincipalKind;
    const created = await this.createPairingCode(kind, 'bootstrap', url.origin);
    this.audit('claim', `${kind}${claimed ? ' (recovery reclaim)' : ''}`);
    return json({ ok: true, kind, ...created });
  }

  private async redeem(request: Request): Promise<Response> {
    if (!this.allow(`redeem:${this.clientIp(request)}`, 20, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    if (!this.env.MEDIA_SIGNING_SECRET) return json({ error: 'media-signing-not-configured' }, 503);
    let body: { code?: unknown; name?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    const code = typeof body?.code === 'string' ? body.code : '';
    if (!code) return json({ error: 'code-required' }, 400);
    const codeHash = await pairingCodeHash(await this.pepper(), code);
    const rows = this.sql.exec('SELECT * FROM pairing WHERE code_hash = ?', codeHash).toArray() as unknown as {
      id: string; code_hash: string; kind: string; scopes: string; origin: string;
      created_at: number; expires_at: number; attempts: number; consumed_at: number | null;
      profile_id: string | null; role: string | null;
    }[];
    const row = rows[0];
    if (!row) {
      this.audit('redeem-failed', 'unknown code');
      return json({ error: 'bad-code' }, 401);
    }
    const record: PairingRecord = {
      id: row.id, codeHash: row.code_hash, kind: row.kind as PrincipalKind,
      scopes: JSON.parse(row.scopes) as Scope[], createdAt: row.created_at,
      expiresAt: row.expires_at, attempts: row.attempts,
      consumedAt: row.consumed_at ?? undefined,
    };
    const result = await redeemPairing({
      code, serverPepper: await this.pepper(), record, now: Date.now(),
    });
    this.sql.exec(
      'UPDATE pairing SET attempts = ?, consumed_at = ? WHERE id = ?',
      result.record.attempts, result.record.consumedAt ?? null, row.id,
    );
    if (!result.ok) {
      this.audit('redeem-failed', result.reason);
      return json({ error: result.reason }, 401);
    }
    const principalId = randomId('prn');
    const name = typeof body?.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 80) : record.kind;
    const { token, record: tokenRecord } = await issueToken({
      principalId, kind: record.kind, name, scopes: record.scopes, now: Date.now(),
      ttlMs: record.kind === 'assistant' ? ASSISTANT_TOKEN_TTL_MS : undefined,
    });
    this.sql.exec(
      `INSERT INTO principals (id, token_id, kind, name, scopes, token_hash, created_at, expires_at, profile_id, role, label)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      principalId, tokenRecord.id, record.kind, name, JSON.stringify(record.scopes),
      tokenRecord.tokenHash, tokenRecord.createdAt, tokenRecord.expiresAt ?? null,
      row.profile_id ?? null,
      row.role ?? (row.origin === 'bootstrap' ? 'owner' : null), name,
    );
    if (row.origin === 'bootstrap') this.setMeta('claimed', '1');
    this.audit('paired', `${record.kind} ${name}`);
    // The token is returned exactly once, here. Only its hash is stored.
    return json({
      ok: true, principalId, kind: record.kind, name,
      scopes: record.scopes, deviceToken: token, serverVersion: 2,
      expiresAt: tokenRecord.expiresAt ?? null,
    });
  }

  // ---- reverse pairing (device asks, owner approves on phone) --------
  // The requesting device (watch) cannot type, so it creates a request
  // and shows a 6-digit userCode; the owner compares that code in the
  // phone app and taps Approve. Security split: userCode is only a
  // comparison check — the token is delivered exactly once, only to a
  // poll presenting the unguessable pollSecret (hash stored, like
  // pairing codes). Approve/list require admin:pair (phone token).
  // Only non-admin kinds (watch/web/tv) may request, so an approval
  // can never mint a phone/assistant/admin token. The token itself is
  // issued at delivery time in poll, so plaintext is never stored.

  private cleanupPairRequests(now: number): void {
    this.sql.exec(
      "UPDATE pair_requests SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?",
      now,
    );
    this.sql.exec('DELETE FROM pair_requests WHERE expires_at < ?', now - 24 * 60 * 60_000);
  }

  private pairRequestRow(id: string): {
    id: string; user_code: string; poll_hash: string; device_name: string;
    device_type: string; status: string; created_at: number;
    expires_at: number; poll_failures: number;
  } | null {
    const rows = this.sql.exec('SELECT * FROM pair_requests WHERE id = ?', id).toArray() as unknown as {
      id: string; user_code: string; poll_hash: string; device_name: string;
      device_type: string; status: string; created_at: number;
      expires_at: number; poll_failures: number;
    }[];
    return rows[0] ?? null;
  }

  private async pollSecretHash(secret: string): Promise<string> {
    return sha256Hex(`${await this.pepper()}:poll:${secret}`);
  }

  /** Verify pollSecret for a request row. Bad secrets count toward a
   *  lockout; returns false generically (never leaks which part). */
  private async verifyPollSecret(
    row: { id: string; poll_hash: string; poll_failures: number },
    secret: string,
  ): Promise<boolean> {
    if (!secret || row.poll_failures >= 10) return false;
    const candidate = await this.pollSecretHash(secret);
    if (timingSafeEqual(candidate, row.poll_hash)) return true;
    this.sql.exec(
      'UPDATE pair_requests SET poll_failures = poll_failures + 1 WHERE id = ?', row.id,
    );
    return false;
  }

  private async pairRequestCreate(request: Request): Promise<Response> {
    if (!this.allow(`pairreq:${this.clientIp(request)}`, 10, 10 * 60_000) ||
        !this.allow('pairreq:global', 60, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    if (!this.env.MEDIA_SIGNING_SECRET) return json({ error: 'media-signing-not-configured' }, 503);
    let body: { deviceName?: unknown; deviceType?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    const deviceType = typeof body?.deviceType === 'string' ? body.deviceType : 'watch';
    if (!(REVERSE_PAIR_KINDS as readonly string[]).includes(deviceType)) {
      return json({ error: 'device-type-not-allowed' }, 400);
    }
    const fallbackName = deviceType === 'watch' ? 'WaveC Watch'
      : deviceType === 'tv' ? 'WaveC TV' : 'WaveC Web';
    // deviceName is an untrusted label: strip controls, cap length.
    const deviceName = (typeof body?.deviceName === 'string'
      ? body.deviceName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)
      : '') || fallbackName;
    const now = Date.now();
    this.cleanupPairRequests(now);
    // userCode unique among live pending requests so the phone card
    // the owner compares is unambiguous.
    let userCode = '';
    for (let attempt = 0; attempt < 20 && !userCode; attempt++) {
      const candidate = randomUserCode();
      const clash = this.sql.exec(
        "SELECT id FROM pair_requests WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
        candidate, now,
      ).toArray();
      if (clash.length === 0) userCode = candidate;
    }
    if (!userCode) return json({ error: 'code-unavailable' }, 503);
    const requestId = randomId('preq');
    const pollSecret = randomSecret(32);
    const expiresAt = now + 10 * 60_000;
    this.sql.exec(
      `INSERT INTO pair_requests
         (id, user_code, poll_hash, device_name, device_type, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      requestId, userCode, await this.pollSecretHash(pollSecret),
      deviceName, deviceType, now, expiresAt,
    );
    this.audit('pair-request', `${deviceType} ${deviceName}`);
    return json({ ok: true, requestId, userCode, pollSecret, expiresAt }, 201);
  }

  private async pairRequestList(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'admin:pair');
    if (!who) return json({ error: 'unauthorized' }, 401);
    const now = Date.now();
    this.cleanupPairRequests(now);
    const rows = this.sql.exec(
      `SELECT id, user_code, device_name, device_type, created_at, expires_at
       FROM pair_requests WHERE status = 'pending' AND expires_at > ?
       ORDER BY created_at DESC LIMIT 20`,
      now,
    ).toArray() as unknown as {
      id: string; user_code: string; device_name: string;
      device_type: string; created_at: number; expires_at: number;
    }[];
    return json({
      requests: rows.map((r) => ({
        requestId: r.id, userCode: r.user_code, deviceName: r.device_name,
        deviceType: r.device_type, createdAt: r.created_at, expiresAt: r.expires_at,
      })),
    });
  }

  private async pairRequestDecide(request: Request, approve: boolean): Promise<Response> {
    const who = await this.authenticate(request, 'admin:pair');
    if (!who) return json({ error: 'unauthorized' }, 401);
    if (!this.allow(`pairdecide:${who.principalId}`, 30, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    let body: { requestId?: unknown; userCode?: unknown; profileId?: unknown; role?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    // Approval assigns whose device this is: profile + role bind at
    // mint time and derive the token scopes server-side.
    let profileId: string | null = null;
    let role: HouseholdRole | null = null;
    if (approve && typeof body?.profileId === 'string' && body.profileId) {
      const prow = this.sql.exec('SELECT id, role FROM profiles WHERE id = ?', body.profileId)
        .toArray() as { id: string; role: string }[];
      if (!prow[0]) return json({ error: 'profile-not-found' }, 400);
      profileId = prow[0].id;
      role = prow[0].role as HouseholdRole;
    }
    if (approve && typeof body?.role === 'string' &&
        (HOUSEHOLD_ROLES as readonly string[]).includes(body.role)) {
      role = body.role as HouseholdRole;
    }
    if (role === 'owner' || role === 'second-admin') {
      // Reverse pairing only mints watch/web/tv: never admin roles.
      return json({ error: 'role-not-allowed-for-device' }, 400);
    }
    const now = Date.now();
    this.cleanupPairRequests(now);
    let row: ReturnType<SoundAccount['pairRequestRow']> = null;
    if (typeof body?.requestId === 'string' && body.requestId) {
      row = this.pairRequestRow(body.requestId);
    } else if (typeof body?.userCode === 'string' && /^\d{6}$/.test(body.userCode)) {
      const rows = this.sql.exec(
        "SELECT * FROM pair_requests WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
        body.userCode, now,
      ).toArray() as unknown as NonNullable<ReturnType<SoundAccount['pairRequestRow']>>[];
      if (rows.length > 1) return json({ error: 'ambiguous-code' }, 409);
      row = rows[0] ?? null;
    } else {
      return json({ error: 'request-required' }, 400);
    }
    if (!row) return json({ error: 'not-found' }, 404);
    if (row.status !== 'pending' || row.expires_at <= now) {
      return json({ error: 'not-pending', status: row.status }, 409);
    }
    // Single active decision: conditional update, loser gets 409.
    // rowsWritten counts index writes too, hence < 1, not !== 1.
    const cursor = this.sql.exec(
      `UPDATE pair_requests SET status = ?, decided_at = ?, decided_by = ?,
         profile_id = ?, role = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      approve ? 'approved' : 'denied', now, who.principalId,
      profileId, role, row.id, now,
    );
    if (cursor.rowsWritten < 1) return json({ error: 'not-pending' }, 409);
    this.audit(approve ? 'pair-approved' : 'pair-denied',
      `${row.device_type} ${row.device_name} by ${who.principalId}` +
      (profileId ? ` profile=${profileId} role=${role}` : ''));
    return json({
      ok: true, requestId: row.id, userCode: row.user_code,
      status: approve ? 'approved' : 'denied',
    });
  }

  private async pairRequestPoll(request: Request): Promise<Response> {
    if (!this.allow(`pairpoll:${this.clientIp(request)}`, 300, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    let body: { requestId?: unknown; pollSecret?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
    const pollSecret = typeof body?.pollSecret === 'string' ? body.pollSecret : '';
    if (!requestId || !pollSecret) return json({ error: 'bad-request' }, 401);
    const now = Date.now();
    this.cleanupPairRequests(now);
    const row = this.pairRequestRow(requestId);
    // Unknown id and bad secret are indistinguishable to the caller.
    if (!row || !(await this.verifyPollSecret(row, pollSecret))) {
      return json({ error: 'bad-request' }, 401);
    }
    if (row.status === 'pending') {
      return json({ ok: true, status: 'pending', expiresAt: row.expires_at });
    }
    if (row.status !== 'approved') {
      // denied / expired / cancelled / consumed: terminal, no token.
      return json({ ok: true, status: row.status, expiresAt: row.expires_at });
    }
    // Approved: claim delivery exactly once BEFORE issuing, so a
    // concurrent/duplicate poll can never mint a second token.
    const cursor = this.sql.exec(
      "UPDATE pair_requests SET status = 'consumed' WHERE id = ? AND status = 'approved'",
      row.id,
    );
    if (cursor.rowsWritten < 1) {
      return json({ ok: true, status: 'consumed', expiresAt: row.expires_at });
    }
    const kind = row.device_type as (typeof REVERSE_PAIR_KINDS)[number];
    const bound = this.sql.exec(
      'SELECT profile_id, role, decided_by FROM pair_requests WHERE id = ?', row.id,
    ).toArray() as { profile_id: string | null; role: string | null; decided_by: string | null }[];
    const scopes = scopesForRole(kind, bound[0]?.role as HouseholdRole | null);
    const principalId = randomId('prn');
    const { token, record: tokenRecord } = await issueToken({
      principalId, kind, name: row.device_name, scopes, now: Date.now(),
    });
    this.sql.exec(
      `INSERT INTO principals (id, token_id, kind, name, scopes, token_hash, created_at, expires_at, profile_id, role, label, approved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      principalId, tokenRecord.id, kind, row.device_name, JSON.stringify(scopes),
      tokenRecord.tokenHash, tokenRecord.createdAt, tokenRecord.expiresAt ?? null,
      bound[0]?.profile_id ?? null, bound[0]?.role ?? null, row.device_name,
      bound[0]?.decided_by ?? null,
    );
    this.sql.exec(
      'UPDATE pair_requests SET principal_id = ? WHERE id = ?', principalId, row.id,
    );
    this.audit('paired', `${kind} ${row.device_name} via reverse pairing`);
    // The token is returned exactly once, here. Only its hash is stored.
    return json({
      ok: true, status: 'approved', principalId, kind, name: row.device_name,
      scopes, deviceToken: token, serverVersion: 2,
      expiresAt: tokenRecord.expiresAt ?? null,
    });
  }

  private async pairRequestCancel(request: Request): Promise<Response> {
    if (!this.allow(`pairpoll:${this.clientIp(request)}`, 300, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    let body: { requestId?: unknown; pollSecret?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    const requestId = typeof body?.requestId === 'string' ? body.requestId : '';
    const pollSecret = typeof body?.pollSecret === 'string' ? body.pollSecret : '';
    if (!requestId || !pollSecret) return json({ error: 'bad-request' }, 401);
    const row = this.pairRequestRow(requestId);
    if (!row || !(await this.verifyPollSecret(row, pollSecret))) {
      return json({ error: 'bad-request' }, 401);
    }
    this.sql.exec(
      "UPDATE pair_requests SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
      row.id,
    );
    return json({ ok: true, status: 'cancelled' });
  }

  private async websocket(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'commands:receive');
    if (!who) return json({ error: 'unauthorized' }, 401);
    if (request.headers.get('Upgrade') !== 'websocket') {
      return json({ error: 'expected websocket upgrade' }, 426);
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    try {
      server.serializeAttachment({ principalId: who.principalId, connectedAt: Date.now() });
    } catch { /* diagnostics only */ }
    // Newest socket per principal wins; older ones are stale sessions.
    for (const other of this.ctx.getWebSockets()) {
      if (other === server) continue;
      try {
        const att = other.deserializeAttachment() as { principalId?: string } | null;
        if (att?.principalId === who.principalId) other.close(4000, 'superseded by newer connection');
      } catch { /* dead */ }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  private syncDoc(): { version: number; state: SyncStateV2 } {
    const rows = this.sql.exec("SELECT version, doc FROM sync_docs WHERE domain = 'podcasts'")
      .toArray() as { version: number; doc: string }[];
    if (!rows[0]) return { version: 0, state: EMPTY_SYNC_STATE };
    return { version: rows[0].version, state: JSON.parse(rows[0].doc) as SyncStateV2 };
  }

  private async syncGet(request: Request): Promise<Response> {
    const who = await this.authenticate(request, ['device:read', 'assistant:state']);
    if (!who) return json({ error: 'unauthorized' }, 401);
    return json(this.syncDoc());
  }

  private async syncPut(request: Request): Promise<Response> {
    const who = await this.authenticate(request, ['device:write', 'assistant:state']);
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: { state?: unknown };
    try {
      body = (await readJson(request, 1024 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json-or-too-large' }, 400);
    }
    const incoming = validateSyncState(body?.state);
    if (!incoming) return json({ error: 'bad-sync-state' }, 400);
    const current = this.syncDoc();
    const merged = mergeSyncState(current.state, incoming);
    // Clients PUT on every sync round even when nothing changed; a
    // merge that reproduces the stored doc byte-for-byte (merge output
    // key order is deterministic) skips the row write + version churn.
    const mergedJson = JSON.stringify(merged);
    if (current.version > 0 && mergedJson === JSON.stringify(current.state)) {
      return json({ version: current.version, state: merged });
    }
    const version = current.version + 1;
    this.sql.exec(
      `INSERT INTO sync_docs (domain, version, doc, updated_at) VALUES ('podcasts', ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET version = excluded.version, doc = excluded.doc, updated_at = excluded.updated_at`,
      version, mergedJson, Date.now(),
    );
    return json({ version, state: merged });
  }

  private phonePrincipals(): { id: string; name: string }[] {
    return this.sql.exec(
      "SELECT id, name FROM principals WHERE kind = 'phone' AND revoked_at IS NULL ORDER BY created_at",
    ).toArray() as { id: string; name: string }[];
  }

  private async commandPost(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'assistant:command');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: { command?: unknown; targetPrincipalId?: unknown; idempotencyKey?: unknown };
    try {
      body = (await readJson(request, 256 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json-or-too-large' }, 400);
    }
    const command = body?.command as Record<string, unknown> | null;
    if (!command || typeof command !== 'object' || typeof command.type !== 'string' ||
        !COMMAND_TYPES.has(command.type)) {
      return json({ error: 'command type not allowlisted' }, 400);
    }
    if (command.type === 'set_queue') {
      const tracks = command.tracks;
      if (!Array.isArray(tracks) || tracks.length > 500) return json({ error: 'bad set_queue' }, 400);
    }
    if (command.type === 'podcast_play') {
      for (const field of ['showTitle', 'episodeId'] as const) {
        const v = command[field];
        if (v !== undefined && (typeof v !== 'string' || v.length > 300)) {
          return json({ error: 'bad podcast_play' }, 400);
        }
      }
    }
    // Idempotency: body idempotencyKey wins, else command.id. A repeat
    // for the same target returns the existing command with no new
    // socket frame or push.
    const rawKey = body?.idempotencyKey ?? command.id;
    const idempotencyKey = cleanIdempotencyKey(rawKey);
    if (rawKey !== undefined && rawKey !== null && !idempotencyKey) {
      return json({ error: 'bad idempotencyKey (1-64 chars: letters, digits, . _ : -)' }, 400);
    }
    let targets = this.phonePrincipals();
    if (typeof body?.targetPrincipalId === 'string') {
      targets = targets.filter((t) => t.id === body.targetPrincipalId);
    }
    if (targets.length === 0) return json({ error: 'no-paired-phone' }, 409);

    const results = [];
    for (const target of targets) {
      results.push(await this.createCommand({
        target: target.id, command, idempotencyKey,
      }));
    }
    const seqs = results.map((r) => r.row.seq);
    const delivered = results.reduce((sum, r) => sum + r.socketDelivered, 0);
    const pushWake = results.map((r) => r.push).filter((p) => p !== null);
    this.audit('command', `${command.type} -> ${targets.length} phone(s)`);
    return json({
      ok: true,
      seq: seqs[0],
      seqs,
      deliveredToSockets: delivered,
      duplicate: results.every((r) => r.duplicate),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      commands: results.map((r) => ({
        ...this.commandSummary(r.row),
        duplicate: r.duplicate,
        deliveryStatus: r.deliveryStatus,
        socketDelivered: r.socketDelivered,
        push: r.push,
      })),
      ...(pushWake.length > 0 ? { pushWake } : {}),
    });
  }

  private async commandsGet(request: Request, url: URL): Promise<Response> {
    const who = await this.authenticate(request, 'commands:receive');
    if (!who) return json({ error: 'unauthorized' }, 401);
    const since = Number(url.searchParams.get('since') ?? 0) || 0;
    const now = Date.now();
    this.cleanupExpired(now);
    const rows = this.sql.exec(
      `SELECT seq, command_id, command, issued_at, expires_at,
              fallback_expires_at, escalation_at, status, visible_push_sent_at
       FROM commands WHERE target = ? AND seq > ?
         AND status NOT IN ('superseded', 'expired')
       ORDER BY seq LIMIT 50`,
      who.principalId, since,
    ).toArray() as unknown as CommandRow[];
    // Polling only ever returns fresh commands: a start command past
    // its 120s silent expiry must not autoplay on a later launch (the
    // visible-fallback path is /v2/commands/pending?source=response).
    const fresh = rows.filter((row) => isCommandFresh({
      issuedAt: row.issued_at, expiresAt: row.expires_at,
      fallbackExpiresAt: row.fallback_expires_at,
      visiblePushSentAt: row.visible_push_sent_at,
      source: 'poll', now,
    }));
    return json({ commands: fresh.map((row) => this.commandEnvelope(row)) });
  }

  /** Pending start-command fetch for push wakes. `source=silent` (the
   *  silent-push handler) only returns a command inside its 120s
   *  silent window; `source=response` (the user tapped Play on the
   *  visible fallback) requires the visible push to have been sent and
   *  returns it inside the 10-minute fallback window. Without `seq`
   *  the latest start command for this phone is considered. Stale /
   *  superseded / already-acked commands return 200 with
   *  `command: null` and a machine-readable `reason`, so wake handlers
   *  have one simple shape to handle. */
  private async commandPending(request: Request, url: URL): Promise<Response> {
    const who = await this.authenticate(request, 'commands:receive');
    if (!who) return json({ error: 'unauthorized' }, 401);
    const source = url.searchParams.get('source') === 'response' ? 'response' : 'silent';
    const seqParam = url.searchParams.get('seq');
    const now = Date.now();
    this.cleanupExpired(now);
    let row: CommandRow | null = null;
    if (seqParam !== null && seqParam !== '') {
      const seq = Number(seqParam);
      if (!Number.isInteger(seq) || seq <= 0) return json({ error: 'bad seq' }, 400);
      row = this.commandBySeq(seq);
      if (row && row.target !== who.principalId) row = null;
      if (!row) return json({ ok: true, command: null, reason: 'not-found', source });
    } else {
      const rows = this.sql.exec(
        'SELECT * FROM commands WHERE target = ? ORDER BY seq DESC LIMIT 20',
        who.principalId,
      ).toArray() as unknown as CommandRow[];
      row = rows.find((r) => isStartCommand(parseCommand(r))) ?? null;
      if (!row) return json({ ok: true, command: null, reason: 'none', source });
    }
    const reject = (reason: string) => json({
      ok: true, command: null, reason, source,
      seq: row!.seq, commandId: row!.command_id, status: row!.status,
      issuedAt: row!.issued_at, expiresAt: row!.expires_at,
      fallbackExpiresAt: row!.fallback_expires_at,
    });
    if (!isStartCommand(parseCommand(row))) return reject('not-start-command');
    if (row.status === 'superseded') return reject('superseded');
    if (row.ack_result === 'playing' || row.ack_result === 'paused' ||
        row.ack_result === 'executed') {
      return reject('already-acked');
    }
    if (source === 'response' && !(row.visible_push_sent_at && row.visible_status === 'ok')) {
      return reject('fallback-not-sent');
    }
    const fresh = isCommandFresh({
      issuedAt: row.issued_at, expiresAt: row.expires_at,
      fallbackExpiresAt: row.fallback_expires_at,
      visiblePushSentAt: row.visible_push_sent_at,
      source, now,
    });
    if (!fresh) return reject(row.status === 'expired' ? 'expired' : 'stale');
    // Mark fetched (an error-acked row keeps its ack status; the retry
    // fetch still stamps fetched_at).
    this.sql.exec('UPDATE commands SET fetched_at = ? WHERE seq = ?', now, row.seq);
    if (!row.ack_result) {
      this.sql.exec("UPDATE commands SET status = 'fetched' WHERE seq = ?", row.seq);
    }
    const updated = this.commandBySeq(row.seq) ?? row;
    // Envelope metadata at top level, `command` is the payload itself.
    return json({
      ok: true,
      source,
      ...this.commandSummary(updated),
      ...this.commandEnvelope(updated),
    });
  }

  private async commandAck(request: Request, seq: number): Promise<Response> {
    const who = await this.authenticate(request, 'commands:receive');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: unknown = null;
    try {
      body = await readJson(request, 16 * 1024);
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    if (body !== null && typeof body === 'object') {
      const result = (body as { result?: unknown }).result;
      if (result !== undefined && (typeof result !== 'string' || !ACK_RESULTS.has(result))) {
        return json({ error: 'result must be playing|paused|executed|error' }, 400);
      }
    }
    const applied = await this.applyAck(who.principalId, seq, cleanAckInput(body));
    if (!applied) return json({ ok: false, error: 'not-found' }, 404);
    return json({
      ok: true,
      accepted: applied.accepted,
      seq,
      commandId: applied.row.command_id,
      status: applied.row.status,
      ackResult: applied.row.ack_result,
      ...(applied.escalation ? { escalation: applied.escalation } : {}),
      command: this.commandSummary(applied.row),
    });
  }

  /** Assistant diagnostics for one command by seq. */
  private async commandStatus(request: Request, seq: number): Promise<Response> {
    const who = await this.authenticate(request, 'assistant:state');
    if (!who) return json({ error: 'unauthorized' }, 401);
    this.cleanupExpired(Date.now());
    const row = this.commandBySeq(seq);
    if (!row) return json({ ok: false, error: 'not-found' }, 404);
    return json({ ok: true, ...this.commandSummary(row, true) });
  }

  private async playerStatePost(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'device:write');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let state: unknown;
    try {
      state = await readJson(request, 128 * 1024);
    } catch {
      return json({ error: 'bad-json-or-too-large' }, 400);
    }
    if (!state || typeof state !== 'object') return json({ error: 'bad-state' }, 400);
    this.sql.exec(
      `INSERT INTO player_state (principal, doc, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(principal) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
      who.principalId, JSON.stringify(state), Date.now(),
    );
    return json({ ok: true });
  }

  private async playerStateGet(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'assistant:state');
    if (!who) return json({ error: 'unauthorized' }, 401);
    const now = Date.now();
    this.cleanupExpired(now);
    const rows = this.sql.exec(
      `SELECT ps.doc, ps.updated_at, p.name FROM player_state ps
       JOIN principals p ON p.id = ps.principal
       WHERE p.kind = 'phone' AND p.revoked_at IS NULL
       ORDER BY ps.updated_at DESC LIMIT 1`,
    ).toArray() as { doc: string; updated_at: number; name: string }[];
    const push = this.sql.exec('SELECT 1 AS n FROM push_tokens LIMIT 1').toArray() as { n: number }[];
    // Per-phone diagnostics: state freshness, socket presence, push
    // registration (never the token), and recent command outcomes so
    // "did my remote start work, and if not, where did it stop?" is
    // answerable without touching the phone.
    const socketsByPrincipal = new Map<string, number>();
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as { principalId?: string } | null;
        if (att?.principalId) {
          socketsByPrincipal.set(att.principalId, (socketsByPrincipal.get(att.principalId) ?? 0) + 1);
        }
      } catch { /* dead socket */ }
    }
    const devices = this.phonePrincipals().map((phone) => {
      const player = this.playerStateFor(phone.id);
      const tokenRows = this.sql.exec(
        `SELECT updated_at, last_push_sent_at, last_push_status,
                last_receipt_status, last_receipt_error, last_receipt_checked_at
         FROM push_tokens WHERE principal = ?`,
        phone.id,
      ).toArray() as {
        updated_at: number; last_push_sent_at: number | null;
        last_push_status: string | null; last_receipt_status: string | null;
        last_receipt_error: string | null; last_receipt_checked_at: number | null;
      }[];
      const recent = (this.sql.exec(
        'SELECT * FROM commands WHERE target = ? ORDER BY seq DESC LIMIT 10', phone.id,
      ).toArray() as unknown as CommandRow[]).map((row) => this.commandSummary(row));
      return {
        principalId: phone.id,
        name: phone.name,
        state: player.state,
        stateUpdatedAt: player.updatedAt,
        stateAgeMs: player.ageMs,
        connectedSockets: socketsByPrincipal.get(phone.id) ?? 0,
        pushTokenRegistered: tokenRows.length > 0,
        pushTokenUpdatedAt: tokenRows[0]?.updated_at ?? null,
        lastPushSentAt: tokenRows[0]?.last_push_sent_at ?? null,
        lastPushStatus: tokenRows[0]?.last_push_status ?? null,
        lastReceiptStatus: tokenRows[0]?.last_receipt_status ?? null,
        lastReceiptError: tokenRows[0]?.last_receipt_error ?? null,
        lastReceiptCheckedAt: tokenRows[0]?.last_receipt_checked_at ?? null,
        lastCommand: recent[0] ?? null,
        recentCommands: recent,
      };
    });
    return json({
      state: rows[0] ? JSON.parse(rows[0].doc) : null,
      deviceName: rows[0]?.name ?? null,
      connectedSockets: this.ctx.getWebSockets().length,
      pushTokenRegistered: (push[0]?.n ?? 0) > 0,
      devices,
    });
  }

  private async pushTokenPost(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'device:write');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: { token?: unknown; platform?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    if (!validExpoPushToken(body?.token)) return json({ error: 'token must be an Expo push token' }, 400);
    const existing = this.sql.exec('SELECT token FROM push_tokens WHERE principal = ?', who.principalId)
      .toArray() as { token: string }[];
    const changed = existing[0]?.token !== body.token;
    this.sql.exec(
      `INSERT INTO push_tokens (principal, token, platform, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(principal) DO UPDATE SET token = excluded.token, platform = excluded.platform, updated_at = excluded.updated_at`,
      who.principalId, body.token,
      typeof body.platform === 'string' ? body.platform.slice(0, 32) : 'ios', Date.now(),
    );
    if (changed) {
      // Receipt history belongs to the old token; a fresh registration
      // also un-blocks visible fallbacks that failed for lack of one.
      this.sql.exec(
        `UPDATE push_tokens SET last_receipt_status = NULL, last_receipt_error = NULL,
           last_receipt_checked_at = NULL WHERE principal = ?`,
        who.principalId,
      );
      this.sql.exec(
        `UPDATE commands SET visible_attempts = 0, visible_status = NULL, visible_error = NULL
         WHERE target = ? AND visible_status = 'no-token'
           AND fallback_expires_at IS NOT NULL AND fallback_expires_at > ?`,
        who.principalId, Date.now(),
      );
    }
    await this.scheduleAlarm();
    return json({ ok: true, pushTokenRegistered: true }); // token never echoed
  }

  /** Push-wake creates a real resume/play command (so the pending
   *  fetch, ack, escalation, and diagnostics all work on it) instead of
   *  a fire-and-forget push. `mode: silent` runs the normal flow
   *  (socket + throttled silent push + timed visible escalation);
   *  `mode: visible` sends the Play fallback immediately. `ok` means
   *  the command was accepted/queued; per-target push outcomes are in
   *  `pushWake`/`commands`. */
  private async pushWakePost(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'assistant:command');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: {
      mode?: unknown; commandType?: unknown; targetPrincipalId?: unknown;
      idempotencyKey?: unknown;
    };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      body = {};
    }
    const mode = body?.mode === 'visible' ? 'visible' : 'silent';
    const commandType = body?.commandType === 'play' ? 'play' : 'resume';
    const idempotencyKey = cleanIdempotencyKey(body?.idempotencyKey);
    if (body?.idempotencyKey !== undefined && body?.idempotencyKey !== null && !idempotencyKey) {
      return json({ error: 'bad idempotencyKey (1-64 chars: letters, digits, . _ : -)' }, 400);
    }
    let targets = this.phonePrincipals();
    if (typeof body?.targetPrincipalId === 'string') {
      targets = targets.filter((t) => t.id === body.targetPrincipalId);
    }
    if (targets.length === 0) return json({ error: 'no-paired-phone' }, 409);
    const results = [];
    for (const target of targets) {
      results.push(await this.createCommand({
        target: target.id,
        command: { type: commandType },
        idempotencyKey,
        visibleImmediate: mode === 'visible',
      }));
    }
    const seqs = results.map((r) => r.row.seq);
    this.audit('push-wake', `${mode} ${commandType} -> ${targets.length} phone(s)`);
    return json({
      ok: true,
      mode,
      seq: seqs[0],
      seqs,
      deliveredToSockets: results.reduce((sum, r) => sum + r.socketDelivered, 0),
      duplicate: results.every((r) => r.duplicate),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      pushWake: results.map((r) => r.push).filter((p) => p !== null),
      commands: results.map((r) => ({
        ...this.commandSummary(r.row),
        duplicate: r.duplicate,
        deliveryStatus: r.deliveryStatus,
        socketDelivered: r.socketDelivered,
        push: r.push,
      })),
    });
  }

  private async adminPairing(request: Request, url: URL): Promise<Response> {
    const who = await this.authenticate(request, 'admin:pair');
    if (!who) return json({ error: 'unauthorized' }, 401);
    if (!this.allow(`adminpair:${who.principalId}`, 30, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    let body: { kind?: unknown; profileId?: unknown; role?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      body = {};
    }
    const kind = (['phone', 'watch', 'assistant', 'web', 'tv'].includes(body?.kind as string)
      ? body.kind : 'assistant') as PrincipalKind;
    let profileId: string | null = null;
    let role: HouseholdRole | null = null;
    if (typeof body?.profileId === 'string' && body.profileId) {
      const prow = this.sql.exec('SELECT id, role FROM profiles WHERE id = ?', body.profileId)
        .toArray() as { id: string; role: string }[];
      if (!prow[0]) return json({ error: 'profile-not-found' }, 400);
      profileId = prow[0].id;
      role = prow[0].role as HouseholdRole;
    }
    if (typeof body?.role === 'string' &&
        (HOUSEHOLD_ROLES as readonly string[]).includes(body.role)) {
      role = body.role as HouseholdRole;
    }
    if ((role === 'owner' || role === 'second-admin') && kind !== 'phone') {
      return json({ error: 'role-not-allowed-for-device' }, 400);
    }
    const created = await this.createPairingCode(kind, 'admin', url.origin, { profileId, role });
    return json({ ok: true, kind, profileId, role, ...created });
  }

  private async adminPrincipals(request: Request): Promise<Response> {
    const who = await this.authenticate(request, ['admin:pair', 'admin:revoke']);
    if (!who) return json({ error: 'unauthorized' }, 401);
    const rows = this.sql.exec(
      'SELECT id, kind, name, scopes, created_at, expires_at, revoked_at, last_used_at, profile_id, role, label, approved_by FROM principals ORDER BY created_at',
    ).toArray() as Record<string, unknown>[];
    return json({
      principals: rows.map((r) => ({
        principalId: r.id, kind: r.kind, name: r.name,
        scopes: JSON.parse(r.scopes as string),
        createdAt: r.created_at, expiresAt: r.expires_at,
        revokedAt: r.revoked_at, lastUsedAt: r.last_used_at,
        profileId: r.profile_id ?? null, role: r.role ?? null,
        label: r.label ?? r.name, approvedBy: r.approved_by ?? null,
        isSelf: r.id === who.principalId,
      })),
    });
  }

  private async adminRevoke(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'admin:revoke');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: { principalId?: unknown };
    try {
      body = (await readJson(request, 16 * 1024)) as typeof body;
    } catch {
      return json({ error: 'bad-json' }, 400);
    }
    const target = typeof body?.principalId === 'string' ? body.principalId : '';
    if (!target) return json({ error: 'principalId-required' }, 400);
    // Last-admin guard: revoking the sole remaining admin phone locks
    // the household out (recovery-code/bootstrap reclaim aside).
    const admins = this.sql.exec(
      `SELECT id FROM principals WHERE revoked_at IS NULL
         AND scopes LIKE '%admin:revoke%'`,
    ).toArray() as { id: string }[];
    if (admins.length <= 1 && admins[0]?.id === target) {
      return json({ error: 'last-admin' }, 409);
    }
    this.sql.exec(
      'UPDATE principals SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      Date.now(), target,
    );
    this.sql.exec('DELETE FROM push_tokens WHERE principal = ?', target);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as { principalId?: string } | null;
        if (att?.principalId === target) ws.close(4001, 'revoked');
      } catch { /* dead */ }
    }
    this.audit('revoked', `${target} by ${who.principalId}`);
    return json({ ok: true });
  }

  private async adminExport(request: Request): Promise<Response> {
    const who = await this.authenticate(request, ['admin:pair', 'admin:revoke']);
    if (!who) return json({ error: 'unauthorized' }, 401);
    const principals = this.sql.exec(
      'SELECT id, kind, name, scopes, created_at, expires_at, revoked_at, last_used_at FROM principals ORDER BY created_at',
    ).toArray();
    const audit = this.sql.exec('SELECT at, event, detail FROM audit ORDER BY id DESC LIMIT 100').toArray();
    // Token hashes and push tokens are deliberately excluded from export.
    const profiles = this.sql.exec(
      'SELECT id, name, role, restrictions, created_at FROM profiles ORDER BY created_at',
    ).toArray();
    return json({
      exportedAt: new Date().toISOString(),
      podcastSync: this.syncDoc(),
      principals,
      profiles,
      audit,
    });
  }


  // ---- household profiles + recovery -----------------------------------
  // One instance = one household. Profiles carry role + optional
  // allowlist restrictions ({playlistIds, trackIds}); approval binds a
  // device principal to a profile, scopes derive from kind+role, and
  // library/sign enforcement lives in the Worker (index.ts).

  private async adminProfilesList(request: Request): Promise<Response> {
    const who = await this.authenticate(request, ['admin:pair', 'admin:revoke']);
    if (!who) return json({ error: 'unauthorized' }, 401);
    const rows = this.sql.exec(
      'SELECT id, name, role, restrictions, created_at FROM profiles ORDER BY created_at',
    ).toArray() as { id: string; name: string; role: string; restrictions: string | null; created_at: number }[];
    return json({
      profiles: rows.map((r) => ({
        profileId: r.id, name: r.name, role: r.role,
        restrictions: r.restrictions ? JSON.parse(r.restrictions) : null,
        createdAt: r.created_at,
      })),
    });
  }

  private async adminProfileCreate(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'admin:pair');
    if (!who) return json({ error: 'unauthorized' }, 401);
    if (!this.allow(`profile:${who.principalId}`, 30, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    let body: { name?: unknown; role?: unknown; restrictions?: unknown };
    try { body = (await readJson(request, 16 * 1024)) as typeof body; }
    catch { return json({ error: 'bad-json' }, 400); }
    const name = typeof body?.name === 'string'
      ? body.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) : '';
    const role = (HOUSEHOLD_ROLES as readonly string[]).includes(body?.role as string)
      ? body.role as HouseholdRole : 'member';
    if (!name) return json({ error: 'name-required' }, 400);
    let restrictions: string | null = null;
    if (body?.restrictions && typeof body.restrictions === 'object') {
      const r = body.restrictions as { playlistIds?: unknown; trackIds?: unknown };
      const clean = (v: unknown) => Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string' && x.length <= 200).slice(0, 500)
        : [];
      restrictions = JSON.stringify({
        playlistIds: clean(r.playlistIds), trackIds: clean(r.trackIds),
      });
    }
    const count = this.sql.exec('SELECT COUNT(*) AS n FROM profiles').toArray() as { n: number }[];
    if ((count[0]?.n ?? 0) >= 50) return json({ error: 'too-many-profiles' }, 409);
    const id = randomId('prof');
    this.sql.exec(
      'INSERT INTO profiles (id, name, role, restrictions, created_at) VALUES (?, ?, ?, ?, ?)',
      id, name, role, restrictions, Date.now(),
    );
    this.audit('profile-created', `${name} role=${role} by ${who.principalId}`);
    return json({ ok: true, profileId: id, name, role }, 201);
  }

  private async adminProfileDelete(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'admin:revoke');
    if (!who) return json({ error: 'unauthorized' }, 401);
    let body: { profileId?: unknown };
    try { body = (await readJson(request, 16 * 1024)) as typeof body; }
    catch { return json({ error: 'bad-json' }, 400); }
    const profileId = typeof body?.profileId === 'string' ? body.profileId : '';
    if (!profileId) return json({ error: 'profileId-required' }, 400);
    const bound = this.sql.exec(
      'SELECT COUNT(*) AS n FROM principals WHERE profile_id = ? AND revoked_at IS NULL',
      profileId,
    ).toArray() as { n: number }[];
    if ((bound[0]?.n ?? 0) > 0) return json({ error: 'profile-in-use' }, 409);
    this.sql.exec('DELETE FROM profiles WHERE id = ?', profileId);
    this.audit('profile-deleted', `${profileId} by ${who.principalId}`);
    return json({ ok: true });
  }

  /** Printed recovery code: shown once to the admin, stored hashed.
   *  Regenerating invalidates the previous code. */
  private async adminRecoveryCode(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'admin:revoke');
    if (!who) return json({ error: 'unauthorized' }, 401);
    if (!this.allow(`recoverygen:${who.principalId}`, 5, 60 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    const code = randomSecret(24);
    this.setMeta('recovery_code_hash', await sha256Hex(`recovery:${await this.pepper()}:${code}`));
    this.audit('recovery-code-generated', `by ${who.principalId}`);
    return json({ ok: true, recoveryCode: code });
  }

  /** Recovery claim: recovery code -> fresh admin-phone pairing code.
   *  Rate-limited like bootstrap claim; kid/member devices keep working. */
  private async recoverWithCode(request: Request, url: URL): Promise<Response> {
    if (!this.allow(`recover:${this.clientIp(request)}`, 5, 10 * 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    const stored = this.meta('recovery_code_hash');
    if (!stored) return json({ error: 'recovery-not-configured' }, 404);
    let body: { recoveryCode?: unknown };
    try { body = (await readJson(request, 16 * 1024)) as typeof body; }
    catch { return json({ error: 'bad-json' }, 400); }
    const presented = typeof body?.recoveryCode === 'string' ? body.recoveryCode.trim() : '';
    const candidate = await sha256Hex(`recovery:${await this.pepper()}:${presented}`);
    if (!presented || !timingSafeEqual(candidate, stored)) {
      this.audit('recover-failed', this.clientIp(request));
      return json({ error: 'unauthorized' }, 401);
    }
    const created = await this.createPairingCode('phone', 'bootstrap', url.origin);
    this.audit('recover', 'recovery code claim');
    return json({ ok: true, kind: 'phone', ...created });
  }

  // ---- telemetry (Phase 1) -------------------------------------------------
  // Structured app-health events from paired devices: WaveC iOS
  // (app 'wavec-ios'), WaveC Web (app 'wavec-web', forwarded
  // server-side by the Space with its paired token), and WaveC TV
  // (app 'wavec-tv'), and WaveC Watch (app 'wavec-watch'). The client is
  // never trusted: schema/app are validated and every event is
  // re-sanitized against the allowlist (src/logic/telemetry.ts) before
  // storage, and the validated app is stored per event. Tokens are
  // never logged; audit carries counts only.
  // Retention: 30 days (pruned per batch, index-range) and a soft row
  // cap (COUNT(*) check throttled to 6-hourly; see pruneTelemetry).

  private pruneTelemetry(now: number): void {
    const cutoff = now - TELEMETRY_LIMITS.retentionDays * 24 * 60 * 60_000;
    // Index-range delete: reads only expired rows, cheap per batch.
    this.sql.exec('DELETE FROM telemetry_events WHERE received_at < ?', cutoff);
    // The cap check below is COUNT(*) over the whole table (up to
    // retentionMaxRows rows_read) — throttle it, persisted in meta so
    // hibernation doesn't reset it. Cap is soft between checks; the
    // time-based retention above is the hard bound.
    if (this.telemetryCapCheckedAt === null) {
      this.telemetryCapCheckedAt = Number(this.meta('telemetry_cap_checked_at') ?? 0) || 0;
    }
    if (now - this.telemetryCapCheckedAt < TELEMETRY_CAP_CHECK_INTERVAL_MS) return;
    this.telemetryCapCheckedAt = now;
    this.setMeta('telemetry_cap_checked_at', String(now));
    const rows = this.sql.exec('SELECT COUNT(*) AS n FROM telemetry_events')
      .toArray() as { n: number }[];
    const excess = (rows[0]?.n ?? 0) - TELEMETRY_LIMITS.retentionMaxRows;
    if (excess > 0) {
      this.sql.exec(
        `DELETE FROM telemetry_events WHERE event_id IN
           (SELECT event_id FROM telemetry_events
            ORDER BY received_at ASC, event_id ASC LIMIT ?)`,
        excess,
      );
    }
  }

  private async telemetryBatchPost(request: Request): Promise<Response> {
    // On by default (Dec 26 2026): ingestion runs on the
    // household's own backend unless TELEMETRY_ENABLED="false"
    // was set explicitly; clients likewise default on with an
    // explicit-off toggle. No phone-home to any project server.
    if (this.env.TELEMETRY_ENABLED === 'false') {
      return json({ error: 'telemetry-disabled' }, 403);
    }
    // telemetry:write is derived from device:write for phone/watch/web/tv
    // principals paired before telemetry existed (shared/protocol.ts);
    // accepting device:write directly is the belt to that braces.
    const who = await this.authenticate(request, ['telemetry:write', 'device:write']);
    if (!who) return json({ error: 'unauthorized' }, 401);
    // Device surfaces only (phone/watch/web/tv); assistant/admin tokens
    // still cannot write telemetry. Legacy WaveC Web pairings hold a
    // phone/watch kind and remain covered.
    if (who.kind !== 'phone' && who.kind !== 'watch' &&
        who.kind !== 'web' && who.kind !== 'tv') {
      return json({ error: 'unauthorized' }, 401);
    }
    // Per-principal budget: client flushes at 20 events / 60s, so
    // 120 batches/min is generous headroom that still bounds abuse
    // and free-tier row writes.
    if (!this.allow(`telemetry:${who.principalId}`, 120, 60_000)) {
      return json({ error: 'rate-limited' }, 429);
    }
    let body: unknown;
    try {
      body = await readJson(request, 128 * 1024);
    } catch (err) {
      if (err instanceof Error && err.message === 'too-large') {
        return json({ error: 'too-large' }, 413);
      }
      return json({ error: 'bad-json' }, 400);
    }
    const now = Date.now();
    const validated = validateTelemetryBatch(body, now);
    if (!validated.ok) return json({ error: validated.error }, 400);
    // Dedupe BEFORE inserting: INSERT OR IGNORE still bills
    // rows_written for every duplicate attempt (row + PK + indexes),
    // and a client resubmitting a 100-event batch twice a minute
    // burned ~800 rows_written/min on 2026-12-22 while accepting
    // ~23 events/min. A PK-index IN lookup costs cheap rows_read
    // (50x the budget) and lets us insert only fresh events.
    const ids = [...new Set(validated.events.map((e) => e.eventId))];
    const existing = new Set<string>();
    // Chunk the IN lookup: DO SQLite caps a statement at 100 bound
    // params and a max-size batch is exactly 100 events.
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.sql.exec(
        `SELECT event_id FROM telemetry_events WHERE event_id IN (${placeholders})`,
        ...chunk,
      ).toArray() as { event_id: string }[];
      for (const row of rows) existing.add(row.event_id);
    }
    // First occurrence wins within the batch too, so `accepted`
    // counts rows actually inserted (INSERT OR IGNORE would silently
    // skip an intra-batch repeat).
    const seen = new Set<string>();
    const fresh = validated.events.filter((e) => {
      if (existing.has(e.eventId) || seen.has(e.eventId)) return false;
      seen.add(e.eventId);
      return true;
    });
    for (const event of fresh) {
      this.sql.exec(
        `INSERT OR IGNORE INTO telemetry_events
           (event_id, principal_id, app, session_id, seq, ts_ms, received_at,
            type, severity, screen, action, outcome, duration_ms, props)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        event.eventId, who.principalId, validated.app, event.sessionId, event.seq,
        Date.parse(event.ts), now, event.type, event.severity,
        event.screen ?? null, event.action ?? null, event.outcome ?? null,
        event.durationMs ?? null,
        event.props ? JSON.stringify(event.props) : null,
      );
    }
    const accepted = fresh.length;
    const duplicates = validated.events.length - accepted;
    this.pruneTelemetry(now);
    return json({
      ok: true,
      app: validated.app,
      accepted,
      duplicates,
      dropped: validated.dropped,
      receivedAt: new Date(now).toISOString(),
    });
  }

  private telemetryRowToEvent(row: Record<string, unknown>): Record<string, unknown> {
    let props: unknown;
    try {
      props = row.props ? JSON.parse(row.props as string) : undefined;
    } catch {
      props = undefined;
    }
    const event: Record<string, unknown> = {
      eventId: row.event_id,
      sessionId: row.session_id,
      seq: row.seq,
      ts: new Date(row.ts_ms as number).toISOString(),
      receivedAt: new Date(row.received_at as number).toISOString(),
      principalId: row.principal_id,
      app: row.app,
      type: row.type,
      severity: row.severity,
    };
    if (row.screen) event.screen = row.screen;
    if (row.action) event.action = row.action;
    if (row.outcome) event.outcome = row.outcome;
    if (row.duration_ms !== null && row.duration_ms !== undefined) {
      event.durationMs = row.duration_ms;
    }
    if (props !== undefined) event.props = props;
    return event;
  }

  /** Assistant export: events received after `since` (ISO or epoch ms),
   *  oldest first, with a nextSince cursor for paging. */
  private async telemetryEventsGet(request: Request, url: URL): Promise<Response> {
    const who = await this.authenticate(request, 'assistant:state');
    if (!who) return json({ error: 'unauthorized' }, 401);
    const sinceRaw = url.searchParams.get('since') ?? '';
    let sinceMs = 0;
    if (sinceRaw) {
      sinceMs = /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw);
      if (!Number.isFinite(sinceMs) || sinceMs < 0) {
        return json({ error: 'bad-since' }, 400);
      }
    }
    const limitRaw = Number(url.searchParams.get('limit') ?? 200);
    const limit = Number.isFinite(limitRaw)
      ? Math.max(1, Math.min(1000, Math.floor(limitRaw)))
      : 200;
    const type = url.searchParams.get('type');
    const severity = url.searchParams.get('severity');
    const rows = this.sql.exec(
      `SELECT * FROM telemetry_events
       WHERE received_at > ?
         AND (? IS NULL OR type = ?)
         AND (? IS NULL OR severity = ?)
       ORDER BY received_at ASC, event_id ASC LIMIT ?`,
      sinceMs, type, type, severity, severity, limit,
    ).toArray() as Record<string, unknown>[];
    const events = rows.map((row) => this.telemetryRowToEvent(row));
    const last = rows[rows.length - 1];
    return json({
      ok: true,
      events,
      count: events.length,
      nextSince: last
        ? new Date(last.received_at as number).toISOString()
        : (sinceRaw || null),
    });
  }

  /** Assistant summary: volume by type/severity, sessions, recency. */
  private async telemetrySummaryGet(request: Request): Promise<Response> {
    const who = await this.authenticate(request, 'assistant:state');
    if (!who) return json({ error: 'unauthorized' }, 401);
    const now = Date.now();
    const total = this.sql.exec(
      `SELECT COUNT(*) AS n, COUNT(DISTINCT session_id) AS sessions,
              MAX(received_at) AS latest FROM telemetry_events`,
    ).toArray() as { n: number; sessions: number; latest: number | null }[];
    const byType = this.sql.exec(
      `SELECT type, COUNT(*) AS n FROM telemetry_events
       WHERE received_at > ? GROUP BY type ORDER BY n DESC LIMIT 50`,
      now - 7 * 24 * 60 * 60_000,
    ).toArray();
    const bySeverity = this.sql.exec(
      `SELECT severity, COUNT(*) AS n FROM telemetry_events
       WHERE received_at > ? GROUP BY severity`,
      now - 24 * 60 * 60_000,
    ).toArray();
    const errors = this.sql.exec(
      `SELECT * FROM telemetry_events WHERE severity IN ('warn', 'error')
       ORDER BY received_at DESC LIMIT 20`,
    ).toArray() as Record<string, unknown>[];
    return json({
      ok: true,
      totalEvents: total[0]?.n ?? 0,
      sessions: total[0]?.sessions ?? 0,
      latestReceivedAt: total[0]?.latest
        ? new Date(total[0].latest).toISOString()
        : null,
      byType7d: byType,
      bySeverity24h: bySeverity,
      recentWarningsAndErrors: errors.map((row) => this.telemetryRowToEvent(row)),
      retentionDays: TELEMETRY_LIMITS.retentionDays,
      retentionMaxRows: TELEMETRY_LIMITS.retentionMaxRows,
    });
  }

  /** Phone -> backend frames (state reports, acks, pings over the socket). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      const msg = JSON.parse(String(message)) as {
        kind?: string; state?: unknown; seq?: number;
        result?: unknown; detail?: unknown; trackId?: unknown; currentTime?: unknown;
      };
      const att = ws.deserializeAttachment() as { principalId?: string } | null;
      if (msg.kind === 'ping') {
        try { ws.send(JSON.stringify({ kind: 'pong' })); } catch { /* dead */ }
        return;
      }
      if (!att?.principalId) return;
      if (msg.kind === 'state' && msg.state && typeof msg.state === 'object') {
        const doc = JSON.stringify(msg.state);
        if (doc.length <= 128 * 1024) {
          this.sql.exec(
            `INSERT INTO player_state (principal, doc, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(principal) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
            att.principalId, doc, Date.now(),
          );
        }
      }
      if (msg.kind === 'ack' && typeof msg.seq === 'number') {
        // Same ack semantics as HTTP: {result, detail, trackId,
        // currentTime}; a bare ack means executed, not playing.
        await this.applyAck(att.principalId, msg.seq, cleanAckInput(msg));
      }
    } catch {
      // Ignore malformed frames.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try { ws.close(1011, 'error'); } catch { /* already closed */ }
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, 'closing');
    } catch {
      // Already closed.
    }
  }
}
