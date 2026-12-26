// Regression: music library has no individual download toggle
// (the owner, Dec 20 2026 — per-track pill too easy to tap and
// undownload; he always wants download-all). Download all stays
// prominent in library + playlist; podcast manual download stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LIBRARY_DOWNLOAD_UI,
  tracksToDownload,
  downloadAllLabel,
} from '../src/logic/libraryDownloads.ts';

const swipe = readFileSync(new URL('../src/ux/SwipeWorlds.tsx', import.meta.url), 'utf8');
const podcast = readFileSync(new URL('../src/podcast/PodcastView.tsx', import.meta.url), 'utf8');

test('regression: no individual download toggle in music library rows', () => {
  assert.equal(LIBRARY_DOWNLOAD_UI.individualToggle, false);
  assert.doesNotMatch(swipe, /onToggleDownload/);
  assert.doesNotMatch(swipe, /Remove download of/);
  assert.doesNotMatch(swipe, /downloadPill\(t\)/);
});

test('regression: Download all present and prominent in library + playlist', () => {
  assert.equal(LIBRARY_DOWNLOAD_UI.downloadAll, true);
  assert.match(swipe, /downloadAllLabel/);
  assert.match(swipe, /onDownloadAll/);
  assert.match(swipe, /onDownloadTracks/);
  assert.match(swipe, /Download all library tracks for offline/);
});

test('download-all logic: remaining tracks and label states', () => {
  const tracks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(tracksToDownload(tracks, new Set(['b'])).map((t) => t.id), ['a', 'c']);
  assert.equal(
    downloadAllLabel({ total: 54, downloaded: 50, downloading: false, progress: null }),
    'Download all · 4',
  );
  assert.equal(
    downloadAllLabel({ total: 54, downloaded: 54, downloading: false, progress: null }),
    'All downloaded ✓',
  );
  assert.equal(
    downloadAllLabel({ total: 54, downloaded: 50, downloading: true, progress: { done: 2, total: 4 } }),
    'Downloading… 2/4',
  );
});

test('podcast manual per-episode download unchanged (scope is music library)', () => {
  assert.match(podcast, /toggleDownload/);
  assert.match(podcast, /Download \$\{ep\.title\} for offline/);
});

import { downloadedInLibraryCount, orphanDownloads } from '../src/logic/libraryDownloads.ts';

test('regression: 54 tracks / 55 downloaded — orphan download not counted, pruned', () => {
  const library = Array.from({ length: 54 }, (_, i) => ({ id: `t${i}` }));
  const downloaded = [...library, { id: 'removed-track' }];
  const ids = new Set(downloaded.map((d) => d.id));
  assert.equal(downloadedInLibraryCount(library, ids), 54);
  assert.deepEqual(orphanDownloads(downloaded, library).map((d) => d.id), ['removed-track']);
  // Never prune against an empty/failed manifest.
  assert.deepEqual(orphanDownloads(downloaded, []), []);
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /orphanDownloads/);
  assert.match(swipe, /downloadedInLibraryCount/);
});
