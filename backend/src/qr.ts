/** QR SVG for pairing deep links. Uses only qrcode's pure core (no fs /
 *  canvas), so it bundles for Workers. The QR encodes the same one-time
 *  pairing payload the setup page shows as text — scanning it with the
 *  phone camera opens WaveC prefilled; origin confirmation in the
 *  app still gates redemption. */
// @ts-expect-error qrcode core ships no types for this subpath
import QRCodeCore from 'qrcode/lib/core/qrcode.js';

export function qrSvg(text: string): string {
  const qr = QRCodeCore.create(text, { errorCorrectionLevel: 'M' }) as {
    modules: { size: number; data: Uint8Array };
  };
  const { size, data } = qr.modules;
  const quiet = 2;
  const dim = size + quiet * 2;
  let path = '';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) path += `M${x + quiet} ${y + quiet}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="260" height="260" role="img" aria-label="Pairing QR code"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
