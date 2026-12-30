// Keep the raster within the verified room attachment envelope. Only the
// document element is rasterized, never the window or adjacent UI.
export type RegionBox = { x: number; y: number; width: number; height: number };
export const whole = { x: 0, y: 0, width: 1, height: 1 };

export function crop(source: HTMLCanvasElement | HTMLImageElement, r: RegionBox) {
  const w = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const h = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  const width = w * r.width,
    height = h * r.height;
  const scale = Math.min(1, 800 / width, 600 / height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, w * r.x, h * r.y, width, height, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL();
}
export async function raster(node: HTMLElement, r = whole) {
  const { toCanvas } = await import('html-to-image');
  const pixelRatio = Math.min(2, 4096 / Math.max(node.offsetWidth, node.offsetHeight, 1));
  const canvas = await toCanvas(node, {
    pixelRatio,
    skipFonts: true,
    backgroundColor: node.classList.contains('art-slide-canvas') ? undefined : '#ffffff',
    style: { margin: '0', transform: 'none', outline: 'none' },
  });
  return crop(canvas, r);
}
export function pdfText(root: HTMLElement, r: RegionBox) {
  const page = root.getBoundingClientRect();
  const x = page.left + page.width * r.x,
    y = page.top + page.height * r.y;
  const right = x + page.width * r.width,
    bottom = y + page.height * r.height;
  const result: string[] = [];
  for (const span of root.querySelectorAll<HTMLElement>('.textLayer span')) {
    const t = span.firstChild,
      box = span.getBoundingClientRect();
    if (
      !t ||
      t.nodeType !== Node.TEXT_NODE ||
      box.left >= right ||
      box.right <= x ||
      box.top >= bottom ||
      box.bottom <= y
    )
      continue;
    const text = t.textContent ?? '';
    const range = document.createRange();
    let selected = '';
    for (let i = 0; i < text.length; i++) {
      range.setStart(t, i);
      range.setEnd(t, i + 1);
      const b = range.getBoundingClientRect();
      if (b.right > x && b.left < right) selected += text[i];
    }
    if (selected) result.push(selected);
  }
  return result.join('\n').slice(0, 16000);
}
