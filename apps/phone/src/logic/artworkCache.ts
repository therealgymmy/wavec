/**
 * Persistent artwork cache keys (the owner Dec 20, 2026: pictures reload
 * from the internet every launch and often never arrive on poor
 * data). Root cause: every artwork render pointed RN Image at a
 * remote URL — music art at a signed URL that is re-minted (new
 * signature) on every manifest fetch and never persisted, podcast
 * art at publisher URLs. RN's own image cache is keyed by URL, so a
 * fresh signature is a guaranteed miss.
 *
 * Fix shape: cache files on disk keyed by STABLE identity (track id /
 * show id / episode id), never by the expiring URL. The filename also
 * carries a fingerprint of the unsigned URL so replaced artwork is
 * detected and re-downloaded, while a re-signed URL for the same art
 * is a cache hit. Pure logic here; file IO in src/artworkCache.ts.
 */

const VOLATILE_PARAMS = new Set([
  'sig', 'signature', 'exp', 'expires', 'pid', 'token', 'auth',
  'x-amz-signature', 'x-amz-expires', 'x-amz-date', 'x-amz-credential',
  'x-amz-security-token', 'x-goog-signature', 'x-goog-expires',
]);

/** URL with expiring-signature params removed and Apple size variants
 *  normalized, so the same artwork always fingerprints identically. */
export function unsignedArtworkUrl(url: string): string {
  let out = url.trim();
  // Apple CDN size segment: 200x200bb / 300x300bb / 600x600bb are the
  // same artwork at different sizes — one cache file serves all.
  out = out.replace(/\/\d+x\d+bb\.(jpg|jpeg|png)/i, '/600x600bb.$1');
  const q = out.indexOf('?');
  if (q < 0) return out;
  const base = out.slice(0, q);
  const kept = out
    .slice(q + 1)
    .split('&')
    .filter((pair) => {
      const name = pair.split('=')[0]?.toLowerCase() ?? '';
      return name.length > 0 && !VOLATILE_PARAMS.has(name);
    })
    .sort();
  return kept.length > 0 ? `${base}?${kept.join('&')}` : base;
}

/** Download URL for caching: Apple size variants upgraded to 600px so
 *  a tile-sized first download never serves the player hero. */
export function canonicalArtworkUrl(url: string): string {
  return url.replace(/\/\d+x\d+bb\.(jpg|jpeg|png)/i, '/600x600bb.$1');
}

function hash32(input: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0; // FNV prime
    h = ((h << 13) | (h >>> 19)) >>> 0;
  }
  return h >>> 0;
}

/** 64-bit-ish hex hash (two independent 32-bit lanes). */
export function artworkHash(input: string): string {
  const a = hash32(input, 0x811c9dc5);
  const b = hash32(input.split('').reverse().join(''), 0x01000193);
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

export function artworkExtension(url: string | undefined): string {
  const path = (url ?? '').split(/[?#]/)[0] ?? '';
  const m = path.match(/\.(jpe?g|png|webp|gif|avif|heic)$/i);
  if (!m) return 'jpg';
  const ext = m[1]!.toLowerCase();
  return ext === 'jpeg' ? 'jpg' : ext;
}

/** Stable cache identity for a music track: the track id, so a
 *  restored queue (artworkKey known, signed URL stripped) still hits. */
export function musicArtworkCacheId(track: { id: string }): string {
  return `music:${track.id}`;
}
export function podcastShowArtworkCacheId(show: { id: string }): string {
  return `podcast-show:${show.id}`;
}
export function podcastEpisodeArtworkCacheId(episode: { id: string }): string {
  return `podcast-episode:${episode.id}`;
}

/**
 * Cache filename: `<identityHash>-<urlFingerprint>.<ext>`. Identity
 * hash is the lookup key (scanned from the directory at startup, so
 * restored tracks render cached art before any network), fingerprint
 * detects replaced artwork at the same identity.
 */
export function artworkCacheFileName(cacheId: string, remoteUrl: string): string {
  const identity = artworkHash(cacheId);
  const fingerprint = artworkHash(unsignedArtworkUrl(remoteUrl)).slice(0, 12);
  return `${identity}-${fingerprint}.${artworkExtension(remoteUrl)}`;
}

export interface ParsedCacheFileName {
  identityHash: string;
  fingerprint: string;
  ext: string;
}

export function parseArtworkCacheFileName(name: string): ParsedCacheFileName | null {
  const m = name.match(/^([0-9a-f]{16})-([0-9a-f]{12})\.([a-z0-9]+)$/);
  if (!m) return null;
  return { identityHash: m[1]!, fingerprint: m[2]!, ext: m[3]! };
}

/** True when an on-disk file already holds this exact artwork. */
export function cacheFileMatchesUrl(fileName: string, remoteUrl: string): boolean {
  const parsed = parseArtworkCacheFileName(fileName);
  if (!parsed) return false;
  return parsed.fingerprint === artworkHash(unsignedArtworkUrl(remoteUrl)).slice(0, 12);
}

export interface ArtworkCacheEntry {
  name: string;
  size: number;
  modificationTime: number | null;
}

/** Oldest-first victims until total size fits the cap. Protected
 *  names (current library/shows) are never pruned. */
export function selectArtworkPruneVictims(
  entries: ArtworkCacheEntry[],
  capBytes: number,
  protectedNames: ReadonlySet<string>,
): string[] {
  let total = entries.reduce((sum, e) => sum + Math.max(0, e.size), 0);
  if (total <= capBytes) return [];
  const victims: string[] = [];
  const oldestFirst = [...entries].sort(
    (a, b) => (a.modificationTime ?? 0) - (b.modificationTime ?? 0),
  );
  for (const entry of oldestFirst) {
    if (total <= capBytes) break;
    if (protectedNames.has(entry.name)) continue;
    victims.push(entry.name);
    total -= Math.max(0, entry.size);
  }
  return victims;
}

/** Magic-byte sniff so an HTML error page never becomes "artwork". */
export function isProbablyImageBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const [a, b, c, d] = [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
  if (a === 0xff && b === 0xd8 && c === 0xff) return true; // JPEG
  if (a === 0x89 && b === 0x50 && c === 0x4e && d === 0x47) return true; // PNG
  if (a === 0x47 && b === 0x49 && c === 0x46 && d === 0x38) return true; // GIF8
  // RIFF....WEBP
  if (a === 0x52 && b === 0x49 && c === 0x46 && d === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true;
  // ISO-BMFF (avif/heic): ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  return false;
}
