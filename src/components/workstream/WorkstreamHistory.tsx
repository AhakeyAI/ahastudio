import { useEffect, useState } from 'react';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import type { AskUserQueueItem } from '../../types';
import './workstream.css';

const labels: Record<AskUserQueueItem['status'], string> = {
  pending: '待答复', answered: '已答复', dismissed: '已跳过', withdrawn: '已撤回', superseded: '已替换',
};

type Cursor = number | { createdAt: number; id: string } | null;
type Page = { rows: { key: string; label: string; text: string }[]; next: Cursor };

async function loadPage(workstreamId: string, asks: boolean, cursor: Cursor): Promise<Page> {
  const api = getWorkstreamTransport();
  if (asks) {
    const result = await api.askPage({ workstreamId, after: typeof cursor === 'object' ? cursor : null, limit: 50 });
    if (!result.ok) throw new Error(result.error);
    return {
      rows: result.items.map(item => ({ key: item.id, label: `${labels[item.status]} · ${new Date(item.createdAt).toLocaleString()}`,
        text: item.questions.map((q, i) => {
          const answer = item.answers?.[i];
          const reply = answer && [...answer.selectedLabels, answer.customText].filter(Boolean).join('、');
          return reply ? `${q.question}\n答：${reply}` : q.question;
        }).join('\n'),
      })),
      next: result.more ? result.cursor : null,
    };
  }
  const result = await api.boardSince({ workstreamId, before: typeof cursor === 'number' ? cursor : undefined, limit: 50 });
  if (!result.ok) throw new Error(result.error);
  return {
    rows: result.events.slice().reverse().map(e => ({ key: String(e.seq), label: `#${e.seq} · ${e.channel} · ${e.from}`, text: e.post?.text ?? e.summary })),
    next: result.more ? result.cursor : null,
  };
}

/** History is independent of the live tail: incoming pushes must not move the page being read. */
export function WorkstreamHistory({ workstreamId }: { workstreamId: string }) {
  const [mode, setMode] = useState<'board' | 'asks' | null>(null);
  const [stack, setStack] = useState<Cursor[]>([null]);
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!mode) return;
    let cancelled = false;
    setError('');
    setPage(null);
    void loadPage(workstreamId, mode === 'asks', stack.at(-1) ?? null).then(
      value => { if (!cancelled) setPage(value); },
      reason => { if (!cancelled) setError(String(reason)); },
    );
    return () => { cancelled = true; };
  }, [mode, stack, workstreamId]);
  return <section className="ws-ui ws-history">
    <div className="ws-history-nav">
      {(['board', 'asks'] as const).map(kind => <button className="ws-btn is-ghost" key={kind} type="button" aria-expanded={mode === kind}
        onClick={() => { setStack([null]); setMode(mode === kind ? null : kind); }}>{kind === 'asks' ? '提问记录' : '看板历史'}</button>)}
      {mode && <>
        <button type="button" className="ws-btn" disabled={stack.length === 1} onClick={() => setStack(stack.slice(0, -1))}>上一页</button>
        <span>{stack.length}</span>
        <button type="button" className="ws-btn" disabled={!page?.next} onClick={() => page?.next && setStack([...stack, page.next])}>下一页</button>
      </>}
    </div>
    {mode && <div key={`${mode}:${stack.length}`} className="ws-history-page" aria-live="polite">
      {error || (!page && '正在加载…')}
      {page?.rows.length === 0 && '暂无记录'}
      {page?.rows.map(row => <article key={row.key}><small>{row.label}</small><div>{row.text}</div></article>)}
    </div>}
  </section>;
}
