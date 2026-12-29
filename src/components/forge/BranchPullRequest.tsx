import { ExternalLink, GitPullRequest, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { checksLabel, failureText, pullRequestStateLabel, reviewLabel, solvedInSettings } from '../../lib/forge-model';
import type { ForgeBranchStatus } from '../../types';
import { SpinnerFrame } from '../ui';
import { CreatePrDialog } from './CreatePrDialog';

// Coming back to the window re-reads the status, but not on every quick switch.
const FOCUS_REFRESH_MS = 30_000;
// GitHub's search by branch may miss a pull request created a moment ago.
const AFTER_CREATE_MS = [0, 2_000, 5_000];

/** One line about the pull request of the checked-out branch, or the way to create it. */
export function BranchPullRequest({ cwd, branch, revision }: {
  cwd: string;
  branch: string;
  /** Changes whenever the branch may have moved: a commit, a push, a fetch. */
  revision: string;
}) {
  const scope = `${cwd}\n${branch}`;
  const [answer, setAnswer] = useState<{ scope: string; status: ForgeBranchStatus } | null>(null);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const latest = useRef(0);
  const readAt = useRef(0);

  const read = useCallback(async () => {
    const api = window.vibeMeet.forge;
    if (!api) return;
    const id = ++latest.current;
    readAt.current = Date.now();
    setLoading(true);
    const reply = await api.branchStatus({ cwd }).catch(() => null);
    if (id !== latest.current) return;
    setLoading(false);
    const status: ForgeBranchStatus = reply?.ok
      ? reply.value : { kind: 'failed', failure: reply?.failure ?? { code: 'bad_response', message: '读取 GitHub 状态失败' } };
    setAnswer({ scope, status });
    return status.kind;
  }, [cwd, scope]);

  const readCreated = async () => {
    for (const delay of AFTER_CREATE_MS) {
      if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
      // Anything else, also a newer read taking over, ends the wait.
      if (await read() !== 'no-pull-request') return;
    }
  };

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

  // Another branch's answer is never shown, not even while the new one loads.
  const status = answer?.scope === scope ? answer.status : null;
  return (
    <>
      {status && <StatusLine status={status} loading={loading} onRefresh={() => void read()} onCreate={() => setCreating(true)} />}
      {/* Outside the line: pushing changes the status while the dialog still has something to say. */}
      {creating && <CreatePrDialog key={cwd} cwd={cwd} onCreated={() => void readCreated()} onClose={() => setCreating(false)} />}
    </>
  );
}

function StatusLine({ status, loading, onRefresh, onCreate }: {
  status: ForgeBranchStatus; loading: boolean; onRefresh: () => void; onCreate: () => void;
}) {
  const open = (url: string) => void window.vibeMeet.shellPty.openLink?.({ target: url });
  const refresh = (
    <button type="button" className="wrp-icon-btn" title="刷新 PR 状态" aria-label="刷新 PR 状态" disabled={loading} onClick={onRefresh}>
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
  if (status.kind === 'no-pull-request' && !status.isDefault) {
    return (
      <div className="wrp-pr is-muted">
        <GitPullRequest size={13} aria-hidden="true" />
        <span className="wrp-pr-text">这个分支还没有 PR</span>
        <button type="button" className="wrp-link" onClick={onCreate}>创建 PR</button>
        {refresh}
      </div>
    );
  }
  if (status.kind !== 'pull-request') return null;

  const pr = status.pullRequest;
  const state = pullRequestStateLabel(pr);
  const checks = checksLabel(pr);
  const review = reviewLabel(pr);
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
      </div>
    </div>
  );
}
