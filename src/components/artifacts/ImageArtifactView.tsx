import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { ViewProps } from './DocumentView';
type Point = { x: number; y: number };
function point(e: PointerEvent<HTMLDivElement>) {
  const r = e.currentTarget.getBoundingClientRect();
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
}
function box(a: Point, b: Point) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}
export function Region({
  children,
  state,
  pick,
  page,
  converted = false,
}: ViewProps & { children: ReactNode; page?: number; converted?: boolean }) {
  const start = useRef<Point>();
  const [draft, setDraft] = useState<ReturnType<typeof box>>();
  const sel = state.packet?.selection;
  const rect =
    draft ??
    (sel?.type === 'image-rect' || (sel?.type === 'doc-page-rect' && sel.page === page)
      ? sel.normRect
      : null);
  return (
    <div
      className="art-region"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = point(e);
      }}
      onPointerMove={(e) => {
        if (start.current) setDraft(box(start.current, point(e)));
      }}
      onPointerCancel={() => {
        start.current = undefined;
        setDraft(undefined);
      }}
      onPointerUp={(e) => {
        if (!start.current) return;
        const normRect = box(start.current, point(e));
        start.current = undefined;
        setDraft(undefined);
        if (normRect.width && normRect.height)
          pick(
            page ? { type: 'doc-page-rect', page, normRect, converted } : { type: 'image-rect', normRect },
          );
      }}
    >
      {children}
      {rect && (
        <i
          data-selected="true"
          style={{
            left: rect.x * 100 + '%',
            top: rect.y * 100 + '%',
            width: rect.width * 100 + '%',
            height: rect.height * 100 + '%',
          }}
        />
      )}
    </div>
  );
}
export function ImageArtifactView({
  dataUrl,
  width,
  height,
  ...props
}: ViewProps & { dataUrl: string; width: number; height: number }) {
  const [zoom, setZoom] = useState(props.state.scene?.zoom ?? 100);
  return (
    <>
      <div>
        {width} × {height} <button onClick={() => setZoom(Math.max(10, zoom - 25))}>−</button> {zoom}%{' '}
        <button onClick={() => setZoom(Math.min(500, zoom + 25))}>＋</button>
      </div>
      <div className="art-scroll" data-art-zoom={zoom}>
        <Region {...props}>
          <img draggable={false} src={dataUrl} style={{ width: (width * zoom) / 100 }} alt="图片产物" />
        </Region>
      </div>
    </>
  );
}
