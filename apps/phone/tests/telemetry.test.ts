// Telemetry schema v1 audit — run: npm test (node:test, no device).
// The sanitizer is the privacy boundary: these tests pin what may
// never leave the phone (search text, tokens, signed URLs, titles)
// and the queue/batch invariants both client and server rely on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TELEMETRY_LIMITS,
  latencyBucket,
  shouldReportLongTaskDrift,
  makeTelemetryBatch,
  resolveTelemetryEnabled,
  sanitizeTelemetryEvent,
  sanitizeTelemetryProps,
  scrubTelemetryString,
  telemetryBackoffMs,
  telemetryErrorProps,
  telemetryUuid,
  trimTelemetryQueue,
  validateTelemetryBatch,
  type TelemetryEvent,
} from '../src/logic/telemetry.ts';
import {
  SCOPES_FOR_KIND,
  effectiveScopes,
  issueToken,
  verifyTokenRecord,
} from '../../../shared/protocol.ts';

const NOW = Date.parse('2026-12-21T20:00:00Z');
const SESSION = '11111111-2222-4333-8444-555555555555';
let seq = 0;
const event = (patch: Partial<TelemetryEvent> = {}): TelemetryEvent => ({
  eventId: telemetryUuid(),
  sessionId: SESSION,
  seq: seq++,
  ts: new Date(NOW).toISOString(),
  type: 'playback.intent',
  severity: 'info',
  ...patch,
});

test('sanitizer: non-allowlisted props dropped, flat scalars only', () => {
  const props = sanitizeTelemetryProps({
    trackId: 'track-1',
    query: 'my secret search text',
    title: 'A Song Title',
    nested: { a: 1 },
    list: [1, 2],
    nothing: null,
    playing: true,
    positionSec: 12.34567,
    nan: Number.NaN,
  });
  assert.deepEqual(props, { trackId: 'track-1', playing: true, positionSec: 12.346 });
});

test('sanitizer: tokens, signed URLs, secrets scrubbed from strings', () => {
  const props = sanitizeTelemetryProps({
    message:
      'fetch https://music.example.com/v2/media/t.mp3?pid=p&sig=abc123 failed ' +
      'Bearer snd1.tok_abc.def ExponentPushToken[xyz] token=hunter2',
    reason: 'ok',
  });
  const serialized = JSON.stringify(props);
  assert.ok(!serialized.includes('sig=abc123'), serialized);
  assert.ok(!serialized.includes('snd1.'), serialized);
  assert.ok(!serialized.includes('ExponentPushToken[xyz]'), serialized);
  assert.ok(!serialized.includes('hunter2'), serialized);
  assert.ok(!serialized.includes('example.com'), serialized);
});

test('sanitizer: long opaque blobs redacted, version identity preserved', () => {
  const fingerprint = '86a28ce57db6e649d45d4561a93faf2630ff820a';
  const props = sanitizeTelemetryProps({
    runtimeVersion: fingerprint,
    otaUpdateId: '01a299dd-5336-7c28-ae3e-1330f912bd0c',
    gitCommit: 'ec5be97d5fa4',
    message: `blob ${'a'.repeat(64)} end`,
  });
  assert.equal(props?.runtimeVersion, fingerprint);
  assert.equal(props?.otaUpdateId, '01a299dd-5336-7c28-ae3e-1330f912bd0c');
  assert.ok(!String(props?.message).includes('a'.repeat(64)));
});

test('sanitizer: episode id embedding a URL is hashed, stable, distinct', () => {
  const a = sanitizeTelemetryProps({
    episodeId: 'ep-show-https://cdn.example.com/ep1.mp3?sig=secret',
  });
  const b = sanitizeTelemetryProps({
    episodeId: 'ep-show-https://cdn.example.com/ep2.mp3?sig=secret',
  });
  assert.match(String(a?.episodeId), /^id-[0-9a-f]{8}$/);
  assert.notEqual(a?.episodeId, b?.episodeId);
  assert.ok(!JSON.stringify(a).includes('cdn.example.com'));
  assert.equal(
    sanitizeTelemetryProps({ episodeId: 'ep-show-123' })?.episodeId,
    'ep-show-123',
  );
});

test('sanitizer: enum props reject out-of-set values', () => {
  const props = sanitizeTelemetryProps({
    environment: 'simulator',
    platform: 'ios',
    appState: 'somewhere-private',
    commandType: 'rm_rf',
    api: 'library',
  });
  assert.deepEqual(props, { environment: 'simulator', platform: 'ios', api: 'library' });
});

test('sanitizer: strings bounded, prop count bounded', () => {
  assert.equal(scrubTelemetryString('word '.repeat(200))?.length, 128);
  assert.equal(scrubTelemetryString('x'.repeat(500)), '[redacted]');
  const many: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) many[`k${i}`] = i;
  many.trackId = 't';
  const props = sanitizeTelemetryProps(many);
  assert.ok(Object.keys(props ?? {}).length <= TELEMETRY_LIMITS.maxProps);
});

test('event validation: shape, severity, timestamps bounded', () => {
  assert.ok(sanitizeTelemetryEvent(event(), NOW));
  assert.equal(sanitizeTelemetryEvent(event({ eventId: 'not-a-uuid' }), NOW), null);
  assert.equal(sanitizeTelemetryEvent(event({ type: 'Bad Type!' }), NOW), null);
  assert.equal(
    sanitizeTelemetryEvent({ ...event(), severity: 'fatal' }, NOW),
    null,
  );
  assert.equal(
    sanitizeTelemetryEvent(event({ ts: new Date(NOW + 2 * 86400_000).toISOString() }), NOW),
    null,
  );
  assert.equal(
    sanitizeTelemetryEvent(event({ ts: new Date(NOW - 40 * 86400_000).toISOString() }), NOW),
    null,
  );
  const cleaned = sanitizeTelemetryEvent(
    event({ screen: 'music-player', action: 'play', outcome: 'started', durationMs: 12.6 }),
    NOW,
  );
  assert.equal(cleaned?.durationMs, 13);
  assert.equal(cleaned?.screen, 'music-player');
});

test('batch validation: envelope strict, bad events dropped not fatal', () => {
  const good = makeTelemetryBatch([event(), event()], new Date(NOW));
  const ok = validateTelemetryBatch(good, NOW);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.events.length, 2);
    assert.equal(ok.app, 'wavec-ios');
  }

  // WaveC Web forwards with app 'wavec-web' through the same schema.
  const web = makeTelemetryBatch([event()], new Date(NOW), 'wavec-web');
  const webOk = validateTelemetryBatch(web, NOW);
  assert.equal(webOk.ok, true);
  if (webOk.ok) assert.equal(webOk.app, 'wavec-web');
  assert.equal(validateTelemetryBatch({ ...web, app: 'wavec-android' }, NOW).ok, false);
  assert.equal(validateTelemetryBatch({ ...web, app: 42 }, NOW).ok, false);

  // WaveC TV batches (app 'wavec-tv') validate through the same schema.
  const tv = makeTelemetryBatch([event()], new Date(NOW), 'wavec-tv');
  const tvOk = validateTelemetryBatch(tv, NOW);
  assert.equal(tvOk.ok, true);
  if (tvOk.ok) assert.equal(tvOk.app, 'wavec-tv');

  // WaveC Watch batches (app 'wavec-watch', standalone watchOS app):
  // platform/deviceClass enums + download counts/bytes props survive.
  const watch = makeTelemetryBatch(
    [event({ type: 'music.download', outcome: 'observed', props: {
      platform: 'watchos', deviceClass: 'watch', kind: 'music',
      downloadedCount: 23, totalCount: 58, bytesDownloaded: 151_000_000,
      totalBytes: 386_000_000, percent: 39, activeCount: 2, queuedCount: 33,
    } })],
    new Date(NOW), 'wavec-watch');
  const watchOk = validateTelemetryBatch(watch, NOW);
  assert.equal(watchOk.ok, true);
  if (watchOk.ok) {
    assert.equal(watchOk.app, 'wavec-watch');
    assert.equal(watchOk.events[0]?.props?.platform, 'watchos');
    assert.equal(watchOk.events[0]?.props?.deviceClass, 'watch');
    assert.equal(watchOk.events[0]?.props?.downloadedCount, 23);
    assert.equal(watchOk.events[0]?.props?.totalCount, 58);
    assert.equal(watchOk.events[0]?.props?.totalBytes, 386_000_000);
    assert.equal(watchOk.events[0]?.props?.percent, 39);
  }

  assert.equal(validateTelemetryBatch({ ...good, schemaVersion: 2 }, NOW).ok, false);
  assert.equal(validateTelemetryBatch({ ...good, app: 'other-app' }, NOW).ok, false);
  assert.equal(validateTelemetryBatch({ ...good, events: [] }, NOW).ok, false);
  const tooMany = makeTelemetryBatch(
    Array.from({ length: TELEMETRY_LIMITS.maxEventsPerBatch + 1 }, () => event()),
    new Date(NOW),
  );
  assert.equal(validateTelemetryBatch(tooMany, NOW).ok, false);

  const mixed = validateTelemetryBatch(
    { ...good, events: [event(), { junk: true }, event()] },
    NOW,
  );
  assert.equal(mixed.ok, true);
  if (mixed.ok) {
    assert.equal(mixed.events.length, 2);
    assert.equal(mixed.dropped, 1);
  }
});

test('sanitizer: WaveC Web coarse props pass, private ones still dropped', () => {
  const props = sanitizeTelemetryProps({
    // Coarse web state the analyzer reads
    bundleVersion: 'wavec-web-2026.12.21.5',
    platform: 'macos/safari',
    viewport: 'desktop',
    kind: 'music',
    itemId: 'track-1',
    intentPlaying: true,
    state: 'paused',
    repeat: 'one',
    repeatMode: 'off',
    shuffle: false,
    hasNext: true,
    hasArtwork: false,
    artworkSource: 'data',
    artworkEntries: 6,
    artworkWidth: 512,
    artworkHeight: 512,
    artworkType: 'image/jpeg',
    rawUrlKind: 'relative',
    baseKind: 'absolute_http',
    locationKind: 'blob',
    inIframe: true,
    paired: true,
    trackCount: 57,
    importedCount: 57,
    playlistCount: 4,
    view: 'all_songs',
    source: 'media_session',
    playbackState: 'playing',
    hasMetadata: true,
    pausedForSec: 300,
    volumeBucket: 0.5,
    // Must never pass, whatever app claims to send them
    title: 'A Song Title',
    query: 'my secret search text',
    name: 'Error',
    artworkUrl: 'https://x.test/a.jpg?sig=topsecret',
    streamUrl: 'https://x.test/t.mp3?sig=topsecret',
    token: 'snd1.tok_abc.def',
  });
  assert.equal(props?.bundleVersion, 'wavec-web-2026.12.21.5');
  assert.equal(props?.platform, 'macos/safari');
  assert.equal(props?.hasArtwork, false);
  assert.equal(props?.artworkSource, 'data');
  assert.equal(props?.itemId, 'track-1');
  const serialized = JSON.stringify(props);
  for (const banned of ['A Song Title', 'secret search', 'topsecret', 'snd1.', 'x.test']) {
    assert.ok(!serialized.includes(banned), `${banned} in ${serialized}`);
  }
  assert.ok(!('name' in (props ?? {})));
  assert.ok(!('title' in (props ?? {})));

  // Enum bounds hold for web props; a UA string is not a platform.
  const bounded = sanitizeTelemetryProps({
    platform: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) AppleWebKit/605',
    artworkSource: 'https://x.test/a.jpg',
    kind: 'video',
    state: 'somewhere-private',
    viewport: 'watch',
    rawUrlKind: 'https://x.test/secret',
    source: 'telepathy',
  });
  assert.deepEqual(bounded, undefined);

  // itemId embedding a URL is hashed like the other content ids.
  const hashed = sanitizeTelemetryProps({
    itemId: 'https://cdn.example.com/ep1.mp3?sig=secret',
  });
  assert.match(String(hashed?.itemId), /^id-[0-9a-f]{8}$/);
  assert.ok(!JSON.stringify(hashed).includes('cdn.example.com'));

  // errorClass is message-derived on the web: scrubbed like message.
  const scrubbed = sanitizeTelemetryProps({
    errorClass: 'load https://x.test/a.jpg?sig=topsecret Bearer snd1.tok_abc.def',
  });
  assert.ok(!JSON.stringify(scrubbed).includes('topsecret'));
  assert.ok(!JSON.stringify(scrubbed).includes('snd1.'));
});

test('queue trim: oldest debug first, error last, caps hold, order kept', () => {
  const events = [
    event({ severity: 'error', type: 'error.boundary' }),
    event({ severity: 'debug', type: 'playback.heartbeat' }),
    event({ severity: 'info', type: 'playback.intent' }),
    event({ severity: 'debug', type: 'playback.heartbeat' }),
    event({ severity: 'warn', type: 'playback.stall' }),
  ];
  const trimmed = trimTelemetryQueue(events, 3, Number.MAX_SAFE_INTEGER);
  assert.equal(trimmed.dropped, 2);
  assert.deepEqual(
    trimmed.events.map((e) => e.severity),
    ['error', 'info', 'warn'],
  );

  const big = Array.from({ length: 600 }, () =>
    event({ props: { message: 'word '.repeat(40) } }));
  const bounded = trimTelemetryQueue(big);
  assert.ok(bounded.events.length <= TELEMETRY_LIMITS.queueMaxEvents);
  assert.ok(JSON.stringify(bounded.events).length <= TELEMETRY_LIMITS.queueMaxBytes);
});

test('backoff and latency buckets are bounded and ordered', () => {
  assert.equal(telemetryBackoffMs(0), 5_000);
  assert.ok(telemetryBackoffMs(3) > telemetryBackoffMs(2));
  assert.equal(telemetryBackoffMs(100), 300_000);
  assert.equal(latencyBucket(50), '<100');
  assert.equal(latencyBucket(499), '100-499');
  assert.equal(latencyBucket(5000), '5000+');
});

test('error props: name + scrubbed message, no stack', () => {
  const props = telemetryErrorProps(
    new Error('GET https://x.test/a?sig=secret failed'),
  );
  assert.equal(props.errorName, 'Error');
  assert.ok(!String(props.message).includes('sig=secret'));
  assert.ok(!('stack' in props));
});

test('uuids are v4-shaped and unique', () => {
  const ids = new Set(Array.from({ length: 200 }, () => telemetryUuid()));
  assert.equal(ids.size, 200);
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test('scope: new phone/watch pairings carry telemetry:write', () => {
  assert.ok(SCOPES_FOR_KIND.phone.includes('telemetry:write'));
  assert.ok(SCOPES_FOR_KIND.watch.includes('telemetry:write'));
  assert.ok(SCOPES_FOR_KIND.web.includes('telemetry:write'));
  assert.ok(SCOPES_FOR_KIND.tv.includes('telemetry:write'));
  assert.ok(!SCOPES_FOR_KIND.assistant.includes('telemetry:write'));
  assert.ok(!SCOPES_FOR_KIND.admin.includes('telemetry:write'));
});

test('scope derivation: pre-telemetry phone token gains telemetry:write', async () => {
  // Token issued with the old scope set (no telemetry:write stored).
  const oldScopes = SCOPES_FOR_KIND.phone.filter((s) => s !== 'telemetry:write');
  const { token, record } = await issueToken({
    principalId: 'prn_old_phone', kind: 'phone', name: 'iPhone',
    scopes: oldScopes, now: NOW,
  });
  assert.ok(!record.scopes.includes('telemetry:write'));
  assert.ok(effectiveScopes(record).includes('telemetry:write'));
  assert.equal(
    (await verifyTokenRecord(token, record, 'telemetry:write', NOW))?.principalId,
    'prn_old_phone',
  );
  // Derivation does not leak to assistants or revoked tokens.
  const assistant = await issueToken({
    principalId: 'prn_asst', kind: 'assistant', name: 'Assistant',
    scopes: SCOPES_FOR_KIND.assistant, now: NOW,
  });
  assert.equal(
    await verifyTokenRecord(assistant.token, assistant.record, 'telemetry:write', NOW),
    null,
  );
  const revoked = { ...record, revokedAt: NOW + 1 };
  assert.equal(await verifyTokenRecord(token, revoked, 'telemetry:write', NOW + 2), null);
});

test('scope derivation: web/tv with device:write gain telemetry; assistant does not', async () => {
  for (const kind of ['web', 'tv'] as const) {
    const preTelemetry = SCOPES_FOR_KIND[kind].filter((s) => s !== 'telemetry:write');
    const { token, record } = await issueToken({
      principalId: `prn_${kind}1`, kind, name: kind, scopes: preTelemetry, now: NOW,
    });
    assert.ok(!record.scopes.includes('telemetry:write'), kind);
    assert.ok(effectiveScopes(record).includes('telemetry:write'), kind);
    assert.ok(await verifyTokenRecord(token, record, 'telemetry:write', NOW), kind);
  }
  // Even an assistant record hypothetically holding device:write gets no
  // derived telemetry:write (and the backend kind bound rejects it too).
  const assistant = await issueToken({
    principalId: 'prn_asst2', kind: 'assistant', name: 'Assistant',
    scopes: [...SCOPES_FOR_KIND.assistant, 'device:write'], now: NOW,
  });
  assert.ok(!effectiveScopes(assistant.record).includes('telemetry:write'));
  assert.equal(
    await verifyTokenRecord(assistant.token, assistant.record, 'telemetry:write', NOW),
    null,
  );
});

// --- Batch telemetry migration (Dec 22 2026): batchId + rollup ---

test('batchId: carried in envelope, validated server-side, junk dropped', async () => {
  const { RollupAccumulator: _unused } = await import('../src/logic/telemetry.ts');
  const batchId = telemetryUuid();
  const batch = makeTelemetryBatch([event()], new Date(NOW), 'wavec-ios', batchId);
  assert.equal(batch.batchId, batchId);
  const validated = validateTelemetryBatch(batch, NOW);
  assert.equal(validated.ok, true);
  if (validated.ok) assert.equal(validated.batchId, batchId);
  const junk = validateTelemetryBatch(
    { ...batch, batchId: 'not-a-uuid' }, NOW);
  assert.equal(junk.ok, true);
  if (junk.ok) assert.equal(junk.batchId, undefined);
  // No batchId (unmigrated client) still validates: no migration required.
  const legacy = validateTelemetryBatch(
    makeTelemetryBatch([event()], new Date(NOW)), NOW);
  assert.equal(legacy.ok, true);
});

test('flush threshold is 50 events (5min/50 batching)', () => {
  assert.equal(TELEMETRY_LIMITS.flushAtEvents, 50);
  assert.equal(TELEMETRY_LIMITS.clientBatchSize, 50);
});

test('rollup: 30s samples fold into one session.rollup per 30min', async () => {
  const { RollupAccumulator } = await import('../src/logic/telemetry.ts');
  const acc = new RollupAccumulator(NOW);
  // 61 samples over 30min, position advancing 30s each.
  let completed = null;
  for (let i = 0; i <= 60; i++) {
    completed = acc.sample(NOW + i * 30_000,
      { state: 'playing', positionSec: i * 30 }) ?? completed;
  }
  assert.ok(completed, 'window boundary emits completed rollup');
  assert.equal(completed.type, 'session.rollup');
  assert.equal(completed.ts, new Date(NOW).toISOString());
  assert.equal(completed.props.windowSec, 1770); // last in-window sample; boundary sample opens next window
  assert.equal(completed.props.heartbeatCount, 60);
  assert.equal(completed.props.playingSec, 1770); // 59 intervals; first sample has no elapsed
  assert.equal(completed.props.positionFirstSec, 0);
  assert.equal(completed.props.positionMaxSec, 1770);
  // Partial window flushes on background; empty flush is null.
  const partial = acc.flush();
  assert.ok(partial);
  assert.equal(partial.props.heartbeatCount, 1);
  assert.equal(acc.flush(), null);
});

test('rollup props survive the allowlist (server must not strip them)', () => {
  const props = sanitizeTelemetryProps({
    windowSec: 1800, heartbeatCount: 60, uptimeSec: 3600,
    stateTransitions: 2, playingSec: 1700, pausedSec: 100,
    positionFirstSec: 10, positionLastSec: 900, positionMaxSec: 950,
    errorCount: 0, state: 'playing', kind: 'music',
  });
  assert.equal(props?.windowSec, 1800);
  assert.equal(props?.positionMaxSec, 950);
  assert.equal(props?.state, 'playing');
  assert.equal(props?.kind, 'music');
});

test('long task: named task survives allowlist, free text does not', () => {
  const props = sanitizeTelemetryProps({
    task: 'js_timer_drift', label: 'js_timer_drift',
    appState: 'active', driftMs: 353,
  });
  assert.equal(props?.task, 'js_timer_drift');
  assert.equal(props?.appState, 'active');
  assert.equal(
    sanitizeTelemetryProps({ task: 'some user typed thing' })?.task,
    undefined,
  );
});

test('long task: only foreground drift without a transition reports', () => {
  const base = { driftMs: 353, appState: 'active',
    transitionedDuringInterval: false };
  assert.equal(shouldReportLongTaskDrift(base), true);
  // Dec 23 2026 events: drift on/after app.background is suspension.
  assert.equal(shouldReportLongTaskDrift(
    { ...base, appState: 'background' }), false);
  assert.equal(shouldReportLongTaskDrift(
    { ...base, appState: 'inactive' }), false);
  assert.equal(shouldReportLongTaskDrift(
    { ...base, transitionedDuringInterval: true }), false);
  assert.equal(shouldReportLongTaskDrift(
    { ...base, driftMs: 250 }), false);
  assert.equal(shouldReportLongTaskDrift(
    { ...base, driftMs: 2001 }), false);
});

test('rollup: suspension gap capped, never counts as playing time', async () => {
  const { RollupAccumulator } = await import('../src/logic/telemetry.ts');
  const acc = new RollupAccumulator(NOW);
  acc.sample(NOW, { state: 'playing', positionSec: 0 });
  acc.sample(NOW + 10 * 60_000, { state: 'playing', positionSec: 30 });
  const r = acc.flush();
  assert.ok(r);
  assert.equal(r.props.playingSec, 120);
});

test('telemetry preference: on by default, explicit off persists', () => {
  // No stored choice (new install / never toggled): on.
  assert.equal(resolveTelemetryEnabled(null), true);
  assert.equal(resolveTelemetryEnabled(undefined), true);
  assert.equal(resolveTelemetryEnabled(''), true);
  // Explicit on stays on; explicit off is the only off.
  assert.equal(resolveTelemetryEnabled('1'), true);
  assert.equal(resolveTelemetryEnabled('0'), false);
  assert.equal(resolveTelemetryEnabled(' 0\n'), false);
});
