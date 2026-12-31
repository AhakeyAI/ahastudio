// A folder on this computer for the branch of a pull request or an issue: an existing checkout, or a new worktree.

import { basename, dirname, join } from 'node:path';
import { runGitCommand, validateGitRefName } from '../git/git-exec.js';
import { addGitWorktree, inspectGitRepo, listGitWorktrees } from '../git/git-service.js';
import { readGit } from './forge-create.js';
import { isIssueBranch, issueBranch } from './forge-issues.js';
import { isSupportedForgeHost, parseForgeRemote } from './forge-remote.js';
import { ForgeError, type ForgeIssueDetail, type ForgePullRequestRef } from './forge-types.js';

export interface ForgeCheckout { cwd: string; created: boolean }

const FETCH_MS = 120_000;

const opening = new Map<string, Promise<ForgeCheckout>>();

/** Two clicks at once would both add the same worktree; the second takes the first one's answer. */
function once(key: string, open: () => Promise<ForgeCheckout>): Promise<ForgeCheckout> {
  let running = opening.get(key);
  if (!running) {
    running = open().finally(() => opening.delete(key));
    opening.set(key, running);
  }
  return running;
}

/** `folders`: where the person works; the first one that belongs to the repository of the branch is used. */
export function openCheckout(pr: ForgePullRequestRef, folders: readonly string[]): Promise<ForgeCheckout> {
  return once(`pr:${pr.headRepo.toLowerCase()}:${pr.headBranch}`, () => checkOut(pr, folders));
}

/** The worktree of an issue's branch: the one it has already, or a new one from the repository's default branch. */
export function openIssueCheckout(issue: Pick<ForgeIssueDetail, 'repo' | 'number' | 'title' | 'defaultBranch'>, folders: readonly string[]): Promise<ForgeCheckout> {
  return once(`issue:${issue.repo.toLowerCase()}:${issue.number}`, () => checkOutIssue(issue, folders));
}

async function checkOut({ repo, headRepo, headBranch, number }: ForgePullRequestRef, folders: readonly string[]): Promise<ForgeCheckout> {
  const branch = validateGitRefName(headBranch);
  if (!branch) throw new ForgeError('git_error', '分支名无效');
  const { cwd, remote } = await findRepository(headRepo, repo.path, folders);
  const { held, place } = await placeFor(cwd, name => name === branch, `pr-${number}`);
  if (held) return held;
  await fetchBranch(cwd, remote, branch);
  const local = await readGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  if (local !== null) await fastForward(cwd, branch, local.trim(), `refs/remotes/${remote}/${branch}`);
  return addAt(cwd, place, local !== null ? { branch } : { newBranch: branch, startPoint: `${remote}/${branch}` });
}

/** A branch left over from an earlier look is brought up to date; one with commits of its own is left as it is. */
async function fastForward(cwd: string, branch: string, from: string, tracking: string): Promise<void> {
  const to = (await readGit(cwd, ['rev-parse', '--verify', '--quiet', `${tracking}^{commit}`]))?.trim();
  if (!to || to === from || await readGit(cwd, ['merge-base', '--is-ancestor', from, to]) === null) return;
  // Only reached for a branch no worktree holds, and only if it has not moved meanwhile.
  await runGitCommand(['update-ref', `refs/heads/${branch}`, to, from], { cwd });
}

async function checkOutIssue(issue: Pick<ForgeIssueDetail, 'repo' | 'number' | 'title' | 'defaultBranch'>, folders: readonly string[]): Promise<ForgeCheckout> {
  const { cwd, remote } = await findRepository(issue.repo, issue.repo, folders);
  const { held, place } = await placeFor(cwd, name => isIssueBranch(name, issue.number), `issue-${issue.number}`);
  if (held) return held;
  const names = (await readGit(cwd, ['for-each-ref', '--format=%(refname:short)', `refs/heads/fix/issue-${issue.number}*`]) ?? '').split(/\r?\n/);
  const known = names.find(name => isIssueBranch(name, issue.number));
  if (known) return addAt(cwd, place, { branch: known });
  const base = issue.defaultBranch && validateGitRefName(issue.defaultBranch);
  if (!base) throw new ForgeError('not_found', `${issue.repo} 还没有任何分支`);
  await fetchBranch(cwd, remote, base);
  // A commit rather than the remote branch, which Git would make the upstream: a push must not go there.
  const start = await readGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${base}^{commit}`]);
  if (!start) throw new ForgeError('git_error', `无法从 ${remote} 获取分支 ${base}`);
  return addAt(cwd, place, { newBranch: issueBranch(issue), startPoint: start });
}

/** The GitHub repositories the checkout reads from, in lower case; a fork's original may have no push address. */
export async function fetchRepositories(cwd: string): Promise<string[]> {
  return (await namedRemotes(cwd)).flatMap(({ path }) => (path ? [path] : []));
}

async function findRepository(wanted: string, target: string, folders: readonly string[]): Promise<{ cwd: string; remote: string }> {
  let wrongRemote = false;
  for (const folder of folders) {
    const found = await inspectGitRepo(folder);
    if (!found.ok || !found.rootPath) continue;
    const remotes = await namedRemotes(found.rootPath);
    const remote = remotes.find(({ path }) => path === wanted.toLowerCase())?.name;
    if (remote) return { cwd: found.rootPath, remote };
    wrongRemote ||= remotes.some(({ path }) => path === target.toLowerCase());
  }
  throw new ForgeError('not_found', wrongRemote
    ? `这个 PR 的分支在 ${wanted}，本机的仓库没有指向它的远程，请先在终端里添加`
    : `本机没有找到 ${wanted} 的检出，请先克隆并在应用里打开这个目录`);
}

async function placeFor(cwd: string, isIts: (branch: string) => boolean, suffix: string): Promise<{ held: ForgeCheckout | null; place: string }> {
  const listed = await listGitWorktrees(cwd);
  if (!listed.ok) throw new ForgeError('git_error', listed.error);
  const held = listed.worktrees.find(worktree => worktree.branch && isIts(worktree.branch) && !worktree.prunable);
  const main = listed.worktrees[0]?.path ?? cwd;
  return { held: held ? { cwd: held.path, created: false } : null, place: join(dirname(main), `${basename(main)}-${suffix}`) };
}

async function fetchBranch(cwd: string, remote: string, branch: string): Promise<void> {
  const fetched = await runGitCommand(['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`], { cwd, timeoutMs: FETCH_MS }).catch(() => null);
  if (fetched?.exitCode !== 0) throw new ForgeError('git_error', `无法从 ${remote} 获取分支 ${branch}`);
}

async function addAt(cwd: string, worktreePath: string, what: { branch: string } | { newBranch: string; startPoint: string }): Promise<ForgeCheckout> {
  const added = await addGitWorktree({ cwd, worktreePath, ...what });
  if (!added.ok) throw new ForgeError('git_error', added.error);
  return { cwd: added.path, created: true };
}

async function namedRemotes(cwd: string): Promise<{ name: string; path: string }[]> {
  const names = (await readGit(cwd, ['remote']) ?? '').split(/\r?\n/).filter(name => validateGitRefName(name));
  return Promise.all(names.map(async name => {
    const repo = parseForgeRemote(await readGit(cwd, ['remote', 'get-url', name]) ?? '');
    return { name, path: repo && isSupportedForgeHost(repo.host) ? repo.path.toLowerCase() : '' };
  }));
}
