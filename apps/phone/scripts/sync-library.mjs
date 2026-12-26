#!/usr/bin/env node
/**
 * Sync a local music folder into the paired backend's private R2 bucket.
 *
 *   node apps/phone/scripts/sync-library.mjs <folder> [--dry-run]
 *
 * Folder convention: audio files (mp3/m4a/aac/wav/flac/ogg/opus), each
 * optionally with same-basename artwork (.jpg/.jpeg/.png/.webp).
 * "Artist - Title.mp3" filenames split into artist/title; otherwise the
 * filename is the title. An optional manifest.json in the folder
 * overrides filename parsing, either as an array
 * ([{file, id?, title, artist, albumTitle?, durationSec?, artwork?,
 *    sourceId?, sourceUrl?, publishedAt?}])
 * or as {tracks: [...same...], playlists: [{id, title, description?,
 * trackIds, sourceUrl?, updatedAt?}]}. Playlist trackIds reference
 * track ids in display/play order (chronological when that is the
 * intent); the app never re-sorts. Omitting playlists leaves the
 * backend's stored playlists untouched; playlists: [] deletes them.
 * Uploads go through the assistant token
 * (library:write) — see apps/phone/scripts/assistant.mjs pair.
 *
 * The manifest published to the backend contains object keys only;
 * signed URLs are minted per-request by the Worker, never stored.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { peaksFromSamples, sanitizeWaveformPeaks } from '../src/logic/waveform.ts';

/** 120 display peaks from the audio file via ffmpeg; undefined when
 *  ffmpeg is unavailable (app then shows its uniform seek rail). */
function computePeaks(audioPath) {
  try {
    const pcm = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', audioPath, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    const samples = new Float32Array(pcm.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    return peaksFromSamples(samples);
  } catch {
    console.warn(`  (no waveform peaks for ${audioPath}: ffmpeg unavailable/failed)`);
    return undefined;
  }
}

const folder = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
if (!folder || !existsSync(folder)) {
  console.error('Usage: node apps/phone/scripts/sync-library.mjs <folder> [--dry-run]');
  process.exit(2);
}

function loadConfig() {
  if (process.env.WAVEC_BACKEND && process.env.WAVEC_ASSISTANT_TOKEN) {
    return {
      backend: process.env.WAVEC_BACKEND.replace(/\/$/, ''),
      token: process.env.WAVEC_ASSISTANT_TOKEN,
    };
  }
  const path = join(homedir(), '.config', 'wavec', 'assistant.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  console.error('Not paired. Run apps/phone/scripts/assistant.mjs pair first.');
  process.exit(2);
}
const config = loadConfig();

const AUDIO = new Set(['.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus']);
const IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'track';

let entries;
let playlists; // undefined = leave stored playlists untouched
const manifestPath = join(folder, 'manifest.json');
if (existsSync(manifestPath)) {
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : parsed.tracks;
  if (!Array.isArray(list)) {
    console.error('manifest.json must be an array or {tracks, playlists?}.');
    process.exit(2);
  }
  if (!Array.isArray(parsed) && parsed.playlists !== undefined) playlists = parsed.playlists;
  entries = list.map((e) => ({
    file: e.file, id: e.id, title: e.title, artist: e.artist ?? 'Unknown artist',
    albumTitle: e.albumTitle, durationSec: e.durationSec, artwork: e.artwork,
    sourceId: e.sourceId, sourceUrl: e.sourceUrl, publishedAt: e.publishedAt,
    waveformPeaks: e.waveformPeaks,
  }));
} else {
  const files = readdirSync(folder).filter((f) => statSync(join(folder, f)).isFile());
  entries = files
    .filter((f) => AUDIO.has(extname(f).toLowerCase()))
    .sort()
    .map((file) => {
      const base = basename(file, extname(file));
      const split = base.split(' - ');
      const artwork = files.find(
        (f) => basename(f, extname(f)) === base && IMAGE.has(extname(f).toLowerCase()),
      );
      return {
        file,
        artist: split.length > 1 ? split[0].trim() : 'Unknown artist',
        title: (split.length > 1 ? split.slice(1).join(' - ') : base).trim(),
        artwork,
      };
    });
}
if (entries.length === 0) {
  console.error(`No audio files found in ${folder}`);
  process.exit(1);
}

async function put(path, bytes) {
  if (dryRun) {
    console.log(`[dry-run] PUT ${path} (${bytes.length} bytes)`);
    return;
  }
  const res = await fetch(`${config.backend}${path}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Length': String(bytes.length) },
    body: bytes,
  });
  if (!res.ok) throw new Error(`PUT ${path} -> HTTP ${res.status}: ${await res.text()}`);
}

const tracks = [];
const usedIds = new Set();
for (const entry of entries) {
  const audioPath = join(folder, entry.file);
  const ext = extname(entry.file).toLowerCase();
  let id = entry.id ?? slug(basename(entry.file, ext));
  let n = 2;
  while (usedIds.has(id)) id = `${entry.id ?? slug(basename(entry.file, ext))}-${n++}`;
  usedIds.add(id);
  const key = `tracks/${id}${ext}`;
  const audio = readFileSync(audioPath);
  await put(`/v2/media/${key}`, audio);
  let artworkKey;
  if (entry.artwork && existsSync(join(folder, entry.artwork))) {
    artworkKey = `artwork/${id}${extname(entry.artwork).toLowerCase()}`;
    await put(`/v2/media/${artworkKey}`, readFileSync(join(folder, entry.artwork)));
  }
  const waveformPeaks = sanitizeWaveformPeaks(entry.waveformPeaks) ?? computePeaks(audioPath);
  tracks.push({
    id, title: entry.title, artist: entry.artist,
    ...(entry.albumTitle ? { albumTitle: entry.albumTitle } : {}),
    ...(entry.durationSec ? { durationSec: entry.durationSec } : {}),
    ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
    ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
    ...(entry.publishedAt ? { publishedAt: entry.publishedAt } : {}),
    ...(waveformPeaks ? { waveformPeaks } : {}),
    key, ...(artworkKey ? { artworkKey } : {}), sizeBytes: audio.length,
  });
  console.log(`${entry.artist} — ${entry.title} (${key})`);
}

if (dryRun) {
  console.log(`[dry-run] PUT /v2/library/manifest (${tracks.length} tracks${playlists ? `, ${playlists.length} playlists` : ''})`);
} else {
  const res = await fetch(`${config.backend}/v2/library/manifest`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tracks,
      ...(playlists !== undefined ? { playlists } : {}),
      generatedAt: new Date().toISOString(),
    }),
  });
  if (!res.ok) throw new Error(`manifest PUT -> HTTP ${res.status}: ${await res.text()}`);
}
console.log(`Synced ${tracks.length} track(s) to ${config.backend}${dryRun ? ' (dry run)' : ''}.`);
