/**
 * WaveC backend v2 — single-tenant, self-hosted.
 *
 * One owner, one Cloudflare account, one Worker, one account Durable
 * Object (SQLite), one private R2 bucket. The public app contains no
 * backend secret: it learns this URL and a per-device token only during
 * pairing (see ../../SECURITY.md and shared/protocol.ts).
 *
 * Worker responsibilities: setup page, signed-media serving and
 * library/media routes that touch R2, and forwarding everything else to
 * the account DO (account.ts), which owns identity (principals/tokens/
 * pairing), sync merge, the command queue, player state, and the
 * push-token registry.
 *
 * Secrets (Worker secrets, never in repo/app):
 *   OWNER_BOOTSTRAP_SECRET — set by the owner (dashboard or setup script);
 *                            claims an unclaimed backend, then inert
 *                            unless ALLOW_BOOTSTRAP_RECLAIM=true (recovery).
 *   MEDIA_SIGNING_SECRET   — generated at deploy; signs media URLs and
 *                            peppers pairing-code hashes. Nobody needs to
 *                            know its value.
 *   EXPO_PUSH_ACCESS_TOKEN — optional, only if the Expo project enables
 *                            push security.
 */

import {
  sanitizePlaylists, sanitizeTrackSourceMeta, signMediaPath, validatePlaylists,
  verifyMediaPath, type LibraryPlaylist, type PrincipalKind, type Scope,
} from '../../shared/protocol';
import { SETUP_PAGE } from './setupPage';
import { sanitizeWaveformPeaks } from '../../shared/waveform';
import { json, readJson, type Env } from './util';

export type { Env } from './util';

export { SoundAccount } from './account';


const SIGNED_MEDIA_TTL_MS = 12 * 60 * 60_000;



const CONTENT_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/opus',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
};
const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp'];

/** Media keys: tracks/<name>.<audio> or artwork/<name>.<image>, plain names only. */
export function validMediaKey(key: string): boolean {
  if (key.includes('..') || key.includes('\\') || key.startsWith('/')) return false;
  const match = /^(tracks|artwork)\/[A-Za-z0-9][A-Za-z0-9/_. -]*\.([A-Za-z0-9]+)$/.exec(key);
  if (!match) return false;
  const ext = match[2]!.toLowerCase();
  return match[1] === 'tracks'
    ? ext in CONTENT_TYPES && !IMAGE_EXTS.includes(ext)
    : IMAGE_EXTS.includes(ext);
}

function decodeKey(raw: string): string | null {
  try {
    const key = decodeURIComponent(raw);
    return validMediaKey(key) ? key : null;
  } catch {
    return null;
  }
}

interface ManifestTrack {
  id: string; title: string; artist: string; albumTitle?: string;
  durationSec?: number; key: string; artworkKey?: string; sizeBytes?: number;
  sourceId?: string; sourceUrl?: string; publishedAt?: string;
  waveformPeaks?: number[];
}

function accountStub(env: Env): DurableObjectStub {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName('account'));
}

/** Ask the DO who this bearer token is (and whether it holds a scope).
 *  Internal route only — the Worker 404s /v2/internal/* from outside. */
async function authenticateViaDo(
  env: Env, request: Request, scope: Scope,
): Promise<{ principalId: string; kind: PrincipalKind; profileId?: string | null; role?: string | null } | null> {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  const res = await accountStub(env).fetch(`https://internal/v2/internal/auth?scope=${scope}`, {
    headers: { Authorization: auth, 'CF-Connecting-IP': request.headers.get('CF-Connecting-IP') ?? '' },
  });
  if (!res.ok) return null;
  return (await res.json()) as { principalId: string; kind: PrincipalKind; profileId?: string | null; role?: string | null };
}

async function signedUrl(env: Env, origin: string, principalId: string, key: string): Promise<string> {
  const path = `/v2/media/${key.split('/').map(encodeURIComponent).join('/')}`;
  const signed = await signMediaPath({
    serverSecret: env.MEDIA_SIGNING_SECRET ?? '',
    principalId, path, expiresAt: Date.now() + SIGNED_MEDIA_TTL_MS,
  });
  return origin + signed;
}

/** Profile restrictions (kid/shared allowlists) for a principal, fetched
 *  from the DO. Returns null when unrestricted. Enforcement is
 *  server-side: library listing and media signing both consult it, so a
 *  modified client gains nothing. */
async function profileRestrictions(
  env: Env, profileId: string | null | undefined,
): Promise<{ playlistIds?: string[]; trackIds?: string[] } | null> {
  if (!profileId) return null;
  const res = await accountStub(env).fetch(
    `https://internal/v2/internal/profile-restrictions?profileId=${encodeURIComponent(profileId)}`,
  );
  if (!res.ok) return { playlistIds: [], trackIds: [] }; // fail closed
  const body = (await res.json()) as { restrictions?: { playlistIds?: string[]; trackIds?: string[] } | null };
  return body.restrictions ?? null;
}

function allowedTrackIds(
  restrictions: { playlistIds?: string[]; trackIds?: string[] } | null,
  playlists: LibraryPlaylist[],
): Set<string> | null {
  if (!restrictions) return null;
  const ids = new Set<string>(restrictions.trackIds ?? []);
  const allowedPlaylists = new Set(restrictions.playlistIds ?? []);
  for (const p of playlists) {
    if (allowedPlaylists.has(p.id)) for (const id of p.trackIds) ids.add(id);
  }
  return ids;
}

async function loadManifest(env: Env): Promise<{
  generatedAt?: string | null; tracks?: ManifestTrack[]; playlists?: unknown;
} | null> {
  const obj = await env.MEDIA_BUCKET.get('manifest.json');
  if (!obj) return null;
  return JSON.parse(await obj.text()) as {
    generatedAt?: string | null; tracks?: ManifestTrack[]; playlists?: unknown;
  };
}

async function handleLibrary(env: Env, request: Request): Promise<Response> {
  const who = await authenticateViaDo(env, request, 'media:read');
  if (!who) return json({ error: 'unauthorized' }, 401);
  if (!env.MEDIA_SIGNING_SECRET) return json({ error: 'media-signing-not-configured' }, 503);
  const origin = new URL(request.url).origin;
  let manifest: { generatedAt?: string | null; tracks?: ManifestTrack[]; playlists?: unknown } | null;
  try {
    manifest = await loadManifest(env);
  } catch {
    return json({ error: 'manifest-corrupt' }, 500);
  }
  if (!manifest) return json({ version: 2, generatedAt: null, tracks: [], playlists: [] });
  const raw = Array.isArray(manifest.tracks) ? manifest.tracks : [];
  const tracks = [];
  for (const t of raw) {
    if (!t || typeof t.id !== 'string' || typeof t.title !== 'string' || !validMediaKey(t.key ?? '')) continue;
    tracks.push({
      id: t.id, title: t.title,
      artist: typeof t.artist === 'string' && t.artist ? t.artist : 'Unknown artist',
      albumTitle: t.albumTitle, durationSec: t.durationSec,
      key: t.key, artworkKey: t.artworkKey, sizeBytes: t.sizeBytes,
      waveformPeaks: sanitizeWaveformPeaks(t.waveformPeaks),
      ...sanitizeTrackSourceMeta(t),
      streamUrl: await signedUrl(env, origin, who.principalId, t.key),
      artworkUrl: t.artworkKey && validMediaKey(t.artworkKey)
        ? await signedUrl(env, origin, who.principalId, t.artworkKey)
        : undefined,
    });
  }
  // Stored playlists are re-sanitized against the tracks actually
  // served: ids for removed/invalid tracks drop out here.
  const allPlaylists = sanitizePlaylists(manifest.playlists, tracks.map((t) => t.id));
  const restrictions = await profileRestrictions(env, who.profileId);
  const allowed = allowedTrackIds(restrictions, allPlaylists);
  if (!allowed) {
    return json({ version: 2, generatedAt: manifest.generatedAt ?? null, tracks, playlists: allPlaylists });
  }
  const visibleTracks = tracks.filter((t) => allowed.has(t.id));
  const visibleIds = new Set(visibleTracks.map((t) => t.id));
  const playlists = allPlaylists
    .filter((p) => (restrictions?.playlistIds ?? []).includes(p.id))
    .map((p) => ({ ...p, trackIds: p.trackIds.filter((id) => visibleIds.has(id)) }));
  return json({ version: 2, generatedAt: manifest.generatedAt ?? null, tracks: visibleTracks, playlists });
}

async function handleMediaSign(env: Env, request: Request): Promise<Response> {
  const who = await authenticateViaDo(env, request, 'media:read');
  if (!who) return json({ error: 'unauthorized' }, 401);
  if (!env.MEDIA_SIGNING_SECRET) return json({ error: 'media-signing-not-configured' }, 503);
  let body: { keys?: unknown };
  try {
    body = (await readJson(request, 64 * 1024)) as { keys?: unknown };
  } catch {
    return json({ error: 'bad-json' }, 400);
  }
  const keys = Array.isArray(body?.keys) ? body.keys.slice(0, 200) : [];
  const origin = new URL(request.url).origin;
  // Only sign keys the manifest actually publishes (and, for restricted
  // profiles, only allowlisted tracks/artwork) — a media:read token must
  // not be able to mint URLs for arbitrary/guessed bucket keys.
  let manifest: Awaited<ReturnType<typeof loadManifest>>;
  try { manifest = await loadManifest(env); } catch { manifest = null; }
  const published = new Map<string, string>(); // key -> trackId
  for (const tr of manifest?.tracks ?? []) {
    if (tr && typeof tr.id === 'string' && validMediaKey(tr.key ?? '')) {
      published.set(tr.key, tr.id);
      if (tr.artworkKey && validMediaKey(tr.artworkKey)) published.set(tr.artworkKey, tr.id);
    }
  }
  const playlists = sanitizePlaylists(manifest?.playlists, [...new Set(published.values())]);
  const allowed = allowedTrackIds(await profileRestrictions(env, who.profileId), playlists);
  const urls: Record<string, string> = {};
  for (const key of keys) {
    if (typeof key !== 'string' || !validMediaKey(key)) continue;
    const trackId = published.get(key);
    if (!trackId) continue;
    if (allowed && !allowed.has(trackId)) continue;
    urls[key] = await signedUrl(env, origin, who.principalId, key);
  }
  return json({ urls, expiresAt: Date.now() + SIGNED_MEDIA_TTL_MS });
}

async function principalActive(env: Env, principalId: string): Promise<boolean> {
  if (!principalId) return false;
  const cacheKey = new Request(
    `https://wavec-internal/principal-active/${encodeURIComponent(principalId)}`,
  );
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) return (await hit.text()) === '1';
  } catch { /* cache unavailable: fall through to DO */ }
  const res = await accountStub(env).fetch(
    `https://internal/v2/internal/principal-status?principalId=${encodeURIComponent(principalId)}`,
  );
  const active = res.ok && ((await res.json()) as { active?: boolean }).active === true;
  try {
    await caches.default.put(cacheKey, new Response(active ? '1' : '0', {
      headers: { 'Cache-Control': 'max-age=60' },
    }));
  } catch { /* best effort */ }
  return active;
}

async function handleMediaGet(env: Env, request: Request, rawKey: string): Promise<Response> {
  const key = decodeKey(rawKey);
  if (!key) return json({ error: 'bad-key' }, 400);
  if (!env.MEDIA_SIGNING_SECRET) return json({ error: 'media-signing-not-configured' }, 503);
  const url = new URL(request.url);
  const pid = url.searchParams.get('pid') ?? '';
  const exp = Number(url.searchParams.get('exp') ?? 0);
  const sig = url.searchParams.get('sig') ?? '';
  // The signed path is the canonical encoded path the minter used.
  const path = `/v2/media/${key.split('/').map(encodeURIComponent).join('/')}`;
  const ok = await verifyMediaPath({
    serverSecret: env.MEDIA_SIGNING_SECRET, principalId: pid, path,
    expiresAt: exp, signature: sig, now: Date.now(),
  });
  if (!ok) return json({ error: 'unauthorized' }, 401);
  // Revocation must kill outstanding signed URLs too, not just tokens.
  // Principal status is cached 60s (Cache API) so range-heavy playback
  // does not hit the DO per request; revocation takes effect within a
  // minute. Cache failures fail open to the DO check, never to allow.
  if (!(await principalActive(env, pid))) return json({ error: 'unauthorized' }, 401);

  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  const headersFor = (obj: R2Object): Record<string, string> => ({
    'Content-Type': obj.httpMetadata?.contentType ?? CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    ETag: obj.httpEtag,
    'Cache-Control': 'private, max-age=3600',
  });
  const rangeHeader = request.headers.get('Range');
  // Full GET: one R2 Class B op (was head+get = two). HEAD and Range
  // still head first: range validation/clamping needs the size.
  if (request.method === 'GET' && !rangeHeader) {
    const obj = await env.MEDIA_BUCKET.get(key);
    if (!obj) return json({ error: 'not-found' }, 404);
    return new Response(obj.body, {
      headers: { ...headersFor(obj), 'Content-Length': String(obj.size) },
    });
  }
  const head = await env.MEDIA_BUCKET.head(key);
  if (!head) return json({ error: 'not-found' }, 404);
  const size = head.size;
  const baseHeaders = headersFor(head);
  if (request.method === 'HEAD') {
    return new Response(null, { headers: { ...baseHeaders, 'Content-Length': String(size) } });
  }
  if (!rangeHeader) return json({ error: 'not-found' }, 404); // unreachable: GET handled above
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match || (match[1] === '' && match[2] === '')) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  let start: number;
  let end: number;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix <= 0) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || end < start) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  }
  const length = end - start + 1;
  const obj = await env.MEDIA_BUCKET.get(key, { range: { offset: start, length } });
  if (!obj) return json({ error: 'not-found' }, 404);
  return new Response(obj.body, {
    status: 206,
    headers: { ...baseHeaders, 'Content-Length': String(length), 'Content-Range': `bytes ${start}-${end}/${size}` },
  });
}

async function handleMediaPut(env: Env, request: Request, rawKey: string): Promise<Response> {
  const who = await authenticateViaDo(env, request, 'library:write');
  if (!who) return json({ error: 'unauthorized' }, 401);
  const key = decodeKey(rawKey);
  if (!key) return json({ error: 'bad-key' }, 400);
  const cap = key.startsWith('tracks/') ? 100 * 1024 * 1024 : 10 * 1024 * 1024;
  const declared = Number(request.headers.get('Content-Length') ?? 0);
  if (!declared || declared > cap) return json({ error: 'bad-size' }, 413);
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  // Enforce exact length on bytes actually streamed, not just the
  // declared Content-Length: FixedLengthStream errors if the body is
  // longer or shorter than declared (and declared <= cap above), and
  // R2 requires a known-length stream.
  if (!request.body) return json({ error: 'bad-size' }, 413);
  const fixed = new FixedLengthStream(declared);
  const piping = request.body.pipeTo(fixed.writable).catch(() => undefined);
  try {
    await env.MEDIA_BUCKET.put(key, fixed.readable, {
      httpMetadata: { contentType: CONTENT_TYPES[ext] ?? 'application/octet-stream' },
    });
    await piping;
  } catch {
    await env.MEDIA_BUCKET.delete(key).catch(() => undefined);
    return json({ error: 'bad-size' }, 413);
  }
  return json({ ok: true, key, sizeBytes: declared });
}

async function handleManifestPut(env: Env, request: Request): Promise<Response> {
  const who = await authenticateViaDo(env, request, 'library:write');
  if (!who) return json({ error: 'unauthorized' }, 401);
  let body: { tracks?: unknown; generatedAt?: unknown; playlists?: unknown };
  try {
    body = (await readJson(request, 2 * 1024 * 1024)) as typeof body;
  } catch {
    return json({ error: 'bad-json' }, 400);
  }
  if (!Array.isArray(body?.tracks) || body.tracks.length > 2000) {
    return json({ error: 'tracks-must-be-array-max-2000' }, 400);
  }
  for (const t of body.tracks as ManifestTrack[]) {
    if (!t || typeof t.id !== 'string' || typeof t.title !== 'string' || !validMediaKey(t.key ?? '')) {
      return json({ error: 'bad-track-entry' }, 400);
    }
    if (t.artworkKey !== undefined && !validMediaKey(t.artworkKey)) {
      return json({ error: 'bad-artwork-key' }, 400);
    }
    // Provenance, when present, must be well-formed (empty = absent).
    const meta = sanitizeTrackSourceMeta(t);
    if (t.waveformPeaks !== undefined && !sanitizeWaveformPeaks(t.waveformPeaks)) {
      return json({ error: 'bad-waveform-peaks' }, 400);
    }
    if (
      (t.sourceId !== undefined && t.sourceId !== '' && !meta.sourceId) ||
      (t.sourceUrl !== undefined && t.sourceUrl !== '' && !meta.sourceUrl) ||
      (t.publishedAt !== undefined && t.publishedAt !== '' && !meta.publishedAt)
    ) {
      return json({ error: 'bad-track-metadata' }, 400);
    }
  }
  const trackIds = (body.tracks as ManifestTrack[]).map((t) => t.id);
  let playlists: LibraryPlaylist[];
  if (body.playlists !== undefined) {
    const validated = validatePlaylists(body.playlists, trackIds);
    if (!validated.ok) return json({ error: validated.error }, 400);
    playlists = validated.playlists;
  } else {
    // Absent playlists = keep the stored ones (re-sanitized against the
    // new track list), so a tracks-only sync cannot wipe playlists.
    // Send playlists: [] explicitly to delete them all.
    playlists = [];
    try {
      const existing = await env.MEDIA_BUCKET.get('manifest.json');
      if (existing) {
        const parsed = JSON.parse(await existing.text()) as { playlists?: unknown };
        playlists = sanitizePlaylists(parsed.playlists, trackIds);
      }
    } catch {
      playlists = []; // corrupt stored manifest: this PUT replaces it
    }
  }
  const manifest = {
    version: 2,
    generatedAt: typeof body.generatedAt === 'string' ? body.generatedAt : new Date().toISOString(),
    tracks: body.tracks,
    playlists,
  };
  await env.MEDIA_BUCKET.put('manifest.json', JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  });
  return json({ ok: true, tracks: (body.tracks as unknown[]).length, playlists: playlists.length });
}

async function handleDeleteAll(env: Env, request: Request): Promise<Response> {
  const who = await authenticateViaDo(env, request, 'admin:revoke');
  if (!who) return json({ error: 'unauthorized' }, 401);
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const listing = await env.MEDIA_BUCKET.list({ cursor, limit: 1000 });
    if (listing.objects.length > 0) {
      await env.MEDIA_BUCKET.delete(listing.objects.map((o) => o.key));
      deleted += listing.objects.length;
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor);
  await accountStub(env).fetch('https://internal/v2/internal/wipe', { method: 'POST' });
  return json({ ok: true, mediaObjectsDeleted: deleted });
}

function corsHeaders(env: Env, request: Request): Record<string, string> {
  // No CORS by default: native apps don't need it, and a household
  // backend should not be callable from arbitrary websites. Browser
  // clients opt in per-origin via CORS_ALLOWED_ORIGINS.
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  const allowed = (env.CORS_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, ETag',
    Vary: 'Origin',
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(env, request);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    const res = await route(request, env);
    if (Object.keys(cors).length === 0) return res;
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(cors)) headers.set(k, v);
    return new Response(res.body, { status: res.status, headers });
  },
};

async function route(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/.well-known/wavec' && request.method === 'GET') {
      // Short-handle discovery: typing "music.example.com" on a watch/TV
      // resolves here so the device can show the household name before
      // reverse pairing. Public metadata only — no secrets, no counts.
      return json({
        service: 'wavec', version: 2,
        instanceName: env.INSTANCE_NAME?.slice(0, 80) || 'WaveC',
        setup: '/setup', health: '/v2/health',
        pairing: { reverse: '/v2/pair/request', redeem: '/v2/pair/redeem' },
      });
    }

    if (path === '/setup' && request.method === 'GET') {
      return new Response(SETUP_PAGE, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'",
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        },
      });
    }
    if (path.startsWith('/v2/internal/')) return json({ error: 'not-found' }, 404);
    if (path === '/v2/library' && request.method === 'GET') return handleLibrary(env, request);
    if (path === '/v2/library/manifest' && request.method === 'PUT') return handleManifestPut(env, request);
    if (path === '/v2/media/sign' && request.method === 'POST') return handleMediaSign(env, request);
    if (path === '/v2/admin/delete-all' && request.method === 'POST') return handleDeleteAll(env, request);
    if (path.startsWith('/v2/media/')) {
      const rawKey = path.slice('/v2/media/'.length);
      if (request.method === 'GET' || request.method === 'HEAD') return handleMediaGet(env, request, rawKey);
      if (request.method === 'PUT') return handleMediaPut(env, request, rawKey);
      if (request.method === 'DELETE') {
        const who = await authenticateViaDo(env, request, 'library:write');
        if (!who) return json({ error: 'unauthorized' }, 401);
        const key = decodeKey(rawKey);
        if (!key) return json({ error: 'bad-key' }, 400);
        await env.MEDIA_BUCKET.delete(key);
        return json({ ok: true });
      }
    }
    if (path.startsWith('/v2/')) return accountStub(env).fetch(request);
    return json({ error: 'not-found', setup: '/setup', health: '/v2/health' }, 404);
}
