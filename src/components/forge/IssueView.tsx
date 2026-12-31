import { CircleCheck, CircleDot, CircleSlash, ExternalLink, GitMerge, GitPullRequest, GitPullRequestClosed, ListPlus, MessageSquareText, RotateCw, Waypoints, Wrench } from 'lucide-react';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { useFixDelivery, type FixActions } from '../../hooks/useFixDelivery';
import { useForgeRead } from '../../hooks/useForgeRead';
import { useLinkOwners } from '../../hooks/useLinkOwners';
import { agentSessionClient } from '../../lib/agent-session-client';
import { ISSUE_STATES, refKey, timeAgo, type PullRequestRef } from '../../lib/code-review-model';
import { defaultIssueTarget, issueItems, issueTargets, RELATION_LABELS, type FixItem, type FixTarget } from '../../lib/fix-model';
import { failureText } from '../../lib/forge-model';
import type { ForgeIssueDetail, ForgeLinkOwner } from '../../types';
import { Button, LoadingSpinner, SpinnerFrame } from '../ui';
import { Avatar, FailureNotice } from './forge-parts';
import { ForgeMarkdown, openWebPage, WebLink } from './ForgeMarkdown';
import { RequestDialog } from './RequestDialog';
import { Clamp, Comment, Fold, Labels } from './review-parts';

const STATE_ICONS = { open: CircleDot, completed: CircleCheck, not_planned: CircleSlash } as const;
const PR_ICONS = { open: GitPullRequest, merged: GitMerge, closed: GitPullRequestClosed } as const;
const PR_TONES = { open: 'success', merged: 'accent', closed: 'danger' } as const;
const COMMENTS: readonly { label: string; kinds: readonly FixItem['kind'][] }[] = [{ label: '评论', kinds: ['comment'] }];
const NOBODY: readonly ForgeLinkOwner[] = [];

export function IssueView({ target, actions, onImport, onPullRequest }: {
  target: PullRequestRef;
  actions: FixActions;
  onImport: (issue: ForgeIssueDetail) => void;
  onPullRequest: (ref: PullRequestRef) => void;
}) {
  const key = refKey(target);
  const { data, failure, loading, refresh } = useForgeRead<ForgeIssueDetail>(key, () => window.vibeMeet.forge?.issue(target));
  const working = useForgeRead<ForgeLinkOwner[]>(key, () => window.vibeMeet.forge?.issueOwners(target));
  const [starting, setStarting] = useState(false);

  if (!data) {
    return (
      <div className="crv-empty">
        {failure ? <FailureNotice failure={failure} onRetry={refresh} /> : <><LoadingSpinner size={18} /><span>正在读取 {target.repo}#{target.number}…</span></>}
      </div>
    );
  }
  const State = STATE_ICONS[data.state];
  return (
    <main className="crv-detail" aria-label={`Issue #${data.number}`}>
      <header className="crv-bar">
        {failure && <span className="crv-bar-note" role="alert" title={failureText(failure)}>刷新失败：{failureText(failure)}</span>}
        <span className="crv-spacer" />
        <button type="button" className="crv-icon-btn" title="刷新" aria-label="刷新 Issue" disabled={loading} onClick={() => { refresh(); working.refresh(); }}>
          <SpinnerFrame spinning={loading}><RotateCw size={14} /></SpinnerFrame>
        </button>
        <Button size="sm" onClick={() => setStarting(true)}><Wrench size={13} aria-hidden="true" />开始处理…</Button>
        <Button variant="outline" size="sm" onClick={() => onImport(data)}><ListPlus size={13} aria-hidden="true" />导入为任务…</Button>
        <Button variant="outline" size="sm" onClick={() => openWebPage(data.url)}><ExternalLink size={13} aria-hidden="true" />在 GitHub 打开</Button>
      </header>
      <div className="crv-overview">
        <header className="crv-title">
          <h1>{data.title}</h1>
          <p className="crv-byline">
            <Avatar name={data.author} />
            <span>{data.author}</span>
            <span>{data.repo}</span>
            <time dateTime={data.createdAt} title={new Date(data.createdAt).toLocaleString('zh-CN')}>{timeAgo(data.createdAt)}</time>
          </p>
        </header>
        <div className="crv-content">
          <Fold title="描述">
            {data.body.trim() ? <Clamp><ForgeMarkdown text={data.body} /></Clamp> : <p className="crv-note">没有填写描述</p>}
          </Fold>
          <Fold title="评论">
            {data.omitted > 0 && <p className="crv-note">还有更早的 {data.omitted} 条评论，<WebLink url={data.url}>到 GitHub 查看</WebLink>。</p>}
            {data.discussion.length ? (
              <ol className="crv-activity">
                {data.discussion.map((comment) => <li key={comment.id} className="crv-card"><Comment comment={comment} /></li>)}
              </ol>
            ) : <p className="crv-note">还没有评论</p>}
          </Fold>
        </div>
        <aside className="crv-facts" aria-label="Issue 信息">
          <h3>状态</h3>
          <p data-tone={ISSUE_STATES[data.state].tone}><State size={14} aria-hidden="true" />{ISSUE_STATES[data.state].label}<span className="crv-muted">#{data.number}</span></p>
          <h3>正在处理</h3>
          <Working repo={data.repo} owners={working.data ?? NOBODY} onOpen={actions.open} />
          <h3>关联的 PR</h3>
          {data.pullRequests.length ? (
            <div className="crv-owners">
              {data.pullRequests.map((pr) => {
                const Icon = PR_ICONS[pr.state];
                return (
                  <p key={refKey(pr)}>
                    <button type="button" className="crv-owner" title={`${pr.repo}#${pr.number} ${pr.title}`} onClick={() => onPullRequest({ repo: pr.repo, number: pr.number })}>
                      <span data-tone={PR_TONES[pr.state]} className="crv-row-state"><Icon size={14} aria-hidden="true" /></span>
                      <span className="crv-fact-name">{pr.title}</span><small className="crv-muted">#{pr.number}</small>
                    </button>
                  </p>
                );
              })}
            </div>
          ) : <p className="crv-muted">还没有</p>}
          <h3>负责人</h3>
          {data.assignees.length ? data.assignees.map((name) => <p key={name}><Avatar name={name} /><span className="crv-fact-name">{name}</span></p>) : <p className="crv-muted">未指派</p>}
          <h3>标签</h3>
          <Labels labels={data.labels} />
        </aside>
      </div>
      {starting && <StartDialog issue={data} working={working.data ?? NOBODY} actions={actions} onClose={() => { setStarting(false); working.refresh(); }} />}
    </main>
  );
}

function Working({ repo, owners: working, onOpen }: { repo: string; owners: readonly ForgeLinkOwner[]; onOpen: (owner: ForgeLinkOwner) => void }) {
  const { owners } = useLinkOwners([repo]);
  const shown = owners.filter(({ owner }) => working.includes(owner));
  if (!shown.length) return <p className="crv-muted">还没有对话在处理</p>;
  return (
    <div className="crv-owners">
      {shown.map(({ owner, title }) => (
        <p key={owner}>
          <button type="button" className="crv-owner" title={`打开「${title}」`} onClick={() => onOpen(owner)}>
            {owner.startsWith('workstream:') ? <Waypoints size={14} aria-hidden="true" /> : <MessageSquareText size={14} aria-hidden="true" />}
            <span className="crv-fact-name">{title}</span>
          </button>
        </p>
      ))}
    </div>
  );
}

function StartDialog({ issue, working, actions, onClose }: { issue: ForgeIssueDetail; working: readonly ForgeLinkOwner[]; actions: FixActions; onClose: () => void }) {
  const { repo, number } = issue;
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const { owners, ready } = useLinkOwners([repo]);
  const { step, failure, deliver } = useFixDelivery(actions);
  const items = useMemo(() => issueItems(issue), [issue]);
  const targets = useMemo(() => issueTargets({ owners, sessions, working, number }), [owners, sessions, working, number]);

  const submit = async (chosen: readonly FixItem[], target: FixTarget) => {
    const forge = window.vibeMeet.forge!;
    const done = await deliver({
      reading: '正在读取 Issue…',
      prompt: (coordinator) => forge.issuePrompt({ repo, number, comments: chosen.map(({ id }) => id), ...(coordinator ? { coordinator } : {}) }),
      preparing: '正在从默认分支新建工作树…',
      checkout: (folders) => forge.openIssueCheckout({ repo, number, folders }),
      connect: (owner) => forge.takeIssue({ owner, repo, number }),
      apart: '没有记下它在处理这个 Issue',
    }, target, owners.flatMap(({ places }) => places));
    if (done) onClose();
  };

  return (
    <RequestDialog
      title="处理 Issue" description={`${repo}#${number} ${issue.title}`} note={`标题和正文（${issue.author} · ${RELATION_LABELS[issue.relation]}）会一起填入。${items.length ? '评论按需选择：' : ''}`}
      groups={COMMENTS} items={items} picked={items.filter(({ suggested }) => suggested).map(({ id }) => id)}
      targets={targets} preferred={defaultIssueTarget(targets)} ready={ready} step={step} failure={failure}
      canSubmit={() => true} submitLabel={(count) => (count ? `填入 Issue 和 ${count} 条评论` : '填入 Issue')} onSubmit={(chosen, target) => void submit(chosen, target)} onClose={onClose}
    />
  );
}
