// Music playlist audit — run: npm test (node:test, no device).
// Manifest order is authoritative; resolution/sanitization is the SAME
// pure code the app and backend call (src/logic/playlists.ts,
// shared/protocol.ts). Music only: playlists resolve against library
// tracks and play through onPlayList (shuffle off, full queue).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chronologicalTrackIds, dedupeTrackIds, formatPublishedDate,
  playlistStartIndex, resolvePlaylistTracks, resolvePlaylists,
} from '../src/logic/playlists.ts';
import {
  sanitizePlaylists, sanitizeTrackSourceMeta, validatePlaylists,
  type LibraryPlaylist,
} from '../../../shared/protocol.ts';
import type { Track } from '../src/types.ts';

const track = (id: string, publishedAt?: string): Track => ({
  id, title: id, artist: 'Artist', uri: `https://example.test/${id}.mp3`,
  source: 'library', publishedAt,
});
const playlist = (trackIds: string[], extra: Partial<LibraryPlaylist> = {}): LibraryPlaylist => ({
  id: 'pl-1', title: 'Playlist One', trackIds, ...extra,
});

test('playlist order: manifest trackIds order is authoritative, never re-sorted by publishedAt', () => {
  // Publisher listed newest first on purpose; display/queue must match.
  const library = [track('old', '2024-01-01'), track('mid', '2025-01-01'), track('new', '2026-01-01')];
  const resolved = resolvePlaylistTracks(playlist(['new', 'old', 'mid']), library);
  assert.deepEqual(resolved.tracks.map((t) => t.id), ['new', 'old', 'mid']);
  assert.deepEqual(resolved.missingIds, []);
});

test('playlist chronological: chronologicalTrackIds builds oldest-first manifest order', () => {
  const ids = chronologicalTrackIds([
    { id: 'new', publishedAt: '2026-01-01' },
    { id: 'old', publishedAt: '2024-06-01' },
    { id: 'mid', publishedAt: '2025-01-01T00:00:00Z' },
  ]);
  assert.deepEqual(ids, ['old', 'mid', 'new']);
  // …and resolving that order displays/plays chronologically.
  const library = [track('new', '2026-01-01'), track('old', '2024-06-01'), track('mid', '2025-01-01')];
  assert.deepEqual(
    resolvePlaylistTracks(playlist(ids), library).tracks.map((t) => t.id),
    ['old', 'mid', 'new'],
  );
});

test('playlist chronological: undated/invalid dates keep relative order after dated tracks', () => {
  const ids = chronologicalTrackIds([
    { id: 'undated-a' },
    { id: 'dated', publishedAt: '2025-01-01' },
    { id: 'bad-date', publishedAt: 'not-a-date' },
    { id: 'undated-b', publishedAt: '' },
    { id: 'dated', publishedAt: '2020-01-01' }, // duplicate id: first wins
  ]);
  assert.deepEqual(ids, ['dated', 'undated-a', 'bad-date', 'undated-b']);
});

test('playlist resolve: duplicates deduped (first wins), missing ids dropped and reported', () => {
  const library = [track('a'), track('b'), track('c')];
  const resolved = resolvePlaylistTracks(
    playlist(['b', 'gone', 'a', 'b', 'also-gone', 'a']),
    library,
  );
  assert.deepEqual(resolved.tracks.map((t) => t.id), ['b', 'a']);
  assert.deepEqual(resolved.missingIds, ['gone', 'also-gone']);
});

test('playlist resolve: track objects pass through (downloaded local uri kept in queue)', () => {
  const downloaded: Track = { ...track('a'), uri: 'file:///library/a.mp3', source: 'local' };
  const resolved = resolvePlaylistTracks(playlist(['a']), [downloaded]);
  assert.equal(resolved.tracks[0], downloaded);
});

test('playlist tap: start index is the track position in the full playlist queue', () => {
  const library = [track('a'), track('b'), track('c')];
  const { tracks } = resolvePlaylistTracks(playlist(['c', 'missing', 'a', 'b']), library);
  assert.deepEqual(tracks.map((t) => t.id), ['c', 'a', 'b']);
  assert.equal(playlistStartIndex(tracks, 'a'), 1);
  assert.equal(playlistStartIndex(tracks, 'missing'), -1);
});

test('playlist resolve: empty playlist and empty library resolve empty, no throw', () => {
  assert.deepEqual(resolvePlaylistTracks(playlist([]), [track('a')]).tracks, []);
  const resolved = resolvePlaylistTracks(playlist(['a']), []);
  assert.deepEqual(resolved.tracks, []);
  assert.deepEqual(resolved.missingIds, ['a']);
  assert.deepEqual(resolvePlaylists([], [track('a')]), []);
});

test('dedupeTrackIds: order preserved, empties and non-strings dropped', () => {
  assert.deepEqual(dedupeTrackIds(['b', '', 'a', 'b', 7, null, 'a']), ['b', 'a']);
});

test('sanitizePlaylists: dedupes trackIds, drops unknown ids, keeps order and metadata', () => {
  const out = sanitizePlaylists(
    [{
      id: 'pl-1', title: '  Playlist One  ', description: 'Desc',
      trackIds: ['b', 'unknown', 'a', 'b'],
      sourceUrl: 'https://example.test/pl', updatedAt: '2026-01-02',
    }],
    ['a', 'b'],
  );
  assert.deepEqual(out, [{
    id: 'pl-1', title: 'Playlist One', description: 'Desc',
    trackIds: ['b', 'a'], sourceUrl: 'https://example.test/pl', updatedAt: '2026-01-02',
  }]);
});

test('sanitizePlaylists: invalid entries dropped, duplicate playlist id keeps first', () => {
  const out = sanitizePlaylists([
    null, 'nope', { id: '', title: 'No id', trackIds: [] },
    { id: 'x', title: '', trackIds: [] },
    { id: 'x', title: 'First', trackIds: 'a' },
    { id: 'x', title: 'First', trackIds: ['a'] },
    { id: 'x', title: 'Second', trackIds: ['a'] },
    { id: 'y', title: 'Bad meta', trackIds: [], sourceUrl: 'javascript:alert(1)', updatedAt: 'soon' },
  ], ['a']);
  assert.deepEqual(out.map((p) => [p.id, p.title]), [['x', 'First'], ['y', 'Bad meta']]);
  assert.equal(out[1]!.sourceUrl, undefined);
  assert.equal(out[1]!.updatedAt, undefined);
  assert.deepEqual(sanitizePlaylists(undefined), []);
  assert.deepEqual(sanitizePlaylists({ playlists: [] }), []);
});

test('validatePlaylists (PUT): structural problems fail, unknown/duplicate trackIds sanitize', () => {
  assert.equal(validatePlaylists('nope').ok, false);
  assert.equal(validatePlaylists([{ id: 'x', trackIds: [] }]).ok, false); // no title
  assert.equal(validatePlaylists([{ id: 'x', title: 'X', trackIds: [7] }]).ok, false);
  assert.equal(validatePlaylists([
    { id: 'x', title: 'X', trackIds: [] },
    { id: 'x', title: 'Again', trackIds: [] },
  ]).ok, false);
  assert.equal(validatePlaylists([
    { id: 'x', title: 'X', trackIds: [], sourceUrl: 'ftp://example.test/x' },
  ]).ok, false);
  const ok = validatePlaylists(
    [{ id: 'x', title: 'X', trackIds: ['b', 'unknown', 'b', 'a'], description: '' }],
    ['a', 'b'],
  );
  assert.deepEqual(ok, {
    ok: true,
    playlists: [{ id: 'x', title: 'X', trackIds: ['b', 'a'] }],
  });
  assert.deepEqual(validatePlaylists([]), { ok: true, playlists: [] });
});

test('track provenance: only well-formed sourceId/sourceUrl/publishedAt survive', () => {
  assert.deepEqual(
    sanitizeTrackSourceMeta({
      sourceId: ' src-1 ', sourceUrl: 'https://example.test/t', publishedAt: '2025-03-04',
    }),
    { sourceId: 'src-1', sourceUrl: 'https://example.test/t', publishedAt: '2025-03-04' },
  );
  assert.deepEqual(
    sanitizeTrackSourceMeta({ sourceId: 7, sourceUrl: 'file:///etc/passwd', publishedAt: 'March 4' }),
    {},
  );
  assert.deepEqual(sanitizeTrackSourceMeta(null), {});
});

test('formatPublishedDate: UTC date, no timezone day-shift, invalid is null', () => {
  assert.equal(formatPublishedDate('2026-01-05'), 'Jan 5, 2026');
  assert.equal(formatPublishedDate('2026-12-31T23:30:00Z'), 'Dec 31, 2026');
  assert.equal(formatPublishedDate('garbage'), null);
  assert.equal(formatPublishedDate(undefined), null);
});
