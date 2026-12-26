import { logEvent, trackEvent } from './diagnostics';
/** Button-latency instrumentation (Dec 19, 2026: "clicking any
 * button takes forever"). Threshold enforced by expo gate. */
export const SLOW_PRESS_MS = 100;
export function measurePress(label: string, fn: () => void): void {
  const t0 = Date.now();
  fn();
  requestAnimationFrame(() => {
    const ms = Date.now() - t0;
    if (ms > SLOW_PRESS_MS) {
      logEvent('slow-press', `${label}:${ms}ms`);
      trackEvent('perf.slow_press', {
        severity: 'warn', outcome: 'observed', durationMs: ms,
        coalesceMs: 10_000, props: { label, pressMs: ms },
      });
    }
  });
}
