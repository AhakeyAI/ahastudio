import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import type { ViewProps } from './DocumentView';
import { crop, pdfText, raster } from './visual-selection';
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
  drag,
  page,
  converted = false,
  ready = true,
  fail,
  pan = false,
  textLayer = false,
}: ViewProps & {
  children: ReactNode;
  page?: number;
  converted?: boolean;
  ready?: boolean;
  pan?: boolean;
  textLayer?: boolean;
}) {
  const gesture = useRef<() => boolean>();
  const moving = useRef<{ x: number; y: number; el: HTMLElement }>();
  const start = useRef<Point>();
  const [draft, setDraft] = useState<ReturnType<typeof box>>();
  useLayoutEffect(() => {
    if (!page) return;
    start.current = undefined;
    setDraft(undefined);
  }, [state.mode, page, ready]);
  const sel = state.packet?.selection;
  const rect =
    draft ??
    (sel?.type === 'image-rect' || (sel?.type === 'doc-page-rect' && sel.page === page) ? sel.normRect : null);
  return (
    <div
      className="art-region"
      data-mode={state.mode}
      style={{ cursor: pan ? 'grab' : textLayer && state.mode !== 'area' ? 'text' : 'crosshair' }}
      onPointerDown={(e) => {
        if (!ready || e.button !== 0) return;
        if (pan && state.mode !== 'area') {
          const el = e.currentTarget.parentElement!;
          moving.current = { el, x: e.clientX + el.scrollLeft, y: e.clientY + el.scrollTop };
          e.currentTarget.setPointerCapture(e.pointerId);
          return;
        }
        if (textLayer && state.mode !== 'area' && (e.target as Element).closest('.textLayer span')) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        if (page) gesture.current = drag('start');
        start.current = point(e);
      }}
      onPointerMove={(e) => {
        const m = moving.current;
        if (m) m.el.scrollTo(m.x - e.clientX, m.y - e.clientY);
        if (start.current) setDraft(box(start.current, point(e)));
      }}
      onPointerCancel={() => {
        if (page && start.current) drag('cancel');
        start.current = undefined;
        setDraft(undefined);
      }}
      onPointerUp={(e) => {
        moving.current = undefined;
        if (!start.current) return;
        const normRect = box(start.current, point(e));
        start.current = undefined;
        setDraft(undefined);
        if (normRect.width && normRect.height) {
          const root = e.currentTarget;
          if (!page) {
            pick({ type: 'image-rect', normRect, pixels: crop(root.querySelector('img')!, normRect) });
            return;
          }
          const selection = { type: 'doc-page-rect', page, normRect, converted };
          if (textLayer)
            pick({
              ...selection,
              pdfText: pdfText(root, normRect),
              pixels: crop(root.querySelector('canvas')!, normRect),
            });
          else {
            const current = gesture.current;
            void raster(root.firstElementChild as HTMLElement, normRect)
              .then((pixels) => {
                if (current?.()) pick({ ...selection, pixels });
              })
              .catch((e) => {
                if (current?.()) {
                  drag('cancel');
                  fail(e);
                }
              });
          }
        } else if (page) drag('cancel');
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
  const [zoom, setZoom] = useState(props.position.zoom ?? props.state.scene?.zoom ?? 100);
  const [pan, setPan] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(props.position.fit !== 'manual');
  useLayoutEffect(() => {
    if (!fit || !box.current) return;
    const el = box.current;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth) setZoom(Math.min(el.clientWidth / width, el.clientHeight / height, 1) * 100);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [width, height, fit]);
  const adjust = (n: number) => {
    setFit(false);
    props.position.fit = 'manual';
    props.position.zoom = n;
    setZoom(n);
  };
  return (
    <>
      <div>
        {width} × {height} <button onClick={() => adjust(Math.max(10, zoom - 25))}>−</button> {Math.round(zoom)}%{' '}
        <button onClick={() => adjust(Math.min(500, zoom + 25))}>＋</button>
        <button
          onClick={() => {
            props.position.fit = 'window';
            setFit(true);
          }}
        >
          适应窗口
        </button>
        <button onClick={() => adjust(100)}>1:1</button>
        <button aria-pressed={pan} onClick={() => setPan(!pan)}>
          {pan ? '恢复框选' : '拖拽平移'}
        </button>
      </div>
      <div ref={box} className="art-scroll" data-art-zoom={zoom}>
        <Region pan={pan} {...props}>
          <img draggable={false} src={dataUrl} style={{ width: (width * zoom) / 100 }} alt="图片产物" />
        </Region>
      </div>
    </>
  );
}
