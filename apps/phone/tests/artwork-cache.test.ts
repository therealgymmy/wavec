// Artwork disk-cache regression tests (the owner Dec 20, 2026: pictures
// reload from the internet every launch, missing on poor data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  artworkCacheFileName,
  cacheFileMatchesUrl,
  canonicalArtworkUrl,
  isProbablyImageBytes,
  musicArtworkCacheId,
  parseArtworkCacheFileName,
  podcastEpisodeArtworkCacheId,
  podcastShowArtworkCacheId,
  selectArtworkPruneVictims,
  unsignedArtworkUrl,
} from '../src/logic/artworkCache.ts';

test('artwork-cache regression: re-signed URL is a cache hit, not a re-download', () => {
  const cacheId = musicArtworkCacheId({ id: 'track-1' });
  const first = 'https://music.example.com/v2/media/artwork/a.jpg?pid=p1&exp=111&sig=AAA';
  const resigned = 'https://music.example.com/v2/media/artwork/a.jpg?pid=p1&exp=999&sig=BBB';
  const fileName = artworkCacheFileName(cacheId, first);
  assert.equal(artworkCacheFileName(cacheId, resigned), fileName);
  assert.equal(cacheFileMatchesUrl(fileName, resigned), true);
});

test('artwork-cache: replaced artwork at same identity changes fingerprint', () => {
  const cacheId = musicArtworkCacheId({ id: 'track-1' });
  const oldName = artworkCacheFileName(cacheId, 'https://x/v2/media/artwork/a.jpg?sig=1');
  const newName = artworkCacheFileName(cacheId, 'https://x/v2/media/artwork/b.jpg?sig=2');
  assert.notEqual(newName, oldName);
  // Same identity hash prefix: startup scan finds it with no URL at all
  // (restored queue, signed URL stripped) and paints it immediately.
  assert.equal(parseArtworkCacheFileName(oldName)?.identityHash,
    parseArtworkCacheFileName(newName)?.identityHash);
  assert.equal(cacheFileMatchesUrl(oldName, 'https://x/v2/media/artwork/b.jpg?sig=2'), false);
});

test('artwork-cache: identities are stable and distinct per track/show/episode', () => {
  assert.equal(musicArtworkCacheId({ id: 'a' }), 'music:a');
  assert.notEqual(
    artworkCacheFileName(musicArtworkCacheId({ id: 'a' }), 'https://x/art.jpg'),
    artworkCacheFileName(musicArtworkCacheId({ id: 'b' }), 'https://x/art.jpg'),
  );
  assert.notEqual(podcastShowArtworkCacheId({ id: 's' }), podcastEpisodeArtworkCacheId({ id: 's' }));
});

test('artwork-cache: Apple size variants share one file, download canonicalizes to 600', () => {
  const cacheId = podcastShowArtworkCacheId({ id: 'show-1' });
  const tile = 'https://is1-ssl.mzstatic.com/image/thumb/Podcasts/x/200x200bb.jpg';
  const hero = 'https://is1-ssl.mzstatic.com/image/thumb/Podcasts/x/600x600bb.jpg';
  assert.equal(artworkCacheFileName(cacheId, tile), artworkCacheFileName(cacheId, hero));
  assert.equal(canonicalArtworkUrl(tile), hero);
});

test('artwork-cache: unsigned URL strips volatile params, keeps meaningful ones', () => {
  assert.equal(
    unsignedArtworkUrl('https://cdn.example/art.jpg?sig=zzz&exp=1&w=600'),
    'https://cdn.example/art.jpg?w=600',
  );
  assert.equal(unsignedArtworkUrl('https://cdn.example/art.jpg'), 'https://cdn.example/art.jpg');
});

test('artwork-cache: prune is oldest-first, respects cap and protected set', () => {
  const entries = [
    { name: 'new.jpg', size: 60, modificationTime: 300 },
    { name: 'old.jpg', size: 60, modificationTime: 100 },
    { name: 'mid.jpg', size: 60, modificationTime: 200 },
  ];
  assert.deepEqual(selectArtworkPruneVictims(entries, 200, new Set()), []);
  assert.deepEqual(selectArtworkPruneVictims(entries, 120, new Set()), ['old.jpg']);
  assert.deepEqual(
    selectArtworkPruneVictims(entries, 60, new Set(['old.jpg'])),
    ['mid.jpg', 'new.jpg'],
  );
});

test('artwork-cache: magic-byte sniff rejects HTML error pages', () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const html = new TextEncoder().encode('<!DOCTYPE html><title>403</title>');
  assert.equal(isProbablyImageBytes(jpeg), true);
  assert.equal(isProbablyImageBytes(png), true);
  assert.equal(isProbablyImageBytes(html), false);
  assert.equal(isProbablyImageBytes(new Uint8Array([1, 2, 3])), false);
});

test('artwork-cache: temp/foreign files never parse as cache entries', () => {
  assert.equal(parseArtworkCacheFileName('.tmp-abc.jpg'), null);
  assert.equal(parseArtworkCacheFileName('library-index.json'), null);
  const name = artworkCacheFileName('music:x', 'https://x/art.png?sig=1');
  assert.ok(name.endsWith('.png'));
  assert.ok(parseArtworkCacheFileName(name));
});
