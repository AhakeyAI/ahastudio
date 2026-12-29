// Durable-history controls shared by every session timeline view: older pages, earlier items of
// a large turn, and the full text of a field that outgrew its live cap.
import { createContext, useContext, useEffect, useRef, useState } from 'react';

export interface TimelineTextSlice { text: string; offset: number; total: number; done: boolean }

export interface TimelineHistoryControls {
  /** Timeline handle (`agent-session-...`, `workstream:...`, `swarm:...`), for resetting loader state on switch. */
  handle: string;
  readText: (input: { turnKey: string; itemId: string; field: string; offset?: number }) => Promise<TimelineTextSlice>;
  loadEarlierItems: (turnKey: string, before: number) => void;
  /** Turns whose earlier items are being read. */
  loadingItems: ReadonlySet<string>;
  /** Per-turn errors from `loadEarlierItems`, shown inline next to `EarlierItemsNote`. */
  itemErrors?: Readonly<Record<string, string>>;
}

export const TimelineHistoryContext = createContext<TimelineHistoryControls | null>(null);

/** The slot above the oldest shown turn: page older turns in, or note that all of them are shown. */
export function TimelineOlderSlot({ more, exhausted, loading, error, onLoad }: {
  more: boolean; exhausted: boolean; loading: boolean; error: string | null; onLoad: () => void;
}) {
  if (!more && !exhausted) return null;
  return (
    <div className="asv-older">
      {more ? (
        <button type="button" className="asv-btn is-ghost" disabled={loading} onClick={onLoad}>
          {loading ? '正在加载更早的记录…' : '加载更早的记录'}
        </button>
      ) : <span className="asv-older-end">已显示全部记录</span>}
      {error && <span className="asv-older-error" role="alert">{error}</span>}
    </div>
  );
}

const FIELD_LABELS: Record<string, string> = {
  output: '输出', command: '命令', args: '参数', text: '内容', summary: '摘要', diff: '改动', input: '输入',
};

/** Full-text loaders for every field of an item that outgrew its live copy. */
export function ItemFullTexts({ turnKey, item, fields }: {
  turnKey?: string; item: { id: string; fullText?: Record<string, number> }; fields?: readonly string[];
}) {
  const entries = Object.entries(item.fullText ?? {}).filter(([field]) => !fields || fields.includes(field));
  if (!turnKey || !entries.length) return null;
  return (
    <>
      {entries.map(([field, total]) => (
        <FullTextLoader key={field} turnKey={turnKey} itemId={item.id} field={field} total={total}
          label={FIELD_LABELS[field] ?? (field.endsWith('.diff') ? '改动' : '内容')} />
      ))}
    </>
  );
}

/** "Earlier process records of this turn" for a turn whose oldest items are kept only in history. */
export function EarlierItemsNote({ turnKey, before }: { turnKey: string; before: number }) {
  const history = useContext(TimelineHistoryContext);
  if (!history) return <div className="asv-turn-note">本轮较早的过程记录未加载</div>;
  const loading = history.loadingItems.has(turnKey);
  const error = history.itemErrors?.[turnKey];
  return (
    <div className="asv-turn-note">
      <button type="button" className="asv-link-btn" disabled={loading} onClick={() => history.loadEarlierItems(turnKey, before)}>
        {loading ? '正在加载本轮更早的过程记录…' : `加载本轮更早的过程记录（还有 ${before} 条）`}
      </button>
      {error && <div className="asv-older-error" role="alert">{error}</div>}
    </div>
  );
}

/** The whole of a field kept only in history, read once `enabled`; the caller shows its cut copy until then. */
export function useFullText({ turnKey, itemId, field, enabled }: {
  turnKey?: string; itemId: string; field: string; enabled: boolean;
}): { text: string | null; loading: boolean; failed: boolean } {
  const history = useContext(TimelineHistoryContext);
  const handle = history?.handle ?? null;
  const readText = useRef(history?.readText);
  readText.current = history?.readText;
  const key = `${handle}\u0000${turnKey}\u0000${itemId}\u0000${field}`;
  const [state, setState] = useState<{ key: string; text: string | null } | null>(null);
  const settled = state?.key === key ? state : null;
  const wanted = enabled && handle !== null && Boolean(turnKey) && settled === null;
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    void (async () => {
      let text = '';
      for (let done = false; !done;) {
        const slice = await readText.current!({ turnKey: turnKey!, itemId, field, offset: text.length });
        if (!live) return;
        text += slice.text;
        done = slice.done || !slice.text;
      }
      setState({ key, text });
    })().catch(() => { if (live) setState({ key, text: null }); });
    return () => { live = false; };
  }, [wanted, key, turnKey, itemId, field]);
  return { text: settled?.text ?? null, loading: wanted, failed: settled !== null && settled.text === null };
}

/** Reads a field's full text from history in 256K slices when its live copy was cut short. */
export function FullTextLoader({ turnKey, itemId, field, total, label = '内容' }: {
  turnKey?: string; itemId: string; field: string; total?: number; label?: string;
}) {
  const history = useContext(TimelineHistoryContext);
  const handle = history?.handle ?? null;
  const [state, setState] = useState<{ text: string; total: number; done: boolean; loading: boolean; error: string | null } | null>(null);
  useEffect(() => {
    setState(null);
  }, [handle, turnKey, itemId, field]);
  if (!history || !turnKey || !total) return null;
  const load = async () => {
    const offset = state?.text.length ?? 0;
    setState((previous) => ({ text: previous?.text ?? '', total: Math.max(previous?.total ?? total, total), done: false, loading: true, error: null }));
    try {
      const slice = await history.readText({ turnKey, itemId, field, offset });
      setState((previous) => ({
        text: (previous?.text ?? '') + slice.text, total: Math.max(slice.total, total), done: slice.done || !slice.text, loading: false, error: null,
      }));
    } catch (error) {
      setState((previous) => ({
        text: previous?.text ?? '', total: Math.max(previous?.total ?? total, total), done: false, loading: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  };
  if (!state) {
    return (
      <button type="button" className="asv-link-btn asv-full-text-btn" onClick={() => void load()}>
        查看完整{label}（共 {total.toLocaleString()} 字符）
      </button>
    );
  }
  const effectiveTotal = Math.max(state.total, total);
  const hasMore = !state.done || state.text.length < total;
  return (
    <div className="asv-full-text">
      {state.text && <pre className="asv-output">{state.text}</pre>}
      {hasMore && (
        <button type="button" className="asv-link-btn" disabled={state.loading} onClick={() => void load()}>
          {state.loading ? '加载中…' : `继续加载（已显示 ${state.text.length.toLocaleString()} / ${effectiveTotal.toLocaleString()} 字符）`}
        </button>
      )}
      {state.error && <div className="asv-detail-note" role="alert">{state.error}</div>}
    </div>
  );
}
