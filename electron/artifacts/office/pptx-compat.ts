import { crc32, inflateSync } from 'node:zlib';
import { overlaps, type geometry } from './pptx-geometry.js';
import type { Part } from './ooxml-reader.js';

const child = (p: Part | undefined, name: string) => p?.children.find(n => n.name === name);
const only = (p: Part, name: string) => {
  const matches = p.children.filter(n => n.name === name);
  return matches.length === 1 ? matches[0] : undefined;
};

// Stay inside one compatibility wrapper. Never search siblings or another slide for a
// similarly numbered picture, and never let an incomplete transform default to page size.
function placement(shape: Part) {
  const id = child(child(shape, 'nvSpPr') ?? shape, 'cNvPr')?.attrs.id;
  const xf = child(child(shape, 'spPr'), 'xfrm');
  const off = child(xf, 'off')?.attrs, ext = child(xf, 'ext')?.attrs;
  const box = [off?.x, off?.y, ext?.cx, ext?.cy, xf?.attrs.rot ?? '0'];
  const flips = [xf?.attrs.flipH ?? '0', xf?.attrs.flipV ?? '0'];
  if (!id || !/^\d+$/.test(id) || !box.every(v => v && /^-?\d+$/.test(v) && Number.isSafeInteger(Number(v))) ||
      Number(ext?.cx) <= 0 || Number(ext?.cy) <= 0 || flips.some(v => !/^(0|1|false|true)$/.test(v))) return;
  return [id, ...box.map(Number), ...flips.map(v => v === '1' || v === 'true')].join('/');
}

export function alternative(wrapper: Part) {
  const choice = child(wrapper, 'Choice'), fallback = only(wrapper, 'Fallback');
  const shape = choice && choice.children.length === 1 ? child(choice, 'sp') : undefined;
  const backup = fallback && fallback.children.length === 1 ? child(fallback, 'sp') : undefined;
  const key = shape && placement(shape);
  if (!key || !shape) return;
  const props = backup && only(wrapper, 'Choice') && key === placement(backup) && only(backup, 'spPr');
  const fill = props ? only(props, 'blipFill') : undefined;
  return { shape, fill };
}

// Keep the source order of DrawingML runs, inline math and standalone math paragraphs.
export function slideText(p: Part): string {
  if (p.name === 't') return p.text;
  if (p.name === 'br') return '\n';
  if (p.name === 'AlternateContent') {
    const choice = child(p, 'Choice');
    return choice ? slideText(choice) : '';
  }
  if (p.name === 'sSub') {
    const base = child(p, 'e'), sub = child(p, 'sub');
    const value = base ? slideText(base) : '';
    // An inner subscript may belong to the base, not to the index.
    const grouped = child(base, 'sSub') ? '{' + value + '}' : value;
    return grouped + (sub ? '_{' + slideText(sub) + '}' : '');
  }
  return p.children.map(slideText).join('');
}

function rect(p?: Part) {
  const [x, y, r, b] = ['l', 't', 'r', 'b'].map(k => {
    const v = p?.attrs[k] ?? '0';
    if (!/^[+-]?(?:\d+|\d+(?:\.\d+)?%)$/.test(v)) return NaN;
    return v.endsWith('%') ? Number(v.slice(0, -1)) / 100 : Number(v) / 100000;
  });
  const w = 1 - x - r, h = 1 - y - b;
  if ([x, y, w, h].every(n => Math.abs(n) <= 21475) && w > 0 && h > 0) return { x, y, w, h };
}

export function pictureFrame(fill: Part) {
  const stretch = only(fill, 'stretch'), blip = only(fill, 'blip');
  const id = blip?.attrs['r:embed'];
  if (!stretch || !blip || !id || blip.attrs['r:link'] || child(fill, 'tile')) return;
  const dst = rect(child(stretch, 'fillRect')), src = rect(child(fill, 'srcRect'));
  if (!dst || !src) return;
  const opacity = Number(child(blip, 'alphaModFix')?.attrs.amt ?? 100000) / 100000;
  if (!(opacity >= 0 && opacity <= 1)) return;
  return { id, dst, src, opacity };
}

export type Alpha = { width: number; height: number; data: Uint8Array };

// Only the alpha channel of Office's non-interlaced 8-bit PNG is needed for
// transparent gaps. PNG predictors use the same channel of adjacent pixels.
function alpha(bytes: Buffer, width: number, height: number): Alpha | undefined {
  const stride = bytes[25] === 6 ? 4 : bytes[25] === 4 ? 2 : 0;
  if (!stride || bytes[24] !== 8 || bytes[26] || bytes[27] || bytes[28]) return;
  const parts: Buffer[] = [];
  let i = 8, chunks = 0;
  while (i + 12 <= bytes.length) {
    const len = bytes.readUInt32BE(i), end = i + 8 + len, kind = bytes.toString('latin1', i + 4, i + 8);
    if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)) return;
    if (kind === 'IDAT') parts.push(bytes.subarray(i + 8, end));
    if (kind === 'IEND') break;
    if (++chunks > 4096 || kind === 'acTL' || (i !== 8 && kind === 'IHDR')) return;
    i = end + 4;
  }
  if (i + 12 !== bytes.length || bytes.toString('latin1', i + 4, i + 8) !== 'IEND') return;
  const length = (1 + width * stride) * height;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: length });
  if (raw.length !== length) return;
  const data = new Uint8Array(width * height);
  let k = 0;
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * stride), filter = raw[row];
    if (filter > 4) return;
    for (let x = 0; x < width; x++, k++) {
      const a = x ? data[k - 1] : 0, b = y ? data[k - width] : 0, c = x && y ? data[k - width - 1] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const predictor = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1
        : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      data[k] = raw[row + (x + 1) * stride] + predictor;
    }
  }
  return { width, height, data };
}

// Cache successes and failures once per package, with a separate decoded-pixel cap.
// Masks stay in the document worker, never in the preview response.
export function pngReader(masks: Map<string, Alpha>) {
  let remaining = 8 * 1024 * 1024;
  const seen = new Set<string>();
  return (key: string, bytes: Buffer) => {
    if (!seen.has(key)) {
      seen.add(key);
      if (bytes.length < 45 || bytes.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') return false;
      const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
      if (!width || !height || width > 16384 || height > 16384 || width * height > remaining) return false;
      remaining -= width * height;
      try {
        const mask = alpha(bytes, width, height);
        if (mask) masks.set(key, mask);
      } catch {
        // Broken or oversized IDAT: keep the Choice text without a picture.
      }
    }
    return masks.has(key);
  };
}

type Frame = NonNullable<ReturnType<typeof pictureFrame>>;
type Box = { x: number; y: number; cx: number; cy: number };

// Allow only roundoff from the inverse transform and clipping in the unit frame.
// Comparing after projection back into that frame also covers cancellation when
// the first pixel is near a large fill offset.
const edgeError = 8 * Number.EPSILON;

function pixelEdge(edge: number, origin: number, step: number) {
  const value = (edge - origin) / step;
  const nearest = Math.round(value);
  return Math.abs(value - nearest) * step <= edgeError ? nearest : value;
}

// Transform the selection into the same normalized frame used by the two CSS clips.
export function inkHits(shape: ReturnType<typeof geometry>, picture: Frame, mask: Alpha, r: Box) {
  const { dst, src, opacity } = picture;
  const { w, h, basis: [a, b, c, d], left, top } = shape.content;
  const det = a * d - b * c;
  if (!opacity || !det || !w || !h || r.cx <= 0 || r.cy <= 0) return false;
  const local = (x: number, y: number): [number, number] => {
    x -= shape.x + left;
    y -= shape.y + top;
    return [(d * x - c * y) / (det * w), (a * y - b * x) / (det * h)];
  };
  const quad = [local(r.x, r.y), local(r.x + r.cx, r.y), local(r.x + r.cx, r.y + r.cy), local(r.x, r.y + r.cy)];
  const xs = quad.map(p => p[0]), ys = quad.map(p => p[1]);
  const l = Math.max(0, dst.x, Math.min(...xs)), t = Math.max(0, dst.y, Math.min(...ys));
  const right = Math.min(1, dst.x + dst.w, Math.max(...xs)), bottom = Math.min(1, dst.y + dst.h, Math.max(...ys));
  if (right - l <= edgeError || bottom - t <= edgeError) return false;
  const dx = dst.w / (src.w * mask.width), dy = dst.h / (src.h * mask.height);
  const ox = dst.x - dst.w * src.x / src.w, oy = dst.y - dst.h * src.y / src.h;
  // Half-open ranges include a partially covered pixel, but never its neighbour.
  const x0 = Math.max(0, Math.floor(pixelEdge(l, ox, dx)));
  const y0 = Math.max(0, Math.floor(pixelEdge(t, oy, dy)));
  const x1 = Math.min(mask.width, Math.ceil(pixelEdge(right, ox, dx)));
  const y1 = Math.min(mask.height, Math.ceil(pixelEdge(bottom, oy, dy)));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    if (!mask.data[y * mask.width + x]) continue;
    if (!b && !c) return true;
    const px = ox + x * dx, py = oy + y * dy;
    const u = Math.max(l, px), v = Math.max(t, py);
    const cell = { x: u, y: v, cx: Math.min(right, px + dx) - u, cy: Math.min(bottom, py + dy) - v };
    if (overlaps(quad, cell, edgeError)) return true;
  }
  return false;
}
