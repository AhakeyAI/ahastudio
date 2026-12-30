import type { Part } from './ooxml-reader.js';

type Point = [number, number];
type Matrix = [number, number, number, number, number, number];
type Box = { x: number; y: number; cx: number; cy: number };
type Transform = { matrix: Matrix; flipX: number; flipY: number };
export const identity: Transform = { matrix: [1, 0, 0, 1, 0, 0], flipX: 1, flipY: 1 };

const apply = ([a, b, c, d, e, f]: Matrix, [x, y]: Point): Point => [a * x + c * y + e, b * x + d * y + f];
function compose([a, b, c, d, e, f]: Matrix, [u, v, w, z, x, y]: Matrix): Matrix {
  return [a * u + c * v, b * u + d * v, a * w + c * z, b * w + d * z, a * x + c * y + e, b * x + d * y + f];
}

export function coordinate(value: string | undefined, fallback = 0) {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : fallback;
}
const enabled = (v?: string) => v === '1' || v === 'true';

// Map child coordinates to the parent, reflecting before clockwise rotation
// around the group centre. A collapsed child axis has no scale to divide by.
export function frame(parent: Transform, xf?: Part, width = 0, height = 0) {
  const attrs = (name: string) => xf?.children.find((p) => p.name === name)?.attrs;
  const off = attrs('off'), ext = attrs('ext'), origin = attrs('chOff'), size = attrs('chExt');
  const x = coordinate(off?.x), y = coordinate(off?.y);
  const w = Math.max(0, coordinate(ext?.cx, width)), h = Math.max(0, coordinate(ext?.cy, height));
  const cw = coordinate(size?.cx), ch = coordinate(size?.cy);
  const sx = cw > 0 ? w / cw : 1, sy = ch > 0 ? h / ch : 1;
  const angle = (coordinate(xf?.attrs.rot) % 21600000) * Math.PI / 10800000;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const u = enabled(xf?.attrs.flipH) ? -1 : 1, v = enabled(xf?.attrs.flipV) ? -1 : 1;
  const matrix = compose(parent.matrix, compose(
    [u * cos, u * sin, -v * sin, v * cos, x + w / 2, y + h / 2],
    [sx, 0, 0, sy, -w / 2 - sx * coordinate(origin?.x), -h / 2 - sy * coordinate(origin?.y)],
  ));
  if (!matrix.every(Number.isFinite)) throw Error('幻灯片组合坐标无效');
  return { matrix, w, h, flipX: parent.flipX * u, flipY: parent.flipY * v };
}

// Emit one convex contour for both SVG and selection. The terminator preset
// uses a 3475/21600 horizontal radius and a half-height vertical radius.
function contour(type: string, w: number, h: number): Point[] {
  if (type === 'flowChartDecision' || type === 'diamond') return [[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]];
  if (type === 'triangle') return [[w / 2, 0], [w, h], [0, h]];
  const r = Math.min(w, h) / 6;
  const [rx, ry] = type === 'flowChartTerminator' ? [w * 3475 / 21600, h / 2]
    : type === 'ellipse' ? [w / 2, h / 2] : type === 'roundRect' ? [r, r] : [0, 0];
  if (!rx || !ry) return [[0, 0], [w, 0], [w, h], [0, h]];
  const points: Point[] = [];
  for (let q = 0; q < 4; q++) {
    const x = q === 0 || q === 3 ? w - rx : rx, y = q < 2 ? h - ry : ry;
    for (let k = 0; k <= 12; k++) {
      const t = (q + k / 12) * Math.PI / 2;
      points.push([x + rx * Math.cos(t), y + ry * Math.sin(t)]);
    }
  }
  return points;
}

function arrow(points: Point[], atStart: boolean, end: Part | undefined, width: number): Point[] {
  if (!end || !['triangle', 'arrow', 'stealth'].includes(end.attrs.type)) return [];
  const i = atStart ? 0 : points.length - 1;
  const [x, y] = points[i], [a, b] = points[i + (atStart ? 1 : -1)];
  const dist = Math.hypot(x - a, y - b);
  if (!dist) return [];
  const units = (v: string) => width * (v === 'sm' ? 2 : v === 'lg' ? 5 : 3);
  const length = Math.min(dist, units(end.attrs.len)), half = units(end.attrs.w) / 2;
  const dx = (x - a) / dist, dy = (y - b) / dist;
  const bx = x - dx * length, by = y - dy * length;
  // Stop the shaft inside the arrowhead so its flat end never obscures the tip.
  points[i] = [x - dx * length / 2, y - dy * length / 2];
  return [[x, y], [bx - dy * half, by + dx * half], [bx + dy * half, by - dx * half]];
}

export function geometry(
  { matrix, w, h, flipX, flipY }: ReturnType<typeof frame>, type: string, connector: boolean,
  width: number, head?: Part, tail?: Part, adjustment = 50000,
) {
  const line = connector || ['line', 'lineInv', 'straightConnector1', 'bentConnector2', 'bentConnector3'].includes(type);
  const mid = w * adjustment / 100000;
  const route: Point[] = type === 'bentConnector2' ? [[0, 0], [w, 0], [w, h]]
    : type === 'bentConnector3' ? [[0, 0], [mid, 0], [mid, h], [w, h]]
      : type === 'lineInv' ? [[0, h], [w, 0]] : [[0, 0], [w, h]];
  const project = (p: Point) => apply(matrix, p);
  const points = (line ? route : contour(type, w, h)).map(project)
    .filter(([x, y], i, all) => !i || x !== all[i - 1][0] || y !== all[i - 1][1]);
  const box = line ? points : contour('rect', w, h).map(project);
  const xs = box.map(p => p[0]), ys = box.map(p => p[1]);
  const x = Math.round(Math.min(...xs)), y = Math.round(Math.min(...ys));
  const cx = Math.round(Math.max(...xs)) - x, cy = Math.round(Math.max(...ys)) - y;
  if (![x, y, cx, cy].every(Number.isSafeInteger)) throw Error('幻灯片对象坐标无效');
  const arrows = line && points.length > 1
    ? [arrow(points, true, head, width), arrow(points, false, tail, width)].filter(p => p.length) : [];
  // Fold scale into the text/image frame, keeping font sizes in page units.
  const [a, b, c, d, e, f] = matrix, sx = Math.hypot(a, b) || 1, sy = Math.hypot(c, d) || 1;
  const content = {
    w: w * sx, h: h * sy, basis: [a / sx, b / sx, c / sy, d / sy], left: e - x, top: f - y, flipX, flipY,
  };
  return { x, y, cx, cy, content, line, points, arrows };
}

// Separating axes for a convex page contour and the selection rectangle.
export function overlaps(points: Point[], r: Box, coordinateError = 0) {
  const separated = (a: number, b: number) => {
    // Coincident vertices have no separating axis. On real axes a
    // boundary-only contact contributes no area to the cropped image.
    if (!a && !b) return false;
    let min = Infinity, max = -Infinity;
    for (const [x, y] of points) {
      const d = a * (x - r.x - r.cx / 2) + b * (y - r.y - r.cy / 2);
      min = Math.min(min, d);
      max = Math.max(max, d);
    }
    const half = (Math.abs(a) * r.cx + Math.abs(b) * r.cy) / 2;
    // Project the caller's coordinate roundoff onto this (not necessarily unit) axis.
    const error = coordinateError * (Math.abs(a) + Math.abs(b));
    return min >= half - error || max <= -half + error;
  };
  if (separated(1, 0) || separated(0, 1)) return false;
  return points.every(([x, y], i) => {
    const [u, v] = points[(i + 1) % points.length];
    return !separated(y - v, u - x);
  });
}

// Clip the stroke's longitudinal interval against the box. Testing dash
// phase here avoids expanding an untrusted long connector into many dashes.
function strokeHits(points: Point[], r: Box, width: number, dash?: number[]) {
  let offset = 0;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1], [u, v] = points[i];
    const length = Math.hypot(u - x, v - y);
    if (!length) continue;
    const a = (u - x) / length, b = (v - y) / length;
    const dx = r.x + r.cx / 2 - x, dy = r.y + r.cy / 2 - y;
    let lo = 0, hi = length;
    const clip = (dir: number, p: number, span: number) => {
      if (!dir) return Math.abs(p) < span / 2;
      lo = Math.max(lo, p / dir - span / 2 / Math.abs(dir));
      hi = Math.min(hi, p / dir + span / 2 / Math.abs(dir));
      return lo < hi;
    };
    const ax = Math.abs(a), ay = Math.abs(b);
    if (Math.abs(a * dy - b * dx) * 2 < width + ay * r.cx + ax * r.cy &&
      clip(a, dx, r.cx + ay * width) && clip(b, dy, r.cy + ax * width) && clip(1, a * dx + b * dy, ax * r.cx + ay * r.cy)) {
      if (!dash) return true;
      const period = dash[0] + dash[1], phase = (offset + lo) % period;
      if (phase < dash[0] || phase + hi - lo > period) return true;
    }
    offset += length;
  }
  return false;
}

type Shape = ReturnType<typeof geometry> & { stroke?: string; strokeWidth: number; dash?: number[] };
export function shapeHits(shape: Shape, r: Box) {
  if (!shape.line) return overlaps(shape.points, r);
  return !!shape.stroke && shape.strokeWidth > 0 && (shape.arrows.some(p => overlaps(p, r)) ||
    strokeHits(shape.points, r, shape.strokeWidth, shape.dash));
}
