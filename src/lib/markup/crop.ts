import type { MarkupPoint } from './markup-drawing-model';
export type Crop = { x: number; y: number; width: number; height: number };

// A CSS edge can cut through a source pixel on fractional-DPI displays.
// Keep only whole pixels, using the actual capture size (DIP rounding varies).
export function cropPixels(crop: Crop, w: number, h: number, pixelWidth: number, pixelHeight: number): Crop {
  const { x, y, width, height } = crop;
  const area = cropFromDrag(
    { x: (x * pixelWidth) / w, y: (y * pixelHeight) / h },
    { x: ((x + width) * pixelWidth) / w, y: ((y + height) * pixelHeight) / h },
    pixelWidth,
    pixelHeight,
  );
  if (!area) throw Error('选区太小，请重新裁剪');
  return area;
}

export function cropFromDrag(a: MarkupPoint, b: MarkupPoint, w: number, h: number): Crop | null {
  const x = Math.max(0, Math.ceil(Math.min(a.x, b.x)));
  const y = Math.max(0, Math.ceil(Math.min(a.y, b.y)));
  const width = Math.min(w, Math.floor(Math.max(a.x, b.x))) - x;
  const height = Math.min(h, Math.floor(Math.max(a.y, b.y))) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}
