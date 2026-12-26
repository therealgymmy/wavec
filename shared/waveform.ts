/**
 * Waveform bars for the music player (the owner Dec 19 2026: NVDA track
 * showed flat uniform bars — "waveform wrong?"). It was: only the
 * three bundled demo tracks had precomputed peaks; every library
 * track fell back to a uniform seek rail. Peaks now travel in the
 * library manifest per track (computed from the actual audio at
 * sync/backfill time), and this module decides what renders.
 */

export const WAVEFORM_PEAK_COUNT = 120;

/** Playhead A (the owner Dec 20 2026): slim white line only — no halo
 *  circle, no dot, no glow shadow. */
export const WAVEFORM_PLAYHEAD_STYLE = 'slim-line' as const;

/** Exactly 120 integer peaks 0-100, or undefined. Used by app,
 *  backend manifest validation, and stored-record revival. */
export function sanitizeWaveformPeaks(raw: unknown): number[] | undefined {
  if (!Array.isArray(raw) || raw.length !== WAVEFORM_PEAK_COUNT) return undefined;
  const out: number[] = [];
  for (const v of raw) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
    out.push(Math.min(100, Math.max(0, Math.round(v))));
  }
  return out;
}

/** Uniform seek rail for tracks with no peaks yet (imports, or a
 *  manifest published before peaks existed). */
export const FALLBACK_BARS: number[] = Array.from(
  { length: WAVEFORM_PEAK_COUNT },
  () => 0.18,
);

/**
 * Display bars (0-1 heights) for a track: manifest peaks first,
 * bundled demo peaks second, uniform rail last. Peaks are
 * re-sanitized here so a corrupt stored record can never render
 * NaN heights or a wrong bar count.
 */
export function waveformBars(
  manifestPeaks: unknown,
  bundledPeaks: readonly number[] | undefined,
): number[] {
  const peaks = sanitizeWaveformPeaks(manifestPeaks) ?? sanitizeWaveformPeaks(bundledPeaks);
  if (!peaks) return FALLBACK_BARS;
  return peaks.map((v) => Math.max(0.05, v / 100));
}

/**
 * Compute 120 display peaks (integers 0-100) from mono PCM samples
 * in [-1, 1]: per-bucket RMS, sqrt-scaled so quiet passages stay
 * visible, normalized so the loudest bucket is 100. Used by the
 * sync/backfill scripts on ffmpeg-decoded audio; pure so tests
 * cover the exact math. Silence yields all zeros (still valid
 * peaks — a silent track honestly renders flat).
 */
export function peaksFromSamples(
  samples: ArrayLike<number>,
  count: number = WAVEFORM_PEAK_COUNT,
): number[] {
  if (samples.length === 0 || count <= 0) return Array.from({ length: count }, () => 0);
  const buckets: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * samples.length) / count);
    const end = Math.max(start + 1, Math.floor(((i + 1) * samples.length) / count));
    let sumSq = 0;
    let n = 0;
    for (let j = start; j < end && j < samples.length; j++) {
      const v = samples[j] ?? 0;
      sumSq += v * v;
      n++;
    }
    buckets.push(n > 0 ? Math.sqrt(sumSq / n) : 0);
  }
  const max = Math.max(...buckets);
  if (max <= 0) return buckets.map(() => 0);
  return buckets.map((rms) => Math.round(Math.sqrt(rms / max) * 100));
}

/**
 * Display normalization (the owner picked mockup B, Dec 19 2026):
 * loud/compressed tracks have peaks in a narrow band (NVDA 73-100),
 * which renders as a near-solid block. Stretch the observed range
 * to 0.14-1 so the fingerprint shape reads; already-wide ranges
 * pass through nearly unchanged. Uniform rail stays uniform.
 */
export function displayBars(bars: readonly number[]): number[] {
  if (bars.length === 0) return [];
  const min = Math.min(...bars);
  const max = Math.max(...bars);
  if (max - min < 0.02) return [...bars];
  return bars.map((v) => 0.14 + 0.86 * ((v - min) / (max - min)));
}

const lerp = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);
const hex = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;

/**
 * Mockup B bar color: played bars run coral -> pink -> violet
 * across the track (WaveC brand gradient); unplayed bars are muted
 * violet-gray. Reflection row uses the same hue at low opacity
 * (applied by the component).
 */
export function waveformBarColor(index: number, total: number, played: boolean): string {
  const t = total <= 1 ? 0 : index / (total - 1);
  if (!played) return hex(lerp(122, 139, t), lerp(106, 120, t), lerp(148, 168, t));
  // coral #ff7a59 -> pink #ff4d6d (t=0.45) -> violet #8b5cf6
  if (t < 0.45) {
    const u = t / 0.45;
    return hex(lerp(255, 255, u), lerp(122, 77, u), lerp(89, 109, u));
  }
  const u = (t - 0.45) / 0.55;
  return hex(lerp(255, 139, u), lerp(77, 92, u), lerp(109, 246, u));
}
