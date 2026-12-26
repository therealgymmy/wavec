/**
 * Collapsible music-player header (the owner Dec 19 2026: "Up Next
 * section too narrow. When scrolling down Up Next, shrink album
 * art + waveform/player header section to give queue more room;
 * restore full size when scroll back to top").
 *
 * Pure mapping from queue scroll offset to collapse progress; the
 * player interpolates art height/scale, title block, and waveform
 * height from it. Progress is a direct function of scrollY (no
 * timers/state), so it tracks the finger 1:1, reverses instantly,
 * and is exactly full-size at the top — the native large-title
 * feel. Transport controls never shrink: they stay full-size and
 * tappable in both states.
 *
 * End-of-list shake (the owner Dec 20 2026): collapsing hands ~306pt
 * to the queue viewport over only 150pt of scroll (gain > 2). On
 * a short queue, flicking to the end grows the viewport, iOS
 * clamps the offset back down, the header re-expands, the
 * viewport shrinks, and momentum pushes the offset up again —
 * the list shakes instead of stopping. Collapse is therefore
 * capped by the scrollable room (headerCollapseCap) so the end
 * state is a stable fixed point: offset, progress, and viewport
 * agree, and the animation just stops.
 */

/** Scroll distance over which the header fully collapses. */
export const HEADER_COLLAPSE_DISTANCE = 150;
/** Album art edge when fully collapsed (from up to 288). */
export const HEADER_COLLAPSED_ART = 88;
/** Waveform block height when fully collapsed (from 124 incl. times). */
export const HEADER_WAVEFORM_EXPANDED = 124;
export const HEADER_WAVEFORM_COLLAPSED = 66;
/** Title block maxHeight shrink (72 -> 46) in the player. */
export const HEADER_TITLE_RECLAIMED = 26;
/** Art marginTop (16 -> 6) + waveform marginTop (18 -> 6) shrink. */
export const HEADER_MARGIN_RECLAIMED = 22;

export function headerCollapseProgress(scrollY: number, cap = 1): number {
  const c = Number.isFinite(cap) ? Math.min(1, Math.max(0, cap)) : 1;
  if (!Number.isFinite(scrollY) || scrollY <= 0) return 0;
  return Math.min(c, scrollY / HEADER_COLLAPSE_DISTANCE);
}

/** Linear interpolation helper shared by tests and the player. */
export function headerLerp(from: number, to: number, progress: number): number {
  const p = Math.min(1, Math.max(0, progress));
  return from + (to - from) * p;
}

/** Points of vertical room handed to Up Next at a given progress. */
export function headerReclaimedHeight(artSize: number, progress: number): number {
  const art = artSize - headerLerp(artSize, HEADER_COLLAPSED_ART, progress);
  const wave = HEADER_WAVEFORM_EXPANDED -
    headerLerp(HEADER_WAVEFORM_EXPANDED, HEADER_WAVEFORM_COLLAPSED, progress);
  return art + wave;
}

/** Total layout height the header gives the queue at full collapse,
 * including title block and margins (306pt at 288pt art). This is
 * how much the queue ScrollView viewport grows as progress 0 -> 1. */
export function headerTotalReclaimedHeight(artSize: number): number {
  return headerReclaimedHeight(artSize, 1) +
    HEADER_TITLE_RECLAIMED + HEADER_MARGIN_RECLAIMED;
}

/**
 * Largest collapse progress whose end state is stable for a queue
 * of `contentHeight` in a viewport that is `expandedViewportHeight`
 * tall at progress 0. At the end of the list the offset equals
 * content - (viewport + totalReclaimed * p) and also equals
 * COLLAPSE_DISTANCE * p; solving for p gives the cap. Long queues
 * cap at 1 (unchanged); content that fits the expanded viewport
 * caps at 0 (nothing to scroll, header stays full size). Unknown
 * metrics (pre-layout) return 1 — layout lands before any touch.
 */
export function headerCollapseCap(
  contentHeight: number,
  expandedViewportHeight: number,
  artSize: number,
): number {
  if (!Number.isFinite(contentHeight) || !Number.isFinite(expandedViewportHeight)) {
    return 1;
  }
  const room = contentHeight - expandedViewportHeight;
  if (room <= 0) return 0;
  const cap = room / (HEADER_COLLAPSE_DISTANCE + headerTotalReclaimedHeight(artSize));
  return Math.min(1, Math.max(0, cap));
}

/** Recover the progress-0 viewport height from a measurement taken
 * mid-collapse (the viewport grows by totalReclaimed * progress). */
export function headerExpandedViewportHeight(
  measuredViewportHeight: number,
  progress: number,
  artSize: number,
): number {
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  return measuredViewportHeight - headerTotalReclaimedHeight(artSize) * p;
}
