/** Pure sidebar state-machine decisions (Dec 19, 2026).
 * The RN component owns Animated values; every decision that caused
 * a shipped bug lives here so node:test can audit it deterministically:
 * double bar, reminder pop (flipped side / same-tick glide), missing
 * mid-swipe bar (mode-gated graph / fade-swap-ramp / stale origin). */
export type SidebarSide = 'left' | 'right';
export type SidebarMode = 'hidden' | 'swipe' | 'handoff' | 'reminder' | 'fading';
export const SIDEBAR = {
  offsetRampFrac: 0.08, // bar fully in after swiping 8% toward other world
  reminderPeak: 0.65, reminderInMs: 750, reminderOutMs: 950,
  handoffMs: 150, midPagerRampMs: 120, popThreshold: 0.05,
} as const;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
/** Bar shown while swiping FROM origin: Music(0)->Podcasts right, Podcasts(1)->Music left. */
export const destSideForOrigin = (originWorld: number): SidebarSide => (originWorld === 0 ? 'right' : 'left');
/** Reminder after landing: opposite world. DERIVED, never flipped. */
export const reminderSideForWorld = (landedWorld: number): SidebarSide => (landedWorld === 0 ? 'right' : 'left');
/** Offset factor: 0 at/beyond origin edge, 1 toward destination. */
export function offsetFactor(side: SidebarSide, frac: number): number {
  return side === 'right'
    ? clamp01(frac / SIDEBAR.offsetRampFrac)
    : clamp01((1 - frac) / SIDEBAR.offsetRampFrac);
}
/** Always-union envelope: offsetShown + linger*(1-offsetShown).
 * handoff=0 in reminder/fading/hidden => offset can never pop it;
 * handoff=1 in swipe => bar visible from first scroll frame. */
export function visibleEnvelope(side: SidebarSide, frac: number, handoff: number, linger: number): number {
  const offsetShown = handoff * offsetFactor(side, frac);
  return offsetShown + linger * (1 - offsetShown);
}
export interface BeginPlan { side: SidebarSide; swapped: boolean; destOffset: number;
  handoff: 'one' | 'ramp' | 'linger-fade'; clearLinger: boolean; }
/** begin(): swap side IMMEDIATELY (no fade-swap-ramp delay). Ramp only
 * on a mid-pager grab where dest offset is already visible (pop). */
export function beginPlan(currentSide: SidebarSide, originWorld: number, frac: number): BeginPlan {
  const side = destSideForOrigin(originWorld);
  const swapped = currentSide !== side;
  const destOffset = offsetFactor(side, frac);
  if (!swapped) return { side, swapped, destOffset, handoff: 'linger-fade', clearLinger: false };
  return { side, swapped, destOffset, clearLinger: true,
    handoff: destOffset <= SIDEBAR.popThreshold ? 'one' : 'ramp' };
}
export interface SettlePlan { mode: SidebarMode; side: SidebarSide; handoff: number; clearLinger: boolean; }
/** settle(): never dropped, never flips. Abort -> fading on current
 * side. Music landing -> reminder immediately. Podcasts -> 150ms
 * handoff (destination bar still offset-visible) then reminder. */
export function settlePlan(changed: boolean, landedWorld: number, currentSide: SidebarSide): SettlePlan {
  if (!changed) return { mode: 'fading', side: currentSide, handoff: 0, clearLinger: false };
  const side = reminderSideForWorld(landedWorld);
  return landedWorld === 0
    ? { mode: 'reminder', side, handoff: 0, clearLinger: true }
    : { mode: 'handoff', side: 'right', handoff: 1, clearLinger: true };
}
/** Origin for a new swipe: nearest endpoint when near one (a dropped
 * settle must not poison the next swipe), else settled world. */
export function originWorld(frac: number, settledWorld: number): number {
  if (frac < 0.02) return 0;
  if (frac > 0.98) return 1;
  return settledWorld;
}
/** Settle only at an endpoint; mid-pager momentum-end is ignored. */
export const isEndpoint = (frac: number) => !(frac > 0.002 && frac < 0.998);
export const landedWorldFor = (frac: number) => (frac > 0.5 ? 1 : 0);
