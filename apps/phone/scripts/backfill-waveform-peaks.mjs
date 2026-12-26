#!/usr/bin/env node
/**
 * Backfill waveformPeaks for every library track already in the
 * backend manifest (Dec 19 2026: library tracks rendered flat
 * uniform waveform bars because only bundled demo tracks had
 * peaks). Downloads each track via its signed stream URL, decodes
 * mono PCM with ffmpeg, computes 120 display peaks with the same
 * pure math the app tests cover (src/logic/waveform.ts), and PUTs
 * the manifest back with playlists preserved.
 *
 *   node apps/phone/scripts/backfill-waveform-peaks.mjs [--dry-run] [--force]
 *
 * --force recomputes peaks even where present. Needs ffmpeg on
 * PATH and the assistant pairing (apps/phone/scripts/assistant.mjs pair).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { peaksFromSamples, sanitizeWaveformPeaks } from '../src/logic/waveform.ts';

const dryRun = process.argv.includes('--dry-run');
const force = process.argv.includes('--force');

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
const headers = { Authorization: `Bearer ${config.token}` };

const res = await fetch(`${config.backend}/v2/library`, { headers });
if (!res.ok) throw new Error(`GET /v2/library -> HTTP ${res.status}: ${await res.text()}`);
const manifest = await res.json();
const tracks = Array.isArray(manifest.tracks) ? manifest.tracks : [];
const playlists = Array.isArray(manifest.playlists) ? manifest.playlists : [];
console.log(`Manifest: ${tracks.length} tracks, ${playlists.length} playlists.`);

const dir = mkdtempSync(join(tmpdir(), 'wavec-peaks-'));
let computed = 0;
let skipped = 0;
const outTracks = [];
try {
  for (const t of tracks) {
    const { streamUrl, artworkUrl, ...stored } = t;
    if (!force && sanitizeWaveformPeaks(t.waveformPeaks)) {
      skipped++;
      outTracks.push(stored);
      continue;
    }
    if (!streamUrl) throw new Error(`track ${t.id} has no streamUrl`);
    const audioRes = await fetch(streamUrl);
    if (!audioRes.ok) throw new Error(`download ${t.id} -> HTTP ${audioRes.status}`);
    const file = join(dir, `${t.id.replace(/[^a-z0-9-_]+/gi, '-')}.audio`);
    writeFileSync(file, Buffer.from(await audioRes.arrayBuffer()));
    const pcm = execFileSync(
      'ffmpeg',
      ['-v', 'error', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
      { maxBuffer: 256 * 1024 * 1024 },
    );
    const samples = new Float32Array(pcm.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    const peaks = peaksFromSamples(samples);
    const distinct = new Set(peaks).size;
    console.log(`${t.id}: peaks min=${Math.min(...peaks)} max=${Math.max(...peaks)} distinct=${distinct}`);
    if (distinct < 8) console.warn(`  WARNING: ${t.id} peaks look near-uniform (${distinct} distinct values)`);
    computed++;
    outTracks.push({ ...stored, waveformPeaks: peaks });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`Computed ${computed}, already had peaks ${skipped}.`);
if (dryRun) {
  console.log('[dry-run] manifest not PUT.');
  process.exit(0);
}
const put = await fetch(`${config.backend}/v2/library/manifest`, {
  method: 'PUT',
  headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    tracks: outTracks,
    playlists,
    generatedAt: new Date().toISOString(),
  }),
});
if (!put.ok) throw new Error(`manifest PUT -> HTTP ${put.status}: ${await put.text()}`);
console.log(`Manifest PUT ok: ${JSON.stringify(await put.json())}`);

// Verify live: every track now serves valid peaks.
const verify = await fetch(`${config.backend}/v2/library`, { headers });
const live = await verify.json();
const missing = (live.tracks ?? []).filter((t) => !sanitizeWaveformPeaks(t.waveformPeaks));
console.log(
  `Live verify: ${live.tracks.length} tracks, ${live.playlists?.length ?? 0} playlists, ` +
  `${missing.length} without peaks${missing.length ? ` (${missing.map((t) => t.id).join(', ')})` : ''}.`,
);
if (missing.length > 0) process.exit(1);
