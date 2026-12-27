import { useState, useRef, useEffect } from 'react';
import type { ViewProps } from './DocumentView';
import type { ArtifactSheet } from '../../types';
type Point = { r: number; c: number };
const col = (n: number): string =>
  (n > 26 ? col(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + ((n - 1) % 26));
const addr = (r: number, c: number) => col(c) + r;
const width = 124,
  height = 30;
export function ExcelArtifactView({ sheets, pick, state, clear }: ViewProps & { sheets: ArtifactSheet[] }) {
  const [index, setIndex] = useState(() =>
    Math.max(
      0,
      sheets.findIndex((s) => s.name === state.scene?.sheet),
    ),
  );
  const sheet = sheets[index];
  const [origin, setOrigin] = useState({ r: 1, c: 1 });
  const [range, setRange] = useState<[Point, Point]>();
  const start = useRef<Point>();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const selection = state.packet?.selection;
    if (selection?.type === 'sheet-cells' && selection.sheet !== sheet?.name) {
      const next = sheets.findIndex((s) => s.name === selection.sheet);
      if (next >= 0) setIndex(next);
    }
    if (selection?.type === 'sheet-cells' && selection.sheet === sheet?.name) {
      const [a, b] = selection.rangeA1.split(':').map((key) => {
        const letters = key.match(/^[A-Z]+/)![0];
        return {
          r: Number(key.slice(letters.length)),
          c: [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0),
        };
      });
      setRange([a, b]);
      if (
        ref.current &&
        (a.r * height < ref.current.scrollTop ||
          a.r * height > ref.current.scrollTop + ref.current.clientHeight ||
          a.c * width < ref.current.scrollLeft ||
          a.c * width > ref.current.scrollLeft + ref.current.clientWidth)
      )
        ref.current.scrollTo((a.c - 1) * width, (a.r - 1) * height);
    } else if (!start.current) setRange(undefined);
  }, [state.packet, state.mode, sheet]);
  if (!sheet) return <p>没有工作表</p>;
  const bounds = (a: Point, b: Point): [Point, Point] => [
    { r: Math.min(a.r, b.r), c: Math.min(a.c, b.c) },
    { r: Math.max(a.r, b.r), c: Math.max(a.c, b.c) },
  ];
  const cells = [];
  for (let r = origin.r; r <= Math.min(origin.r + 80, sheet.rows); r++) {
    for (let c = origin.c; c <= Math.min(origin.c + 32, sheet.cols); c++) {
      const key = addr(r, c);
      const selected = range && range[0].r <= r && range[0].c <= c && range[1].r >= r && range[1].c >= c;
      cells.push(
        <div
          role="gridcell"
          key={key}
          aria-label={key}
          title={sheet.cells[key]}
          data-selected={!!selected}
          style={{ top: r * height, left: c * width }}
          onPointerDown={(e) => {
            if (e.button) return;
            e.preventDefault();
            start.current = { r, c };
            setRange([
              { r, c },
              { r, c },
            ]);
          }}
          onPointerEnter={(e) => {
            if (start.current && e.buttons === 1) setRange(bounds(start.current, { r, c }));
          }}
          onPointerUp={() => {
            if (!start.current) return;
            const pair = bounds(start.current, { r, c });
            start.current = undefined;
            setRange(pair);
            pick({
              type: 'sheet-cells',
              sheet: sheet.name,
              rangeA1: pair.map((p) => addr(p.r, p.c)).join(':'),
            });
          }}
        >
          {sheet.cells[key]}
        </div>,
      );
    }
  }
  return (
    <>
      <div className="art-sheets">
        {sheets.map((s, i) => (
          <button
            key={i}
            aria-pressed={index === i}
            onClick={() => {
              clear();
              setRange(undefined);
              setIndex(i);
              ref.current?.scrollTo(0, 0);
              setOrigin({ r: 1, c: 1 });
            }}
          >
            {s.name}
          </button>
        ))}
      </div>
      <div
        className="art-scroll"
        ref={ref}
        onScroll={(e) =>
          setOrigin({
            r: Math.max(1, Math.floor(e.currentTarget.scrollTop / height)),
            c: Math.max(1, Math.floor(e.currentTarget.scrollLeft / width)),
          })
        }
      >
        <div
          role="grid"
          className="art-cells"
          style={{ width: (sheet.cols + 1) * width, height: (sheet.rows + 1) * height }}
          onPointerLeave={() => {
            if (start.current) {
              start.current = undefined;
              setRange(undefined);
            }
          }}
        >
          {cells}
          {Array.from({ length: Math.min(33, sheet.cols - origin.c + 1) }, (_, i) => (
            <b key={'c' + i} style={{ left: (origin.c + i) * width, top: ref.current?.scrollTop ?? 0 }}>
              {col(origin.c + i)}
            </b>
          ))}
          {Array.from({ length: Math.min(81, sheet.rows - origin.r + 1) }, (_, i) => (
            <b key={'r' + i} style={{ left: ref.current?.scrollLeft ?? 0, top: (origin.r + i) * height }}>
              {origin.r + i}
            </b>
          ))}
        </div>
      </div>
    </>
  );
}
