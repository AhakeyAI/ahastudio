import { memo, useMemo } from 'react';
import { parsePostBlocks } from '../../lib/swarm-view-model';

/** Board post body: paragraphs, inline code, fenced code, clickable `#seq` refs and `@mentions`. */
export const SwarmPostText = memo(function SwarmPostText({
  text, onRef, knownSeqs,
}: { text: string; onRef?: (seq: number) => void; knownSeqs?: ReadonlySet<number> }) {
  const blocks = useMemo(() => parsePostBlocks(text), [text]);
  return (
    <div className="swarm-post-text">
      {blocks.map((block, i) => block.kind === 'fence' ? (
        <pre key={i} className="swarm-post-fence">{block.text}</pre>
      ) : (
        <p key={i}>
          {block.segments.map((seg, j) => {
            if (seg.kind === 'code') return <code key={j}>{seg.text}</code>;
            if (seg.kind === 'mention') return <span key={j} className="swarm-post-mention">@{seg.name}</span>;
            if (seg.kind === 'ref') {
              const known = !knownSeqs || knownSeqs.has(seg.seq);
              return (
                <button
                  key={j}
                  type="button"
                  className="swarm-ref"
                  disabled={!onRef || !known}
                  title={known ? `跳到 #${seg.seq}` : `#${seg.seq} 不在已加载的看板里`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRef?.(seg.seq);
                  }}
                >
                  #{seg.seq}
                </button>
              );
            }
            return <span key={j}>{seg.text}</span>;
          })}
        </p>
      ))}
    </div>
  );
});
