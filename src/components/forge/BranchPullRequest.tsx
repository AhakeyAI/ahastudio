import { ExternalLink, GitPullRequest, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { checksLabel, failureText, isLinkTo, pullRequestStateLabel, reviewLabel, solvedInSettings } from '../../lib/forge-model';
import type { ForgeBranchStatus } from '../../types';
import { SpinnerFrame } from '../ui';
import { linkPullRequest, unlinkPullRequest } from './LinkedPullRequest';

// Coming back to the window re-reads the status, but not on every quick switch.
const FOCUS_REFRESH_MS = 30_000;

/** The pull request of the checked-out branch, and whether it belongs to the conversation on screen; nothing while there is none to show. */
export function BranchPullRequest({ cwd, branch, revision }: {
  cwd: string;
  branch: string;
  /** Changes whenever the branch may have moved: a commit, a push, a fetch. */
  revision: string;
}) {
  const scope = `${cwd}\n${branch}`;
  const [answer, setAnswer] = useState<{ scope: string; status: ForgeBranchStatus } | null>(null);
  const [loading, setLoading] = useState(false);
  const latest = useRef(0);
  const readAt = useRef(0);
  const { links, viewed } = useForgeLinks();
  const [linking, setLinking] = useState(false);

  const read = useCallback(async () => {
    const api = window.vibeMeet.forge;
    if (!api) return;
    const id = ++latest.current;
    readAt.current = Date.now();
    setLoading(true);
    const reply = await api.branchStatus({ cwd }).catch(() => null);
    if (id !== latest.current) return;
    setLoading(false);
    setAnswer({
      scope,
      status: reply?.ok ? reply.value : { kind: 'failed', failure: reply?.failure ?? { code: 'bad_response', message: '读取 GitHub 状态失败' } },
    });
  }, [cwd, scope]);

  useEffect(() => {
    void read();
    return () => { latest.current += 1; };
  }, [read, revision]);

  useEffect(() => {
    const onFocus = () => { if (Date.now() - readAt.current > FOCUS_REFRESH_MS) void read(); };
    window.addEventListener('focus', onFocus);
    const off = window.vibeMeet.forge?.onCredentialsChanged(() => void read());
    return () => {
      window.removeEventListener('focus', onFocus);
      off?.();
    };
  }, [read]);

  const link = viewed ? links[viewed] : undefined;
  const watched = link?.pullRequest;
  // The host watches a linked pull request more closely than this line does.
  useEffect(() => {
    if (!watched) return;
    setAnswer((last) => (last?.status.kind === 'pull-request' && last.status.pullRequest.url === watched.url
      ? { ...last, status: { ...last.status, pullRequest: watched } } : last));
  }, [watched]);

  // Another branch's answer is never shown, not even while the new one loads.
  const status = answer?.scope === scope ? answer.status : null;
  if (!status) return null;

  const open = (url: string) => void window.vibeMeet.shellPty.openLink?.({ target: url });
  const refresh = (
    <button type="button" className="wrp-icon-btn" title="刷新 PR 状态" aria-label="刷新 PR 状态" disabled={loading} onClick={() => void read()}>
      <SpinnerFrame spinning={loading}><RotateCw size={12} aria-hidden="true" /></SpinnerFrame>
    </button>
  );

  if (status.kind === 'unsupported-host') {
    return <p className="wrp-pr is-muted" title={status.host}>暂不支持该托管平台的 PR（{status.host}）</p>;
  }
  if (status.kind === 'failed') {
    const { failure } = status;
    return (
      <div className="wrp-pr is-muted" role="status">
        <GitPullRequest size={13} aria-hidden="true" />
        <span className="wrp-pr-text" title={failureText(failure)}>{failureText(failure)}</span>
        {failure.url && <button type="button" className="wrp-link" onClick={() => open(failure.url!)}>去授权</button>}
        {solvedInSettings(failure) && (
          <button type="button" className="wrp-link" onClick={() => void window.vibeMeet.settingsWindow.open('forge')}>设置</button>
        )}
        {refresh}
      </div>
    );
  }
  if (status.kind !== 'pull-request') return null;

  const pr = status.pullRequest;
  const state = pullRequestStateLabel(pr);
  const checks = checksLabel(pr);
  const review = reviewLabel(pr);
  const linked = isLinkTo(link, pr.repo.path, pr.number);
  const changeLink = async () => {
    if (!viewed) return;
    setLinking(true);
    await (linked ? unlinkPullRequest(viewed, pr.number) : linkPullRequest(viewed, pr.repo.path, pr.number));
    setLinking(false);
  };
  const place = viewed?.startsWith('workstream:') ? 'Workstream' : '对话';
  return (
    <div className="wrp-pr" role="group" aria-label={`PR #${pr.number}`}>
      <button type="button" className="wrp-pr-main" title={`${pr.title}\n在浏览器中打开 ${pr.repo.path}#${pr.number}`} onClick={() => open(pr.url)}>
        <GitPullRequest size={13} aria-hidden="true" />
        <span className="wrp-pr-number">#{pr.number}</span>
        <span className="wrp-pr-text">{pr.title}</span>
        <ExternalLink size={11} aria-hidden="true" />
      </button>
      {refresh}
      <div className="wrp-pr-facts">
        <span data-tone={state.tone}>{state.label}</span>
        {checks && <span data-tone={checks.tone}>{checks.label}</span>}
        {review && <span>{review}</span>}
        {viewed && (
          <button
            type="button" className="wrp-link wrp-pr-link" disabled={linking} onClick={() => void changeLink()}
            title={linked ? `这个 PR 已关联当前${place}` : link ? `当前${place}已关联 #${link.number}，会改为这个 PR` : `在侧栏的${place}上显示这个 PR 的状态`}
          >
            {linked ? '取消关联' : `关联到当前${place}`}
          </button>
        )}
      </div>
    </div>
  );
}
