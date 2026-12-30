import {
  CircleCheck, CircleDot, CircleSlash, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, ListChecks, MessageSquare, RotateCw, Search, X,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { FixActions } from '../../hooks/useFixDelivery';
import { useForgeRead } from '../../hooks/useForgeRead';
import { reviewMemory as memory } from '../../lib/code-review-memory';
import { ISSUE_SECTIONS, ISSUE_STATES, parseReviewRef, refKey, REVIEW_SECTIONS, timeAgo, type PullRequestRef } from '../../lib/code-review-model';
import type { ForgeIssueItem, ForgeIssueLists, ForgeIssueRef, ForgePullRequestItem, ForgePullRequestLists, ForgeReply } from '../../types';
import { Button, LoadingSpinner, Segmented, SpinnerFrame } from '../ui';
import { Avatar, FailureNotice, OpenForgeSettings } from './forge-parts';
import { ImportDialog } from './ImportDialog';
import { IssueView } from './IssueView';
import { PullRequestView } from './PullRequestView';
import { ReviewSection } from './ReviewSection';
import './code-review.css';

const SEARCH_DELAY_MS = 350;
type ListState = 'open' | 'closed';
type Kind = typeof memory.kind;
type Lists = { kind: 'pulls'; lists: ForgePullRequestLists } | { kind: 'issues'; lists: ForgeIssueLists; repos: string[] };
/** The host imports this many at once and searches this many repositories. */
const MAX_IMPORT = 20;
const MAX_REPOS = 10;

async function readLists(kind: Kind, folders: readonly string[], text: string, state: ListState): Promise<ForgeReply<Lists>> {
  const forge = window.vibeMeet.forge!;
  if (kind === 'pulls') {
    const reply = await forge.pullRequests({ sections: REVIEW_SECTIONS.map(({ id }) => id), text, state });
    return reply.ok ? { ok: true, value: { kind, lists: reply.value } } : reply;
  }
  const here = await forge.repositories({ folders: folders.slice(0, 100) });
  const repos = here.ok ? here.value.slice(0, MAX_REPOS) : [];
  const reply = await forge.issues({ sections: ISSUE_SECTIONS.map(({ id }) => id).filter((id) => id !== 'repos' || repos.length > 0), text, state, repos });
  return reply.ok ? { ok: true, value: { kind, lists: reply.value, repos } } : reply;
}

export function CodeReviewCenter({ onClose, onOpenSettings, actions }: {
  onClose: () => void;
  onOpenSettings: () => void;
  /** How the page reaches conversations and Workstreams. */
  actions: FixActions;
}) {
  const [kind, setKind] = useState(memory.kind);
  const [selected, setSelected] = useState({ pulls: memory.selected, issues: memory.issue });
  const [state, setState] = useState(memory.state);
  const [input, setInput] = useState('');
  const [text, setText] = useState('');
  /** Issues ticked for import; null while none are being picked. */
  const [ticked, setTicked] = useState<readonly ForgeIssueItem[] | null>(null);
  const [importing, setImporting] = useState<readonly (ForgeIssueRef & { title: string })[] | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pasted = parseReviewRef(input);
  const pastedKey = pasted && `${pasted.kind} ${refKey(pasted.ref)}`;

  const show = (next: Kind) => { memory.kind = next; setKind(next); setTicked(null); };
  const select = (on: Kind, ref: PullRequestRef) => {
    memory[on === 'pulls' ? 'selected' : 'issue'] = ref;
    setSelected((last) => ({ ...last, [on]: ref }));
    if (on !== kind) show(on);
  };
  useEffect(() => {
    if (pasted) select(pasted.kind ?? kind, pasted.ref);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pastedKey]);
  useEffect(() => {
    // A pasted link opens what it names; the lists stay as they were.
    if (pastedKey) return;
    const timer = setTimeout(() => setText(input.trim()), input.trim() ? SEARCH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [input, pastedKey]);
  useEffect(() => { rootRef.current?.focus({ preventScroll: true }); }, []);

  const lists = useForgeRead<Lists>([kind, state, text, ...(kind === 'issues' ? actions.folders : [])].join('\n'), () => readLists(kind, actions.folders, text, state));
  const tick = (issue: ForgeIssueItem) => setTicked((last) => {
    const rest = (last ?? []).filter((one) => refKey(one) !== refKey(issue));
    return rest.length === last?.length && rest.length < MAX_IMPORT ? [...rest, issue] : rest;
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // A dialog of the page bubbles through React, not through the DOM.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      if (input) setInput('');
      else if (ticked) setTicked(null);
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

  const searchLabel = `搜索或粘贴 ${kind === 'pulls' ? 'Pull Request' : 'Issue'} 链接`;
  const chosen = selected[kind];
  const data = lists.data;

  return (
    <OpenForgeSettings.Provider value={onOpenSettings}>
    <div ref={rootRef} className="crv" tabIndex={-1} role="region" aria-label="代码审查" onKeyDown={onKeyDown}>
      <aside className="crv-list" aria-label={kind === 'pulls' ? 'Pull Request 列表' : 'Issue 列表'}>
        <header className="crv-list-head">
          <h2>代码审查</h2>
          <button type="button" className="crv-icon-btn" title="刷新列表" aria-label="刷新列表" disabled={lists.loading} onClick={lists.refresh}>
            <SpinnerFrame spinning={lists.loading}><RotateCw size={14} /></SpinnerFrame>
          </button>
          <button type="button" className="crv-icon-btn" title="关闭 (Esc)" aria-label="关闭代码审查" onClick={onClose}><X size={15} /></button>
        </header>
        <Segmented
          className="crv-kind" size="sm" aria-label="内容" value={kind}
          options={[{ value: 'pulls', label: 'Pull Request' }, { value: 'issues', label: 'Issue' }]}
          onValueChange={(next: Kind) => { setInput(''); show(next); }}
        />
        <div className="crv-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="text" value={input} maxLength={200} spellCheck={false} placeholder={searchLabel} aria-label={searchLabel}
            onChange={(event) => setInput(event.target.value)}
          />
          {input && <button type="button" aria-label="清除搜索" onClick={() => setInput('')}><X size={12} /></button>}
        </div>
        <div className="crv-filter">
          <Segmented
            className="crv-state" size="sm" aria-label={kind === 'pulls' ? 'PR 状态' : 'Issue 状态'} value={state}
            options={kind === 'pulls' ? [{ value: 'open', label: '进行中' }, { value: 'closed', label: '已结束' }] : [{ value: 'open', label: '未关闭' }, { value: 'closed', label: '已关闭' }]}
            onValueChange={(next: ListState) => { memory.state = next; setState(next); }}
          />
          {kind === 'issues' && (
            <button type="button" className="crv-icon-btn" aria-pressed={ticked !== null} title="选择多个 Issue 导入为任务" aria-label="多选" onClick={() => setTicked(ticked ? null : [])}><ListChecks size={14} /></button>
          )}
        </div>
        <div className="crv-sections">
          {lists.failure && <FailureNotice failure={lists.failure} onRetry={lists.refresh} />}
          {!data && !lists.failure && <p className="crv-note"><LoadingSpinner size={13} /> 正在读取…</p>}
          {data?.kind === 'pulls' && REVIEW_SECTIONS.map(({ id, label }) => (
            <ReviewSection
              key={`${id}\n${state}\n${text}`} label={label} empty="没有 Pull Request" first={data.lists.sections[id] ?? null}
              refOf={(row) => ({ repo: row.repo.path, number: row.number })}
              load={async (cursor) => {
                const reply = await window.vibeMeet.forge!.pullRequests({ sections: [id], text, state, cursor });
                return reply.ok ? { ok: true, value: reply.value.sections[id] ?? null } : reply;
              }}
              row={(row, ref) => (
                <Row key={refKey(ref)} target={ref} title={row.title} author={row.author} updatedAt={row.updatedAt} current={isSame(chosen, ref)} onClick={() => select('pulls', ref)}>
                  <StateIcon state={row.state} draft={row.draft} checks={row.checks} />
                </Row>
              )}
            />
          ))}
          {data?.kind === 'issues' && ISSUE_SECTIONS.map(({ id, label }) => (id === 'repos' && !data.repos.length ? null : (
            <ReviewSection
              key={`${id}\n${state}\n${text}`} label={label} empty="没有 Issue" first={data.lists.sections[id] ?? null} refOf={({ repo, number }) => ({ repo, number })}
              load={async (cursor) => {
                const reply = await window.vibeMeet.forge!.issues({ sections: [id], text, state, repos: data.repos, cursor });
                return reply.ok ? { ok: true, value: reply.value.sections[id] ?? null } : reply;
              }}
              row={(row, ref) => (
                <Row
                  key={refKey(ref)} target={ref} title={row.title} author={row.author} updatedAt={row.updatedAt} comments={row.comments} current={!ticked && isSame(chosen, ref)}
                  checked={ticked?.some((one) => isSame(one, ref))} onClick={() => (ticked ? tick(row) : select('issues', ref))}
                >
                  <IssueIcon state={row.state} />
                </Row>
              )}
            />
          )))}
          {data?.lists.incomplete && <p className="crv-note">GitHub 没有返回全部结果，可能有组织未授权当前账号。</p>}
        </div>
        {ticked && (
          <footer className="crv-ticked">
            <span role="status">{ticked.length ? `已选 ${ticked.length}${ticked.length === MAX_IMPORT ? '（一次最多）' : ''} 个` : '点选要导入的 Issue'}</span>
            <Button variant="outline" size="sm" onClick={() => setTicked(null)}>取消</Button>
            <Button size="sm" disabled={!ticked.length} onClick={() => setImporting(ticked)}>导入为任务…</Button>
          </footer>
        )}
      </aside>
      {chosen && kind === 'pulls' && <PullRequestView key={refKey(chosen)} target={chosen} actions={actions} />}
      {chosen && kind === 'issues' && <IssueView key={refKey(chosen)} target={chosen} actions={actions} onImport={(issue) => setImporting([issue])} onPullRequest={(ref) => select('pulls', ref)} />}
      {!chosen && (
        <div className="crv-empty">
          {kind === 'pulls' ? <GitPullRequest size={26} aria-hidden="true" /> : <CircleDot size={26} aria-hidden="true" />}
          <strong>选择一个 {kind === 'pulls' ? 'Pull Request' : 'Issue'}</strong>
          <span>从左侧列表选择，或粘贴链接，{kind === 'pulls' ? '查看说明、检查和改动。' : '查看内容并交给 Agent 处理。'}</span>
        </div>
      )}
      {importing && <ImportDialog issues={importing} actions={actions} onClose={(done) => { setImporting(null); if (done) setTicked(null); }} />}
    </div>
    </OpenForgeSettings.Provider>
  );
}

const isSame = (a: PullRequestRef | null, b: PullRequestRef) => a !== null && refKey(a) === refKey(b);

function Row({ target, title, author, updatedAt, comments = 0, current, checked, onClick, children }: {
  target: PullRequestRef;
  title: string;
  author: string;
  updatedAt: string;
  comments?: number;
  current: boolean;
  /** Set while rows are being picked. */
  checked?: boolean | undefined;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button" className="crv-row" aria-current={current || undefined} title={`${target.repo}#${target.number}`} onClick={onClick}
      {...(checked === undefined ? {} : { role: 'checkbox', 'aria-checked': checked })}
    >
      <span className="crv-row-title">{title}</span>
      {children}
      <span className="crv-row-meta">
        <Avatar name={author} />
        <span className="crv-row-repo">{target.repo.split('/')[1]} #{target.number}</span>
        <time dateTime={updatedAt}>{timeAgo(updatedAt)}</time>
        {comments > 0 && <span className="crv-row-count" title={`${comments} 条评论`}><MessageSquare size={11} aria-hidden="true" />{comments}</span>}
      </span>
    </button>
  );
}

function IssueIcon({ state }: Pick<ForgeIssueItem, 'state'>) {
  const { label, tone } = ISSUE_STATES[state];
  const Icon = state === 'open' ? CircleDot : state === 'completed' ? CircleCheck : CircleSlash;
  return <span className="crv-row-state" data-tone={tone} title={label}><Icon size={13} /></span>;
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
