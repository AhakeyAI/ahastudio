import { FULL_GIT_OID, runGitCommand } from '../git/git-exec.js';
import { remoteTargets, type syncRemote } from '../git/git-remotes.js';
import { getGitStatus, gitIdentity, inspectGitRepo } from '../git/git-service.js';
import { isSupportedForgeHost, parseForgeRemote } from './forge-remote.js';
import type { GitHubAdapter } from './github-adapter.js';
import {
  ForgeError,
  type ForgeCreatedPullRequest, type ForgeCreateOutcome, type ForgeCreatePlan, type ForgeCredential, type ForgeRepoBranch, type ForgeRepoRef,
} from './forge-types.js';

interface Call { credential: ForgeCredential; signal: AbortSignal }
export type PushBranch = (...args: Parameters<typeof syncRemote>) => Promise<{ ok: true } | { ok: false; error: string }>;
export interface CreatePorts { push: PushBranch; wait(ms: number): Promise<void> }

/** `branch`: the name on GitHub, when it is not the checked-out branch's own; its caller then brings its own `push`. */
export interface CreatePlanInput { cwd: string; remote?: string; branch?: string; base?: { repo?: string; branch?: string } }
export interface CreatePullRequestInput {
  cwd: string; identity: string; stamp: string; remote: string;
  head: ForgeRepoBranch; base: ForgeRepoBranch;
  title: string; body: string; draft: boolean;
  /** Pushes `sourceOid` instead of `syncRemote`. */
  push?(input: { sourceOid: string; remote: string; branch: string; defaultBranch?: string | null }): Promise<{ ok: true } | { ok: false; error: string }>;
}

/** GitHub may show a write a moment after it accepted it. */
const RECHECK_MS = [0, 1_000, 2_000, 4_000];
/** The answers that prove GitHub did not open a pull request. */
const REFUSED = new Set(['unauthorized', 'forbidden', 'sso_required', 'not_found', 'rate_limited']);

type Targets = Extract<Awaited<ReturnType<typeof remoteTargets>>, { ok: true }>;
export type BranchTarget =
  | { kind: 'not-git' | 'no-branch' | 'no-remote' }
  | { kind: 'unsupported-host'; host: string }
  | { kind: 'ready'; cwd: string; identity: string; repo: ForgeRepoRef; branch: string; head: string | null; targets: Targets };

/** The repository and branch the checkout in `cwd` pushes to. */
export async function branchTarget(cwd: string, remote?: string): Promise<BranchTarget> {
  const repo = await inspectGitRepo(cwd);
  if (!repo.ok) throw new ForgeError('git_error', repo.error);
  if (!repo.isGitRepo || !repo.rootPath) return { kind: 'not-git' };
  if (!repo.branch) return { kind: 'no-branch' };
  const identity = gitIdentity(repo);
  let targets = await remoteTargets({ cwd, identity, remote });
  // A branch never pushed in a repository with several remotes has no push remote yet.
  if (targets.ok && !targets.push && targets.remotes.includes('origin')) targets = await remoteTargets({ cwd, identity, remote: 'origin' });
  if (!targets.ok) throw new ForgeError('git_error', targets.error);
  const parsed = parseForgeRemote(targets.pushUrl);
  if (!parsed) return { kind: 'no-remote' };
  if (!isSupportedForgeHost(parsed.host)) return { kind: 'unsupported-host', host: parsed.host };
  return { kind: 'ready', cwd: repo.rootPath, identity, repo: parsed, branch: targets.target ?? repo.branch, head: repo.head, targets };
}

export async function readyTarget(cwd: string, remote?: string) {
  const target = await branchTarget(cwd, remote);
  if (target.kind !== 'ready') {
    if (target.kind === 'unsupported-host') throw new ForgeError('unsupported_host', '暂不支持该托管平台');
    throw new ForgeError('git_error', { 'not-git': '当前目录不是 Git 仓库', 'no-branch': '当前没有检出分支', 'no-remote': '这个远程不是 GitHub 仓库' }[target.kind]);
  }
  if (!target.head) throw new ForgeError('git_error', '当前分支还没有提交');
  return { ...target, head: target.head, remote: target.targets.push! };
}

export const readGit = async (cwd: string, args: string[]) => {
  const result = await runGitCommand(args, { cwd, readOnly: true, maxBytes: 256 * 1024 });
  return result.exitCode === 0 && !result.truncated ? result.stdout.trim() : null;
};

/** The GitHub repositories the checkout pushes to, in lower case. */
export async function remoteRepositories(cwd: string): Promise<Set<string>> {
  const names = (await readGit(cwd, ['remote']) ?? '').split(/\r?\n/).filter(Boolean);
  const repos = await Promise.all(names.map(async name => parseForgeRemote(await readGit(cwd, ['remote', 'get-url', '--push', name]) ?? '')));
  return new Set(repos.flatMap(repo => repo && isSupportedForgeHost(repo.host) ? [repo.path.toLowerCase()] : []));
}

/** The GitHub repository a local branch stands for: the one it tracks, else `origin`, else the only remote. */
export async function targetRepository(cwd: string, branch: string): Promise<string | null> {
  const names = (await readGit(cwd, ['remote']) ?? '').split(/\r?\n/).filter(Boolean);
  const tracked = await readGit(cwd, ['config', '--get', `branch.${branch}.remote`]);
  const name = tracked && names.includes(tracked) ? tracked : names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : null;
  const repo = name ? parseForgeRemote(await readGit(cwd, ['remote', 'get-url', name]) ?? '') : null;
  return repo && isSupportedForgeHost(repo.host) ? repo.path.toLowerCase() : null;
}

export async function createPlan(github: GitHubAdapter, input: CreatePlanInput, call: Call): Promise<ForgeCreatePlan> {
  const checkout = await readyTarget(input.cwd, input.remote);
  const target = { ...checkout, branch: input.branch ?? checkout.branch };
  const status = await getGitStatus(input.cwd);
  if (!status.ok) throw new ForgeError('git_error', status.error);
  if (status.identity !== target.identity) throw new ForgeError('git_error', '分支或提交刚刚变化，请重新检查');
  const { cwd, head } = target;

  const onGitHub = await github.head(target.repo.path, target.branch, call);
  const candidates = [...onGitHub.parent ? [onGitHub.parent] : [], { repo: onGitHub.repo, defaultBranch: onGitHub.defaultBranch }];
  const chosen = input.base?.repo ? candidates.find(({ repo }) => repo.toLowerCase() === input.base!.repo!.toLowerCase()) : candidates[0];
  if (!chosen) throw new ForgeError('not_found', '不能向这个仓库提交 PR');
  const branch = input.base?.branch ?? chosen.defaultBranch;
  if (!branch) throw new ForgeError('not_found', '目标仓库还没有任何分支');
  const place = { repo: onGitHub.repo, branch: target.branch };
  const base = { repo: chosen.repo, branch };
  const [baseInfo, existing] = await Promise.all([github.base(base.repo, branch, call), github.openPullRequest(place, base, call)]);
  if (!baseInfo.oid) throw new ForgeError('not_found', `${base.repo} 没有分支 ${branch}`);

  const from = await forkPoint(cwd, head, base, baseInfo.oid, target.targets.remotes);
  const count = from.oid ? Number(await readGit(cwd, ['rev-list', '--count', `${from.oid}..${head}`]) ?? NaN) : NaN;
  return {
    identity: target.identity,
    stamp: target.targets.stamp,
    remote: target.remote,
    remotes: target.targets.remotes,
    head: { ...place, oid: head },
    base,
    defaultBranch: chosen.defaultBranch,
    headDefaultBranch: onGitHub.defaultBranch,
    baseRepos: candidates.map(({ repo }) => repo),
    push: await pushState(cwd, head, onGitHub.oid),
    // Upstream and push rules say nothing about one commit pushed to one named branch.
    pushIssue: input.branch ? '' : target.targets.pushIssue,
    uncommitted: status.entries.length,
    forkPoint: from.oid,
    commits: Number.isNaN(count) ? null : count,
    commitsStale: from.stale,
    templates: baseInfo.templates,
    existing,
  };
}

const LOG_BYTES = 8 * 1024;
const FILES_BYTES = 4 * 1024;
const PATCH_BYTES = 40 * 1024;

/** The commits and changes to describe, each cut to size. */
export async function readChanges(cwd: string, forkPoint: string, head: string): Promise<{ log: string; files: string; patch: string; truncated: string[] }> {
  const truncated: string[] = [];
  const part = async (name: string, args: string[], maxBytes: number) => {
    const result = await runGitCommand([...args, `${forkPoint}..${head}`], { cwd, readOnly: true, maxBytes });
    if (!result.truncated && result.exitCode !== 0) throw new ForgeError('git_error', '无法读取这个分支的改动');
    if (result.truncated) truncated.push(name);
    // A cut may fall inside a character.
    return result.truncated ? result.stdout.replace(/\uFFFD+$/, '') : result.stdout.trimEnd();
  };
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
  const [log, files, patch] = await Promise.all([
    part('log', ['log', '--no-color', '--format=%h %s%n%w(0,2,2)%b'], LOG_BYTES),
    part('files', [...diff, '--stat=120'], FILES_BYTES),
    part('patch', diff, PATCH_BYTES),
  ]);
  return { log, files, patch, truncated };
}

/** Why the pull request cannot be created as planned, or null when it can. */
export function planProblem({ head, base, push, pushIssue, commits, commitsStale, headDefaultBranch }: ForgeCreatePlan): string | null {
  if (head.repo === base.repo && head.branch === base.branch) return '当前分支就是目标分支，请先新建一个分支，或换一个目标分支。';
  if (push === 'needed' && head.branch === headDefaultBranch) return `提交 PR 不会推送到默认分支 ${head.branch}。请先新建一个分支。`;
  if (push === 'diverged') return 'GitHub 上的分支有本地没有的提交，需要先拉取并处理好。不要强制推送。';
  if (push === 'needed' && pushIssue) return `分支还不能推送：${pushIssue}。`;
  if (commits === 0 && !commitsStale) return `目标分支 ${base.branch} 已经包含这些提交，没有可以提交的内容。`;
  return null;
}

export async function pushState(cwd: string, head: string, remoteOid: string | null): Promise<ForgeCreatePlan['push']> {
  if (remoteOid === head) return 'none';
  if (!remoteOid) return 'needed';
  // Also "diverged" when GitHub has a commit this repository never fetched.
  return await readGit(cwd, ['merge-base', '--is-ancestor', remoteOid, head]) === null ? 'diverged' : 'needed';
}

/** Where the branch left the base, without fetching: from GitHub's commit when it is here, else from the last fetch. */
async function forkPoint(cwd: string, head: string, base: ForgeRepoBranch, baseOid: string, remotes: readonly string[]) {
  const mergeBase = async (ref: string) => {
    const oid = await readGit(cwd, ['merge-base', ref, head]);
    return oid && FULL_GIT_OID.test(oid) ? oid : null;
  };
  const current = await mergeBase(baseOid);
  if (current) return { oid: current, stale: false };
  for (const name of remotes) {
    const path = parseForgeRemote(await readGit(cwd, ['remote', 'get-url', name]) ?? '')?.path;
    if (path?.toLowerCase() !== base.repo.toLowerCase()) continue;
    const fetched = await mergeBase(`refs/remotes/${name}/${base.branch}`);
    if (fetched) return { oid: fetched, stale: true };
  }
  return { oid: null, stale: false };
}

/**
 * Pushes the branch if needed and opens the pull request. Errors are thrown only while nothing was changed;
 * from the push on, the outcome says how far it got.
 */
export async function createPullRequest(github: GitHubAdapter, input: CreatePullRequestInput, call: Call, ports: CreatePorts): Promise<ForgeCreateOutcome> {
  const { head: place, base } = input;
  const target = await readyTarget(input.cwd, input.remote);
  const unchanged = async () => {
    const now = await inspectGitRepo(input.cwd);
    return now.ok && gitIdentity(now) === input.identity;
  };
  if (target.identity !== input.identity || (!input.push && target.branch !== place.branch)) throw changed();
  if (place.repo === base.repo && place.branch === base.branch) throw new ForgeError('rejected', '来源分支和目标分支相同');
  const onGitHub = await github.head(target.repo.path, place.branch, call);
  if (onGitHub.repo !== place.repo) throw changed();
  if (![onGitHub.repo, onGitHub.parent?.repo].includes(base.repo)) throw new ForgeError('not_found', '不能向这个仓库提交 PR');
  const existing = await github.openPullRequest(place, base, call);
  if (existing && onGitHub.oid === target.head) return { kind: 'existing', pullRequest: existing };

  let warning: string | undefined;
  if (onGitHub.oid !== target.head) {
    if (place.branch === onGitHub.defaultBranch) throw new ForgeError('rejected', `不会推送到默认分支 ${place.branch}`);
    const { tracking, upstream, push } = target.targets;
    const pushed = input.push ? await input.push({ sourceOid: target.head, remote: input.remote, branch: place.branch, defaultBranch: onGitHub.defaultBranch }) : await ports.push({
      cwd: input.cwd, identity: input.identity, remote: input.remote, stamp: input.stamp,
      action: upstream && tracking === push ? 'push' : 'publishBranch',
    }, call.signal);
    // Setting the upstream, or Git's own report, may fail after GitHub took the commit.
    const arrived = await waitForCommit(github, target.repo.path, place.branch, target.head, pushed.ok ? RECHECK_MS : [0], call, ports.wait);
    if (!pushed.ok) {
      if (arrived !== true) return { kind: 'push-failed', message: pushed.error };
      warning = pushed.error;
    } else if (arrived !== true) {
      return { kind: 'not-created', failure: (arrived || new ForgeError('git_error', 'GitHub 还没有显示刚推送的提交，请稍后重试')).toFailure() };
    }
  }
  if (existing) return { kind: 'existing', pullRequest: existing, ...(warning ? { warning } : {}) };
  if (!await unchanged()) return { kind: 'not-created', failure: changed().toFailure() };

  const done = (kind: 'created' | 'existing', pullRequest: ForgeCreatedPullRequest): ForgeCreateOutcome =>
    ({ kind, pullRequest, ...(warning ? { warning } : {}) });
  try {
    return done('created', await github.createPullRequest(place, base, { title: input.title, body: input.body, draft: input.draft }, call));
  } catch (error) {
    const failure = asForgeError(error).toFailure();
    if (REFUSED.has(failure.code)) return { kind: 'not-created', failure };
    let problem: ForgeError | null = null;
    // GitHub also refuses because the pull request exists by now, opened elsewhere or by an earlier request.
    for (const delay of failure.code === 'rejected' ? RECHECK_MS.slice(0, 2) : RECHECK_MS) {
      if (delay) await ports.wait(delay);
      try {
        const found = await github.openPullRequest(place, base, call);
        if (found) return done(failure.code === 'rejected' ? 'existing' : 'created', found);
        problem = null;
      } catch (lookup) {
        problem = asForgeError(lookup);
      }
    }
    return problem && failure.code !== 'rejected' ? { kind: 'unknown', failure: problem.toFailure() } : { kind: 'not-created', failure };
  }
}

/** True once GitHub shows the commit; the reason, or false, when it does not. */
async function waitForCommit(
  github: GitHubAdapter, repo: string, branch: string, oid: string, delays: readonly number[], call: Call, wait: CreatePorts['wait'],
): Promise<true | false | ForgeError> {
  let result: false | ForgeError = false;
  for (const delay of delays) {
    if (delay) await wait(delay);
    try {
      if ((await github.head(repo, branch, call)).oid === oid) return true;
      result = false;
    } catch (error) {
      result = asForgeError(error);
    }
  }
  return result;
}

const changed = () => new ForgeError('git_error', '分支、提交或远程已变化，请重新检查');
const asForgeError = (error: unknown) => error instanceof ForgeError ? error : new ForgeError('bad_response', '读取 GitHub 状态失败');
