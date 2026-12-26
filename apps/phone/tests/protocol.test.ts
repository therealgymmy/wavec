// Self-host protocol audit — run: npm test (node:test, no device).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FixedWindowLimiter, SCOPES_FOR_KIND, createPairing, issueToken, mergeSyncState,
  migrateLegacyPodcastState, pairingDeepLink, parsePairingPayload, redeemPairing, signMediaPath,
  validateBackendUrl, validateSyncState, verifyMediaPath, verifyTokenRecord,
  type SyncStateV2,
} from '../../../shared/protocol.ts';

const NOW = Date.parse('2026-12-19T21:00:00Z');

test('device token: scoped, hash-only record, revoke/expiry enforced', async () => {
  const { token, record } = await issueToken({
    principalId: 'prn_phone1', kind: 'phone', name: 'iPhone',
    scopes: SCOPES_FOR_KIND.phone, now: NOW,
  });
  assert.ok(token.startsWith('snd1.tok_'));
  assert.equal((await verifyTokenRecord(token, record, 'device:write', NOW))?.principalId, 'prn_phone1');
  assert.equal(await verifyTokenRecord(token, record, 'assistant:command', NOW), null);
  assert.equal(await verifyTokenRecord(`${token}x`, record, 'device:read', NOW), null);
  assert.ok(!JSON.stringify(record).includes(token));
  const revoked = { ...record, revokedAt: NOW + 1 };
  assert.equal(await verifyTokenRecord(token, revoked, 'device:read', NOW + 2), null);
  const expired = { ...record, expiresAt: NOW + 1 };
  assert.equal(await verifyTokenRecord(token, expired, 'device:read', NOW + 2), null);
});

test('assistant scopes cannot pair/revoke; phone is the admin surface', () => {
  assert.ok(!SCOPES_FOR_KIND.assistant.includes('admin:pair'));
  assert.ok(!SCOPES_FOR_KIND.assistant.includes('admin:revoke'));
  assert.ok(SCOPES_FOR_KIND.phone.includes('admin:pair'));
  assert.ok(!SCOPES_FOR_KIND.watch.includes('commands:receive'));
});

test('web/tv scopes are least-privilege device surfaces', () => {
  assert.deepEqual(SCOPES_FOR_KIND.web,
    ['device:read', 'device:write', 'media:read', 'telemetry:write']);
  assert.deepEqual(SCOPES_FOR_KIND.tv,
    ['device:read', 'device:write', 'telemetry:write']);
  for (const kind of ['web', 'tv'] as const) {
    assert.ok(!SCOPES_FOR_KIND[kind].includes('admin:pair'), kind);
    assert.ok(!SCOPES_FOR_KIND[kind].includes('admin:revoke'), kind);
    // Remote commands target the phone only; web/tv never receive them.
    assert.ok(!SCOPES_FOR_KIND[kind].includes('commands:receive'), kind);
    assert.ok(!SCOPES_FOR_KIND[kind].includes('assistant:command'), kind);
    assert.ok(!SCOPES_FOR_KIND[kind].includes('library:write'), kind);
  }
  // TV gets no library media: LAN server serves music, podcasts are
  // publisher-direct. Web keeps media:read for the library.
  assert.ok(!SCOPES_FOR_KIND.tv.includes('media:read'));
  assert.ok(SCOPES_FOR_KIND.web.includes('media:read'));
});

test('tv pairing record round-trips kind and scopes into a token', async () => {
  const { code, record } = await createPairing({
    serverPepper: 'test-pepper', kind: 'tv', scopes: SCOPES_FOR_KIND.tv, now: NOW,
  });
  assert.equal(record.kind, 'tv');
  assert.deepEqual(record.scopes, SCOPES_FOR_KIND.tv);
  const redeemed = await redeemPairing({
    code, serverPepper: 'test-pepper', record, now: NOW,
  });
  assert.equal(redeemed.ok, true);
  if (!redeemed.ok) return;
  assert.equal(redeemed.record.kind, 'tv');
  const { token, record: tokenRecord } = await issueToken({
    principalId: 'prn_tv1', kind: redeemed.record.kind, name: 'Living Room TV',
    scopes: redeemed.record.scopes, now: NOW,
  });
  assert.equal(tokenRecord.kind, 'tv');
  // Podcast sync works; admin, commands, and media do not.
  assert.ok(await verifyTokenRecord(token, tokenRecord, 'device:read', NOW));
  assert.ok(await verifyTokenRecord(token, tokenRecord, 'device:write', NOW));
  assert.ok(await verifyTokenRecord(token, tokenRecord, 'telemetry:write', NOW));
  assert.equal(await verifyTokenRecord(token, tokenRecord, 'admin:pair', NOW), null);
  assert.equal(await verifyTokenRecord(token, tokenRecord, 'commands:receive', NOW), null);
  assert.equal(await verifyTokenRecord(token, tokenRecord, 'media:read', NOW), null);
});

test('pairing: one-time, expiry, attempt lock', async () => {
  const { code, record } = await createPairing({
    serverPepper: 'test-pepper', kind: 'phone', scopes: ['device:read'], now: NOW,
  });
  const bad = await redeemPairing({ code: 'AAAAA-AAAAA', serverPepper: 'test-pepper', record, now: NOW });
  assert.equal(bad.ok, false);
  const good = await redeemPairing({ code, serverPepper: 'test-pepper', record: bad.record, now: NOW });
  assert.equal(good.ok, true);
  const replay = good.ok
    ? await redeemPairing({ code, serverPepper: 'test-pepper', record: good.record, now: NOW })
    : null;
  assert.equal(replay && !replay.ok ? replay.reason : null, 'already-used');

  const second = await createPairing({ serverPepper: 'p', kind: 'watch', scopes: ['device:read'], now: NOW });
  const expired = await redeemPairing({
    code: second.code, serverPepper: 'p', record: second.record, now: NOW + 10 * 60_000,
  });
  assert.equal(expired.ok, false);
  assert.equal(!expired.ok ? expired.reason : null, 'expired');
});

test('signed media URL: principal/path/expiry bound, tamper fails', async () => {
  const signed = await signMediaPath({
    serverSecret: 'media-secret', principalId: 'prn_phone1',
    path: '/v2/media/artwork/a.jpg', expiresAt: NOW + 60_000,
  });
  const sig = new URLSearchParams(signed.split('?')[1]).get('sig')!;
  const base = {
    serverSecret: 'media-secret', principalId: 'prn_phone1',
    path: '/v2/media/artwork/a.jpg', expiresAt: NOW + 60_000, signature: sig, now: NOW,
  };
  assert.equal(await verifyMediaPath(base), true);
  assert.equal(await verifyMediaPath({ ...base, path: '/v2/media/artwork/b.jpg' }), false);
  assert.equal(await verifyMediaPath({ ...base, principalId: 'prn_other' }), false);
  assert.equal(await verifyMediaPath({ ...base, now: NOW + 60_000 }), false);
});

test('backend URL: https only, no embedded credentials/query identity', () => {
  assert.equal(validateBackendUrl('https://music.example.com/').ok, true);
  assert.equal(validateBackendUrl('http://music.example.com').ok, false);
  assert.equal(validateBackendUrl('https://user:pass@music.example.com').ok, false);
  assert.equal(validateBackendUrl('https://music.example.com/?device=phone').ok, false);
  assert.equal(validateBackendUrl('http://localhost:8787').ok, true); // dev only
});

test('pairing payload: JSON, link, and bare code parse; junk rejected', () => {
  assert.deepEqual(
    parsePairingPayload('{"v":1,"backend":"https://music.example.com","pairingCode":"ABCDE-FGHJK"}'),
    { backend: 'https://music.example.com', pairingCode: 'ABCDE-FGHJK' },
  );
  assert.deepEqual(
    parsePairingPayload('wavecpair://v1?backend=https%3A%2F%2Fmusic.example.com&code=ABCDE-FGHJK'),
    { backend: 'https://music.example.com', pairingCode: 'ABCDE-FGHJK' },
  );
  assert.deepEqual(parsePairingPayload('ABCDE-FGHJK'), { pairingCode: 'ABCDE-FGHJK' });
  // QR deep link round-trips through the same parser (camera scan path).
  const link = pairingDeepLink({ v: 1, backend: 'https://music.example.com', pairingCode: 'ABCDE-FGHJK', kind: 'phone' });
  assert.ok(link.startsWith('wavec://pair?'));
  assert.deepEqual(parsePairingPayload(link), { backend: 'https://music.example.com', pairingCode: 'ABCDE-FGHJK' });
  // Legacy scheme QRs from pre-rename builds still parse.
  assert.deepEqual(
    parsePairingPayload('chubbysound://pair?backend=https%3A%2F%2Fmusic.example.com&code=ABCDE-FGHJK'),
    { backend: 'https://music.example.com', pairingCode: 'ABCDE-FGHJK' },
  );
  assert.equal(parsePairingPayload('hello world this is not a code!!'), null);
  assert.equal(parsePairingPayload(''), null);
});

test('rate limiter: fixed window cap', () => {
  const limiter = new FixedWindowLimiter(3, 60_000);
  assert.deepEqual([0, 1, 2, 3].map(() => limiter.allow('ip', NOW)), [true, true, true, false]);
  assert.equal(limiter.allow('ip', NOW + 60_000), true);
});

const state = (patch: Partial<SyncStateV2>): SyncStateV2 => ({
  version: 2, shows: {}, episodes: {}, mergedSeedIds: [], lastPlayed: null, speed: null, ...patch,
});

test('merge: tombstones stick, field-level episode LWW, commutative/idempotent', () => {
  const a = state({
    shows: { s1: { at: NOW, deviceId: 'phone', subscribed: true, feedUrl: 'https://x/feed', title: 'X', author: 'A', seenEpisodeIds: ['e1'] } },
    episodes: { e1: { at: NOW, deviceId: 'phone', played: true, progressSec: 100 } },
    mergedSeedIds: ['s1'],
    speed: { at: NOW, deviceId: 'phone', value: 1.5 },
  });
  const b = state({
    shows: { s1: { at: NOW + 1000, deviceId: 'tablet', subscribed: false, feedUrl: 'https://x/feed', title: 'X', author: 'A', seenEpisodeIds: ['e2'] } },
    episodes: { e1: { at: NOW + 1000, deviceId: 'tablet', played: false } },
    speed: { at: NOW - 1000, deviceId: 'tablet', value: 2 },
  });
  const ab = mergeSyncState(a, b);
  assert.deepEqual(ab, mergeSyncState(b, a));
  assert.deepEqual(mergeSyncState(ab, ab), ab);
  assert.equal(ab.shows.s1.subscribed, false);
  assert.deepEqual(ab.shows.s1.seenEpisodeIds, ['e1', 'e2']);
  assert.equal(ab.episodes.e1.played, false);
  assert.equal(ab.episodes.e1.progressSec, 100); // newer played-only update keeps progress
  assert.equal(ab.speed?.value, 1.5);
});

test('merge regression: progress update does not resurrect stale played flag', () => {
  // Device A un-plays at T+10. Device B (stale played=true from T) only
  // updates progress at T+20. Field stamps must keep played=false.
  const a = state({
    episodes: { e1: { at: NOW + 10, deviceId: 'a', played: false, playedAt: NOW + 10, progressSec: 50, progressAt: NOW } },
  });
  const b = state({
    episodes: { e1: { at: NOW + 20, deviceId: 'b', played: true, playedAt: NOW, progressSec: 80, progressAt: NOW + 20 } },
  });
  const merged = mergeSyncState(a, b);
  assert.equal(merged.episodes.e1.played, false);
  assert.equal(merged.episodes.e1.progressSec, 80);
});

test('validateSyncState: caps and shape enforced, junk rejected', () => {
  assert.equal(validateSyncState(null), null);
  assert.equal(validateSyncState({ version: 1, shows: {}, episodes: {} }), null);
  assert.equal(validateSyncState({ version: 2, shows: [], episodes: {} }), null);
  const ok = validateSyncState(state({
    shows: { s1: { at: NOW, deviceId: 'p', subscribed: true, feedUrl: 'https://x/f', title: 'X', author: 'A', seenEpisodeIds: [] } },
  }));
  assert.equal(ok?.shows.s1.title, 'X');
});

test('legacy migration: downloads excluded by construction, facts preserved', () => {
  const migrated = migrateLegacyPodcastState({
    shows: [{ id: 's1', feedUrl: 'https://x/feed', title: 'X', author: 'A', seenEpisodeIds: ['e1'] }],
    playedIds: ['e1'], progress: { e1: 42 }, mergedSeedIds: ['s1'], speed: 1.25,
    lastPlayed: { showId: 's1', episode: { id: 'e1' } },
  }, 'phone', NOW);
  assert.equal(migrated.shows.s1.subscribed, true);
  assert.equal(migrated.episodes.e1.played, true);
  assert.equal(migrated.episodes.e1.progressSec, 42);
  assert.ok(!('downloads' in migrated));
});

test('reverse pairing: user codes are 6 digits, kinds are non-admin only', async () => {
  const { randomUserCode, randomSecret, REVERSE_PAIR_KINDS, SCOPES_FOR_KIND } =
    await import('../../../shared/protocol.ts');
  for (let i = 0; i < 200; i++) assert.match(randomUserCode(), /^\d{6}$/);
  assert.ok(randomSecret(32).length >= 43);
  assert.notEqual(randomSecret(32), randomSecret(32));
  assert.deepEqual([...REVERSE_PAIR_KINDS], ['watch', 'web', 'tv']);
  for (const kind of REVERSE_PAIR_KINDS) {
    assert.ok(!SCOPES_FOR_KIND[kind].includes('admin:pair'), kind);
    assert.ok(!SCOPES_FOR_KIND[kind].includes('admin:revoke'), kind);
  }
});
