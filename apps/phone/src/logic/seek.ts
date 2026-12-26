/** Pure seek math: optimistic hold so the bar never snaps back to
 * the old position after release, then jumps (Dec 19, 2026). */
export const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
export const ratioAtX = (x: number, width: number, pad = 0) =>
  clamp01((x - pad) / Math.max(1, width - pad * 2));
/** What the bar shows: live scrub > pending hold > player progress. */
export const shownRatio = (scrub: number | null, pending: number | null, progress: number) =>
  scrub ?? pending ?? progress;
/** Hold clears when player confirms near target (or 4s timeout in UI). */
export const seekHoldClears = (progress: number, pending: number | null) =>
  pending !== null && Math.abs(progress - pending) < 0.02;
export const SEEK_HOLD_TIMEOUT_MS = 4000;
