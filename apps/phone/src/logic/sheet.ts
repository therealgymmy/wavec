/** Native iOS sheet backdrop (Dec 19, 2026): dragging the
 * now-playing sheet down must reveal home behind it, never black.
 * Home rests scaled/dimmed under the sheet and returns to full
 * size/brightness as the sheet is dragged away. Pure so the exact
 * transform the components interpolate is regression-tested. */
export const SHEET = {
  topInset: 10,
  cornerRadius: 30,
  backdropScale: 0.94,
  backdropDim: 0.38,
  revealDistance: 280,
} as const;
export const sheetProgress = (dragY: number) =>
  Math.min(1, Math.max(0, dragY / SHEET.revealDistance));
export const sheetBackdropScale = (dragY: number) =>
  SHEET.backdropScale + (1 - SHEET.backdropScale) * sheetProgress(dragY);
export const sheetBackdropDim = (dragY: number) =>
  SHEET.backdropDim * (1 - sheetProgress(dragY));
