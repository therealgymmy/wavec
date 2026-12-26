import { Directory, File, Paths } from 'expo-file-system';
import { recentItems } from '../logic/recency';

/**
 * Podcasts — deliberately a separate universe from music.
 * Music: Track[] queues via the paired backend/R2. Podcasts:
 * PodcastShow / PodcastEpisode, RSS fetched directly from the publisher,
 * episodes downloaded directly from the publisher CDN. Only the small
 * state document (subscriptions/played/progress) syncs via the backend;
 * episode files never do. The branded id types + separate player make
 * mixing a podcast episode into a music playlist a type error.
 */

/** SSRF guard for publisher URLs: feed/transcript URLs can arrive via
 *  synced state from another device, so fetching must never probe the
 *  home LAN or cloud metadata endpoints. Only credential-free http(s)
 *  to public hostnames; literal private/loopback/link-local IPs and
 *  *.local names are refused. (DNS rebinding to a public name is out
 *  of scope for a phone RSS client; redirects are followed by fetch.) */
export function isSafePublisherUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224) return false;
  }
  if (host.startsWith('[') || host.includes(':')) return false; // no literal IPv6 feeds
  return host.includes('.');
}

/** Read a response body as text with a hard cap (feeds/transcripts are
 *  untrusted input; an unbounded body must not OOM the app). */
async function readTextCapped(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get('Content-Length') ?? 0);
  if (declared > maxBytes) throw new Error('response-too-large');
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('response-too-large');
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { buf.set(c, offset); offset += c.byteLength; }
  return new TextDecoder().decode(buf);
}

export type PodcastShowId = string & { readonly __brand: 'PodcastShowId' };
export type PodcastEpisodeId = string & { readonly __brand: 'PodcastEpisodeId' };

export interface PodcastShow {
  id: PodcastShowId;
  title: string;
  author: string;
  feedUrl: string;
  artworkUrl?: string;
  appleCollectionId?: number;
  lastCheckedAt?: string;
  /** Episode ids seen at last check; anything newer is "new". */
  seenEpisodeIds: string[];
}

export interface PodcastEpisode {
  id: PodcastEpisodeId;
  showId: PodcastShowId;
  title: string;
  publishedAt: string;
  durationSec?: number;
  audioUrl: string;
  artworkUrl?: string;
  description?: string;
  sizeBytes?: number;
  /** podcast:transcript tag (timed VTT/SRT/JSON) when the feed carries one.
   * Only some feeds publish timed transcripts. */
  transcriptUrl?: string;
  transcriptType?: string;
}

export interface TranscriptLine {
  startSec: number;
  speaker: string;
  text: string;
}

export interface PodcastState {
  shows: PodcastShow[];
  /** Last episode opened, for Continue listening on the Podcasts world. */
  lastPlayed?: { showId: string; episode: PodcastEpisode } | null;
  /** episodeId -> local file name in podcasts/ */
  downloads: Record<string, string>;
  /** episodeId -> resume position seconds */
  progress: Record<string, number>;
  /** episodeIds marked played (swipe toggle / auto near-end) */
  playedIds?: string[];
  /** seed shows already merged once (so unsubscribe sticks) */
  mergedSeedIds?: string[];
  speed: number;
}

export const EMPTY_PODCAST_STATE: PodcastState = {
  shows: [],
  downloads: {},
  progress: {},
  speed: 1,
};

/**
 * No bundled seed shows. The open-source app ships empty: shows arrive by
 * search/RSS add (local-only) or by podcast-state sync from the owner's
 * backend after pairing. Personal subscriptions are user data, never
 * repo content.
 */
export const SEED_SHOWS: PodcastShow[] = [];

// ---- persistence -----------------------------------------------------------

function stateFile(): File {
  return new File(Paths.document, 'podcast-state.json');
}
function podcastDir(): Directory {
  const dir = new Directory(Paths.document, 'podcasts');
  try {
    if (!dir.exists) dir.create({ intermediates: true });
  } catch {
    /* exists */
  }
  return dir;
}

export async function loadPodcastState(): Promise<PodcastState> {
  try {
    const f = stateFile();
    if (!f.exists) return { ...EMPTY_PODCAST_STATE };
    const parsed = JSON.parse(await f.text()) as Partial<PodcastState>;
    return {
      shows: Array.isArray(parsed.shows) ? (parsed.shows as PodcastShow[]) : [],
      playedIds: Array.isArray(parsed.playedIds) ? parsed.playedIds : [],
      mergedSeedIds: Array.isArray(parsed.mergedSeedIds) ? parsed.mergedSeedIds : [],
      downloads: parsed.downloads ?? {},
      progress: parsed.progress ?? {},
      speed: typeof parsed.speed === 'number' ? parsed.speed : 1,
      lastPlayed: parsed.lastPlayed ?? null,
    };
  } catch {
    return { ...EMPTY_PODCAST_STATE };
  }
}

export async function savePodcastState(state: PodcastState): Promise<void> {
  const f = stateFile();
  if (!f.exists) f.create({ intermediates: true });
  await f.write(JSON.stringify(state));
}

// Episode cache: latest episodes per show, persisted so library/show
// screens render instantly on launch instead of waiting on every feed.
// Trimmed descriptions keep the file small; refresh replaces in place.
export type EpisodeCache = Record<string, PodcastEpisode[]>;
export async function loadEpisodeCache(): Promise<EpisodeCache> {
  try {
    const f = new File(Paths.document, 'podcast-episodes.json');
    if (!f.exists) return {};
    const parsed = JSON.parse(await f.text()) as EpisodeCache;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}
export async function saveEpisodeCache(cache: EpisodeCache): Promise<void> {
  try {
    const trimmed: EpisodeCache = {};
    for (const [id, eps] of Object.entries(cache)) {
      trimmed[id] = eps.slice(0, 40).map((e) => ({ ...e, description: e.description?.slice(0, 240) }));
    }
    const f = new File(Paths.document, 'podcast-episodes.json');
    if (!f.exists) f.create({ intermediates: true });
    await f.write(JSON.stringify(trimmed));
  } catch { /* cache is best-effort */ }
}

/**
 * Recent episodes across ALL shows, reverse chronological, capped per
 * show so one prolific/daily feed cannot fill the list. Future-dated items clamp to now so a
 * feed with bogus future pubDates cannot pin itself on top.
 */
export const RECENT_PER_SHOW_CAP = 3;
/** Recent episodes: only the most recent two weeks. */
export const RECENT_RECENT_DAYS=14;

export function recentEpisodes(
  episodesByShow: EpisodeCache,
  limit = 30,
  perShowCap = RECENT_PER_SHOW_CAP,
  now = Date.now(),
): PodcastEpisode[] {
  return recentItems(episodesByShow, now, RECENT_RECENT_DAYS, limit, perShowCap);
}

/** Apple artwork URLs carry a size segment; grid tiles need 300px, not 600. */
export function thumbUrl(url: string | undefined, size = 300): string | undefined {
  if (!url) return url;
  return url.replace(/\/\d+x\d+bb\.(jpg|png|jpeg)/i, `/${size}x${size}bb.$1`);
}

export function downloadedEpisodeUri(state: PodcastState, episodeId: string): string | null {
  const fileName = state.downloads[episodeId];
  if (!fileName) return null;
  try {
    const f = new File(podcastDir(), fileName);
    return f.exists ? f.uri : null;
  } catch {
    return null;
  }
}

/** Download an episode directly from the publisher CDN. No Cloudflare. */
export async function downloadEpisode(episode: PodcastEpisode): Promise<string> {
  const extMatch = episode.audioUrl.match(/\.(mp3|m4a|aac|ogg)(?:\?|$)/i);
  const ext = extMatch ? `.${extMatch[1]?.toLowerCase()}` : '.mp3';
  const base = episode.id.replace(/[^a-z0-9-_]+/gi, '-').slice(0, 80) || 'episode';
  const fileName = `${base}${ext}`;
  const dest = new File(podcastDir(), fileName);
  await File.downloadFileAsync(episode.audioUrl, dest, { idempotent: true });
  return fileName;
}

export function deleteEpisodeDownload(state: PodcastState, episodeId: string): void {
  const fileName = state.downloads[episodeId];
  if (!fileName) return;
  try {
    const f = new File(podcastDir(), fileName);
    if (f.exists) f.delete();
  } catch {
    /* best effort */
  }
}

// ---- RSS parsing (hand-rolled; feeds are regular enough) -------------------

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .trim();
}

// indexOf-based tag extraction: constructing a RegExp per call and
// scanning multi-KB item blocks (content:encoded) was half the parse
// cost on 54 MB of feeds (Dec 19 2026 perf fix).
function tag(block: string, name: string): string | undefined {
  const open = `<${name}`;
  let i = block.indexOf(open);
  if (i < 0) i = block.toLowerCase().indexOf(open.toLowerCase());
  if (i < 0) return undefined;
  const gt = block.indexOf('>', i);
  if (gt < 0 || block[gt - 1] === '/') return undefined;
  const close = block.indexOf(`</${name}>`, gt);
  if (close < 0) return undefined;
  return decodeEntities(block.slice(gt + 1, close));
}

function attr(block: string, tagName: string, attrName: string): string | undefined {
  const i = block.indexOf(`<${tagName}`);
  if (i < 0) return undefined;
  const gt = block.indexOf('>', i);
  const seg = block.slice(i, gt >= 0 ? gt : i + 2000);
  const m = seg.match(new RegExp(`\\b${attrName}="([^"]*)"`, 'i'));
  return m?.[1] ? decodeEntities(m[1]) : undefined;
}

function parseDuration(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parts = raw.split(':').map(Number);
  if (parts.some(Number.isNaN)) return undefined;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

export function stripHtml(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export interface ParsedFeed {
  title: string;
  author: string;
  artworkUrl?: string;
  episodes: PodcastEpisode[];
}

export function parseFeed(xml: string, showId: PodcastShowId): ParsedFeed {
  const channelEnd = xml.indexOf('<item');
  const head = channelEnd >= 0 ? xml.slice(0, channelEnd) : xml;
  const title = tag(head, 'title') ?? 'Untitled podcast';
  const author = tag(head, 'itunes:author') ?? tag(head, 'author') ?? '';
  const artworkUrl = attr(head, 'itunes:image', 'href') ?? tag(head, 'url');
  // PERF (Dec 19 2026, User report: "clicking any button takes forever"):
  // 25 feeds = 54 MB / 12,785 items; regex-parsing every item of every
  // feed on launch blocked the JS thread for seconds (1.25s desktop
  // Node, several x that on Hermes). We only ever show the newest
  // ~100, so locate item boundaries with indexOf (cheap), detect feed
  // order from first/last pubDate, and parse only a 120-item window
  // from the newest end.
  const starts: number[] = [];
  for (let i = xml.indexOf('<item'); i >= 0; i = xml.indexOf('<item', i + 5)) starts.push(i);
  const pubAt = (start: number): number => {
    const m = xml.slice(start, start + 4000).match(/<pubDate>([^<]+)<\/pubDate>/i);
    const t = m?.[1] ? Date.parse(m[1]) : NaN;
    return Number.isNaN(t) ? 0 : t;
  };
  const WINDOW = 120;
  let windowStarts = starts;
  if (starts.length > WINDOW) {
    const first = pubAt(starts[0] ?? 0);
    const last = pubAt(starts[starts.length - 1] ?? 0);
    windowStarts = last > first ? starts.slice(-WINDOW) : starts.slice(0, WINDOW);
  }
  const episodes: PodcastEpisode[] = [];
  for (const start of windowStarts) {
    const end = xml.indexOf('</item>', start);
    const block = xml.slice(start, Math.min(end >= 0 ? end : start + 20000, start + 20000));
    const audioUrl = attr(block, 'enclosure', 'url');
    if (!audioUrl) continue;
    const guid = tag(block, 'guid') ?? audioUrl;
    const pub = tag(block, 'pubDate');
    const desc = tag(block, 'description') ?? tag(block, 'itunes:summary');
    episodes.push({
      id: `ep-${showId}-${guid}`.slice(0, 200) as PodcastEpisodeId,
      showId,
      title: tag(block, 'title') ?? 'Untitled episode',
      publishedAt: pub ? new Date(pub).toISOString() : new Date(0).toISOString(),
      durationSec: parseDuration(tag(block, 'itunes:duration')),
      audioUrl,
      artworkUrl: attr(block, 'itunes:image', 'href') ?? artworkUrl,
      description: desc ? stripHtml(desc.slice(0, 3000)).slice(0, 600) : undefined,
      sizeBytes: Number(attr(block, 'enclosure', 'length')) || undefined,
      transcriptUrl: attr(block, 'podcast:transcript', 'url'),
      transcriptType: attr(block, 'podcast:transcript', 'type'),
    });
  }
  episodes.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return { title, author, artworkUrl, episodes: episodes.slice(0, 100) };
}

/** Fetch + parse a feed directly from the publisher. */
export async function fetchFeed(show: PodcastShow): Promise<ParsedFeed> {
  if (!isSafePublisherUrl(show.feedUrl)) throw new Error('Feed URL is not a public http(s) address.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(show.feedUrl, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'WaveC/0.1 (podcast client)' },
    });
    if (!res.ok) throw new Error(`Feed request failed (${res.status})`);
    return parseFeed(await readTextCapped(res, 8 * 1024 * 1024), show.id);
  } finally {
    clearTimeout(timer);
  }
}

// ---- discovery: iTunes Search API (no key, feedUrl included) ---------------

export interface PodcastSearchResult {
  collectionId: number;
  title: string;
  author: string;
  feedUrl: string;
  artworkUrl?: string;
  episodeCount?: number;
}

export async function searchPodcasts(term: string): Promise<PodcastSearchResult[]> {
  const res = await fetch(
    `https://itunes.apple.com/search?media=podcast&limit=25&term=${encodeURIComponent(term)}`,
  );
  if (!res.ok) throw new Error(`Search failed (${res.status})`);
  const data = (await res.json()) as { results?: Record<string, unknown>[] };
  return (data.results ?? [])
    .filter((r) => typeof r.feedUrl === 'string' && r.feedUrl)
    .map((r) => ({
      collectionId: Number(r.collectionId),
      title: String(r.collectionName ?? 'Untitled'),
      author: String(r.artistName ?? ''),
      feedUrl: String(r.feedUrl),
      artworkUrl: typeof r.artworkUrl600 === 'string' ? r.artworkUrl600 : undefined,
      episodeCount: typeof r.trackCount === 'number' ? r.trackCount : undefined,
    }));
}

/** Resolve a pasted Apple Podcasts link / RSS URL to a feed. */
export async function resolvePastedLink(input: string): Promise<PodcastSearchResult> {
  const trimmed = input.trim();
  const appleId = trimmed.match(/podcasts\.apple\.com\/.*\/id(\d+)/);
  if (appleId?.[1]) {
    const res = await fetch(`https://itunes.apple.com/lookup?id=${appleId[1]}&entity=podcast`);
    if (!res.ok) throw new Error(`Apple lookup failed (${res.status})`);
    const data = (await res.json()) as { results?: Record<string, unknown>[] };
    const r = (data.results ?? []).find((x) => typeof x.feedUrl === 'string');
    if (!r) throw new Error('No public RSS feed for that show (subscriber-only?)');
    return {
      collectionId: Number(r.collectionId),
      title: String(r.collectionName ?? 'Untitled'),
      author: String(r.artistName ?? ''),
      feedUrl: String(r.feedUrl),
      artworkUrl: typeof r.artworkUrl600 === 'string' ? r.artworkUrl600 : undefined,
    };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    // Assume RSS; validate by fetching once.
    const probe: PodcastShow = {
      id: 'show-probe' as PodcastShowId,
      title: '',
      author: '',
      feedUrl: trimmed,
      seenEpisodeIds: [],
    };
    const feed = await fetchFeed(probe);
    return {
      collectionId: 0,
      title: feed.title,
      author: feed.author,
      feedUrl: trimmed,
      artworkUrl: feed.artworkUrl,
      episodeCount: feed.episodes.length,
    };
  }
  throw new Error('Paste an Apple Podcasts link or an RSS feed URL.');
}

export function showFromSearch(r: PodcastSearchResult): PodcastShow {
  return {
    id: `show-${r.collectionId || r.feedUrl}`.replace(/[^a-z0-9-_]+/gi, '-').slice(0, 80) as PodcastShowId,
    title: r.title,
    author: r.author,
    feedUrl: r.feedUrl,
    artworkUrl: r.artworkUrl,
    appleCollectionId: r.collectionId || undefined,
    seenEpisodeIds: [],
  };
}

// ---- transcripts (podcast:transcript; timed VTT/SRT/JSON only) -------------

function parseTimestamp(raw: string): number | null {
  const m = raw.trim().match(/(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/);
  if (!m) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4] ?? 0) / 1000;
}

/** Parse WebVTT / SRT cues into merged sentence lines with speakers.
 * VTT voice tags (<v Speaker>) and "Speaker:" prefixes both handled. */
export function parseTimedTranscript(raw: string): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const blocks = raw.replace(/\r\n/g, '\n').split(/\n\n+/);
  for (const block of blocks) {
    const rows = block.split('\n').map((r) => r.trim()).filter(Boolean);
    const timeRow = rows.find((r) => r.includes('-->'));
    if (!timeRow) continue;
    const start = parseTimestamp(timeRow.split('-->')[0] ?? '');
    if (start === null) continue;
    let text = rows
      .filter((r) => r !== timeRow && !/^\d+$/.test(r) && !/^WEBVTT/i.test(r))
      .join(' ');
    let speaker = '';
    const voice = text.match(/<v\s+([^>]+)>/i);
    if (voice?.[1]) speaker = voice[1].trim();
    text = stripHtml(text.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!speaker) {
      const prefix = text.match(/^([A-Z][A-Za-z .'-]{1,30}):\s+(.*)$/);
      if (prefix?.[1] && prefix[2]) {
        speaker = prefix[1].trim();
        text = prefix[2];
      }
    }
    if (!text) continue;
    const prev = lines[lines.length - 1];
    // Merge short same-speaker cues into readable lines (cap ~220 chars).
    if (prev && prev.speaker === speaker && prev.text.length < 180 && start - prev.startSec < 20) {
      prev.text = `${prev.text} ${text}`;
    } else {
      lines.push({ startSec: start, speaker, text });
    }
  }
  return lines;
}

function parseJsonTranscript(raw: string): TranscriptLine[] {
  try {
    const data = JSON.parse(raw) as { segments?: Record<string, unknown>[] };
    if (!Array.isArray(data.segments)) return [];
    return data.segments
      .map((seg) => ({
        startSec: Number(seg.startTime ?? seg.start ?? 0),
        speaker: typeof seg.speaker === 'string' ? seg.speaker : '',
        text: typeof seg.body === 'string' ? seg.body.trim() : '',
      }))
      .filter((l) => l.text && Number.isFinite(l.startSec));
  } catch {
    return [];
  }
}

/** Fetch an episode's timed transcript direct from the publisher.
 * Returns null when the feed has none or it cannot be parsed — the
 * player then shows episode notes instead of a fake transcript. */
export async function fetchTranscript(episode: PodcastEpisode): Promise<TranscriptLine[] | null> {
  if (!episode.transcriptUrl || !isSafePublisherUrl(episode.transcriptUrl)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(episode.transcriptUrl, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'WaveC/0.1 (podcast client)' },
    });
    if (!res.ok) return null;
    const raw = await readTextCapped(res, 4 * 1024 * 1024);
    const type = (episode.transcriptType ?? '').toLowerCase();
    const lines = type.includes('json') || raw.trimStart().startsWith('{')
      ? parseJsonTranscript(raw)
      : parseTimedTranscript(raw);
    return lines.length > 0 ? lines : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
