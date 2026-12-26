/**
 * Marquee plan for one-line titles (playlist names, Dec 19 2026:
 * "A Very Long Playlist Title Indeed" truncated to "A Dance of Poem an..."
 * in the library card). Pure decision code so the overflow rule is
 * regression-tested; the component only measures and animates.
 *
 * A title scrolls ONLY when its intrinsic width exceeds the
 * container by more than a hair (sub-pixel rounding must not make a
 * fitting title jitter). It pauses at the start, glides to reveal
 * the tail, pauses there, glides back, and rests before repeating —
 * never a continuous ticker, which is unreadable and distracting in
 * a list.
 */

export interface MarqueePlan {
  /** True only when the text genuinely overflows its container. */
  scrolls: boolean;
  /** Points to travel so the tail becomes visible (0 when it fits). */
  distance: number;
  /** One-way glide duration in ms, scaled by distance. */
  glideMs: number;
  /** Pause at each end (start and tail) in ms. */
  pauseMs: number;
  /** Rest at the start before the loop repeats, in ms. */
  restMs: number;
}

/** Overflow must exceed this many points before scrolling starts. */
export const MARQUEE_OVERFLOW_EPSILON = 1;
/** Glide speed: points per second. Slow enough to read while moving. */
export const MARQUEE_POINTS_PER_SECOND = 28;
export const MARQUEE_PAUSE_MS = 1100;
export const MARQUEE_REST_MS = 700;
export const MARQUEE_MIN_GLIDE_MS = 1400;

export function marqueePlan(
  containerWidth: number,
  textWidth: number,
): MarqueePlan {
  const fits =
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(textWidth) ||
    containerWidth <= 0 ||
    textWidth <= 0 ||
    textWidth - containerWidth <= MARQUEE_OVERFLOW_EPSILON;
  if (fits) {
    return {
      scrolls: false,
      distance: 0,
      glideMs: 0,
      pauseMs: MARQUEE_PAUSE_MS,
      restMs: MARQUEE_REST_MS,
    };
  }
  const distance = textWidth - containerWidth;
  const glideMs = Math.max(
    MARQUEE_MIN_GLIDE_MS,
    Math.round((distance / MARQUEE_POINTS_PER_SECOND) * 1000),
  );
  return {
    scrolls: true,
    distance,
    glideMs,
    pauseMs: MARQUEE_PAUSE_MS,
    restMs: MARQUEE_REST_MS,
  };
}
