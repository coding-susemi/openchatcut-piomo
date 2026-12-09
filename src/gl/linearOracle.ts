/** Reference values use straight alpha and normalized sRGB channels. */
export type Pixel = readonly [number, number, number, number];
export const decodeSrgb = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
export const encodeSrgb = (v: number) => v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;

function weighted(a: Pixel, b: Pixel, wa: number, wb: number): Pixel {
  const alpha = wa + wb;
  const c = (i: number) => alpha ? encodeSrgb((decodeSrgb(a[i]) * wa + decodeSrgb(b[i]) * wb) / alpha) : 0;
  return [c(0), c(1), c(2), alpha];
}
export const linearOver = (bottom: Pixel, top: Pixel): Pixel =>
  weighted(bottom, top, bottom[3] * (1 - top[3]), top[3]);
export const linearDissolve = (a: Pixel, b: Pixel, t: number): Pixel =>
  weighted(a, b, a[3] * (1 - t), b[3] * t);
