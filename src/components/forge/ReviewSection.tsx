import { ChevronDown } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { refKey, type PullRequestRef } from '../../lib/code-review-model';
import { failureText } from '../../lib/forge-model';
import type { ForgeFailure, ForgeReply } from '../../types';

// Keeps a long list from pushing what waits for this person out of sight.
const PREVIEW_ROWS = 5;

export interface ReviewPage<T> { items: T[]; total: number; cursor: string | null }

/** One group of the list: its first rows, then all of them, then more from GitHub. */
export function ReviewSection<T>({ label, empty, first, refOf, load, row }: {
  label: string;
  empty: string;
  first: ReviewPage<T> | null;
  refOf: (item: T) => PullRequestRef;
  load: (cursor: string) => Promise<ForgeReply<ReviewPage<T> | null>> | undefined;
  row: (item: T, ref: PullRequestRef) => ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const [more, setMore] = useState<{ after: ReviewPage<T> | null; items: T[]; cursor: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<ForgeFailure | null>(null);
  const newest = useRef(first);
  newest.current = first;
  // A refreshed first page starts the list over: the old pages may repeat or skip rows after it.
  const extra = more?.after === first ? more : null;
  const seen = new Set<string>();
  const rows = [...first?.items ?? [], ...extra?.items ?? []].filter((row) => {
    const key = refKey(refOf(row));
    return !seen.has(key) && seen.add(key);
  });
  const shown = all ? rows : rows.slice(0, PREVIEW_ROWS);
  const cursor = extra ? extra.cursor : first?.cursor ?? null;

  const loadMore = async () => {
    if (!cursor || loading) return;
    setLoading(true);
    setFailure(null);
    const reply = await load(cursor)?.catch(() => null);
    setLoading(false);
    if (newest.current !== first) return;
    if (!reply?.ok) return setFailure(reply?.failure ?? { code: 'bad_response', message: '读取 GitHub 失败' });
    const page = reply.value;
    setMore({ after: first, items: [...extra?.items ?? [], ...page?.items ?? []], cursor: page?.cursor ?? null });
  };

  return (
    <section className="crv-section" aria-label={label}>
      <button type="button" className="crv-section-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{label}</span>
        {Boolean(first?.total) && <small>{first!.total}</small>}
        <ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && !first && <p className="crv-note">无法读取这一组</p>}
      {open && first && !rows.length && <p className="crv-note">{empty}</p>}
      {open && shown.map((item) => row(item, refOf(item)))}
      {open && failure && <p className="crv-note is-error" role="alert">{failureText(failure)}</p>}
      {open && shown.length < rows.length && (
        <button type="button" className="crv-more" onClick={() => setAll(true)}>显示更多（共 {first?.total} 个）</button>
      )}
      {open && all && cursor && (
        <button type="button" className="crv-more" disabled={loading} onClick={() => void loadMore()}>
          {loading ? '正在读取…' : `加载更多（已显示 ${rows.length} / ${first?.total}）`}
        </button>
      )}
    </section>
  );
}
