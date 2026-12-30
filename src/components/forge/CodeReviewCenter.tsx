import { ChevronDown, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, RotateCw, Search, X } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { FixActions } from '../../hooks/useFixDelivery';
import { useForgeRead } from '../../hooks/useForgeRead';
import { reviewMemory as memory } from '../../lib/code-review-memory';
import { parsePullRequestRef, refKey, REVIEW_SECTIONS, timeAgo, type PullRequestRef } from '../../lib/code-review-model';
import { failureText } from '../../lib/forge-model';
import type { ForgeFailure, ForgePullRequestItem, ForgePullRequestList, ForgePullRequestLists, ForgeReviewSection } from '../../types';
import { LoadingSpinner, Segmented, SpinnerFrame } from '../ui';
import { Avatar, FailureNotice, OpenForgeSettings } from './forge-parts';
import { PullRequestView } from './PullRequestView';
import './code-review.css';

// Keeps a long list from pushing the pull requests that wait for this person out of sight.
const PREVIEW_ROWS = 5;
const SEARCH_DELAY_MS = 350;
type ListState = 'open' | 'closed';

export function CodeReviewCenter({ onClose, onOpenSettings, actions }: {
  onClose: () => void;
  onOpenSettings: () => void;
  /** How the page reaches conversations and Workstreams. */
  actions: FixActions;
}) {
  const [selected, setSelected] = useState(memory.selected);
  const [state, setState] = useState(memory.state);
  const [input, setInput] = useState('');
  const [text, setText] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const pasted = parsePullRequestRef(input);
  const pastedKey = pasted && refKey(pasted);

  const select = (ref: PullRequestRef) => { memory.selected = ref; setSelected(ref); };
  useEffect(() => {
    if (pasted) select(pasted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pastedKey]);
  useEffect(() => {
    // A pasted link opens its pull request; the lists stay as they were.
    if (pastedKey) return;
    const timer = setTimeout(() => setText(input.trim()), input.trim() ? SEARCH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [input, pastedKey]);
  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);

  const lists = useForgeRead<ForgePullRequestLists>(`${state}\n${text}`, () =>
    window.vibeMeet.forge?.pullRequests({ sections: REVIEW_SECTIONS.map(({ id }) => id), text, state }));

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // A dialog of the page bubbles through React, not through the DOM.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      if (input) setInput('');
      else onClose();
      event.preventDefault();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('.crv-row')];
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const inSearch = document.activeElement instanceof HTMLInputElement;
    if (index < 0 && !inSearch) return;
    event.preventDefault();
    rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  };

  return (
    <OpenForgeSettings.Provider value={onOpenSettings}>
    <div ref={rootRef} className="crv" tabIndex={-1} role="region" aria-label="代码审查" onKeyDown={onKeyDown}>
      <aside className="crv-list" aria-label="Pull Request 列表">
        <header className="crv-list-head">
          <h2>代码审查</h2>
          <button type="button" className="crv-icon-btn" title="刷新列表" aria-label="刷新列表" disabled={lists.loading} onClick={lists.refresh}>
            <SpinnerFrame spinning={lists.loading}><RotateCw size={14} /></SpinnerFrame>
          </button>
          <button type="button" className="crv-icon-btn" title="关闭 (Esc)" aria-label="关闭代码审查" onClick={onClose}><X size={15} /></button>
        </header>
        <div className="crv-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="text" value={input} maxLength={200} spellCheck={false} placeholder="搜索或粘贴 Pull Request 链接" aria-label="搜索或粘贴 Pull Request 链接"
            onChange={(event) => setInput(event.target.value)}
          />
          {input && <button type="button" aria-label="清除搜索" onClick={() => setInput('')}><X size={12} /></button>}
        </div>
        <Segmented
          className="crv-state" size="sm" aria-label="PR 状态" value={state}
          options={[{ value: 'open', label: '进行中' }, { value: 'closed', label: '已结束' }]}
          onValueChange={(next: ListState) => { memory.state = next; setState(next); }}
        />
        <div className="crv-sections">
          {lists.failure && <FailureNotice failure={lists.failure} onRetry={lists.refresh} />}
          {!lists.data && !lists.failure && <p className="crv-note"><LoadingSpinner size={13} /> 正在读取…</p>}
          {lists.data && REVIEW_SECTIONS.map(({ id, label }) => (
            <Section
              key={`${id}\n${state}\n${text}`} id={id} label={label} text={text} state={state}
              first={lists.data!.sections[id] ?? null} selected={selected} onSelect={select}
            />
          ))}
          {lists.data?.incomplete && <p className="crv-note">GitHub 没有返回全部结果，可能有组织未授权当前账号。</p>}
        </div>
      </aside>
      {selected ? <PullRequestView key={refKey(selected)} target={selected} actions={actions} /> : (
        <div className="crv-empty">
          <GitPullRequest size={26} aria-hidden="true" />
          <strong>选择一个 Pull Request</strong>
          <span>从左侧列表选择，或粘贴链接，查看说明、检查和改动。</span>
        </div>
      )}
    </div>
    </OpenForgeSettings.Provider>
  );
}

function Section({ id, label, first, text, state, selected, onSelect }: {
  id: ForgeReviewSection;
  label: string;
  first: ForgePullRequestList | null;
  text: string;
  state: ListState;
  selected: PullRequestRef | null;
  onSelect: (ref: PullRequestRef) => void;
}) {
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const [more, setMore] = useState<{ after: ForgePullRequestList | null; items: ForgePullRequestItem[]; cursor: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<ForgeFailure | null>(null);
  const newest = useRef(first);
  newest.current = first;
  // A refreshed first page starts the list over: the old pages may repeat or skip rows after it.
  const extra = more?.after === first ? more : null;
  const seen = new Set<string>();
  const rows = [...first?.items ?? [], ...extra?.items ?? []].filter((row) => {
    const key = refKey({ repo: row.repo.path, number: row.number });
    return !seen.has(key) && seen.add(key);
  });
  const shown = all ? rows : rows.slice(0, PREVIEW_ROWS);
  const cursor = extra ? extra.cursor : first?.cursor ?? null;

  const loadMore = async () => {
    if (!cursor || loading) return;
    setLoading(true);
    setFailure(null);
    const reply = await window.vibeMeet.forge?.pullRequests({ sections: [id], text, state, cursor }).catch(() => null);
    setLoading(false);
    if (newest.current !== first) return;
    if (!reply?.ok) return setFailure(reply?.failure ?? { code: 'bad_response', message: '读取 GitHub 失败' });
    const page = reply.value.sections[id];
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
      {open && first && !rows.length && <p className="crv-note">没有 Pull Request</p>}
      {open && shown.map((row) => {
        const ref = { repo: row.repo.path, number: row.number };
        const active = selected !== null && refKey(selected) === refKey(ref);
        return (
          <button key={refKey(ref)} type="button" className="crv-row" aria-current={active || undefined} title={`${row.repo.path}#${row.number}`} onClick={() => onSelect(ref)}>
            <span className="crv-row-title">{row.title}</span>
            <StateIcon state={row.state} draft={row.draft} checks={row.checks} />
            <span className="crv-row-meta">
              <Avatar name={row.author} />
              <span className="crv-row-repo">{row.repo.path.split('/')[1]} #{row.number}</span>
              <time dateTime={row.updatedAt}>{timeAgo(row.updatedAt)}</time>
            </span>
          </button>
        );
      })}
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

/** Open pull requests show what their checks say; finished ones how they ended. */
function StateIcon({ state, draft, checks }: Pick<ForgePullRequestItem, 'state' | 'draft' | 'checks'>) {
  if (state === 'merged') return <span className="crv-row-state" data-tone="accent" title="已合并"><GitMerge size={13} /></span>;
  if (state === 'closed') return <span className="crv-row-state" data-tone="danger" title="已关闭"><GitPullRequestClosed size={13} /></span>;
  const [tone, label] = checks === 'failing' ? ['danger', '检查失败'] : checks === 'pending' ? ['warning', '检查运行中']
    : checks === 'passing' ? ['success', '检查通过'] : ['neutral', '没有检查'];
  const Icon = draft ? GitPullRequestDraft : GitPullRequest;
  return <span className="crv-row-state" data-tone={tone} title={`${draft ? '草稿，' : ''}${label}`}><Icon size={13} /></span>;
}
