import { useEffect, useState, useRef } from 'react';
import type { ArtifactDocument, ArtifactMeta, ProbeState } from '../../types';
import { ExcelArtifactView } from './ExcelArtifactView';
import { ImageArtifactView } from './ImageArtifactView';
import { MarkdownArtifactView } from './MarkdownArtifactView';
import { WordPptArtifactView } from './WordPptArtifactView';
import { PdfArtifactView } from './PdfArtifactView';
export type ViewProps = { state: ProbeState; pick: (value: unknown) => void; clear: () => void };
export function DocumentView({ state, meta }: { state: ProbeState; meta: ArtifactMeta }) {
  const { instanceId } = state,
    { snapshotId } = meta;
  const scene = useRef(state.scene);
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
      ref.current
        ?.querySelector('[data-selected=true]')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [state.packet, doc]);
  useEffect(() => {
    if (!doc || !scene.current) return;
    const el = ref.current?.querySelector('.art-scroll,.art-markdown,.wrp-preview-scroll');
    if (!el) return;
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
  const clear = () => {
    void window.vibeMeet.artifactView.command({ instanceId, op: 'clear' });
  };
  const pick = (selection: unknown) => {
    setError('');
    void window.vibeMeet.artifacts
      .buildSelectionPacket({ instanceId, snapshotId, selection })
      .then((r) => {
        if (!r.ok) setError(r.error);
      })
      .catch(() => setError('选区无效'));
  };
  const props = { state, pick, clear };
  return (
    <div ref={ref} className="art-document">
      {error && <p role="alert">{error}</p>}
      {!doc ? (
        !error && '正在读取快照…'
      ) : 'sheets' in doc ? (
        <ExcelArtifactView sheets={doc.sheets} {...props} />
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
