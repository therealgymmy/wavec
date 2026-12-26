import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ESCALATION_DELAY_MS,
  FALLBACK_COMMAND_TTL_MS,
  START_COMMAND_TTL_MS,
  commandExpiry,
  expoPushMessage,
  isCommandFresh,
  isStartCommand,
  parseWakeData,
  shouldAcceptAck,
  shouldEscalate,
  shouldExecuteSeen,
  silentPushDecision,
  START_PENDING_ACK_DETAIL,
  START_PENDING_GRACE_MS,
} from '../src/logic/remoteStart.ts';

const NOW = Date.parse('2026-12-21T18:15:00Z');

test('remote-start: play/resume/set_queue autoplay are starts, queue alone is not', () => {
  assert.equal(isStartCommand({ type: 'play' }), true);
  assert.equal(isStartCommand({ type: 'resume' }), true);
  assert.equal(isStartCommand({ type: 'set_queue', autoplay: true }), true);
  assert.equal(isStartCommand({ type: 'set_queue', autoplay: false }), false);
  assert.equal(isStartCommand({ type: 'set_queue' }), false);
  assert.equal(isStartCommand({ type: 'pause' }), false);
});

test('remote-start: silent expiry is short, visible fallback lasts ten minutes', () => {
  const start = commandExpiry({ type: 'set_queue', autoplay: true }, NOW);
  assert.equal(start.expiresAt, NOW + START_COMMAND_TTL_MS);
  assert.equal(start.fallbackExpiresAt, NOW + FALLBACK_COMMAND_TTL_MS);
  assert.equal(start.escalationAt, NOW + ESCALATION_DELAY_MS);
  assert.equal(isCommandFresh({
    issuedAt: NOW, expiresAt: start.expiresAt,
    fallbackExpiresAt: start.fallbackExpiresAt, visiblePushSentAt: NOW + ESCALATION_DELAY_MS,
    source: 'silent', now: NOW + START_COMMAND_TTL_MS + 1,
  }), false, 'stale silent command must not autoplay on later launch');
  assert.equal(isCommandFresh({
    issuedAt: NOW, expiresAt: start.expiresAt,
    fallbackExpiresAt: start.fallbackExpiresAt, visiblePushSentAt: NOW + ESCALATION_DELAY_MS,
    source: 'response', now: NOW + 5 * 60_000,
  }), true, 'user Play tap remains valid inside fallback window');
  assert.equal(isCommandFresh({
    issuedAt: NOW, expiresAt: start.expiresAt,
    fallbackExpiresAt: start.fallbackExpiresAt, visiblePushSentAt: null,
    source: 'response', now: NOW + 5 * 60_000,
  }), false, 'response path requires an actual visible fallback');
});

test('remote-start: escalation only without playing/paused ack and only once', () => {
  const base = {
    isStart: true, status: 'push-sent', ackResult: null,
    visiblePushSentAt: null, escalationAt: NOW + ESCALATION_DELAY_MS,
    fallbackExpiresAt: NOW + FALLBACK_COMMAND_TTL_MS,
  };
  assert.equal(shouldEscalate({ ...base, now: NOW + ESCALATION_DELAY_MS - 1 }), false);
  assert.equal(shouldEscalate({ ...base, now: NOW + ESCALATION_DELAY_MS }), true);
  assert.equal(shouldEscalate({ ...base, ackResult: 'playing', now: NOW + ESCALATION_DELAY_MS }), false);
  assert.equal(shouldEscalate({ ...base, ackResult: 'paused', now: NOW + ESCALATION_DELAY_MS }), false);
  assert.equal(shouldEscalate({ ...base, ackResult: 'error', now: NOW + ESCALATION_DELAY_MS }), true);
  assert.equal(shouldEscalate({
    ...base, visiblePushSentAt: NOW + ESCALATION_DELAY_MS, now: NOW + ESCALATION_DELAY_MS + 1,
  }), false);
  assert.equal(shouldEscalate({ ...base, status: 'superseded', now: NOW + ESCALATION_DELAY_MS }), false);
});

test('remote-start: silent pushes coalesce, cap hourly, and skip proven-alive socket', () => {
  assert.deepEqual(silentPushDecision({
    now: NOW, lastSilentPushAt: null, silentPushesLastHour: 0,
    socketDelivered: true, playerStateAgeMs: 1_000, playerPlaying: false,
  }), { send: false, reason: 'alive-socket' });
  assert.deepEqual(silentPushDecision({
    now: NOW, lastSilentPushAt: NOW - 1_000, silentPushesLastHour: 1,
    socketDelivered: false, playerStateAgeMs: null,
  }), { send: false, reason: 'coalesced' });
  assert.deepEqual(silentPushDecision({
    now: NOW, lastSilentPushAt: NOW - 60_000, silentPushesLastHour: 3,
    socketDelivered: false, playerStateAgeMs: null,
  }), { send: false, reason: 'hourly-limit' });
  assert.deepEqual(silentPushDecision({
    now: NOW, lastSilentPushAt: NOW - 60_000, silentPushesLastHour: 1,
    socketDelivered: true, playerStateAgeMs: 120_000,
  }), { send: true, reason: 'send' }, 'hibernating socket + stale state still wakes');
});

test('remote-start: ack upgrades to playing, never downgrades it', () => {
  assert.equal(shouldAcceptAck(null, 'error'), true);
  assert.equal(shouldAcceptAck('error', 'playing'), true);
  assert.equal(shouldAcceptAck('executed', 'playing'), true);
  assert.equal(shouldAcceptAck('playing', 'error'), false);
  assert.equal(shouldAcceptAck('paused', 'error'), false);
});

test('remote-start: duplicate delivery dedupes, failed attempt can retry', () => {
  assert.equal(shouldExecuteSeen(null, 'silent'), true);
  assert.equal(shouldExecuteSeen({ key: 'cmd-1', result: 'playing', attempts: 1, at: NOW }, 'silent'), false);
  assert.equal(shouldExecuteSeen({ key: 'cmd-1', result: 'executed', attempts: 1, at: NOW }, 'socket'), false);
  assert.equal(shouldExecuteSeen({ key: 'cmd-1', result: 'error', attempts: 1, at: NOW }, 'silent'), true);
  assert.equal(shouldExecuteSeen({ key: 'cmd-1', result: 'error', attempts: 2, at: NOW }, 'silent'), false);
  assert.equal(shouldExecuteSeen({ key: 'cmd-1', result: 'error', attempts: 2, at: NOW }, 'response'), true);
});

test('remote-start: wake payload carries seq/id/timing/target and rejects junk', () => {
  const parsed = parseWakeData(JSON.stringify({
    type: 'wake', wakeId: 'cmd-abc', commandId: 'cmd-abc', seq: 42,
    commandType: 'set_queue', issuedAt: NOW, expiresAt: NOW + START_COMMAND_TTL_MS,
    targetPrincipalId: 'prn_phone',
  }));
  assert.deepEqual(parsed, {
    wakeId: 'cmd-abc', commandId: 'cmd-abc', seq: 42,
    commandType: 'set_queue', issuedAt: NOW,
    expiresAt: NOW + START_COMMAND_TTL_MS, targetPrincipalId: 'prn_phone',
  });
  assert.equal(parseWakeData('{"type":"rm_rf"}'), null);
  assert.equal(parseWakeData({ dataString: '{"type":"wake","seq":-1}' })?.seq, undefined);
});

test('remote-start: Expo silent/visible messages carry TTL and collapse id', () => {
  const silent = expoPushMessage({
    token: 'ExponentPushToken[test]', mode: 'silent', commandId: 'cmd-1', seq: 7,
    commandType: 'set_queue', issuedAt: NOW, expiresAt: NOW + START_COMMAND_TTL_MS,
    targetPrincipalId: 'prn_phone',
  });
  assert.equal(silent._contentAvailable, true);
  assert.equal(silent.priority, 'normal');
  assert.equal(silent.ttl, START_COMMAND_TTL_MS / 1000);
  assert.equal(silent.collapseId, 'cmd-1');
  assert.equal((silent.data as { seq: number }).seq, 7);

  const visible = expoPushMessage({
    token: 'ExponentPushToken[test]', mode: 'visible', commandId: 'cmd-1', seq: 7,
    commandType: 'set_queue', issuedAt: NOW,
    expiresAt: NOW + FALLBACK_COMMAND_TTL_MS, targetPrincipalId: 'prn_phone',
  });
  assert.equal(visible.categoryId, 'wavec-play');
  assert.equal(visible.priority, 'high');
  assert.equal(visible.ttl, FALLBACK_COMMAND_TTL_MS / 1000);
  assert.equal(visible.collapseId, 'cmd-1');
});

test('regression Dec 23 2026: pending remote start holds visible fallback during grace', () => {
  const base = {
    isStart: true, status: 'acked-executed', ackResult: 'executed',
    ackDetail: START_PENDING_ACK_DETAIL,
    visiblePushSentAt: null, escalationAt: NOW + ESCALATION_DELAY_MS,
    fallbackExpiresAt: NOW + FALLBACK_COMMAND_TTL_MS,
  };
  // Voice call still holding the session at normal escalation time:
  // no tap-to-play notification over the app's pending retries.
  assert.equal(shouldEscalate({ ...base, now: NOW + ESCALATION_DELAY_MS }), false);
  assert.equal(shouldEscalate({ ...base, now: NOW + START_PENDING_GRACE_MS - 1 }), false);
  // Grace exhausted and still not playing: fallback finally fires.
  assert.equal(shouldEscalate({ ...base, now: NOW + START_PENDING_GRACE_MS }), true);
  // A plain executed ack (not pending) escalates as before.
  assert.equal(shouldEscalate({
    ...base, ackDetail: null, now: NOW + ESCALATION_DELAY_MS,
  }), true);
});
