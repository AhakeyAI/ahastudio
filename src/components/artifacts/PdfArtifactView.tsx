import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { Region } from './ImageArtifactView';
import type { ViewProps } from './DocumentView';

function Page({
  doc,
  page,
  width,
  aspect,
  thumb = false,
  query,
  converted,
  ...props
}: ViewProps & {
  doc: PDFDocumentProxy;
  page: number;
  width: number;
  aspect: number;
  thumb?: boolean;
  query: string;
  converted?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    layer = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState(aspect);
  const [visible, setVisible] = useState(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const observer = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { rootMargin: '500px' });
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!visible || !canvas.current) return;
    const target = canvas.current,
      text = layer.current;
    let alive = true,
      stop = () => {};
    setReady(false);
    void Promise.all([doc.getPage(page), import('pdfjs-dist')])
      .then(async ([p, lib]) => {
        if (!alive) return;
        const size = p.getViewport({ scale: 1 });
        setRatio(size.height / size.width);
        const scale = width / size.width;
        const viewport = p.getViewport({ scale });
        const raster = p.getViewport({ scale: Math.min(scale * 2, 3200 / Math.max(size.width, size.height)) });
        target.width = raster.width;
        target.height = raster.height;
        const render = p.render({ canvas: target, viewport: raster });
        const tl =
          text && new lib.TextLayer({ container: text, viewport, textContentSource: p.streamTextContent() });
        text?.style.setProperty('--total-scale-factor', String(scale));
        stop = () => {
          render.cancel();
          tl?.cancel();
        };
        await Promise.all([render.promise, tl?.render()]);
        if (alive) setReady(true);
      })
      .catch(() => {
        if (alive) setError('页面渲染失败');
      });
    return () => {
      alive = false;
      stop();
      text?.replaceChildren();
      target.width = target.height = 0;
    };
  }, [doc, visible, width, page]);
  useEffect(() => {
    if (!ready || !layer.current) return;
    for (const span of layer.current.querySelectorAll('span'))
      span.classList.toggle('art-found', !!query && !!span.textContent?.toLowerCase().includes(query));
  }, [ready, query, visible]);
  return (
    <div ref={box} className="art-pdf-page" data-page={page} style={{ width, height: width * ratio }}>
      {error}
      {visible &&
        (thumb ? (
          <canvas ref={canvas} />
        ) : (
          <Region {...props} textLayer ready={ready} page={page} converted={converted}>
            <canvas ref={canvas} />
            <div className="textLayer" ref={layer} />
          </Region>
        ))}
    </div>
  );
}

export function PdfArtifactView({
  pdf,
  converted,
  onFailure,
  ...props
}: ViewProps & {
  pdf: Uint8Array;
  converted?: boolean;
  onFailure?: () => void;
}) {
  const { position, state } = props;
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [error, setError] = useState('');
  const [measured, setMeasured] = useState(false);
  const [page, setPage] = useState(position.pdfPage ?? state.scene?.page ?? 1);
  const [size, setSize] = useState({ w: 500, h: 700 });
  const [base, setBase] = useState({ width: 595, height: 842 });
  const [fit, setFit] = useState(position.fit ?? 'width');
  const [scale, setScale] = useState(position.zoom ?? 1);
  const [side, setSide] = useState<'thumb' | 'outline' | ''>('');
  const [outline, setOutline] = useState<{ name: string; page: number }[]>([]);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<number[]>([]);
  const [index, setIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  // Quantize the zoom button's result once, not each new page width.
  // Otherwise replacing a page with an equally tall, narrower one also
  // changes its rendered height and drifts the following page's scroll origin.
  const width = Math.max(
    80,
    fit === 'width'
      ? size.w
      : fit === 'window'
        ? Math.floor(Math.min(size.w, (size.h * base.width) / base.height))
        : base.width * scale,
  );
  const jump = (n: number) => {
    if (!doc || !scroll.current) return;
    n = Math.min(doc.numPages, Math.max(1, n));
    const el = scroll.current.children[n - 1] as HTMLElement;
    if (el) scroll.current.scrollTop = el.offsetTop - 10;
    setPage((position.pdfPage = n));
  };
  useEffect(() => {
    let dead = false,
      stop = () => {};
    void import('pdfjs-dist')
      .then(async (lib) => {
        if (dead) return;
        lib.GlobalWorkerOptions.workerSrc = workerUrl;
        const task = lib.getDocument({ data: Uint8Array.from(pdf), useWasm: false, maxImageSize: 32000000 });
        stop = () => {
          void task.destroy();
        };
        task.onPassword = () => {
          if (!dead) setError('暂不支持加密 PDF');
          stop();
        };
        const result = await task.promise;
        const viewport = (await result.getPage(1)).getViewport({ scale: 1 });
        if (dead) return;
        setBase({ width: viewport.width, height: viewport.height });
        setDoc(result);
        const entries: { name: string; page: number }[] = [];
        async function visit(nodes: Awaited<ReturnType<PDFDocumentProxy['getOutline']>>, prefix = '') {
          for (const node of nodes ?? []) {
            if (dead) return;
            const dest = typeof node.dest === 'string' ? await result.getDestination(node.dest) : node.dest;
            if (dest)
              entries.push({
                name: prefix + node.title,
                page: 1 + (typeof dest[0] === 'number' ? dest[0] : await result.getPageIndex(dest[0])),
              });
            await visit(node.items, prefix + '　');
          }
        }
        void result
          .getOutline()
          .then((nodes) => visit(nodes))
          .then(() => {
            if (!dead) setOutline(entries);
          })
          .catch(() => setError('大纲不可用'));
      })
      .catch(() => {
        if (!dead) {
          setError('PDF 加载失败');
          onFailure?.();
        }
      });
    return () => {
      dead = true;
      stop();
    };
  }, [pdf]);
  useLayoutEffect(() => {
    const el = scroll.current!;
    const observer = new ResizeObserver(() => {
      setMeasured(!!el.clientWidth && !!el.clientHeight);
      if (el.clientWidth) setSize({ w: el.clientWidth - 32, h: el.clientHeight - 32 });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!doc || !measured || !el?.clientWidth || !el.clientHeight) return;
    const selection = state.packet?.selection;
    const n = selection?.type === 'doc-page-rect' ? selection.page : (position.pdfPage ?? page);
    jump(n);
    if (!selection) {
      el.scrollTop += position.pdfTop ?? 0;
      el.scrollLeft = position.pdfLeft ?? 0;
    }
    if (selection)
      requestAnimationFrame(() =>
        scroll.current?.querySelector('[data-selected=true]')?.scrollIntoView({ block: 'nearest' }),
      );
  }, [doc, width, measured, state.packet?.token]);
  const zoom = (delta: number) => {
    setFit((position.fit = 'manual'));
    const next = Math.max(0.25, Math.min(4, width / base.width + delta));
    setScale((position.zoom = Math.max(0.25, Math.floor(base.width * next) / base.width)));
  };
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!root.current?.getClientRects().length || !(e.ctrlKey || e.metaKey)) return;
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        input.current?.select();
      }
      if (['+', '=', '-'].includes(e.key)) {
        e.preventDefault();
        zoom(e.key === '-' ? -0.15 : 0.15);
      }
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  });
  const term = query.trim().toLowerCase();
  useEffect(() => {
    let dead = false;
    setHits([]);
    setIndex(0);
    if (!doc || !term) return;
    const timer = setTimeout(async () => {
      const matches: number[] = [];
      try {
        for (let n = 1; n <= doc.numPages && !dead; n++) {
          const text = await (await doc.getPage(n)).getTextContent();
          if (
            text.items
              .map((v) => ('str' in v ? v.str : ''))
              .join('')
              .toLowerCase()
              .includes(term)
          ) {
            matches.push(n);
            if (matches.length === 1 && !dead) jump(n);
          }
        }
        if (!dead) setHits(matches);
      } catch {
        if (!dead) setError('无法搜索此文档');
      }
    }, 180);
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [doc, term]);
  const pages = Array.from({ length: doc?.numPages ?? 0 }, (_, i) => i + 1);
  return (
    <div ref={root} className="art-pdf">
      <div className="art-options">
        <button onClick={() => setSide(side === 'thumb' ? '' : 'thumb')}>缩略图</button>
        <button onClick={() => setSide(side === 'outline' ? '' : 'outline')}>大纲</button>
        <button disabled={page <= 1} onClick={() => jump(page - 1)}>
          上一页
        </button>
        {page} / {doc?.numPages ?? '…'}
        <button disabled={page === doc?.numPages} onClick={() => jump(page + 1)}>
          下一页
        </button>
        <button onClick={() => zoom(-0.15)}>−</button>
        {Math.round((width / base.width) * 100)}%<button onClick={() => zoom(0.15)}>＋</button>
        <button onClick={() => setFit((position.fit = 'width'))}>适应页宽</button>
        <button onClick={() => setFit((position.fit = 'window'))}>适应窗口</button>
        <input
          ref={input}
          type="search"
          placeholder="全文搜索"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && hits.length) {
              const i = (index + (e.shiftKey ? -1 : 1) + hits.length) % hits.length;
              setIndex(i);
              jump(hits[i]);
            }
          }}
        />
        {term && (hits.length ? index + 1 + ' / ' + hits.length + ' 页' : '未找到')}
        {error}
      </div>
      <div className="art-viewer">
        {side && (
          <nav>
            {side === 'outline'
              ? outline.length
                ? outline.map((v, i) => (
                    <button key={i} onClick={() => jump(v.page)}>
                      {v.name}
                    </button>
                  ))
                : '没有目录大纲'
              : doc &&
                pages.map((n) => (
                  <button key={n} aria-pressed={page === n} onClick={() => jump(n)}>
                    <Page
                      aspect={base.height / base.width}
                      doc={doc}
                      page={n}
                      width={94}
                      thumb
                      query=""
                      {...props}
                    />
                    {n}
                  </button>
                ))}
          </nav>
        )}
        <div
          className="art-scroll pdf-scroll"
          ref={scroll}
          data-art-page={page}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (!el.clientWidth || !doc) return;
            let lo = 0,
              hi = el.children.length - 1;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi) / 2);
              if ((el.children[mid] as HTMLElement).offsetTop <= el.scrollTop + 20) lo = mid;
              else hi = mid - 1;
            }
            position.pdfLeft = el.scrollLeft;
            position.pdfTop = el.scrollTop - (el.children[lo] as HTMLElement).offsetTop + 10;
            if (page !== lo + 1) setPage((position.pdfPage = lo + 1));
          }}
        >
          {doc &&
            pages.map((n) => (
              <Page
                aspect={base.height / base.width}
                key={n}
                doc={doc}
                page={n}
                width={width}
                query={term}
                converted={converted}
                {...props}
              />
            ))}
        </div>
      </div>
    </div>
  );
}
