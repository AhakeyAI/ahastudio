import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { Region } from './ImageArtifactView';
import type { ViewProps } from './DocumentView';
export function PdfArtifactView({
  pdf,
  converted,
  onFailure,
  ...props
}: ViewProps & { pdf: Uint8Array; converted?: boolean; onFailure?: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  useEffect(() => {
    const s = props.state.packet?.selection;
    if (doc && s?.type === 'doc-page-rect' && s.page <= doc.numPages) setPage(s.page);
  }, [doc, props.state.packet]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (error) onFailure?.();
  }, [error, onFailure]);
  useEffect(() => {
    let dead = false,
      stop = () => {};
    import('pdfjs-dist')
      .then(async (lib) => {
        if (dead) return;
        lib.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = lib.getDocument({
          data: Uint8Array.from(pdf),
          useWasm: false,
          maxImageSize: 32000000,
        });
        stop = () => {
          void task.destroy();
        };
        task.onPassword = () => {
          setError('暂不支持加密 PDF');
          stop();
        };
        const result = await task.promise;
        if (!dead) {
          setPage(Math.min(result.numPages, props.state.scene?.page ?? 1));
          setDoc(result);
        }
      })
      .catch(() => {
        if (!dead) setError('PDF 加载失败');
      });
    return () => {
      dead = true;
      stop();
    };
  }, [pdf]);
  useEffect(() => {
    let dead = false,
      stop = () => {};
    setReady(false);
    setError('');
    void doc
      ?.getPage(page)
      .then(async (p) => {
        if (dead || !canvas.current) return;
        const size = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({ scale: Math.min(2, 2400 / Math.max(size.width, size.height)) });
        const target = canvas.current;
        target.width = viewport.width;
        target.height = viewport.height;
        const job = p.render({ canvas: target, viewport });
        stop = () => job.cancel();
        await job.promise;
        if (!dead) setReady(true);
      })
      .catch(() => {
        if (!dead) setError('页面渲染失败');
      });
    return () => {
      dead = true;
      stop();
    };
  }, [page, doc]);
  return (
    <>
      <div>
        <button
          disabled={page <= 1}
          onClick={() => {
            props.clear();
            setPage(page - 1);
          }}
        >
          上一页
        </button>{' '}
        {page} / {doc?.numPages ?? '…'}{' '}
        <button
          disabled={!doc || page >= doc.numPages}
          onClick={() => {
            props.clear();
            setPage(page + 1);
          }}
        >
          下一页
        </button>
        {error}
      </div>
      <div className="art-scroll" data-art-page={page}>
        <Region key={page} page={page} converted={converted} {...props}>
          <canvas style={{ visibility: ready ? 'visible' : 'hidden' }} ref={canvas} />
        </Region>
      </div>
    </>
  );
}
