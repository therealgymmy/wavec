/** Pure gesture arbitration (Dec 19, 2026): swipe-down dismiss
 * vs transport taps vs seek scrub vs horizontal world pager.
 * Dead play/pause: dismiss capture stole taps with thumb roll, and a
 * leaked per-touch baseline made tap jitter read as a huge drag. */
export const SWIPE_DOWN = { slop: 18, distance: 100, flickVelocity: 0.7, flickMinDy: 40, ratio: 1.8 } as const;
export interface ClaimInput { locked: boolean; scrollY: number; dx: number; dy: number; baseline: number; }
/** locked = touch started on transport controls or a seek surface. */
export function swipeDownClaims(i: ClaimInput): boolean {
  if (i.locked) return false;
  if (i.scrollY > 1) return false;
  const dy = i.dy - i.baseline;
  return dy > SWIPE_DOWN.slop && dy > Math.abs(i.dx) * SWIPE_DOWN.ratio;
}
/** Baseline while scrolled down tracks dy, so returning to top
 * mid-touch does not jump; reset to 0 on every touch start. */
export const nextBaseline = (scrollY: number, dy: number, baseline: number) =>
  scrollY > 1 ? dy : baseline;
export function swipeDownRelease(dy: number, baseline: number, vy: number): 'dismiss' | 'spring-back' {
  const d = dy - baseline - SWIPE_DOWN.slop;
  return d > SWIPE_DOWN.distance || (vy > SWIPE_DOWN.flickVelocity && d > SWIPE_DOWN.flickMinDy)
    ? 'dismiss' : 'spring-back';
}
export const followFingerY = (dy: number, baseline: number) =>
  Math.max(0, dy - baseline - SWIPE_DOWN.slop);
/** Optimistic transport toggle: next direction derives from what the
 * user last asked for, not lagging native status (stale status made
 * the next tap repeat pause instead of toggling). */
export const effectivePlaying = (optimistic: boolean | null, native: boolean) => optimistic ?? native;
export const toggleTarget = (optimistic: boolean | null, native: boolean) => !effectivePlaying(optimistic, native);
