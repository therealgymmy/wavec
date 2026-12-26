#!/usr/bin/env node
/**
 * End-to-end backend contract test against a running backend
 * (local `wrangler dev` or a throwaway deployment). Exercises claim,
 * pairing, scopes, sync merge, commands, signed media, revocation.
 *
 * Usage:
 *   BACKEND_URL=http://localhost:8787 BOOTSTRAP_SECRET=<test-only> \
 *     node apps/phone/scripts/test-backend.mjs
 * The bootstrap secret must be a test value you set on that backend
 * (32+ characters, or claim returns bootstrap-secret-too-weak);
 * never run this against a production backend you care about (it pairs
 * principals and uploads a test track).
 */
import assert from 'node:assert/strict';

const base = (process.env.BACKEND_URL ?? 'http://localhost:8787').replace(/\/$/, '');
const bootstrap = process.env.BOOTSTRAP_SECRET;
if (!bootstrap) {
  console.error('Set BOOTSTRAP_SECRET to the test backend bootstrap secret.');
  process.exit(2);
}

const call = async (path, { method = 'GET', token, body, raw } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* binary/text */ }
  return { status: res.status, json, text, headers: res.headers };
};

let step = 0;
const ok = (name) => console.log(`ok ${++step} - ${name}`);

// Health + setup page
let r = await call('/v2/health');
assert.equal(r.status, 200);
assert.equal(r.json.service, 'wavec');
assert.equal(r.json.bootstrapConfigured, true);
ok('health');

r = await fetch(`${base}/setup`).then(async (res) => ({ status: res.status, text: await res.text() }));
assert.equal(r.status, 200);
assert.match(r.text, /WaveC backend/);
ok('setup page');

// Unauthenticated API is closed
r = await call('/v2/sync/podcasts');
assert.equal(r.status, 401);
r = await call('/v2/library');
assert.equal(r.status, 401);
r = await call('/v2/internal/auth?scope=device:read');
assert.equal(r.status, 404);
ok('unauthenticated routes closed, internal route hidden');

// Claim with wrong secret fails; right secret mints a phone pairing code
r = await call('/v2/setup/claim', { method: 'POST', body: { bootstrapSecret: 'wrong', kind: 'phone' } });
assert.equal(r.status, 401);
r = await call('/v2/setup/claim', { method: 'POST', body: { bootstrapSecret: bootstrap, kind: 'phone' } });
assert.equal(r.status, 200, JSON.stringify(r.json));
const phoneCode = r.json.pairingCode;
assert.match(phoneCode, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
assert.equal(r.json.payload.backend, new URL(base).origin === base ? base : r.json.payload.backend);
ok('bootstrap claim mints pairing code');

// Redeem once; replay fails
r = await call('/v2/pair/redeem', { method: 'POST', body: { code: phoneCode, name: 'Test iPhone' } });
assert.equal(r.status, 200, JSON.stringify(r.json));
const phoneToken = r.json.deviceToken;
assert.ok(phoneToken.startsWith('snd1.tok_'));
assert.ok(r.json.scopes.includes('admin:pair'));
const phonePrincipal = r.json.principalId;
r = await call('/v2/pair/redeem', { method: 'POST', body: { code: phoneCode, name: 'Replay' } });
assert.equal(r.status, 401);
ok('pairing redeem one-time, phone token issued');

// Claimed backend refuses a second bootstrap claim
r = await call('/v2/setup/claim', { method: 'POST', body: { bootstrapSecret: bootstrap, kind: 'phone' } });
assert.equal(r.status, 409);
assert.equal(r.json.error, 'already-claimed');
ok('bootstrap inert after claim');

// Phone pairs an assistant; assistant scopes are bounded
r = await call('/v2/admin/pairing-codes', { method: 'POST', token: phoneToken, body: { kind: 'assistant' } });
assert.equal(r.status, 200);
r = await call('/v2/pair/redeem', { method: 'POST', body: { code: r.json.pairingCode, name: 'Test Assistant' } });
assert.equal(r.status, 200);
const assistantToken = r.json.deviceToken;
const assistantPrincipal = r.json.principalId;
assert.ok(!r.json.scopes.includes('admin:pair'));
r = await call('/v2/admin/pairing-codes', { method: 'POST', token: assistantToken, body: { kind: 'phone' } });
assert.equal(r.status, 401);
ok('assistant pairing + scope bound');

// Sync: phone pushes, assistant reads, merge keeps tombstone
const now = Date.now();
const doc = {
  version: 2,
  shows: {
    s1: { at: now, deviceId: phonePrincipal, subscribed: true, feedUrl: 'https://x/s1', title: 'S1', author: 'A', seenEpisodeIds: ['e1'] },
  },
  episodes: { e1: { at: now, deviceId: phonePrincipal, played: true, playedAt: now, progressSec: 30, progressAt: now } },
  mergedSeedIds: [], lastPlayed: null, speed: { at: now, deviceId: phonePrincipal, value: 1.5 },
};
r = await call('/v2/sync/podcasts', { method: 'PUT', token: phoneToken, body: { state: doc } });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.state.shows.s1.subscribed, true);
const v1 = r.json.version;
r = await call('/v2/sync/podcasts', { token: assistantToken });
assert.equal(r.status, 200);
assert.equal(r.json.version, v1);
assert.equal(r.json.state.episodes.e1.played, true);
ok('podcast sync put/get across principals');

// Commands: assistant issues, phone polls + acks; bad type rejected
r = await call('/v2/commands', { method: 'POST', token: assistantToken, body: { command: { type: 'pause' } } });
assert.equal(r.status, 200, JSON.stringify(r.json));
const seq = r.json.seq;
r = await call('/v2/commands', { method: 'POST', token: assistantToken, body: { command: { type: 'rm_rf' } } });
assert.equal(r.status, 400);
r = await call('/v2/commands?since=0', { token: phoneToken });
assert.equal(r.status, 200);
assert.ok(r.json.commands.some((c) => c.seq === seq && c.command.type === 'pause' &&
  typeof c.commandId === 'string' && typeof c.issuedAt === 'number' &&
  c.expiresAt - c.issuedAt === 600_000));
r = await call(`/v2/commands/${seq}/ack`, { method: 'POST', token: phoneToken });
assert.equal(r.status, 200);
assert.equal(r.json.status, 'acked-executed'); // bare ack = executed, not playing
r = await call('/v2/commands', { method: 'POST', token: phoneToken, body: { command: { type: 'pause' } } });
assert.equal(r.status, 401); // phone cannot issue assistant commands
ok('command queue, allowlist, ack, direction scopes');

// Player state round trip
r = await call('/v2/player-state', {
  method: 'POST', token: phoneToken,
  body: { playing: true, title: 'Test', currentTime: 12, updatedAt: new Date().toISOString() },
});
assert.equal(r.status, 200);
r = await call('/v2/player-state', { token: assistantToken });
assert.equal(r.json.state.title, 'Test');
assert.equal(r.json.deviceName, 'Test iPhone');
ok('player state');

// Telemetry: phone writes schema-v1 batches (server re-sanitizes),
// dedupe by eventId, assistant-only export + summary.
const telemetryBatch = {
  schemaVersion: 1,
  app: 'wavec-ios',
  sentAt: new Date().toISOString(),
  events: [
    {
      eventId: 'aaaaaaaa-1111-4111-8111-111111111111',
      sessionId: 'bbbbbbbb-2222-4222-8222-222222222222',
      seq: 0, ts: new Date().toISOString(), type: 'session.start',
      severity: 'info', outcome: 'observed',
      props: {
        appVersion: '1.0.0', environment: 'simulator', platform: 'ios',
        // Must be dropped server-side: not allowlisted.
        query: 'secret search text', title: 'Secret Title',
      },
    },
    {
      eventId: 'cccccccc-3333-4333-8333-333333333333',
      sessionId: 'bbbbbbbb-2222-4222-8222-222222222222',
      seq: 1, ts: new Date().toISOString(), type: 'playback.intent',
      severity: 'info', screen: 'music', action: 'play', outcome: 'started',
      props: {
        trackId: 'test-track',
        message: 'GET https://x.test/t.mp3?sig=topsecret Bearer snd1.tok_x.y',
      },
    },
    { junk: true },
  ],
};
r = await call('/v2/telemetry/batch', { method: 'POST', body: telemetryBatch });
assert.equal(r.status, 401);
r = await call('/v2/telemetry/events');
assert.equal(r.status, 401);
r = await call('/v2/telemetry/batch', { method: 'POST', token: assistantToken, body: telemetryBatch });
assert.equal(r.status, 401); // assistant cannot write telemetry
r = await call('/v2/telemetry/batch', { method: 'POST', token: phoneToken, body: telemetryBatch });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.accepted, 2);
assert.equal(r.json.duplicates, 0);
assert.equal(r.json.dropped, 1);
r = await call('/v2/telemetry/batch', { method: 'POST', token: phoneToken, body: telemetryBatch });
assert.equal(r.status, 200);
assert.equal(r.json.accepted, 0);
assert.equal(r.json.duplicates, 2);
r = await call('/v2/telemetry/batch', {
  method: 'POST', token: phoneToken,
  body: { ...telemetryBatch, app: 'other-app' },
});
assert.equal(r.status, 400);
r = await call('/v2/telemetry/batch', {
  method: 'POST', token: phoneToken,
  body: { ...telemetryBatch, schemaVersion: 2 },
});
assert.equal(r.status, 400);
ok('telemetry batch auth, accept, dedupe, envelope validation');

r = await call('/v2/telemetry/events?since=0&limit=10', { token: phoneToken });
assert.equal(r.status, 401); // export is assistant:state only
r = await call('/v2/telemetry/events?since=0&limit=10', { token: assistantToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.count, 2);
assert.equal(r.json.events[0].type, 'session.start');
assert.equal(r.json.events[0].props.environment, 'simulator');
assert.ok(r.json.nextSince);
const telemetrySerialized = JSON.stringify(r.json);
assert.ok(!telemetrySerialized.includes('secret search text'));
assert.ok(!telemetrySerialized.includes('Secret Title'));
assert.ok(!telemetrySerialized.includes('topsecret'));
assert.ok(!telemetrySerialized.includes('snd1.'));
r = await call('/v2/telemetry/events?since=0&limit=1', { token: assistantToken });
assert.equal(r.json.count, 1);
r = await call('/v2/telemetry/events?since=not-a-date', { token: assistantToken });
assert.equal(r.status, 400);
r = await call('/v2/telemetry/summary', { token: assistantToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.ok(r.json.totalEvents >= 2);
assert.ok(r.json.byType7d.some((t) => t.type === 'session.start'));
assert.equal(r.json.retentionDays, 30);
ok('telemetry export sanitized, assistant-only, summary');

// WaveC Watch telemetry: watch-kind principal posts app 'wavec-watch'
// download counts/bytes; backend accepts + stores + exports it.
r = await call('/v2/admin/pairing-codes', { method: 'POST', token: phoneToken, body: { kind: 'watch' } });
assert.equal(r.status, 200, JSON.stringify(r.json));
r = await call('/v2/pair/redeem', { method: 'POST', body: { code: r.json.pairingCode, name: 'Test Watch' } });
assert.equal(r.status, 200, JSON.stringify(r.json));
const telemetryWatchToken = r.json.deviceToken;
assert.ok(r.json.scopes.includes('telemetry:write'));
const watchBatch = {
  schemaVersion: 1, app: 'wavec-watch', sentAt: new Date().toISOString(),
  events: [{
    eventId: 'ffffffff-9999-4999-8999-999999999999',
    sessionId: '88888888-8888-4888-8888-888888888888',
    seq: 0, ts: new Date().toISOString(), type: 'music.download',
    severity: 'info', outcome: 'observed',
    props: {
      platform: 'watchos', deviceClass: 'watch', kind: 'music',
      downloadedCount: 23, totalCount: 58, bytesDownloaded: 151000000,
      totalBytes: 386000000, percent: 39, activeCount: 2, queuedCount: 33,
      title: 'Secret Title',
    },
  }],
};
r = await call('/v2/telemetry/batch', { method: 'POST', token: telemetryWatchToken, body: watchBatch });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.app, 'wavec-watch');
assert.equal(r.json.accepted, 1);
r = await call('/v2/telemetry/events?since=0&limit=10&type=music.download', { token: assistantToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.count, 1);
assert.equal(r.json.events[0].app, 'wavec-watch');
assert.equal(r.json.events[0].props.platform, 'watchos');
assert.equal(r.json.events[0].props.downloadedCount, 23);
assert.equal(r.json.events[0].props.totalBytes, 386000000);
assert.ok(!JSON.stringify(r.json).includes('Secret Title'));
ok('wavec-watch telemetry batch accepted, stored, exported');

// WaveC Web: same endpoint/schema with app 'wavec-web' (the Space
// forwards server-side with its paired phone-kind token). The stored
// app must be the validated one, web coarse props survive, private
// props are still dropped, and a bad app is rejected.
const webBatch = {
  schemaVersion: 1,
  app: 'wavec-web',
  sentAt: new Date().toISOString(),
  events: [{
    eventId: 'dddddddd-4444-4444-8444-444444444444',
    sessionId: 'eeeeeeee-5555-4555-8555-555555555555',
    seq: 0, ts: new Date().toISOString(), type: 'media_session',
    severity: 'info', outcome: 'observed',
    props: {
      bundleVersion: 'wavec-web-2026.12.21.5', platform: 'macos/safari',
      kind: 'music', itemId: 'test-track', hasArtwork: false,
      artworkSource: 'none', rawUrlKind: 'relative', intentPlaying: true,
      // Must be dropped server-side: not allowlisted.
      title: 'Secret Web Title', query: 'secret web search',
      artworkUrl: 'https://x.test/a.jpg?sig=websecret',
    },
  }],
};
r = await call('/v2/telemetry/batch', { method: 'POST', body: webBatch });
assert.equal(r.status, 401);
r = await call('/v2/telemetry/batch', { method: 'POST', token: assistantToken, body: webBatch });
assert.equal(r.status, 401); // assistant cannot write web telemetry either
r = await call('/v2/telemetry/batch', { method: 'POST', token: phoneToken, body: webBatch });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.app, 'wavec-web');
assert.equal(r.json.accepted, 1);
r = await call('/v2/telemetry/batch', {
  method: 'POST', token: phoneToken,
  body: { ...webBatch, app: 'wavec-android' },
});
assert.equal(r.status, 400);
r = await call('/v2/telemetry/events?since=0&limit=10', { token: assistantToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
const webEvent = r.json.events.find((e) => e.app === 'wavec-web');
assert.ok(webEvent, JSON.stringify(r.json.events.map((e) => e.app)));
assert.equal(webEvent.props.hasArtwork, false);
assert.equal(webEvent.props.artworkSource, 'none');
assert.equal(webEvent.props.platform, 'macos/safari');
assert.ok(r.json.events.some((e) => e.app === 'wavec-ios'));
const webSerialized = JSON.stringify(r.json);
assert.ok(!webSerialized.includes('Secret Web Title'));
assert.ok(!webSerialized.includes('secret web search'));
assert.ok(!webSerialized.includes('websecret'));
ok('telemetry wavec-web batch stored with app, sanitized, bad app rejected');

// Library: assistant uploads track + manifest; phone gets signed URLs;
// unsigned media GET fails; signed GET + Range work.
const audio = Buffer.alloc(4096, 7);
r = await call('/v2/media/tracks/test-track.mp3', { method: 'PUT', token: assistantToken, raw: audio });
assert.equal(r.status, 200, r.text);
r = await call('/v2/media/tracks/test-track.mp3', { method: 'PUT', token: phoneToken, raw: audio });
assert.equal(r.status, 401); // phone has no library:write
r = await call('/v2/library/manifest', {
  method: 'PUT', token: assistantToken,
  body: {
    tracks: [
      {
        id: 'test-track', title: 'Test Track', artist: 'Tester', key: 'tracks/test-track.mp3',
        sizeBytes: audio.length, sourceId: 'src-1',
        sourceUrl: 'https://example.test/test-track', publishedAt: '2025-03-04',
      },
      { id: 'test-track-2', title: 'Second Track', artist: 'Tester', key: 'tracks/test-track.mp3', publishedAt: '2026-01-02' },
    ],
    playlists: [{
      id: 'test-playlist', title: 'Test Playlist', description: 'Chronological',
      // Duplicate + unknown ids must sanitize away, order preserved.
      trackIds: ['test-track', 'unknown-track', 'test-track-2', 'test-track'],
      sourceUrl: 'https://example.test/playlist', updatedAt: '2026-01-03',
    }],
  },
});
assert.equal(r.status, 200, r.text);
assert.equal(r.json.playlists, 1);
r = await call('/v2/library', { token: phoneToken });
assert.equal(r.status, 200);
assert.equal(r.json.tracks.length, 2);
assert.equal(r.json.tracks[0].sourceId, 'src-1');
assert.equal(r.json.tracks[0].publishedAt, '2025-03-04');
assert.deepEqual(r.json.playlists, [{
  id: 'test-playlist', title: 'Test Playlist', trackIds: ['test-track', 'test-track-2'],
  description: 'Chronological', sourceUrl: 'https://example.test/playlist', updatedAt: '2026-01-03',
}]);
const streamUrl = r.json.tracks[0].streamUrl;
assert.match(streamUrl, /sig=/);
const unsigned = await fetch(`${base}/v2/media/tracks/test-track.mp3`);
assert.equal(unsigned.status, 401);
const signed = await fetch(streamUrl);
assert.equal(signed.status, 200);
assert.equal((await signed.arrayBuffer()).byteLength, audio.length);
const ranged = await fetch(streamUrl, { headers: { Range: 'bytes=0-99' } });
assert.equal(ranged.status, 206);
assert.equal((await ranged.arrayBuffer()).byteLength, 100);
const tampered = await fetch(streamUrl.replace('test-track', 'other-track'));
assert.equal(tampered.status, 401);
ok('private R2 library, signed media, range, tamper rejection');

// Playlists: malformed PUT fails loudly; a tracks-only PUT (no
// playlists field) preserves stored playlists, re-sanitized against
// the new track list; playlists: [] deletes them.
r = await call('/v2/library/manifest', {
  method: 'PUT', token: assistantToken,
  body: { tracks: [], playlists: [{ id: 'x', trackIds: [] }] },
});
assert.equal(r.status, 400);
r = await call('/v2/library/manifest', {
  method: 'PUT', token: assistantToken,
  body: { tracks: [{ id: 'test-track', title: 'Test Track', artist: 'Tester', key: 'tracks/test-track.mp3' }] },
});
assert.equal(r.status, 200, r.text);
r = await call('/v2/library', { token: phoneToken });
assert.deepEqual(r.json.playlists.map((pl) => pl.trackIds), [['test-track']]);
r = await call('/v2/library/manifest', {
  method: 'PUT', token: assistantToken,
  body: {
    tracks: [{ id: 'test-track', title: 'Test Track', artist: 'Tester', key: 'tracks/test-track.mp3' }],
    playlists: [],
  },
});
assert.equal(r.status, 200, r.text);
r = await call('/v2/library', { token: phoneToken });
assert.deepEqual(r.json.playlists, []);
ok('playlist validation, preservation on tracks-only sync, explicit delete');

// Push token registry (never echoed)
r = await call('/v2/push-token', {
  method: 'POST', token: phoneToken,
  body: { token: 'ExponentPushToken[test-token-123]', platform: 'ios' },
});
assert.equal(r.status, 200);
assert.ok(!JSON.stringify(r.json).includes('test-token-123'));
ok('push token registered, not echoed');

// Remote-start Phase 1: set_queue autoplay is a start command (120s
// silent expiry, 10m fallback, 12s escalation), idempotent per target,
// silent push attempted/throttled (fake token: Expo success is NOT
// required — ok/error/throttled/no-token are all acceptable outcomes,
// and a DeviceNotRegistered error may prune the fake token).
const startBody = {
  command: { type: 'set_queue', tracks: [{ id: 'test-track' }], startIndex: 0, autoplay: true },
  targetPrincipalId: phonePrincipal,
  idempotencyKey: 'contract-start-1',
};
r = await call('/v2/commands', { method: 'POST', token: assistantToken, body: startBody });
assert.equal(r.status, 200, JSON.stringify(r.json));
const startSeq = r.json.seq;
assert.equal(r.json.duplicate, false);
assert.equal(r.json.commands.length, 1);
assert.equal(r.json.commands[0].commandId, 'contract-start-1');
assert.equal(r.json.commands[0].type, 'set_queue');
assert.equal(r.json.commands[0].expiresAt - r.json.commands[0].issuedAt, 120_000);
assert.equal(r.json.commands[0].fallbackExpiresAt - r.json.commands[0].issuedAt, 600_000);
assert.equal(r.json.commands[0].escalationAt - r.json.commands[0].issuedAt, 12_000);
assert.ok(['queued', 'socket-delivered', 'push-sent', 'throttled']
  .includes(r.json.commands[0].deliveryStatus), JSON.stringify(r.json.commands[0]));
assert.equal(r.json.pushWake.length, 1);
assert.equal(r.json.pushWake[0].mode, 'silent');
assert.ok(['ok', 'error', 'throttled', 'no-token'].includes(r.json.pushWake[0].status),
  JSON.stringify(r.json.pushWake[0]));
ok('set_queue autoplay start metadata + silent push outcome');

// Idempotent replay: same seq/commandId, no new socket/push delivery.
r = await call('/v2/commands', { method: 'POST', token: assistantToken, body: startBody });
assert.equal(r.status, 200);
assert.equal(r.json.seq, startSeq);
assert.equal(r.json.duplicate, true);
assert.equal(r.json.commands[0].duplicate, true);
assert.equal(r.json.deliveredToSockets, 0);
ok('idempotency duplicate returns existing command');

// Pending fetch (silent wake path) returns envelope + command, marks fetched.
r = await call(`/v2/commands/pending?seq=${startSeq}&source=silent`, { token: phoneToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.command.type, 'set_queue');
assert.equal(r.json.commandId, 'contract-start-1');
assert.equal(r.json.status, 'fetched');
assert.equal(typeof r.json.fetchedAt, 'number');
r = await call(`/v2/commands/pending?seq=${startSeq}&source=silent`, { token: assistantToken });
assert.equal(r.status, 401); // assistant cannot fetch phone commands
ok('pending fetch silent + scope bound');

// Ack playing with detail; status endpoint reflects it; re-fetch rejected.
r = await call(`/v2/commands/${startSeq}/ack`, {
  method: 'POST', token: phoneToken,
  body: { result: 'playing', trackId: 'test-track', currentTime: 1.5 },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.accepted, true);
assert.equal(r.json.status, 'acked-playing');
assert.equal(r.json.ackResult, 'playing');
r = await call(`/v2/commands/${startSeq}/status`, { token: assistantToken });
assert.equal(r.status, 200);
assert.equal(r.json.status, 'acked-playing');
assert.equal(r.json.command.type, 'set_queue');
assert.equal(r.json.ack.trackId, 'test-track');
assert.ok('pushStatus' in r.json && 'visibleStatus' in r.json && 'pushReceiptStatus' in r.json);
r = await call(`/v2/commands/${startSeq}/status`, { token: phoneToken });
assert.equal(r.status, 401); // diagnostics are assistant:state only
r = await call(`/v2/commands/pending?seq=${startSeq}&source=silent`, { token: phoneToken });
assert.equal(r.status, 200);
assert.equal(r.json.command, null);
assert.equal(r.json.reason, 'already-acked');
ok('ack playing, command status endpoint, already-acked rejection');

// A pause supersedes an older unacked start command; its pending
// fetch is rejected as superseded (stale-command protection).
r = await call('/v2/commands', {
  method: 'POST', token: assistantToken,
  body: { command: { type: 'resume' }, targetPrincipalId: phonePrincipal, idempotencyKey: 'contract-start-2' },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
const supersededSeq = r.json.seq;
r = await call('/v2/commands', {
  method: 'POST', token: assistantToken,
  body: { command: { type: 'pause' }, targetPrincipalId: phonePrincipal, idempotencyKey: 'contract-pause-1' },
});
assert.equal(r.status, 200);
const pauseSeq = r.json.seq;
r = await call(`/v2/commands/${supersededSeq}/status`, { token: assistantToken });
assert.equal(r.json.status, 'superseded');
r = await call(`/v2/commands/pending?seq=${supersededSeq}&source=silent`, { token: phoneToken });
assert.equal(r.json.command, null);
assert.equal(r.json.reason, 'superseded');
r = await call(`/v2/commands/pending?seq=${supersededSeq}&source=response`, { token: phoneToken });
assert.equal(r.json.command, null);
assert.ok(['superseded', 'fallback-not-sent'].includes(r.json.reason));
ok('pause supersedes unacked start, pending fetch rejects it');

// Push-wake creates a real resume command: pending fetch + ack work,
// duplicate key dedupes. Ack playing so no escalation alarm fires a
// visible push during the contract run.
r = await call('/v2/push-wake', {
  method: 'POST', token: assistantToken,
  body: { mode: 'silent', targetPrincipalId: phonePrincipal, idempotencyKey: 'contract-wake-1' },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.ok, true);
const wakeSeq = r.json.seq;
assert.equal(r.json.commands[0].type, 'resume');
assert.equal(r.json.pushWake.length, 1);
r = await call('/v2/push-wake', {
  method: 'POST', token: assistantToken,
  body: { mode: 'silent', targetPrincipalId: phonePrincipal, idempotencyKey: 'contract-wake-1' },
});
assert.equal(r.json.seq, wakeSeq);
assert.equal(r.json.duplicate, true);
r = await call('/v2/commands/pending?source=silent', { token: phoneToken });
assert.equal(r.json.seq, wakeSeq); // latest start command
assert.equal(r.json.command.type, 'resume');
r = await call(`/v2/commands/${wakeSeq}/ack`, {
  method: 'POST', token: phoneToken, body: { result: 'playing' },
});
assert.equal(r.json.status, 'acked-playing');
ok('push-wake silent creates real resume command, idempotent');

// Visible push-wake sends the Play fallback immediately (fake token:
// ok/error/no-token all acceptable), still a real ackable command.
r = await call('/v2/push-wake', {
  method: 'POST', token: assistantToken,
  body: { mode: 'visible', targetPrincipalId: phonePrincipal, idempotencyKey: 'contract-wake-visible' },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.ok, true);
assert.equal(r.json.pushWake[0].mode, 'visible');
assert.ok(['ok', 'error', 'no-token'].includes(r.json.pushWake[0].status),
  JSON.stringify(r.json.pushWake[0]));
const visibleWakeSeq = r.json.seq;
r = await call(`/v2/commands/${visibleWakeSeq}/ack`, {
  method: 'POST', token: phoneToken, body: { result: 'playing' },
});
assert.equal(r.json.status, 'acked-playing');
ok('push-wake visible immediate fallback command');

// Player-state diagnostics: devices[] with state freshness, socket and
// push presence, recent command outcomes — and never the push token.
r = await call('/v2/player-state', { token: assistantToken });
assert.equal(r.status, 200);
assert.equal(r.json.state.title, 'Test'); // top-level compatibility
assert.ok(Array.isArray(r.json.devices));
const device = r.json.devices.find((d) => d.principalId === phonePrincipal);
assert.ok(device, JSON.stringify(r.json.devices));
assert.equal(device.name, 'Test iPhone');
assert.equal(device.state.title, 'Test');
assert.equal(typeof device.stateAgeMs, 'number');
assert.equal(typeof device.connectedSockets, 'number');
assert.equal(typeof device.pushTokenRegistered, 'boolean');
assert.ok(device.pushTokenUpdatedAt === null || typeof device.pushTokenUpdatedAt === 'number');
assert.equal(device.lastCommand.seq, visibleWakeSeq);
assert.ok(device.recentCommands.some((c) => c.seq === startSeq && c.status === 'acked-playing' &&
  c.ackResult === 'playing' && 'pushTicketId' in c && 'visibleReceiptStatus' in c));
assert.ok(device.recentCommands.some((c) => c.seq === supersededSeq && c.status === 'superseded'));
assert.ok(device.recentCommands.some((c) => c.seq === pauseSeq && c.type === 'pause'));
assert.ok(!JSON.stringify(r.json).includes('test-token-123'));
ok('player-state devices diagnostics, no token leakage');

// Principals list + revoke assistant; revoked token dies immediately
r = await call('/v2/admin/principals', { token: phoneToken });
assert.equal(r.status, 200);
assert.equal(r.json.principals.length, 3); // phone + assistant + telemetry test watch
assert.ok(!JSON.stringify(r.json).includes('token_hash'));
r = await call('/v2/admin/revoke', { method: 'POST', token: phoneToken, body: { principalId: assistantPrincipal } });
assert.equal(r.status, 200);
r = await call('/v2/player-state', { token: assistantToken });
assert.equal(r.status, 401);
ok('principal list (no hashes) + immediate revocation');

// Websocket: phone connects with token header, assistant command arrives
// as a frame, ack over the socket. (ws package ships with wrangler deps;
// skip cleanly if unavailable.)
try {
  const { default: WebSocket } = await import(
    new URL('../backend/node_modules/ws/wrapper.mjs', import.meta.url).href
  ).catch(() => ({ default: null }));
  if (WebSocket) {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/v2/ws`, {
      headers: { Authorization: `Bearer ${phoneToken}` },
    });
    const frame = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws frame timeout')), 8000);
      ws.on('open', async () => {
        // Assistant was revoked above; pair a fresh one for this step.
        let rr = await call('/v2/admin/pairing-codes', { method: 'POST', token: phoneToken, body: { kind: 'assistant' } });
        rr = await call('/v2/pair/redeem', { method: 'POST', body: { code: rr.json.pairingCode, name: 'WS Assistant' } });
        const tok = rr.json.deviceToken;
        await call('/v2/commands', {
          method: 'POST', token: tok,
          body: { command: { type: 'next' }, targetPrincipalId: phonePrincipal },
        });
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(String(data));
        if (msg.kind === 'command') {
          clearTimeout(timer);
          ws.send(JSON.stringify({ kind: 'ack', seq: msg.seq }));
          resolve(msg);
        }
      });
      ws.on('error', reject);
    });
    assert.equal(frame.command.type, 'next');
    assert.equal(typeof frame.commandId, 'string');
    assert.equal(typeof frame.issuedAt, 'number');
    assert.equal(frame.expiresAt - frame.issuedAt, 600_000);
    assert.equal(frame.fallbackExpiresAt, null);
    ws.close();
    ok('websocket command delivery + ack, targeted principal');
  } else {
    console.log('skip - websocket (ws package unavailable)');
  }
} catch (err) {
  console.error('websocket step failed:', err.message);
  process.exit(1);
}


// Reverse pairing: watch asks, phone approves. userCode alone must
// never yield a token; pollSecret delivers it exactly once.
r = await call('/v2/pair/request', {
  method: 'POST', body: { deviceName: 'WaveC Watch', deviceType: 'watch' },
});
assert.equal(r.status, 201, JSON.stringify(r.json));
assert.match(r.json.userCode, /^\d{6}$/);
assert.ok(r.json.requestId.startsWith('preq_'));
assert.ok(r.json.pollSecret.length >= 43);
const revReq = r.json;
r = await call('/v2/pair/request', {
  method: 'POST', body: { deviceName: 'Evil Phone', deviceType: 'phone' },
});
assert.equal(r.status, 400); // admin kinds cannot reverse-pair
r = await call('/v2/pair/requests');
assert.equal(r.status, 401); // pending list needs phone auth
r = await call('/v2/pair/approve', { method: 'POST', body: { requestId: revReq.requestId } });
assert.equal(r.status, 401);
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: revReq.requestId, pollSecret: revReq.userCode },
});
assert.equal(r.status, 401); // knowing the 6-digit code is not enough
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: revReq.requestId, pollSecret: 'wrong-secret' },
});
assert.equal(r.status, 401);
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: revReq.requestId, pollSecret: revReq.pollSecret },
});
assert.equal(r.status, 200);
assert.equal(r.json.status, 'pending');
assert.ok(!r.json.deviceToken);
ok('reverse pairing request created; unauth list/approve closed; code alone cannot poll');

r = await call('/v2/pair/requests', { token: phoneToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
const listed = r.json.requests.find((x) => x.requestId === revReq.requestId);
assert.ok(listed);
assert.equal(listed.userCode, revReq.userCode);
assert.equal(listed.deviceName, 'WaveC Watch');
assert.ok(!JSON.stringify(r.json).includes(revReq.pollSecret));
r = await call('/v2/pair/approve', {
  method: 'POST', token: phoneToken, body: { userCode: revReq.userCode },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.status, 'approved');
r = await call('/v2/pair/approve', {
  method: 'POST', token: phoneToken, body: { requestId: revReq.requestId },
});
assert.equal(r.status, 409); // single active decision
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: revReq.requestId, pollSecret: revReq.pollSecret },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.equal(r.json.status, 'approved');
assert.equal(r.json.kind, 'watch');
assert.ok(r.json.deviceToken.startsWith('snd1.tok_'));
assert.ok(r.json.scopes.includes('media:read'));
assert.ok(!r.json.scopes.includes('admin:pair'));
const watchToken = r.json.deviceToken;
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: revReq.requestId, pollSecret: revReq.pollSecret },
});
assert.equal(r.json.status, 'consumed');
assert.ok(!r.json.deviceToken); // token delivered exactly once
r = await call('/v2/pair/requests', { token: watchToken });
assert.equal(r.status, 401); // watch token cannot approve others
r = await call('/v2/library', { token: watchToken });
assert.equal(r.status, 200); // watch token works for its scopes
ok('reverse pairing approve by code match, token once, watch scopes bounded');

// Deny + cancel paths are terminal and tokenless.
r = await call('/v2/pair/request', {
  method: 'POST', body: { deviceName: 'WaveC Watch', deviceType: 'watch' },
});
const denyReq = r.json;
r = await call('/v2/pair/deny', {
  method: 'POST', token: phoneToken, body: { requestId: denyReq.requestId },
});
assert.equal(r.status, 200);
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: denyReq.requestId, pollSecret: denyReq.pollSecret },
});
assert.equal(r.json.status, 'denied');
assert.ok(!r.json.deviceToken);
r = await call('/v2/pair/request', {
  method: 'POST', body: { deviceName: 'WaveC Watch', deviceType: 'watch' },
});
const cancelReq = r.json;
r = await call('/v2/pair/cancel', {
  method: 'POST', body: { requestId: cancelReq.requestId, pollSecret: 'nope' },
});
assert.equal(r.status, 401);
r = await call('/v2/pair/cancel', {
  method: 'POST', body: { requestId: cancelReq.requestId, pollSecret: cancelReq.pollSecret },
});
assert.equal(r.status, 200);
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: cancelReq.requestId, pollSecret: cancelReq.pollSecret },
});
assert.equal(r.json.status, 'cancelled');
r = await call('/v2/pair/requests', { token: phoneToken });
assert.ok(!r.json.requests.some((x) => x.requestId === cancelReq.requestId));
ok('reverse pairing deny + cancel terminal, no token');

// Household profiles: kid profile bound at approval, scopes stripped,
// library filtered to the allowlist, recovery code, last-admin guard.
r = await call('/v2/admin/profiles', {
  method: 'POST', token: phoneToken,
  body: { name: 'Kid', role: 'kid', restrictions: { playlistIds: [], trackIds: [] } },
});
assert.equal(r.status, 201, JSON.stringify(r.json));
const kidProfileId = r.json.profileId;
r = await call('/v2/pair/request', {
  method: 'POST', body: { deviceName: 'Kid Watch', deviceType: 'watch' },
});
const kidReq = r.json;
r = await call('/v2/pair/approve', {
  method: 'POST', token: phoneToken,
  body: { requestId: kidReq.requestId, profileId: kidProfileId },
});
assert.equal(r.status, 200, JSON.stringify(r.json));
r = await call('/v2/pair/poll', {
  method: 'POST', body: { requestId: kidReq.requestId, pollSecret: kidReq.pollSecret },
});
assert.equal(r.json.status, 'approved');
assert.ok(!r.json.scopes.includes('telemetry:write'), 'kid token has no telemetry scope');
assert.ok(!r.json.scopes.includes('admin:pair'));
const kidToken = r.json.deviceToken;
r = await call('/v2/library', { token: kidToken });
assert.equal(r.status, 200);
assert.equal(r.json.tracks.length, 0, 'empty kid allowlist sees no tracks');
r = await call('/v2/media/sign', {
  method: 'POST', token: kidToken, body: { keys: ['tracks/anything.mp3'] },
});
assert.deepEqual(r.json.urls, {}, 'kid cannot sign non-allowlisted/unpublished keys');
ok('household kid profile: bound at approval, scopes + library enforced server-side');

r = await call('/v2/admin/recovery-code', { method: 'POST', token: phoneToken });
assert.equal(r.status, 200, JSON.stringify(r.json));
const recoveryCode = r.json.recoveryCode;
assert.ok(recoveryCode && recoveryCode.length >= 24);
r = await call('/v2/setup/recover', { method: 'POST', body: { recoveryCode: 'wrong' } });
assert.equal(r.status, 401);
r = await call('/v2/setup/recover', { method: 'POST', body: { recoveryCode } });
assert.equal(r.status, 200, JSON.stringify(r.json));
assert.ok(r.json.pairingCode);
ok('recovery code: wrong refused, correct mints admin pairing code');

r = await call('/v2/admin/principals', { token: phoneToken });
const selfPrincipal = r.json.principals.find((p) => p.isSelf);
r = await call('/v2/admin/revoke', {
  method: 'POST', token: phoneToken, body: { principalId: selfPrincipal.principalId },
});
assert.equal(r.status, 409);
assert.equal(r.json.error, 'last-admin');
r = await call('/.well-known/wavec');
assert.equal(r.status, 200);
assert.equal(r.json.service, 'wavec');
ok('last-admin guard + well-known discovery');


console.log(`\nAll ${step} backend contract steps passed against ${base}`);
