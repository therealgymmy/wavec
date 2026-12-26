import { Directory, File, Paths } from 'expo-file-system';
import {
  artworkCacheFileName,
  artworkHash,
  cacheFileMatchesUrl,
  canonicalArtworkUrl,
  isProbablyImageBytes,
  parseArtworkCacheFileName,
  selectArtworkPruneVictims,
  type ArtworkCacheEntry,
} from './logic/artworkCache';

/**
 * Persistent on-disk artwork cache (the owner Dec 20, 2026). Files live
 * in Documents/artwork-cache-v1 (not Paths.cache — iOS may purge the
 * cache directory; Documents survives until the app is deleted).
 * Keyed by stable identity, never by expiring signed URL: see
 * src/logic/artworkCache.ts. The directory is scanned once at module
 * load so the first render can paint cached art synchronously,
 * before any manifest/feed network round-trip.
 */

const MAX_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_ARTWORK_BYTES = 15 * 1024 * 1024;
const MIN_ARTWORK_BYTES = 512;
const MAX_CONCURRENT_DOWNLOADS = 3;

function cacheDir(): Directory {
  return new Directory(Paths.document, 'artwork-cache-v1');
}

function ensureCacheDir(): Directory {
  const dir = cacheDir();
  try {
    if (!dir.exists) dir.create({ intermediates: true });
  } catch {
    // Already exists (race) — fine.
  }
  return dir;
}

/** identityHash -> file name, from the one-time directory scan. */
const index = new Map<string, string>();
let scanned = false;

function scanIndex(): void {
  if (scanned) return;
  scanned = true;
  try {
    const dir = cacheDir();
    if (!dir.exists) return;
    for (const entry of dir.list()) {
      if (entry instanceof Directory) continue;
      const parsed = parseArtworkCacheFileName(entry.name);
      if (parsed && entry.size >= MIN_ARTWORK_BYTES) {
        index.set(parsed.identityHash, entry.name);
      }
    }
  } catch {
    // Unreadable cache dir = empty cache; downloads will refill it.
  }
}
scanIndex();

/** Synchronous cached file URI for an identity, or null. Safe during
 *  render: one Map lookup + one exists check, never throws. */
export function cachedArtworkUriSync(cacheId: string | undefined): string | null {
  if (!cacheId) return null;
  try {
    const name = index.get(artworkHash(cacheId));
    if (!name) return null;
    const file = new File(cacheDir(), name);
    return file.exists && file.size >= MIN_ARTWORK_BYTES ? file.uri : null;
  } catch {
    return null;
  }
}

const inFlight = new Map<string, Promise<string | null>>();
let activeDownloads = 0;
const waiters: Array<() => void> = [];

async function withDownloadSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  activeDownloads++;
  try {
    return await run();
  } finally {
    activeDownloads--;
    waiters.shift()?.();
  }
}

/**
 * Ensure this artwork is on disk; resolves to the local file URI or
 * null (offline / bad response — caller keeps its placeholder and a
 * later launch retries). Deduped per identity, concurrency-capped,
 * and a no-op network-wise when the cached file already matches the
 * unsigned URL (re-signed URLs hit).
 */
export function ensureArtworkCached(
  cacheId: string,
  remoteUrl: string | undefined,
): Promise<string | null> {
  const existing = cachedArtworkUriSync(cacheId);
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl)) {
    return Promise.resolve(existing);
  }
  const identityHash = artworkHash(cacheId);
  const currentName = index.get(identityHash);
  if (existing && currentName && cacheFileMatchesUrl(currentName, remoteUrl)) {
    return Promise.resolve(existing);
  }
  const pending = inFlight.get(identityHash);
  if (pending) return pending;
  const task = withDownloadSlot(async (): Promise<string | null> => {
    try {
      const dir = ensureCacheDir();
      const fileName = artworkCacheFileName(cacheId, remoteUrl);
      const dest = new File(dir, fileName);
      if (dest.exists && dest.size >= MIN_ARTWORK_BYTES) {
        index.set(identityHash, fileName);
        return dest.uri;
      }
      // Download to a temp name first: a killed/partial download must
      // never masquerade as cached artwork on the next launch.
      const tmp = new File(dir, `.tmp-${fileName}`);
      try {
        if (tmp.exists) tmp.delete();
      } catch { /* stale temp cleanup is best-effort */ }
      await File.downloadFileAsync(canonicalArtworkUrl(remoteUrl), tmp, { idempotent: true });
      if (!tmp.exists || tmp.size < MIN_ARTWORK_BYTES || tmp.size > MAX_ARTWORK_BYTES) {
        try { tmp.delete(); } catch { /* ignore */ }
        return existing;
      }
      const handle = tmp.open();
      let head: Uint8Array;
      try {
        head = handle.readBytesSync(16);
      } finally {
        handle.close();
      }
      if (!isProbablyImageBytes(head)) {
        try { tmp.delete(); } catch { /* ignore */ }
        return existing;
      }
      try {
        if (dest.exists) dest.delete();
      } catch { /* overwrite below is idempotent */ }
      tmp.moveSync(dest, { overwrite: true });
      // Replaced artwork: drop the previous file for this identity.
      const previousName = index.get(identityHash);
      if (previousName && previousName !== fileName) {
        try {
          const previous = new File(dir, previousName);
          if (previous.exists) previous.delete();
        } catch { /* prune will collect it */ }
      }
      index.set(identityHash, fileName);
      return dest.uri;
    } catch {
      // Offline / expired signature / server error: keep whatever we
      // had (possibly stale art, which beats a placeholder).
      return existing;
    } finally {
      inFlight.delete(identityHash);
    }
  });
  inFlight.set(identityHash, task);
  return task;
}

export interface ArtworkPrefetchItem {
  cacheId: string;
  remoteUrl?: string;
}

/** Warm the cache for a whole library/show list (fire-and-forget
 *  from load paths), then prune to the size cap protecting the
 *  just-prefetched set. */
export async function prefetchArtwork(items: ArtworkPrefetchItem[]): Promise<void> {
  const seen = new Set<string>();
  const jobs: Promise<string | null>[] = [];
  for (const item of items) {
    if (!item.remoteUrl || seen.has(item.cacheId)) continue;
    seen.add(item.cacheId);
    jobs.push(ensureArtworkCached(item.cacheId, item.remoteUrl));
  }
  await Promise.allSettled(jobs);
  pruneArtworkCache(seen);
}

export function pruneArtworkCache(protectedCacheIds?: ReadonlySet<string>): void {
  try {
    const dir = cacheDir();
    if (!dir.exists) return;
    const protectedNames = new Set<string>();
    for (const cacheId of protectedCacheIds ?? []) {
      const name = index.get(artworkHash(cacheId));
      if (name) protectedNames.add(name);
    }
    const entries: ArtworkCacheEntry[] = [];
    for (const entry of dir.list()) {
      if (entry instanceof Directory) continue;
      if (entry.name.startsWith('.tmp-')) {
        // Leftover from a killed download; never valid artwork.
        try { entry.delete(); } catch { /* ignore */ }
        continue;
      }
      if (!parseArtworkCacheFileName(entry.name)) continue;
      entries.push({
        name: entry.name,
        size: entry.size,
        modificationTime: entry.lastModified,
      });
    }
    for (const victim of selectArtworkPruneVictims(entries, MAX_CACHE_BYTES, protectedNames)) {
      try {
        const file = new File(dir, victim);
        if (file.exists) file.delete();
        const parsed = parseArtworkCacheFileName(victim);
        if (parsed && index.get(parsed.identityHash) === victim) {
          index.delete(parsed.identityHash);
        }
      } catch { /* best-effort */ }
    }
  } catch {
    // Prune failure must never break playback/UI.
  }
}
