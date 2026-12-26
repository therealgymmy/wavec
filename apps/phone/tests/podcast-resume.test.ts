// Podcast Resume pill (the owner, Dec 22, 2026): replaces the top
// Continue/Now-Playing card; visible only when no podcast is
// actively playing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { showPodcastResumeButton, podcastResumeFromStart } from '../src/logic/podcastResume.ts';

test('resume pill: shown when music/nothing playing and a last episode exists', () => {
  assert.equal(showPodcastResumeButton({ hasLastPlayed: true, podcastPlaying: false }), true);
});

test('resume pill: hidden while a podcast is actively playing', () => {
  assert.equal(showPodcastResumeButton({ hasLastPlayed: true, podcastPlaying: true }), false);
});

test('resume pill: hidden with no last-played episode', () => {
  assert.equal(showPodcastResumeButton({ hasLastPlayed: false, podcastPlaying: false }), false);
  assert.equal(showPodcastResumeButton({ hasLastPlayed: false, podcastPlaying: true }), false);
});

test('resume: mid-episode resumes at saved position, finished restarts', () => {
  assert.equal(podcastResumeFromStart({ progressSec: 600, durationSec: 3600 }), false);
  assert.equal(podcastResumeFromStart({ progressSec: 0, durationSec: 3600 }), false);
  assert.equal(podcastResumeFromStart({ progressSec: 3580, durationSec: 3600 }), true);
  assert.equal(podcastResumeFromStart({ progressSec: 600, durationSec: 0 }), false);
});
