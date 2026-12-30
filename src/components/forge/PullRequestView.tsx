import {
  Ban, ChevronDown, ChevronRight, CircleCheck, CircleDashed, CircleX, ExternalLink, GitCommitHorizontal, GitMerge, GitPullRequest,
  GitPullRequestClosed, GitPullRequestDraft, MessageSquare, MinusCircle, RotateCw, TriangleAlert, Wrench, type LucideIcon,
} from 'lucide-react';
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { FixActions } from '../../hooks/useFixDelivery';
import { useForgeRead } from '../../hooks/useForgeRead';
import {
  CHECK_LABELS, checkCounts, EVENT_LABELS, groupActivity, REVIEWER_LABELS, sortChecks, timeAgo, type ActivityRow, type PullRequestRef,
} from '../../lib/code-review-model';
import { fixItems } from '../../lib/fix-model';
import { checksLabel, failureText, pullRequestStateLabel, reviewLabel } from '../../lib/forge-model';
import type { ForgeCheck, ForgeComment, ForgePullRequestDetail } from '../../types';
import { Button, LoadingSpinner, SpinnerFrame } from '../ui';
import { FixDialog } from './FixDialog';
import { Avatar, FailureNotice } from './forge-parts';
import { ForgeMarkdown, openWebPage, WebLink } from './ForgeMarkdown';
import { PullRequestFiles } from './PullRequestFiles';
import { PullRequestOwners } from './PullRequestOwners';

type Tab = 'overview' | 'files';

/** Asks an agent to fix these; `can` says which ids there is something to do about. */
const Fixing = createContext<{ can: (id: string) => boolean; start: (ids: readonly string[]) => void }>({ can: () => false, start: () => {} });

function FixButton({ id, label }: { id: string; label: string }) {
  const { can, start } = useContext(Fixing);
  if (!can(id)) return null;
  return <button type="button" className="crv-icon-btn" title="让 Agent 修复" aria-label={`让 Agent 修复${label}`} onClick={() => start([id])}><Wrench size={12} /></button>;
}

export function PullRequestView({ target, actions }: { target: PullRequestRef; actions: FixActions }) {
  const [tab, setTab] = useState<Tab>('overview');
  const detail = useForgeRead<ForgePullRequestDetail>(`${target.repo}#${target.number}`, () => window.vibeMeet.forge?.pullRequest(target));
  const { data, failure, loading, refresh } = detail;
  const [fixing, setFixing] = useState<readonly string[] | null>(null);
  const items = useMemo(() => (data?.summary.state === 'open' ? fixItems(data) : []), [data]);
  const fixes = useMemo(() => {
    const ids = new Set(items.map(({ id }) => id));
    return { can: (id: string) => ids.has(id), start: setFixing };
  }, [items]);

  if (!data) {
    return (
      <div className="crv-empty">
        {failure ? <FailureNotice failure={failure} onRetry={refresh} /> : <><LoadingSpinner size={18} /><span>正在读取 {target.repo}#{target.number}…</span></>}
      </div>
    );
  }
  const tabs: { id: Tab; label: ReactNode }[] = [
    { id: 'overview', label: '概览' },
    { id: 'files', label: <>差异 <span className="crv-add">+{data.additions}</span> <span className="crv-del">-{data.deletions}</span></> },
  ];
  return (
    <Fixing.Provider value={fixes}>
    <main className="crv-detail" aria-label={`PR #${target.number}`}>
      <header className="crv-bar">
        <div className="crv-tabs" role="tablist" aria-label="PR 内容">
          {tabs.map(({ id, label }) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
        {failure && <span className="crv-bar-note" role="alert" title={failureText(failure)}>刷新失败：{failureText(failure)}</span>}
        <span className="crv-spacer" />
        <button type="button" className="crv-icon-btn" title="刷新" aria-label="刷新 PR" disabled={loading} onClick={refresh}>
          <SpinnerFrame spinning={loading}><RotateCw size={14} /></SpinnerFrame>
        </button>
        {items.length > 0 && (
          <Button size="sm" onClick={() => setFixing(items.filter(({ suggested }) => suggested).map(({ id }) => id))}><Wrench size={13} aria-hidden="true" />让 Agent 修复…</Button>
        )}
        <Button variant="outline" size="sm" onClick={() => openWebPage(data.summary.url)}><ExternalLink size={13} aria-hidden="true" />在 GitHub 打开</Button>
      </header>
      {tab === 'overview' ? <Overview detail={data} actions={actions} onChanged={refresh} />
        : <PullRequestFiles target={target} headOid={data.summary.headOid} total={data.changedFiles} url={data.summary.url} />}
    </main>
    {fixing && <FixDialog pullRequest={data.summary} items={items} picked={fixing} actions={actions} onClose={() => setFixing(null)} />}
    </Fixing.Provider>
  );
}

interface OverviewProps { detail: ForgePullRequestDetail; actions: FixActions; onChanged: () => void }

function Overview({ detail, actions, onChanged }: OverviewProps) {
  const { summary } = detail;
  const fork = summary.headRepo !== summary.repo.path;
  return (
    <div className="crv-overview">
      <header className="crv-title">
        <h1>{summary.title}</h1>
        <p className="crv-byline">
          <Avatar name={detail.author} />
          <span>{detail.author}</span>
          <span className="crv-branches">
            <code>{fork ? `${summary.headRepo.split('/')[0]}:` : ''}{summary.headBranch}</code>
            <span aria-label="合入">→</span>
            <code>{summary.baseBranch}</code>
          </span>
          <span>{summary.repo.path}</span>
          <time dateTime={detail.createdAt} title={new Date(detail.createdAt).toLocaleString('zh-CN')}>{timeAgo(detail.createdAt)}</time>
        </p>
      </header>
      <div className="crv-content">
        <Fold title="描述">
          {detail.body.trim() ? <Clamp><ForgeMarkdown text={detail.body} /></Clamp> : <p className="crv-note">没有填写描述</p>}
        </Fold>
        <Fold title="活动">
          {detail.activityIncomplete && <p className="crv-note">这里没有显示全部活动，<WebLink url={summary.url}>到 GitHub 查看完整记录</WebLink>。</p>}
          <ol className="crv-activity">
            {groupActivity(detail.activity).map((row) => <Activity key={row.id} row={row} />)}
          </ol>
        </Fold>
      </div>
      <Facts detail={detail} actions={actions} onChanged={onChanged} />
    </div>
  );
}

function Fold({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="crv-fold" aria-label={title}>
      <button type="button" className="crv-fold-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDown size={13} aria-hidden="true" />{title}
      </button>
      {open && children}
    </section>
  );
}

/** Long descriptions start folded so the activity below stays in reach. */
function Clamp({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setTall(element.scrollHeight > 420));
    observer.observe(element.firstElementChild ?? element);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div ref={ref} className="crv-clamp" data-clamped={(tall && !open) || undefined}>{children}</div>
      {tall && <button type="button" className="crv-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '查看更多'}</button>}
    </>
  );
}

const EVENT_ICONS: Record<string, LucideIcon> = { merged: GitMerge, closed: GitPullRequestClosed, drafted: GitPullRequestDraft };

function Activity({ row }: { row: ActivityRow }) {
  if (row.kind === 'commit' || row.kind === 'commits') {
    const commits = row.kind === 'commits' ? row.commits : [row];
    return (
      <li className="crv-event">
        <GitCommitHorizontal size={14} aria-hidden="true" />
        <div>
          <p>{row.author} 提交了 {commits.length} 个 commit <When at={row.at} /></p>
          <ul className="crv-commits">
            {commits.map((commit) => <li key={commit.id}><code>{commit.oid.slice(0, 7)}</code> {commit.title}</li>)}
          </ul>
        </div>
      </li>
    );
  }
  if (row.kind === 'event') {
    const Icon = EVENT_ICONS[row.event] ?? GitPullRequest;
    return <li className="crv-event"><Icon size={14} aria-hidden="true" /><p>{row.author} {EVENT_LABELS[row.event]} <When at={row.at} /></p></li>;
  }
  if (row.kind === 'thread') return <Thread thread={row} />;
  return (
    <li className="crv-card">
      <Comment comment={row} note={row.kind === 'review' ? REVIEWER_LABELS[row.state] : undefined} tone={row.kind === 'review' ? row.state : undefined} />
    </li>
  );
}

function Thread({ thread }: { thread: Extract<ActivityRow, { kind: 'thread' }> }) {
  // Settled discussions stay folded; what is still open is what the author has to answer.
  const [open, setOpen] = useState(!thread.resolved);
  return (
    <li className="crv-card">
      <div className="crv-thread-bar">
      <button type="button" className="crv-thread-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <code>{thread.path}{thread.line ? `:${thread.line}` : ''}</code>
        {thread.outdated && <small>已过期</small>}
        <small data-tone={thread.resolved ? 'success' : 'warning'}>{thread.resolved ? '已解决' : '未解决'}</small>
      </button>
      <FixButton id={thread.id} label={`代码评审 ${thread.path}`} />
      </div>
      {open && thread.comments.map((comment) => <Comment key={comment.id} comment={comment} />)}
      {open && thread.omitted > 0 && <p className="crv-note">还有 {thread.omitted} 条回复，<WebLink url={thread.comments[0].url}>到 GitHub 查看</WebLink>。</p>}
    </li>
  );
}

function Comment({ comment, note, tone }: { comment: ForgeComment; note?: string; tone?: string }) {
  return (
    <article className="crv-comment">
      <header>
        <Avatar name={comment.author} />
        <strong>{comment.author}</strong>
        {note && <small data-tone={tone === 'approved' ? 'success' : tone === 'changes_requested' ? 'danger' : 'neutral'}>{note}</small>}
        <When at={comment.at} />
        <FixButton id={comment.id} label={` ${comment.author} 的评论`} />
        <button type="button" className="crv-icon-btn" title="在 GitHub 打开" aria-label="在 GitHub 打开这条评论" onClick={() => openWebPage(comment.url)}><ExternalLink size={12} /></button>
      </header>
      {comment.body.trim() && <ForgeMarkdown text={comment.body} />}
    </article>
  );
}

function When({ at }: { at: string }) {
  return <time dateTime={at} title={new Date(at).toLocaleString('zh-CN')}>{timeAgo(at)}</time>;
}

const STATE_ICONS = { open: GitPullRequest, merged: GitMerge, closed: GitPullRequestClosed } as const;

function Facts({ detail, actions, onChanged }: OverviewProps) {
  const { summary, reviewers, labels } = detail;
  const state = pullRequestStateLabel(summary);
  const StateIcon = summary.state === 'open' && summary.draft ? GitPullRequestDraft : STATE_ICONS[summary.state];
  const review = reviewLabel(summary);
  return (
    <aside className="crv-facts" aria-label="PR 信息">
      <h3>状态</h3>
      <p data-tone={state.tone}><StateIcon size={14} aria-hidden="true" />{state.label}<span className="crv-muted">#{summary.number}</span></p>
      {detail.conflicting && <p data-tone="danger"><TriangleAlert size={14} aria-hidden="true" />与 {summary.baseBranch} 有冲突</p>}
      {review && <p><MessageSquare size={14} aria-hidden="true" />{review}</p>}

      <h3>关联</h3>
      <PullRequestOwners pullRequest={summary} onOpen={actions.open} onPushed={onChanged} />

      <h3>审查者</h3>
      {reviewers.length ? reviewers.map((reviewer) => (
        <p key={reviewer.name}>
          <Avatar name={reviewer.name} /><span className="crv-fact-name">{reviewer.name}</span>
          <small data-tone={reviewer.state === 'approved' ? 'success' : reviewer.state === 'changes_requested' ? 'danger' : 'neutral'}>{REVIEWER_LABELS[reviewer.state]}</small>
        </p>
      )) : <p className="crv-muted">无审查者</p>}

      <h3>检查</h3>
      <Checks detail={detail} />

      <h3>标签</h3>
      {labels.length ? (
        <ul className="crv-labels">
          {labels.map((label) => <li key={label.name}><i style={label.color ? { background: label.color } : undefined} aria-hidden="true" />{label.name}</li>)}
        </ul>
      ) : <p className="crv-muted">无标签</p>}
    </aside>
  );
}

const CHECK_ICONS: Record<ForgeCheck['state'], LucideIcon> = {
  failed: CircleX, cancelled: Ban, pending: CircleDashed, passed: CircleCheck, skipped: MinusCircle,
};
const CHECK_TONES: Record<ForgeCheck['state'], string> = {
  failed: 'danger', cancelled: 'danger', pending: 'warning', passed: 'success', skipped: 'neutral',
};

function Checks({ detail }: { detail: ForgePullRequestDetail }) {
  const summary = checksLabel(detail.summary);
  const [open, setOpen] = useState(detail.summary.checks.state === 'failing');
  const { can, start } = useContext(Fixing);
  const failed = detail.checkRuns.filter(({ id, state }) => state === 'failed' && can(id)).map(({ id }) => id);
  if (!summary) return <p className="crv-muted">没有检查</p>;
  if (!detail.checkRuns.length) return <p data-tone={summary.tone}>{summary.label}</p>;
  return (
    <>
      <button type="button" className="crv-checks-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span data-tone={summary.tone}>{summary.label}</span>
        <ChevronRight size={13} aria-hidden="true" />
        <span className="crv-checks-bar" aria-hidden="true">
          {checkCounts(detail.checkRuns).map(({ state, count }) => <i key={state} data-tone={CHECK_TONES[state]} style={{ flexGrow: count }} />)}
        </span>
      </button>
      {open && (
        <ul className="crv-checks">
          {sortChecks(detail.checkRuns).map((check, index) => {
            const Icon = CHECK_ICONS[check.state];
            const name = check.group ? `${check.group} / ${check.name}` : check.name;
            return (
              <li key={`${index}:${name}`} title={`${name}：${CHECK_LABELS[check.state]}`}>
                <span data-tone={CHECK_TONES[check.state]}><Icon size={13} aria-label={CHECK_LABELS[check.state]} /></span>
                <WebLink url={check.url}>{name}</WebLink>
                <FixButton id={check.id} label={`检查 ${name}`} />
              </li>
            );
          })}
          {detail.checkRunsOmitted > 0 && <li className="crv-muted">还有 {detail.checkRunsOmitted} 项未显示</li>}
        </ul>
      )}
      {failed.length > 1 && <button type="button" className="crv-link crv-fix-checks" onClick={() => start(failed)}><Wrench size={12} aria-hidden="true" />修复 {failed.length} 项失败的检查</button>}
    </>
  );
}
