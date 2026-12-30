import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ArtifactSlides, ArtifactWord } from '../../types';
import type { ViewProps } from './DocumentView';
import { PdfArtifactView } from './PdfArtifactView';
import { Region } from './ImageArtifactView';
import { raster, whole } from './visual-selection';

// docx-preview splits paragraph objects by copying their properties before creating
// DOM pages. Attach identities to the source model first, including the actual cells
// (layout-only placeholders such as gridBefore never get a source identity).
type WordNode = { type: string; className?: string; children?: WordNode[] };
const lostWord = '无法核对 Word 源段或单元格，请刷新后重新圈选';
function markWordSources(root: WordNode, doc: ArtifactWord) {
  const prefix = 'aha-' + crypto.randomUUID() + '-';
  const targets = new Map<string, { index: number; cell?: number; text: string }>();
  let index = 0,
    table = -1;
  const mark = (node: WordNode, text: string, cell?: number) => {
    const tag = prefix + targets.size;
    targets.set(tag, { index, cell, text });
    node.className = ((node.className ?? '') + ' ' + tag).trim();
  };
  for (const node of root.children ?? []) {
    if (node.type === 'paragraph') {
      if (doc.paths[index] || doc.paragraphs[index] === undefined) return;
      mark(node, doc.paragraphs[index]);
      index++;
    } else if (node.type === 'table') {
      table++;
      for (const [row, tr] of (node.children ?? []).entries()) {
        const path = doc.paths[index],
          cells = tr.children ?? [];
        if (
          tr.type !== 'row' ||
          path?.table !== table ||
          path.row !== row ||
          doc.tableRows[index]?.length !== cells.length
        )
          return;
        for (const [c, cell] of cells.entries()) {
          if (cell.type !== 'cell') return;
          mark(cell, doc.tableRows[index][c], c);
        }
        index++;
      }
    }
  }
  if (index === doc.paragraphs.length) return targets;
}

function Word({ doc, state, pick, drag, fail, position }: ViewProps & { doc: ArtifactWord }) {
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const node = host.current!;
    const shadow = node.shadowRoot ?? node.attachShadow({ mode: 'open' });
    const content = document.createElement('div');
    const style = document.createElement('style');
    style.textContent =
      '.docx-wrapper{min-width:max-content} article :is(p,td){cursor:pointer} article :is(p,td):hover{outline:1px dashed #6893ee} [data-selected]{background:#d6e8ff!important;outline:2px solid #4281eb}';
    let live = true;
    void import('docx-preview')
      .then(async (lib) => {
        const options = { renderAltChunks: false, ignoreFonts: true, useBase64URL: true, renderComments: false };
        const parsed = await lib.parseAsync(doc.word, options);
        const targets = markWordSources(parsed.documentPart.body, doc);
        content.replaceChildren(...(await lib.renderDocument(parsed, options)));
        if (!live) return;
        content.querySelectorAll('iframe,object,embed,script,link').forEach((el) => el.remove());
        content.querySelectorAll('a').forEach((el) => el.removeAttribute('href'));
        content.querySelectorAll('img').forEach((el) => {
          if (!el.src.startsWith('data:image/')) el.removeAttribute('src');
        });
        await Promise.allSettled(
          Array.from(content.querySelectorAll('img[src]'), (image) => (image as HTMLImageElement).decode()),
        );
        if (!live) return;
        const blocks = content.querySelectorAll<HTMLElement>('article p, article td');
        if (!blocks.length && doc.paragraphs.length) throw Error('文档正文排版失败');
        const groups = new Map<string, HTMLElement[]>();
        for (const el of blocks) {
          const tag = Array.from(el.classList).find((c) => targets?.has(c));
          if (!tag) continue;
          const parts = groups.get(tag) ?? [];
          parts.push(el);
          groups.set(tag, parts);
        }
        for (const [tag, parts] of groups) {
          const { index, cell, text } = targets!.get(tag)!;
          // Verify the joined fragments against the parser's original, never search by text.
          const normalize = (s: string) => s.replace(/[\t\n\r\u00ad]/g, '');
          if (
            normalize(parts.map((el) => el.textContent).join('')) !== normalize(text) ||
            (cell !== undefined && (parts.length !== 1 || parts[0].querySelector('table')))
          )
            continue;
          parts.forEach((el, i) => {
            el.dataset.block = String(index);
            el.dataset.fragment = String(i);
            if (cell !== undefined) el.dataset.cell = String(cell);
          });
        }
        content.onclick = (e) => {
          const target =
            e.target instanceof Element ? e.target.closest<HTMLElement>('article td, article p') : null;
          if (!target) return;
          e.preventDefault();
          const el = target.closest<HTMLElement>('[data-block]');
          const current = drag('start');
          if (!el) {
            drag('cancel');
            fail(new Error(lostWord));
            return;
          }
          const i = Number(el.dataset.block);
          const cell = el.dataset.cell === undefined ? undefined : Number(el.dataset.cell);
          const text = cell === undefined ? doc.paragraphs[i] : doc.tableRows[i][cell];
          void raster(el)
            .then((pixels) => {
              if (live && current?.())
                pick({
                  type: 'doc-page-rect',
                  page: i + 1,
                  normRect: whole,
                  cell,
                  pixels,
                  wordSource: doc.wordHash + ':' + i + ':' + (cell ?? 'p'),
                  wordFragment: Number(el.dataset.fragment),
                  wordText: text.slice(0, 8000),
                });
            })
            .catch((e) => {
              if (live && current?.()) {
                drag('cancel');
                fail(e);
              }
            });
        };
        shadow.replaceChildren(content, style);
        setReady(true);
      })
      .catch((e) => {
        if (live) {
          console.warn('[office] Word preview', e);
          fail(new Error('Word 排版未能加载，请检查文档格式，或使用上方本机转 PDF 精看。'));
        }
      });
    return () => {
      live = false;
      shadow.replaceChildren();
    };
  }, [doc]);
  useLayoutEffect(() => {
    if (!ready) return;
    const node = host.current!;
    const shadow = node.shadowRoot!;
    const s = state.packet?.selection;
    shadow.querySelectorAll('[data-selected]').forEach((el) => el.removeAttribute('data-selected'));
    let target: HTMLElement | undefined;
    if (s?.type === 'doc-page-rect') {
      const cell = s.tablePath?.cell;
      const matches = shadow.querySelectorAll<HTMLElement>(
        '[data-block="' +
          s.blockIndex +
          '"][data-fragment="' +
          (s.wordFragment ?? 0) +
          '"]' +
          (cell !== undefined ? '[data-cell="' + cell + '"]' : ''),
      );
      if (s.wordSource !== doc.wordHash + ':' + s.blockIndex + ':' + (cell ?? 'p') || matches.length !== 1) {
        fail(new Error(lostWord));
        return;
      }
      target = matches[0];
      target.dataset.selected = 'true';
    }
    // A hidden tab can remain unmeasurable indefinitely. Restore only once,
    // after layout and image decoding, and yield immediately to user input.
    const observer = new ResizeObserver(restore);
    const stop = () => observer.disconnect();
    function restore() {
      if (!node.clientWidth || !node.clientHeight || !node.scrollHeight) return;
      stop();
      if (target) target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      else node.scrollTo(position.left ?? 0, position.top ?? 0);
    }
    observer.observe(node);
    node.addEventListener('wheel', stop);
    node.addEventListener('pointerdown', stop);
    node.addEventListener('keydown', stop);
    restore();
    return () => {
      stop();
      node.removeEventListener('wheel', stop);
      node.removeEventListener('pointerdown', stop);
      node.removeEventListener('keydown', stop);
    };
  }, [ready, state.packet?.token, doc]);
  return <div aria-label="Word 排版预览" ref={host} className="art-scroll art-word" />;
}

type SlideObject = ArtifactSlides['pagesData'][number]['shapes'][number];

function SlideShape({ doc, v, scale }: { doc: ArtifactSlides; v: SlideObject; scale: number }) {
  const { basis, left, top, w, h, flipX, flipY } = v.content;
  const { dst, src } = v.picture ?? {};
  const width = v.cx * scale, height = v.cy * scale;
  const points = (path: SlideObject['points']) =>
    path.map(([x, y]) => (x - v.x) * scale + ',' + (y - v.y) * scale).join(' ');
  const stroke = {
    stroke: v.stroke ?? 'none',
    // Keep hairline node outlines visible at thumbnail scale.
    strokeWidth: v.line || !v.strokeWidth ? v.strokeWidth * scale : Math.max(0.5, v.strokeWidth * scale),
    strokeDasharray: v.dash?.map(n => n * scale).join(' '),
  };
  return (
    <div
      data-shape-id={v.shapeId}
      data-layer={v.layer}
      style={{ position: 'absolute', left: v.x * scale, top: v.y * scale, width, height }}
    >
      {/* Keep the viewport drawable on a zero-span axis without changing the path. */}
      {(v.stroke || (!v.line && v.fill)) && (
        <svg
          aria-hidden="true"
          width={Math.max(1, width)}
          height={Math.max(1, height)}
          style={{ position: 'absolute', inset: 0, overflow: 'visible', pointerEvents: 'none' }}
        >
          {v.line ? (
            <polyline points={points(v.points)} fill="none" {...stroke} />
          ) : (
            <polygon points={points(v.points)} fill={v.fill ?? 'none'} {...stroke} />
          )}
          {v.arrows.map((arrow, i) => <polygon key={i} points={points(arrow)} fill={v.stroke} />)}
        </svg>
      )}
      {(v.image || v.table || v.paragraphs.length > 0) && (
        <div
          style={{
            position: 'absolute',
            left: left * scale,
            top: top * scale,
            width: w * scale,
            height: h * scale,
            transformOrigin: '0 0',
            overflow: v.picture ? 'hidden' : undefined,
            // Text follows the transformed frame without mirroring its glyphs.
            transform: 'matrix(' + basis.join(',') + ',0,0)' + (v.image ? '' :
              ' translate(' + (flipX < 0 ? '100%' : '0') + ',' + (flipY < 0 ? '100%' : '0') + ')' +
              ' scale(' + flipX + ',' + flipY + ')'),
            display: 'flex',
            flexDirection: 'column',
            justifyContent: v.anchor === 'ctr' ? 'center' : v.anchor === 'b' ? 'flex-end' : 'flex-start',
            color: v.color ?? '#111',
            fontSize: v.size * 127 * scale,
            lineHeight: 1.18,
          }}
        >
          {v.image && dst && src ? (
            <div style={{
              position: 'absolute', overflow: 'hidden', opacity: v.picture?.opacity,
              left: dst.x * w * scale, top: dst.y * h * scale,
              width: dst.w * w * scale, height: dst.h * h * scale,
            }}>
              <img src={doc.images[v.image]} alt="" style={{
                position: 'absolute', maxWidth: 'none', maxHeight: 'none',
                left: -src.x / src.w * dst.w * w * scale, top: -src.y / src.h * dst.h * h * scale,
                width: dst.w / src.w * w * scale, height: dst.h / src.h * h * scale,
              }} />
            </div>
          ) : v.image ? (
            <img src={doc.images[v.image]} alt="" style={{ width: '100%', height: '100%' }} />
          ) : v.table ? (
            <table>
              <tbody>
                {v.table.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            v.paragraphs.map((p, j) => (
              <div
                key={j}
                style={{ textAlign: p.align === 'ctr' ? 'center' : p.align === 'r' ? 'right' : 'left' }}
              >
                {p.spans.length
                  ? p.spans.map((span, k) => (
                      <span
                        key={k}
                        style={{
                          color: span.color,
                          fontWeight: span.bold ? 700 : undefined,
                          fontSize: (span.size ?? v.size) * 127 * scale,
                          fontStyle: span.italic ? 'italic' : undefined,
                        }}
                      >
                        {span.text}
                      </span>
                    ))
                  : p.text}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function Slide({ doc, index, width }: { doc: ArtifactSlides; index: number; width: number }) {
  const page = doc.pagesData[index];
  const scale = width / doc.width;
  return (
    <div
      className="art-slide-canvas"
      style={{
        width,
        height: doc.height * scale,
        backgroundColor: page.background,
        backgroundImage: page.backdrop ? 'url(' + doc.images[page.backdrop] + ')' : undefined,
      }}
    >
      {page.shapes.map((v, i) => <SlideShape key={i} doc={doc} v={v} scale={scale} />)}
      {!page.shapes.length && page.text && <div style={{ padding: '5%', fontSize: width / 25 }}>{page.text}</div>}
    </div>
  );
}

function Slides({ doc, ...props }: ViewProps & { doc: ArtifactSlides }) {
  const { position, state } = props;
  const panel = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [zoom, updateZoom] = useState(position.slideZoom ?? 1);
  const setZoom = (v: number) => updateZoom((position.slideZoom = v));
  const [index, setIndex] = useState(Math.min(doc.slides.length - 1, position.slide ?? 0));
  const select = (i: number) => setIndex((position.slide = Math.max(0, Math.min(doc.slides.length - 1, i))));
  useLayoutEffect(() => {
    const el = panel.current!;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth)
        setWidth(Math.max(100, Math.min(el.clientWidth - 20, ((el.clientHeight - 24) * doc.width) / doc.height)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [doc]);
  const lastToken = useRef<string>();
  useEffect(() => {
    // Mode changes resend the old packet over IPC. Only a new selection
    // (including history recall) or an explicit locate should turn the page.
    const { packet, locateSlide } = state;
    const changed = packet?.token !== lastToken.current;
    lastToken.current = packet?.token;
    if (packet?.selection.type === 'doc-page-rect' && (changed || locateSlide))
      select(packet.selection.page - 1);
  }, [state.packet, state.locateSlide]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        !panel.current?.getClientRects().length ||
        (e.target as HTMLElement).closest('textarea,input,[contenteditable=true]')
      )
        return;
      if (['ArrowRight', 'PageDown', 'ArrowLeft', 'PageUp'].includes(e.key)) {
        e.preventDefault();
        select(index + (['ArrowRight', 'PageDown'].includes(e.key) ? 1 : -1));
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  return (
    <>
      <div className="art-options">
        <button onClick={() => select(index - 1)} disabled={!index}>
          上一页
        </button>
        {index + 1} / {doc.slides.length}
        <button onClick={() => select(index + 1)} disabled={index === doc.slides.length - 1}>
          下一页
        </button>
        <button onClick={() => setZoom(1)}>适应窗口</button>
        <button onClick={() => setZoom(Math.max(0.25, zoom - 0.25))}>−</button>
        {Math.round(zoom * 100)}%<button onClick={() => setZoom(Math.min(4, zoom + 0.25))}>＋</button>
      </div>
      <div className="art-viewer">
        <nav>
          {doc.slides.map((_, i) => (
            <button key={i} aria-pressed={index === i} onClick={() => select(i)}>
              <Slide doc={doc} index={i} width={100} />
              幻灯片 {i + 1}
            </button>
          ))}
        </nav>
        <div ref={panel} className="art-scroll art-slides" data-art-page={index + 1}>
          {index >= 0 && (
            <Region {...props} key={index} page={index + 1}>
              <Slide doc={doc} index={index} width={width * zoom} />
            </Region>
          )}
        </div>
      </div>
    </>
  );
}

export function WordPptArtifactView({
  doc,
  snapshotId,
  ...props
}: ViewProps & { doc: ArtifactWord | ArtifactSlides; snapshotId: string }) {
  const [pdf, setPdf] = useState<Uint8Array>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const { position, state } = props;
  const paged = state.converted && pdf;
  const convert = async () => {
    setBusy(true);
    setNote('');
    try {
      const res = await window.vibeMeet.artifacts.convertHighFidelity({
        snapshotId,
        instanceId: state.instanceId,
      });
      if (res.ok && res.pdf) {
        position.converted = true;
        setPdf(res.pdf);
      } else setNote(res.ok ? (res.fallbackReason ?? '请重新转换') : res.error);
    } catch {
      setNote('转换失败，请检查本机转换程序后重试。');
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (position.converted) void convert();
  }, []);
  return (
    <>
      <div className="art-options">
        <button
          disabled={busy}
          data-convert={!!paged}
          onClick={() => {
            if (!paged) return void convert();
            position.converted = false;
            props.clear('light');
            setPdf(undefined);
          }}
        >
          {busy ? '正在转换…' : paged ? '返回默认排版' : '复杂版式 · 本机转 PDF 精看'}
        </button>
        <span role="status">{note}</span>
      </div>
      {paged ? (
        <PdfArtifactView
          pdf={paged}
          converted
          {...props}
          onFailure={() => {
            props.clear('light');
            setPdf(undefined);
            setNote('分页文件不可用，请检查转换程序后重试。');
          }}
        />
      ) : busy && position.converted ? (
        <p>正在更新分页…</p>
      ) : 'slides' in doc ? (
        <Slides doc={doc} {...props} />
      ) : (
        <Word doc={doc} {...props} />
      )}
    </>
  );
}
