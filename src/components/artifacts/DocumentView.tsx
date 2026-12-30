import { useCallback, useEffect, useLayoutEffect, useState, useRef } from 'react';
import type { ArtifactDocument, ArtifactMeta, ProbeState } from '../../types';
import { LocalMedia, SystemFileActions } from './SystemFileActions';
import { lazy, Suspense } from 'react';
const ExcelArtifactView = lazy(() =>
  import('./ExcelArtifactView').then((m) => ({ default: m.ExcelArtifactView })),
);
import { ImageArtifactView } from './ImageArtifactView';
import { MarkdownArtifactView } from './MarkdownArtifactView';
import { WordPptArtifactView } from './WordPptArtifactView';
import { PdfArtifactView } from './PdfArtifactView';
export type ReadingPosition = {
  top?: number;
  left?: number;
  pdfTop?: number;
  pdfLeft?: number;
  pdfPage?: number;
  converted?: boolean;
  slide?: number;
  slideZoom?: number;
  sheet?: string;
  sheetScroll?: { sheetViewStartRow: number; sheetViewStartColumn: number; offsetX: number; offsetY: number };
  zoom?: number;
  fit?: string;
  wrap?: boolean;
};
export type ViewProps = {
  position: ReadingPosition;
  fail: (e: unknown) => void;
  state: ProbeState;
  pick: (value: unknown) => void;
  clear: (preview?: 'light') => void;
  drag: (action: 'start' | 'cancel') => (() => boolean) | undefined;
};
export function DocumentView({
  state,
  meta,
  position,
  cwd,
}: {
  position: ReadingPosition;
  cwd: string;
  state: ProbeState;
  meta: ArtifactMeta;
}) {
  const { instanceId } = state,
    { snapshotId } = meta;
  const scene = useRef(position.top === undefined ? state.scene : { top: position.top, left: position.left ?? 0 });
  const [doc, setDoc] = useState<ArtifactDocument>();
  const [error, setError] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    window.vibeMeet.artifacts
      .readDocument({ instanceId, snapshotId })
      .then((r) => {
        if (live) r.ok ? setDoc(r.document) : setError(r.error);
      })
      .catch(() => {
        if (live) setError('文档读取失败');
      });
    return () => {
      live = false;
    };
  }, [instanceId, snapshotId]);
  useEffect(() => {
    if (state.packet?.selection.type === 'code-range') {
      const scroller = ref.current?.querySelector('.wrp-preview-scroll');
      if (scroller) scroller.scrollTop = Math.max(0, (state.packet.selection.startLine - 4) * 18);
    }
    if (state.packet)
      ref.current?.querySelector('[data-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.packet, doc]);
  useEffect(() => {
    if (!doc || !scene.current) return;
    const el = ref.current?.querySelector('.art-scroll,.art-markdown,.wrp-preview-scroll');
    if (!el || el.matches('.pdf-scroll,.art-word')) return;
    const restore = () => el.scrollTo(scene.current!.left, scene.current!.top);
    const observer = new ResizeObserver(restore);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    restore();
    const stop = () => observer.disconnect();
    el.addEventListener('wheel', stop, { once: true });
    const timer = setTimeout(stop, 1500);
    return () => {
      stop();
      clearTimeout(timer);
      el.removeEventListener('wheel', stop);
    };
  }, [doc]);
  const request = useRef(0);
  const cancelled = useRef(false);
  const draft = useRef<string>();
  const drag = useCallback(
    (value: 'start' | 'cancel') => {
      const token = value === 'start' ? crypto.randomUUID() : draft.current;
      if (!token) return;
      request.current++;
      draft.current = value === 'start' ? token : undefined;
      void window.vibeMeet.artifactView.command({ instanceId, snapshotId, op: 'office-drag', value, token });
      return () => draft.current === token && !cancelled.current;
    },
    [instanceId, snapshotId],
  );
  useLayoutEffect(
    () => () => {
      drag('cancel');
    },
    [drag, state.mode, state.converted],
  );
  useLayoutEffect(() => {
    if (!meta.kind.startsWith('office-')) return;
    request.current++;
    if (doc) setError('');
    // Mouseup/click can arrive before the main process echoes Escape.
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (state.mode === 'area' || draft.current)) {
        // A direct drag consumes Escape before the sidebar's close shortcut.
        if (draft.current) e.preventDefault();
        drag('cancel');
        request.current++;
        cancelled.current = true;
      }
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [meta, doc, state.mode, state.converted, state.packet?.token, drag]);
  const clear = (preview?: 'light') => {
    draft.current = undefined;
    request.current++;
    setError('');
    void window.vibeMeet.artifactView.command({ instanceId, op: 'clear', value: preview });
  };
  const pick = (selection: unknown) => {
    if (cancelled.current) return;
    const seq = ++request.current;
    const dragId = draft.current;
    draft.current = undefined;
    setError('');
    void window.vibeMeet.artifacts
      .buildSelectionPacket({ instanceId, snapshotId, selection, drag: dragId })
      .then((r) => {
        if (seq === request.current && !r.ok) setError(r.error);
      })
      .catch(() => {
        if (seq === request.current) setError('选区无效');
      });
  };
  const props = {
    state,
    pick,
    clear,
    drag,
    position,
    fail: (e: unknown) => setError(e instanceof Error ? e.message : '选区裁片生成失败，请重新选择'),
  };
  return (
    <div
      ref={ref}
      onScrollCapture={(e) => {
        const el = e.target as HTMLElement;
        if (el.matches('.art-scroll:not(.pdf-scroll),.art-markdown,.wrp-preview-scroll') && el.clientWidth) {
          position.top = el.scrollTop;
          position.left = el.scrollLeft;
        }
      }}
      className="art-document"
      onPointerDownCapture={() => {
        cancelled.current = false;
      }}
      onKeyDownCapture={(e) => {
        if (e.key === 'Enter' || e.key === ' ') cancelled.current = false;
      }}
    >
      {error && <p role="alert">{error}</p>}
      {!doc ? (
        !error && '正在读取快照…'
      ) : 'unknown' in doc ? (
        <>
          <p>暂不支持预览 {meta.entry}。以下操作针对工作区当前文件，危险类型仅允许定位。</p>
          <SystemFileActions cwd={cwd} entry={meta.entry} />
        </>
      ) : 'media' in doc ? (
        <LocalMedia {...doc} />
      ) : 'sheets' in doc ? (
        <Suspense fallback="正在加载表格…">
          <ExcelArtifactView {...doc} {...props} />
        </Suspense>
      ) : 'text' in doc ? (
        <MarkdownArtifactView meta={meta} text={doc.text} {...props} />
      ) : 'dataUrl' in doc ? (
        <ImageArtifactView {...doc} {...props} />
      ) : 'pdf' in doc ? (
        <PdfArtifactView pdf={doc.pdf} {...props} />
      ) : (
        <WordPptArtifactView doc={doc} snapshotId={snapshotId} {...props} />
      )}
    </div>
  );
}
