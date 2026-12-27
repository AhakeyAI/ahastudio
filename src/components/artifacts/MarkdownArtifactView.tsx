import { useState } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { remarkCjk } from '../../lib/remark-cjk';
import { FileBody, DiffBody } from '../PanelPreview';
import type { ArtifactMeta } from '../../types';
import type { ViewProps } from './DocumentView';
const ignore = () => {};
export function MarkdownArtifactView({
  text,
  meta,
  state,
  pick,
  clear,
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
  if (/\.(diff|patch)$/i.test(meta.entry))
    return (
      <DiffBody
        frozenDiff={text}
        token={meta.snapshotId}
        target={{ kind: 'diff', cwd: '', path: meta.entry, staged: false, group: 'changes' }}
        selection={range}
        onContext={ignore}
        onSelectLine={onSelectLine}
      />
    );
  return (
    <>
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
      {source ? (
        <FileBody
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
              img: ({ alt }) => <span>{alt}</span>,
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
