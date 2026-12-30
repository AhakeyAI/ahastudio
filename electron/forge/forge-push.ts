// Pushing local fixes to the branch of an open pull request, for the person's own click. One pinned commit, only
// forward, and only to that branch. It changes no delivery setting and gives no agent the right to push.

import { getGitStatus } from '../git/git-service.js';
import { pushState, readGit, readyTarget, type CreatePullRequestInput, type PushBranch } from './forge-create.js';
import { ForgeError, type ForgePullRequestSummary, type ForgePushState } from './forge-types.js';

/** A checkout, or the integration of a Workstream: that one names its branch on GitHub and brings its own push. */
export type FixSource = { problem: string } | { cwd: string; branch?: string; remote?: string; push?: NonNullable<CreatePullRequestInput['push']> };

export async function readPushState(source: FixSource, pr: ForgePullRequestSummary): Promise<ForgePushState> {
  return (await inspect(source, pr)).state;
}

export async function pushFixes(source: FixSource, pr: ForgePullRequestSummary, head: string, push: PushBranch): Promise<void> {
  const { state, target } = await inspect(source, pr);
  if (state.kind === 'blocked') throw new ForgeError('git_error', state.reason);
  if (state.kind !== 'ready' || !target || 'problem' in source) throw new ForgeError('git_error', '没有可以推送的新提交，请刷新后查看');
  if (state.head !== head) throw new ForgeError('git_error', '本地提交刚刚变化，请核对后再推送');
  const result = source.push
    ? await source.push({ sourceOid: head, remote: target.remote, branch: pr.headBranch })
    : await push({ cwd: target.cwd, identity: target.identity, remote: target.remote, stamp: target.targets.stamp, action: 'push' });
  if (!result.ok) throw new ForgeError('git_error', result.error);
}

async function inspect(source: FixSource, pr: ForgePullRequestSummary): Promise<{ state: ForgePushState; target?: Awaited<ReturnType<typeof readyTarget>> }> {
  const blocked = (reason: string) => ({ state: { kind: 'blocked', reason } as const });
  if ('problem' in source) return blocked(source.problem);
  if (pr.state !== 'open') return blocked('这个 PR 已经关闭或合并。');
  let target: Awaited<ReturnType<typeof readyTarget>>;
  try {
    target = await readyTarget(source.cwd, source.remote);
  } catch (error) {
    if (error instanceof ForgeError) return blocked(`${error.message}。`);
    throw error;
  }
  if (target.repo.path.toLowerCase() !== pr.headRepo.toLowerCase()) return blocked(`这个目录推送到 ${target.repo.path}，而 PR 的分支在 ${pr.headRepo}。`);
  const branch = source.branch ?? target.branch;
  if (branch !== pr.headBranch) return blocked(`当前分支是 ${branch}，PR 的分支是 ${pr.headBranch}。`);
  const status = await getGitStatus(source.cwd);
  const uncommitted = status.ok ? status.entries.length : 0;
  if (target.head === pr.headOid) return { state: { kind: 'up-to-date', uncommitted } };
  if (await readGit(target.cwd, ['merge-base', '--is-ancestor', target.head, pr.headOid]) !== null) return { state: { kind: 'behind' } };
  if (await pushState(target.cwd, target.head, pr.headOid) === 'diverged') return { state: { kind: 'diverged' } };
  if (!source.push && target.targets.pushIssue) return blocked(`${target.targets.pushIssue}。`);
  const ahead = Number(await readGit(target.cwd, ['rev-list', '--count', `${pr.headOid}..${target.head}`]) ?? 0);
  return { state: { kind: 'ready', head: target.head, ahead, uncommitted }, target };
}
