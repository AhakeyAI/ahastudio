import { useMemo, useEffect, useState, useRef } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { remarkCjk } from '../../lib/remark-cjk';
import { FileBody, DiffBody } from '../PanelPreview';
import type { ArtifactMeta } from '../../types';
import type { ViewProps } from './DocumentView';
function LocalImage({
  src,
  alt,
  instanceId,
  snapshotId,
}: {
  src?: string;
  alt?: string;
  instanceId: string;
  snapshotId: string;
}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    setUrl('');
    if (!src || /^([a-z]+:|\/|\\)/i.test(src)) return;
    let live = true;
    void window.vibeMeet.artifacts.localImage({ instanceId, snapshotId, src }).then((r) => {
      if (live && r.ok) setUrl(r.dataUrl);
    });
    return () => {
      live = false;
    };
  }, [src, instanceId, snapshotId]);
  return url ? <img src={url} alt={alt ?? ''} /> : <span>{alt}</span>;
}
const ignore = () => {};
export function MarkdownArtifactView({
  text,
  meta,
  state,
  pick,
  clear,
  position,
}: ViewProps & { text: string; meta: ArtifactMeta }) {
  const [source, setSource] = useState(meta.kind !== 'markdown');
  const sel = state.packet?.selection;
  const range = sel?.type === 'code-range' ? { anchor: sel.startLine - 1, focus: sel.endLine - 1 } : null;
  const onSelectLine = (i: number, extend: boolean) => {
    const anchor = extend && range ? range.anchor : i;
    pick({
      type: 'code-range',
      startLine: Math.min(anchor, i) + 1,
      endLine: Math.max(anchor, i) + 1,
    });
  };
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [outline, setOutline] = useState(false);
  const [wrap, setWrap] = useState(!!position.wrap);
  const search = useRef<HTMLInputElement>(null);
  const lines = useMemo(() => text.split(/\r?\n/), [text]);
  const hits = useMemo(
    () => (query ? lines.flatMap((line, i) => (line.toLowerCase().includes(query.toLowerCase()) ? [i] : [])) : []),
    [lines, query],
  );
  const match = hits[index] ?? -1;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && search.current?.getClientRects().length) {
        e.preventDefault();
        e.stopPropagation();
        search.current.select();
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);
  function locate(i: number) {
    const root = search.current?.closest('.art-document');
    if (!root || i < 0) return;
    if (source && !wrap) {
      const scroll = root.querySelector('.wrp-preview-scroll');
      if (scroll) scroll.scrollTop = Math.max(0, (i - 3) * 18);
    }
    const el = source
      ? root.querySelector('[data-line="' + i + '"]')
      : [...root.querySelectorAll<HTMLElement>('[data-start]')].find(
          (n) => Number(n.dataset.start) <= i + 1 && Number(n.dataset.end) >= i + 1,
        );
    el?.scrollIntoView({ block: 'center' });
    if (el && !source) el.classList.add('art-found');
  }
  useEffect(() => {
    search.current
      ?.closest('.art-document')
      ?.querySelectorAll('.art-markdown .art-found')
      .forEach((n) => n.classList.remove('art-found'));
    const timer = setTimeout(() => locate(match), 50);
    return () => clearTimeout(timer);
  }, [match, source, wrap]);
  const diff = /\.(diff|patch)$/i.test(meta.entry);
  return (
    <>
      <div className="art-options">
        <input
          type="search"
          ref={search}
          placeholder="页内搜索"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && hits.length)
              setIndex((index + (e.shiftKey ? -1 : 1) + hits.length) % hits.length);
          }}
        />
        {query && (
          <span>
            {hits.length ? index + 1 : 0} / {hits.length}
          </span>
        )}
        {source ? (
          <button aria-pressed={wrap} onClick={() => setWrap((position.wrap = !wrap))}>
            自动折行
          </button>
        ) : (
          <button aria-pressed={outline} onClick={() => setOutline(!outline)}>
            目录大纲
          </button>
        )}
        {meta.kind === 'markdown' && (
          <button
            onClick={() => {
              clear();
              setSource(!source);
            }}
          >
            {source ? '阅读' : '源码'}
          </button>
        )}
      </div>
      {!source && outline && (
        <nav className="art-outline">
          {lines.map((line, i) =>
            /^#{1,6}\s/.test(line) ? (
              <button key={i} onClick={() => locate(i)}>
                {line.replace(/^#+\s/, '')}
              </button>
            ) : null,
          )}
        </nav>
      )}
      {diff && !query && !wrap ? (
        <DiffBody
          frozenDiff={text}
          token={meta.snapshotId}
          target={{ kind: 'diff', cwd: '', path: meta.entry, staged: false, group: 'changes' }}
          selection={range}
          onContext={ignore}
          onSelectLine={onSelectLine}
        />
      ) : source ? (
        <FileBody
          wrap={wrap}
          match={match}
          frozenText={text}
          token={meta.snapshotId}
          target={{ kind: 'file', rootPath: '', relativePath: meta.entry }}
          selection={range}
          onContext={ignore}
          onSelectLine={onSelectLine}
        />
      ) : (
        <article
          className="art-markdown"
          onClick={(e) => {
            const block = (e.target as HTMLElement).closest<HTMLElement>('[data-start]');
            if (block)
              pick({
                type: 'code-range',
                startLine: Number(block.dataset.start),
                endLine: Number(block.dataset.end),
              });
          }}
        >
          <Markdown
            skipHtml
            remarkPlugins={[gfm, remarkCjk]}
            components={{
              img: ({ src, alt }) => (
                <LocalImage src={src} alt={alt} instanceId={state.instanceId} snapshotId={meta.snapshotId} />
              ),
              a: ({ children }) => <span>{children}</span>,
            }}
            rehypePlugins={[
              () => (tree: import('hast').Root) => {
                for (const node of tree.children)
                  if (node.type === 'element' && node.position) {
                    node.properties['data-start'] = node.position.start.line;
                    node.properties['data-end'] = node.position.end.line;
                    node.properties['data-selected'] =
                      range && node.position.start.line === range.anchor + 1 ? 'true' : 'false';
                  }
              },
            ]}
          >
            {text}
          </Markdown>
        </article>
      )}
    </>
  );
}
