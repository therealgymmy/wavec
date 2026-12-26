/** Pure recency rules (Dec 19, 2026): played/unplayed marking
 * and Recent episodes apply only within the most recent 14 days.
 * NOT playback speed. Boundary: exactly 14d qualifies, future/epoch don't. */
export const DAY_MS = 24 * 60 * 60 * 1000;
export function qualifiesWithinDays(publishedAt: string, now: number, days: number): boolean {
  const t = Date.parse(publishedAt);
  return Number.isFinite(t) && t <= now && now - t <= days * DAY_MS;
}
export interface RecentItem { showId: string; publishedAt: string; }
/** Cross-show Recent: last `days`, reverse-chron, per-show cap so one
 * prolific feed cannot fill the list, future dates clamped to now. */
export function recentItems<T extends RecentItem>(
  byShow: Record<string, T[]>, now: number, days: number, limit = 30, perShowCap = 3,
): T[] {
  const all = Object.values(byShow).flat()
    .map((ep) => ({ ep, t: Math.min(Date.parse(ep.publishedAt) || 0, now) }))
    .filter(({ t }) => t > 0 && now - t <= days * DAY_MS)
    .sort((a, b) => b.t - a.t);
  const perShow = new Map<string, number>();
  const out: T[] = [];
  for (const { ep } of all) {
    const n = perShow.get(ep.showId) ?? 0;
    if (n >= perShowCap) continue;
    perShow.set(ep.showId, n + 1);
    out.push(ep);
    if (out.length >= limit) break;
  }
  return out;
}
