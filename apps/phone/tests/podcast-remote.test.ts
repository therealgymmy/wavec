import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchPodcastShow,
  selectPodcastRemoteTarget,
} from '../src/logic/podcastRemote.ts';
import {
  ESCALATION_DELAY_MS,
  FALLBACK_COMMAND_TTL_MS,
  START_COMMAND_TTL_MS,
  START_PENDING_ACK_DETAIL,
  START_PENDING_GRACE_MS,
  commandExpiry,
  isStartCommand,
  shouldEscalate,
} from '../src/logic/remoteStart.ts';

const NOW = Date.parse('2026-12-23T16:28:00Z');

const daily = { id: 'show-daily', title: 'The Daily' };
const dailyTech = { id: 'show-daily-tech', title: 'Daily Tech News' };
const hardFork = { id: 'show-hard-fork', title: 'Hard Fork' };
const shows = [daily, dailyTech, hardFork];

const ep = (id: string, showId: string, publishedAt: string) => ({
  id, showId, title: `Episode ${id}`, publishedAt, durationSec: 1800,
});
const dailyOld = ep('daily-old', daily.id, '2026-12-22T10:00:00Z');
const dailyNew = ep('daily-new', daily.id, '2026-12-23T10:00:00Z');
const forkEp = ep('fork-1', hardFork.id, '2026-12-20T10:00:00Z');
const episodesByShow = {
  [daily.id]: [dailyOld, dailyNew], // cache order is not trusted
  [hardFork.id]: [forkEp],
};

test('podcast_play is a start command with silent expiry + fallback', () => {
  assert.equal(isStartCommand({ type: 'podcast_play' }), true);
  const expiry = commandExpiry({ type: 'podcast_play' }, NOW);
  assert.equal(expiry.expiresAt, NOW + START_COMMAND_TTL_MS);
  assert.equal(expiry.fallbackExpiresAt, NOW + FALLBACK_COMMAND_TTL_MS);
  assert.equal(expiry.escalationAt, NOW + ESCALATION_DELAY_MS);
});

test('regression Dec 23 2026: podcast pending start holds visible fallback during grace', () => {
  // Same glasses-call interruption as music, opposite direction:
  // switching TO a podcast must not demand a phone tap either.
  const base = {
    isStart: isStartCommand({ type: 'podcast_play' }),
    status: 'acked-executed',
    ackResult: 'executed',
    ackDetail: START_PENDING_ACK_DETAIL,
    visiblePushSentAt: null,
    escalationAt: NOW + ESCALATION_DELAY_MS,
    fallbackExpiresAt: NOW + FALLBACK_COMMAND_TTL_MS,
  };
  assert.equal(shouldEscalate({ ...base, now: NOW + ESCALATION_DELAY_MS }), false);
  assert.equal(shouldEscalate({ ...base, now: NOW + START_PENDING_GRACE_MS - 1 }), false);
  assert.equal(shouldEscalate({ ...base, now: NOW + START_PENDING_GRACE_MS }), true);
});

test('podcast remote: bare play resumes current, else lastPlayed, else errors', () => {
  assert.deepEqual(
    selectPodcastRemoteTarget({
      shows,
      current: { show: hardFork, episode: forkEp },
      lastPlayed: { showId: daily.id, episode: dailyNew },
      episodesByShow,
    }),
    { kind: 'play', show: hardFork, episode: forkEp },
  );
  assert.deepEqual(
    selectPodcastRemoteTarget({
      shows, current: null,
      lastPlayed: { showId: daily.id, episode: dailyNew },
      episodesByShow,
    }),
    { kind: 'play', show: daily, episode: dailyNew },
  );
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, current: null, lastPlayed: null, episodesByShow }),
    { kind: 'error', detail: 'no-podcast-to-resume' },
  );
});

test('podcast remote: showTitle plays latest episode, exact beats partial', () => {
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, showTitle: 'the daily!' }),
    { kind: 'play', show: daily, episode: dailyNew },
  );
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, showTitle: 'Hard Fork' }),
    { kind: 'play', show: hardFork, episode: forkEp },
  );
  // No cached episodes for a matched show: caller refreshes feed.
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, showTitle: 'Daily Tech News' }),
    { kind: 'needs-feed', show: dailyTech },
  );
});

test('podcast remote: ambiguous or unknown show is an error, never a guess', () => {
  assert.deepEqual(matchPodcastShow(shows, 'daily'), { detail: 'ambiguous-show' });
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, showTitle: 'daily' }),
    { kind: 'error', detail: 'ambiguous-show' },
  );
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, showTitle: 'No Such Show' }),
    { kind: 'error', detail: 'show-not-found' },
  );
});

test('podcast remote: episodeId resolves from cache/current, else errors', () => {
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, episodeId: 'daily-old' }),
    { kind: 'play', show: daily, episode: dailyOld },
  );
  assert.deepEqual(
    selectPodcastRemoteTarget({
      shows, episodesByShow, episodeId: 'fork-1',
      current: { show: hardFork, episode: forkEp },
    }),
    { kind: 'play', show: hardFork, episode: forkEp },
  );
  assert.deepEqual(
    selectPodcastRemoteTarget({ shows, episodesByShow, episodeId: 'missing' }),
    { kind: 'error', detail: 'episode-not-found' },
  );
});
