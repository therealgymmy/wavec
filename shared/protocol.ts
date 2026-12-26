/**
 * WaveC self-host protocol — shared by the app, the Cloudflare
 * backend, and the tests. Pure functions only (WebCrypto + TextEncoder),
 * so the same code runs in React Native, Workers, and Node.
 *
 * Invariants (see ../SECURITY.md):
 * - The public app bundle contains no backend credential.
 * - The owner bootstrap secret exists only as a Worker secret and in the
 *   owner's password manager; it is never shipped in the app or repo.
 * - Each phone / watch / assistant gets a distinct, scoped, revocable
 *   token. The server stores token hashes, never plaintext tokens.
 * - Pairing codes are short-lived, one-time, attempt-limited.
 * - Podcast sync merge is deterministic, commutative, idempotent;
 *   unsubscribes and un-plays are tombstones, not deletions.
 */

export type Scope =
  | 'device:read'
  | 'device:write'
  | 'media:read'
  | 'commands:receive'
  | 'assistant:command'
  | 'assistant:state'
  | 'telemetry:write'
  | 'library:write'
  | 'admin:pair'
  | 'admin:revoke';

export type PrincipalKind = 'phone' | 'watch' | 'assistant' | 'admin' | 'web' | 'tv';

export const SCOPES_FOR_KIND: Record<PrincipalKind, Scope[]> = {
  // The owner's phone is the admin surface: it can pair/revoke other
  // principals from Settings. Losing the phone token is still bounded —
  // revoke it from the setup page recovery flow (../AGENTS.md section 10).
  phone: ['device:read', 'device:write', 'media:read', 'commands:receive', 'telemetry:write', 'admin:pair', 'admin:revoke'],
  watch: ['device:read', 'device:write', 'media:read', 'telemetry:write'],
  assistant: ['assistant:command', 'assistant:state', 'library:write', 'media:read'],
  admin: ['admin:pair', 'admin:revoke'],
  // Browser surface: podcast sync + library media + telemetry. No admin,
  // and no commands:receive — remote commands target the phone only.
  web: ['device:read', 'device:write', 'media:read', 'telemetry:write'],
  // TV surface: podcast sync + telemetry only. No media:read (the LAN
  // server serves music, podcasts stream publisher-direct), no admin,
  // no commands:receive.
  tv: ['device:read', 'device:write', 'telemetry:write'],
};

/** Household roles (one instance = one family). The admin phone is the
 *  trust anchor; approval binds a device to a profile + role, and the
 *  token's scopes are derived from kind+role server-side. */
export type HouseholdRole = 'owner' | 'second-admin' | 'member' | 'kid' | 'shared';
export const HOUSEHOLD_ROLES: readonly HouseholdRole[] = [
  'owner', 'second-admin', 'member', 'kid', 'shared',
];

/** Scopes for a device of `kind` bound to `role`. Kid/shared/member
 *  devices can never hold admin, library-write, or assistant scopes,
 *  whatever the pairing kind would normally allow; kid/shared also
 *  lose telemetry write (restricted devices do not phone home). */
export function scopesForRole(kind: PrincipalKind, role?: HouseholdRole | null): Scope[] {
  const base = SCOPES_FOR_KIND[kind];
  if (!role || role === 'owner' || role === 'second-admin') return [...base];
  const stripped: Scope[] = ['admin:pair', 'admin:revoke', 'library:write',
    'assistant:command', 'assistant:state'];
  if (role === 'kid' || role === 'shared') stripped.push('telemetry:write');
  return base.filter((s) => !stripped.includes(s));
}

export interface TokenRecord {
  id: string;
  principalId: string; // server-generated; never client-selected
  kind: PrincipalKind;
  name: string;
  scopes: Scope[];
  tokenHash: string; // hex SHA-256(token)
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
}

export interface PairingRecord {
  id: string;
  codeHash: string; // hex SHA-256(serverPepper + ':' + normalizedCode)
  kind: PrincipalKind;
  scopes: Scope[];
  createdAt: number;
  expiresAt: number;
  attempts: number;
  consumedAt?: number;
}

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array): string => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
};
const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const randomId = (prefix: string) => `${prefix}_${b64url(randomBytes(12))}`;
/** Unguessable bearer-style secret (default 256-bit), base64url. */
export const randomSecret = (bytes = 32) => b64url(randomBytes(bytes));

/**
 * Reverse pairing (device asks, owner approves on phone): only
 * non-admin kinds may request. A phone/assistant/admin token must
 * never be mintable by tapping Approve on an unauthenticated request.
 */
export const REVERSE_PAIR_KINDS = ['watch', 'web', 'tv'] as const;
export type ReversePairKind = (typeof REVERSE_PAIR_KINDS)[number];

/** 6-digit user code shown on the requesting device and compared by
 *  the owner on the approving phone. It is a comparison check, NOT a
 *  credential: the token is only delivered to whoever holds the
 *  request's poll secret. Rejection-sampled to avoid modulo bias. */
export function randomUserCode(): string {
  const limit = Math.floor(2 ** 32 / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  let value = limit;
  while (value >= limit) {
    crypto.getRandomValues(buf);
    value = buf[0] ?? limit;
  }
  return String(value % 1_000_000).padStart(6, '0');
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time for equal-length strings; length itself is not secret. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Compare a presented secret against the expected one via digests, so
 *  neither length nor prefix leaks through timing. */
export async function secretEquals(presented: string, expected: string): Promise<boolean> {
  if (!expected) return false;
  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(expected)]);
  return timingSafeEqual(a, b);
}

export async function issueToken(input: {
  principalId: string;
  kind: PrincipalKind;
  name: string;
  scopes: Scope[];
  now: number;
  ttlMs?: number;
}): Promise<{ token: string; record: TokenRecord }> {
  const id = randomId('tok');
  // 256-bit secret. Prefix/id are lookup metadata, not authorization.
  const token = `snd1.${id}.${b64url(randomBytes(32))}`;
  return {
    token,
    record: {
      id,
      principalId: input.principalId,
      kind: input.kind,
      name: input.name,
      scopes: [...new Set(input.scopes)],
      tokenHash: await sha256Hex(token),
      createdAt: input.now,
      expiresAt: input.ttlMs ? input.now + input.ttlMs : undefined,
    },
  };
}

export function parseTokenId(token: string): string | null {
  const match = /^snd1\.(tok_[A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
  return match?.[1] ?? null;
}

/**
 * Scopes a token effectively holds. Telemetry write is derived for
 * phone/watch/web/tv principals that already hold device:write, so a
 * device paired before telemetry existed gains it without re-pairing
 * (the stored record is unchanged; revocation still kills everything).
 */
export function effectiveScopes(record: TokenRecord): Scope[] {
  if (
    (record.kind === 'phone' || record.kind === 'watch' ||
      record.kind === 'web' || record.kind === 'tv') &&
    record.scopes.includes('device:write') &&
    !record.scopes.includes('telemetry:write')
  ) {
    return [...record.scopes, 'telemetry:write'];
  }
  return record.scopes;
}

export async function verifyTokenRecord(
  token: string,
  record: TokenRecord | null | undefined,
  requiredScope: Scope | Scope[],
  now: number,
): Promise<TokenRecord | null> {
  if (!record || parseTokenId(token) !== record.id) return null;
  if (record.revokedAt || (record.expiresAt && record.expiresAt <= now)) return null;
  const scopes = Array.isArray(requiredScope) ? requiredScope : [requiredScope];
  if (!scopes.some((s) => effectiveScopes(record).includes(s))) return null;
  return timingSafeEqual(await sha256Hex(token), record.tokenHash) ? record : null;
}

const PAIR_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford-ish, no I/L/O/U
export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, '').replaceAll('O', '0').replace(/[IL]/g, '1');
}

export async function pairingCodeHash(serverPepper: string, code: string): Promise<string> {
  return sha256Hex(`${serverPepper}:${normalizePairingCode(code)}`);
}

export async function createPairing(input: {
  serverPepper: string;
  kind: PrincipalKind;
  scopes: Scope[];
  now: number;
  ttlMs?: number;
}): Promise<{ code: string; record: PairingRecord }> {
  // 10 symbols * 5 bits = 50 bits; with 10-minute expiry, one-time use,
  // attempt lockout, and IP rate limits this is not brute-forceable online.
  const raw = [...randomBytes(10)].map((b) => PAIR_ALPHABET[b & 31]).join('');
  const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
  return {
    code,
    record: {
      id: randomId('pair'),
      codeHash: await pairingCodeHash(input.serverPepper, raw),
      kind: input.kind,
      scopes: input.scopes,
      createdAt: input.now,
      expiresAt: input.now + (input.ttlMs ?? 10 * 60_000),
      attempts: 0,
    },
  };
}

export type RedeemResult =
  | { ok: true; record: PairingRecord }
  | { ok: false; reason: 'already-used' | 'expired' | 'locked' | 'bad-code'; record: PairingRecord };

export async function redeemPairing(input: {
  code: string;
  serverPepper: string;
  record: PairingRecord;
  now: number;
  maxAttempts?: number;
}): Promise<RedeemResult> {
  const record = { ...input.record };
  if (record.consumedAt) return { ok: false, reason: 'already-used', record };
  if (record.expiresAt <= input.now) return { ok: false, reason: 'expired', record };
  if (record.attempts >= (input.maxAttempts ?? 5)) return { ok: false, reason: 'locked', record };
  record.attempts += 1;
  const candidate = await pairingCodeHash(input.serverPepper, input.code);
  if (!timingSafeEqual(candidate, record.codeHash)) {
    return { ok: false, reason: 'bad-code', record };
  }
  record.consumedAt = input.now;
  return { ok: true, record };
}

/**
 * Short-lived signed media URL. Native image/audio fetches cannot send a
 * bearer header reliably, and R2 stays private: the HMAC binds principal,
 * object path, and expiry. Signed URLs are bearer secrets until expiry —
 * never log them or put them in sync state / push payloads.
 */
export async function signMediaPath(input: {
  serverSecret: string;
  principalId: string;
  path: string;
  expiresAt: number;
}): Promise<string> {
  const payload = `${input.principalId}\n${input.path}\n${input.expiresAt}`;
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(input.serverSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(payload)));
  return `${input.path}?pid=${encodeURIComponent(input.principalId)}&exp=${input.expiresAt}&sig=${b64url(sig)}`;
}

export async function verifyMediaPath(input: {
  serverSecret: string;
  principalId: string;
  path: string;
  expiresAt: number;
  signature: string;
  now: number;
}): Promise<boolean> {
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= input.now) return false;
  if (input.expiresAt > input.now + 24 * 60 * 60_000) return false; // cap minting mistakes
  const expected = await signMediaPath(input);
  const expectedSig = new URLSearchParams(expected.split('?')[1]).get('sig') ?? '';
  return timingSafeEqual(expectedSig, input.signature);
}

/** Fixed-window limiter. The backend persists these counters in the
 *  Durable Object so limits hold across Worker isolates/locations. */
export class FixedWindowLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  private limit: number;
  private windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  allow(key: string, now: number): boolean {
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const cur = this.hits.get(key);
    if (!cur || cur.windowStart !== windowStart) {
      this.hits.set(key, { windowStart, count: 1 });
      return true;
    }
    if (cur.count >= this.limit) return false;
    cur.count += 1;
    return true;
  }
}

export function validateBackendUrl(raw: string): { ok: boolean; reason?: string; url?: string } {
  let url: URL;
  const trimmed = raw.trim();
  try { url = new URL(trimmed); } catch {
    // Short handle: a bare hostname typed once by an adult on a watch/TV
    // (e.g. "music.example.com") means https://<handle>. Anything with
    // spaces, credentials, or a path/query is not a handle.
    if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/i.test(trimmed)) {
      return { ok: true, url: `https://${trimmed.toLowerCase()}` };
    }
    return { ok: false, reason: 'not-a-url' };
  }
  // Plain HTTP is allowed only for localhost development backends.
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    return { ok: false, reason: 'https-required' };
  }
  if (url.username || url.password) return { ok: false, reason: 'credentials-in-url-forbidden' };
  if (url.search || url.hash) return { ok: false, reason: 'query-or-fragment-forbidden' };
  return { ok: true, url: url.origin + url.pathname.replace(/\/$/, '') };
}

export interface PairingPayload {
  v: 1;
  backend: string;
  pairingCode: string;
  kind?: PrincipalKind;
}

/** Parse what the setup page shows: JSON payload, wavecpair:// link, or
 *  a bare code (backend then comes from the field the user typed). */
export function parsePairingPayload(raw: string): { backend?: string; pairingCode: string } | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as Partial<PairingPayload>;
      if (typeof parsed.pairingCode !== 'string' || !parsed.pairingCode) return null;
      return {
        backend: typeof parsed.backend === 'string' ? parsed.backend : undefined,
        pairingCode: parsed.pairingCode,
      };
    } catch {
      return null;
    }
  }
  if (text.startsWith('wavecpair://') || text.startsWith('wavec://pair') ||
      text.startsWith('chubbysound://pair')) {
    try {
      const url = new URL(text);
      const backend = url.searchParams.get('backend') ?? undefined;
      const pairingCode = url.searchParams.get('code') ?? '';
      return pairingCode ? { backend, pairingCode } : null;
    } catch {
      return null;
    }
  }
  // Bare code: XXXXX-XXXXX (dashes/spaces optional).
  if (/^[0-9A-Za-z][0-9A-Za-z\- ]{8,14}$/.test(text)) return { pairingCode: text };
  return null;
}

/** QR / deep link a phone camera scans: opens WaveC (scheme
 *  wavec) straight into backend pairing with origin confirmation.
 *  No in-app camera module needed — iOS Camera does the scanning. */
export function pairingDeepLink(payload: PairingPayload): string {
  const q = new URLSearchParams({ backend: payload.backend, code: payload.pairingCode });
  return `wavec://pair?${q.toString()}`;
}

// ------------------------- Library playlists -------------------------

/**
 * One playlist in the R2 library manifest. Music only — playlists never
 * reference podcast episodes. `trackIds` order is authoritative: the
 * publisher lists tracks in the order they should display and play
 * (chronological by each track's publishedAt when that is the intent);
 * the app never re-sorts a playlist. See src/logic/playlists.ts.
 */
export interface LibraryPlaylist {
  id: string;
  title: string;
  description?: string;
  /** Ordered manifest track ids; duplicates/unknown ids are dropped. */
  trackIds: string[];
  /** Where the playlist came from, when the publisher wants it kept. */
  sourceUrl?: string;
  /** ISO date/datetime of the last publisher update. */
  updatedAt?: string;
}

/** Optional per-track provenance kept in the manifest. */
export interface TrackSourceMeta {
  sourceId?: string;
  sourceUrl?: string;
  /** ISO date/datetime the track was originally published. */
  publishedAt?: string;
}

export const MAX_PLAYLISTS = 200;
export const MAX_PLAYLIST_TRACKS = 2000;

const cleanHttpUrl = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || v.length > 2000) return undefined;
  try {
    const url = new URL(v);
    return url.protocol === 'https:' || url.protocol === 'http:' ? v : undefined;
  } catch {
    return undefined;
  }
};

const cleanIsoDate = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length <= 64 &&
  /^\d{4}-\d{2}-\d{2}/.test(v) && Number.isFinite(Date.parse(v))
    ? v
    : undefined;

const cleanShortString = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
};

/** Keep only well-formed provenance fields; drop anything else. Used by
 *  the backend when serving the manifest and by the app when parsing it,
 *  so a malformed field can never reach the UI or a stored record. */
export function sanitizeTrackSourceMeta(raw: unknown): TrackSourceMeta {
  if (!raw || typeof raw !== 'object') return {};
  const t = raw as Record<string, unknown>;
  const meta: TrackSourceMeta = {};
  const sourceId = cleanShortString(t.sourceId, 300);
  if (sourceId) meta.sourceId = sourceId;
  const sourceUrl = cleanHttpUrl(t.sourceUrl);
  if (sourceUrl) meta.sourceUrl = sourceUrl;
  const publishedAt = cleanIsoDate(t.publishedAt);
  if (publishedAt) meta.publishedAt = publishedAt;
  return meta;
}

function cleanPlaylist(
  raw: unknown,
  knownTrackIds: ReadonlySet<string> | null,
): LibraryPlaylist | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  const id = cleanShortString(p.id, 200);
  const title = cleanShortString(p.title, 300);
  if (!id || !title || !Array.isArray(p.trackIds)) return null;
  const seen = new Set<string>();
  const trackIds: string[] = [];
  for (const entry of p.trackIds.slice(0, MAX_PLAYLIST_TRACKS)) {
    const trackId = cleanShortString(entry, 200);
    if (!trackId || seen.has(trackId)) continue;
    if (knownTrackIds && !knownTrackIds.has(trackId)) continue;
    seen.add(trackId);
    trackIds.push(trackId);
  }
  const playlist: LibraryPlaylist = { id, title, trackIds };
  const description = cleanShortString(p.description, 2000);
  if (description) playlist.description = description;
  const sourceUrl = cleanHttpUrl(p.sourceUrl);
  if (sourceUrl) playlist.sourceUrl = sourceUrl;
  const updatedAt = cleanIsoDate(p.updatedAt);
  if (updatedAt) playlist.updatedAt = updatedAt;
  return playlist;
}

/**
 * Lenient cleanup for data already stored or received: invalid entries
 * are dropped, duplicate playlist ids keep the first, trackIds are
 * deduped preserving order, and ids not in `knownTrackIds` (when given)
 * are dropped so a removed track never breaks a playlist.
 */
export function sanitizePlaylists(
  raw: unknown,
  knownTrackIds?: Iterable<string>,
): LibraryPlaylist[] {
  if (!Array.isArray(raw)) return [];
  const known = knownTrackIds ? new Set(knownTrackIds) : null;
  const seen = new Set<string>();
  const out: LibraryPlaylist[] = [];
  for (const entry of raw.slice(0, MAX_PLAYLISTS)) {
    const cleaned = cleanPlaylist(entry, known);
    if (!cleaned || seen.has(cleaned.id)) continue;
    seen.add(cleaned.id);
    out.push(cleaned);
  }
  return out;
}

/**
 * Strict validation for a manifest PUT: structural problems are the
 * publisher's bug and fail loudly (400) instead of silently storing a
 * mangled playlist. Unknown/duplicate trackIds are still sanitized
 * away — removing a track must not require editing every playlist.
 */
export function validatePlaylists(
  raw: unknown,
  knownTrackIds?: Iterable<string>,
): { ok: true; playlists: LibraryPlaylist[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'playlists-must-be-array' };
  if (raw.length > MAX_PLAYLISTS) return { ok: false, error: 'too-many-playlists' };
  const known = knownTrackIds ? new Set(knownTrackIds) : null;
  const seen = new Set<string>();
  const playlists: LibraryPlaylist[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'bad-playlist-entry' };
    }
    const p = entry as Record<string, unknown>;
    if (
      !cleanShortString(p.id, 200) ||
      !cleanShortString(p.title, 300) ||
      !Array.isArray(p.trackIds) ||
      p.trackIds.length > MAX_PLAYLIST_TRACKS ||
      p.trackIds.some((t) => !cleanShortString(t, 200)) ||
      (p.description !== undefined && p.description !== '' && !cleanShortString(p.description, 2000)) ||
      (p.sourceUrl !== undefined && p.sourceUrl !== '' && !cleanHttpUrl(p.sourceUrl)) ||
      (p.updatedAt !== undefined && p.updatedAt !== '' && !cleanIsoDate(p.updatedAt))
    ) {
      return { ok: false, error: 'bad-playlist-entry' };
    }
    const cleaned = cleanPlaylist(entry, known)!;
    if (seen.has(cleaned.id)) return { ok: false, error: 'duplicate-playlist-id' };
    seen.add(cleaned.id);
    playlists.push(cleaned);
  }
  return { ok: true, playlists };
}

// ------------------------- Podcast sync merge -------------------------

export interface Stamp { at: number; deviceId: string }
export interface Stamped<T> extends Stamp { value: T }
export interface ShowRecord extends Stamp {
  subscribed: boolean; // false = tombstone; row retained so unsubscribe sticks
  feedUrl: string;
  title: string;
  author: string;
  artworkUrl?: string;
  appleCollectionId?: number;
  seenEpisodeIds: string[];
  lastCheckedAt?: number;
}
export interface EpisodeRecord extends Stamp {
  played?: boolean; // false = explicit un-play tombstone
  progressSec?: number;
  /** Per-field stamps: a progress update must not make a stale played
   *  flag look newer than another device's un-play (and vice versa).
   *  Absent = fall back to the record stamp (legacy docs). */
  playedAt?: number;
  progressAt?: number;
}
export interface LastPlayedValue {
  showId: string;
  episodeId: string;
  /** Episode snapshot so another device can render Continue listening
   *  without first fetching the feed. No download state, ever. */
  episode?: {
    title: string;
    audioUrl: string;
    publishedAt: string;
    durationSec?: number;
    artworkUrl?: string;
    transcriptUrl?: string;
    transcriptType?: string;
  };
}
export interface SyncStateV2 {
  version: 2;
  shows: Record<string, ShowRecord>;
  episodes: Record<string, EpisodeRecord>;
  mergedSeedIds: string[];
  lastPlayed: Stamped<LastPlayedValue | null> | null;
  speed: Stamped<number> | null;
  // downloads intentionally absent: device-local files, manual-download rule.
}

export const EMPTY_SYNC_STATE: SyncStateV2 = {
  version: 2, shows: {}, episodes: {}, mergedSeedIds: [], lastPlayed: null, speed: null,
};

const newer = <T extends Stamp>(a: T | undefined, b: T | undefined): T | undefined => {
  if (!a) return b;
  if (!b) return a;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return a.deviceId >= b.deviceId ? a : b; // deterministic tie-break
};

export function mergeSyncState(a: SyncStateV2, b: SyncStateV2): SyncStateV2 {
  const shows: SyncStateV2['shows'] = {};
  for (const id of new Set([...Object.keys(a.shows), ...Object.keys(b.shows)])) {
    const winner = newer(a.shows[id], b.shows[id])!;
    const seen = [...new Set([
      ...(a.shows[id]?.seenEpisodeIds ?? []),
      ...(b.shows[id]?.seenEpisodeIds ?? []),
    ])].sort().slice(-150);
    shows[id] = {
      ...winner,
      seenEpisodeIds: seen,
      lastCheckedAt: Math.max(a.shows[id]?.lastCheckedAt ?? 0, b.shows[id]?.lastCheckedAt ?? 0) || undefined,
    };
  }

  const episodes: SyncStateV2['episodes'] = {};
  for (const id of new Set([...Object.keys(a.episodes), ...Object.keys(b.episodes)])) {
    const x = a.episodes[id];
    const y = b.episodes[id];
    // Field-level LWW: a newer progress update must not erase an older
    // played flag, and vice versa.
    const fieldNewer = (
      xStamp: number | undefined, yStamp: number | undefined,
    ): EpisodeRecord | undefined => {
      if (!x) return y;
      if (!y) return x;
      const xa = xStamp ?? x.at;
      const ya = yStamp ?? y.at;
      if (xa !== ya) return xa > ya ? x : y;
      return x.deviceId >= y.deviceId ? x : y;
    };
    const playedWinner = x?.played === undefined ? y : y?.played === undefined ? x
      : fieldNewer(x.playedAt, y.playedAt);
    const progressWinner = x?.progressSec === undefined ? y : y?.progressSec === undefined ? x
      : fieldNewer(x.progressAt, y.progressAt);
    const stamp = newer(x, y)!;
    episodes[id] = {
      at: stamp.at,
      deviceId: stamp.deviceId,
      played: playedWinner?.played,
      playedAt: playedWinner ? (playedWinner.playedAt ?? playedWinner.at) : undefined,
      progressSec: progressWinner?.progressSec,
      progressAt: progressWinner ? (progressWinner.progressAt ?? progressWinner.at) : undefined,
    };
  }

  return {
    version: 2,
    shows,
    episodes,
    mergedSeedIds: [...new Set([...a.mergedSeedIds, ...b.mergedSeedIds])].sort(),
    lastPlayed: newer(a.lastPlayed ?? undefined, b.lastPlayed ?? undefined) ?? null,
    speed: newer(a.speed ?? undefined, b.speed ?? undefined) ?? null,
  };
}

/** Shape/size validation for a sync document arriving over the wire.
 *  Returns a cleaned copy or null. Caps keep one bad client from
 *  bloating the account object (free-tier row/storage budget). */
export function validateSyncState(raw: unknown): SyncStateV2 | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 2) return null;
  const showsRaw = doc.shows;
  const episodesRaw = doc.episodes;
  if (!showsRaw || typeof showsRaw !== 'object' || Array.isArray(showsRaw)) return null;
  if (!episodesRaw || typeof episodesRaw !== 'object' || Array.isArray(episodesRaw)) return null;
  if (Object.keys(showsRaw).length > 500 || Object.keys(episodesRaw).length > 20000) return null;

  const stampOk = (v: unknown): v is Stamp =>
    !!v && typeof v === 'object' &&
    typeof (v as Stamp).at === 'number' && Number.isFinite((v as Stamp).at) &&
    typeof (v as Stamp).deviceId === 'string' && (v as Stamp).deviceId.length <= 128;

  const shows: SyncStateV2['shows'] = {};
  for (const [id, v] of Object.entries(showsRaw as Record<string, unknown>)) {
    if (id.length > 300 || !stampOk(v)) return null;
    const s = v as ShowRecord;
    if (typeof s.subscribed !== 'boolean' || typeof s.feedUrl !== 'string' || s.feedUrl.length > 2000) return null;
    // Feed/artwork URLs are fetched by other family devices: only
    // credential-free http(s) may travel in sync state (no file:,
    // javascript:, or credential-bearing URLs).
    if (!cleanHttpUrl(s.feedUrl) || /:\/\/[^/]*@/.test(s.feedUrl)) return null;
    shows[id] = {
      at: s.at, deviceId: s.deviceId, subscribed: s.subscribed,
      feedUrl: s.feedUrl,
      title: typeof s.title === 'string' ? s.title.slice(0, 500) : '',
      author: typeof s.author === 'string' ? s.author.slice(0, 500) : '',
      artworkUrl: cleanHttpUrl(s.artworkUrl),
      appleCollectionId: typeof s.appleCollectionId === 'number' ? s.appleCollectionId : undefined,
      seenEpisodeIds: Array.isArray(s.seenEpisodeIds)
        ? s.seenEpisodeIds.filter((x): x is string => typeof x === 'string' && x.length <= 500).slice(-150)
        : [],
      lastCheckedAt: typeof s.lastCheckedAt === 'number' ? s.lastCheckedAt : undefined,
    };
  }
  const episodes: SyncStateV2['episodes'] = {};
  for (const [id, v] of Object.entries(episodesRaw as Record<string, unknown>)) {
    if (id.length > 500 || !stampOk(v)) return null;
    const e = v as EpisodeRecord;
    episodes[id] = {
      at: e.at, deviceId: e.deviceId,
      played: typeof e.played === 'boolean' ? e.played : undefined,
      progressSec: typeof e.progressSec === 'number' && Number.isFinite(e.progressSec)
        ? Math.max(0, Math.min(e.progressSec, 60 * 60 * 24)) : undefined,
      playedAt: typeof e.playedAt === 'number' && Number.isFinite(e.playedAt) ? e.playedAt : undefined,
      progressAt: typeof e.progressAt === 'number' && Number.isFinite(e.progressAt) ? e.progressAt : undefined,
    };
  }
  const stamped = <T,>(v: unknown, ok: (value: unknown) => value is T): Stamped<T> | null => {
    if (!stampOk(v)) return null;
    const s = v as Stamped<unknown>;
    return ok(s.value) ? { at: s.at, deviceId: s.deviceId, value: s.value } : null;
  };
  return {
    version: 2,
    shows,
    episodes,
    mergedSeedIds: Array.isArray(doc.mergedSeedIds)
      ? [...new Set(doc.mergedSeedIds.filter((x): x is string => typeof x === 'string' && x.length <= 300))].sort().slice(0, 500)
      : [],
    lastPlayed: (() => {
      const lp = stamped<LastPlayedValue | null>(
        doc.lastPlayed,
        (v): v is LastPlayedValue | null =>
          v === null ||
          (!!v && typeof v === 'object' &&
            typeof (v as LastPlayedValue).showId === 'string' &&
            (v as LastPlayedValue).showId.length <= 300 &&
            typeof (v as LastPlayedValue).episodeId === 'string' &&
            (v as LastPlayedValue).episodeId.length <= 500),
      );
      if (!lp || lp.value === null) return lp;
      const ep = lp.value.episode;
      const cleanEp = ep && typeof ep === 'object' && cleanHttpUrl(ep.audioUrl)
        ? {
            title: typeof ep.title === 'string' ? ep.title.slice(0, 500) : '',
            audioUrl: cleanHttpUrl(ep.audioUrl)!,
            publishedAt: typeof ep.publishedAt === 'string' ? ep.publishedAt.slice(0, 64) : '',
            durationSec: typeof ep.durationSec === 'number' && Number.isFinite(ep.durationSec)
              ? Math.max(0, Math.min(ep.durationSec, 60 * 60 * 24)) : undefined,
            artworkUrl: cleanHttpUrl(ep.artworkUrl),
            transcriptUrl: cleanHttpUrl(ep.transcriptUrl),
            transcriptType: typeof ep.transcriptType === 'string'
              ? ep.transcriptType.slice(0, 100) : undefined,
          }
        : undefined;
      return { ...lp, value: { showId: lp.value.showId, episodeId: lp.value.episodeId, episode: cleanEp } };
    })(),
    speed: stamped<number>(
      doc.speed,
      (v): v is number => typeof v === 'number' && v >= 0.25 && v <= 4,
    ),
  };
}

/** Migrate a legacy local podcast-state.json shape (the predecessor app format).
 *  Untimestamped local facts get migration time; union/LWW therefore
 *  cannot lose played/progress. Downloads are excluded by construction. */
export function migrateLegacyPodcastState(input: {
  shows?: Array<Record<string, unknown>>;
  playedIds?: string[];
  progress?: Record<string, number>;
  mergedSeedIds?: string[];
  speed?: number;
  lastPlayed?: { showId?: string; episode?: { id?: string } } | null;
}, deviceId: string, now: number): SyncStateV2 {
  const shows: SyncStateV2['shows'] = {};
  for (const s of input.shows ?? []) {
    if (typeof s.id !== 'string' || typeof s.feedUrl !== 'string') continue;
    shows[s.id] = {
      at: now, deviceId, subscribed: true, feedUrl: s.feedUrl,
      title: typeof s.title === 'string' ? s.title : '',
      author: typeof s.author === 'string' ? s.author : '',
      artworkUrl: typeof s.artworkUrl === 'string' ? s.artworkUrl : undefined,
      appleCollectionId: typeof s.appleCollectionId === 'number' ? s.appleCollectionId : undefined,
      seenEpisodeIds: Array.isArray(s.seenEpisodeIds)
        ? s.seenEpisodeIds.filter((x): x is string => typeof x === 'string').slice(-150) : [],
    };
  }
  const episodes: SyncStateV2['episodes'] = {};
  for (const id of input.playedIds ?? []) episodes[id] = { at: now, deviceId, played: true };
  for (const [id, sec] of Object.entries(input.progress ?? {})) {
    if (Number.isFinite(sec)) episodes[id] = { ...(episodes[id] ?? { at: now, deviceId }), progressSec: sec };
  }
  return {
    version: 2, shows, episodes,
    mergedSeedIds: [...new Set(input.mergedSeedIds ?? [])].sort(),
    lastPlayed: input.lastPlayed?.showId && input.lastPlayed.episode?.id
      ? { at: now, deviceId, value: { showId: input.lastPlayed.showId, episodeId: input.lastPlayed.episode.id } }
      : null,
    speed: typeof input.speed === 'number' ? { at: now, deviceId, value: input.speed } : null,
  };
}
