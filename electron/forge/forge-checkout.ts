// A folder on this computer where the branch of a pull request is checked out: an existing one, or a new worktree.

import { basename, dirname, join } from 'node:path';
import { runGitCommand, validateGitRefName } from '../git/git-exec.js';
import { addGitWorktree, inspectGitRepo, listGitWorktrees } from '../git/git-service.js';
import { readGit } from './forge-create.js';
import { parseForgeRemote } from './forge-remote.js';
import { ForgeError, type ForgePullRequestRef } from './forge-types.js';

export interface ForgeCheckout { cwd: string; created: boolean }

const FETCH_MS = 120_000;

/** `folders`: where the person works; the first one that belongs to the repository of the branch is used. */
export async function openCheckout({ repo, headRepo, headBranch, number }: ForgePullRequestRef, folders: readonly string[]): Promise<ForgeCheckout> {
  const branch = validateGitRefName(headBranch);
  if (!branch) throw new ForgeError('git_error', '分支名无效');
  let wrongRemote = false;
  for (const folder of folders) {
    const found = await inspectGitRepo(folder);
    if (!found.ok || !found.rootPath) continue;
    const cwd = found.rootPath;
    const remotes = await namedRemotes(cwd);
    const remote = remotes.find(({ path }) => path === headRepo.toLowerCase())?.name;
    if (!remote) {
      wrongRemote ||= remotes.some(({ path }) => path === repo.path.toLowerCase());
      continue;
    }
    return checkoutIn(cwd, remote, branch, number);
  }
  throw new ForgeError('not_found', wrongRemote
    ? `这个 PR 的分支在 ${headRepo}，本机的仓库没有指向它的远程，请先在终端里添加`
    : `本机没有找到 ${headRepo} 的检出，请先克隆并在应用里打开这个目录`);
}

async function checkoutIn(cwd: string, remote: string, branch: string, number: number): Promise<ForgeCheckout> {
  const listed = await listGitWorktrees(cwd);
  if (!listed.ok) throw new ForgeError('git_error', listed.error);
  const held = listed.worktrees.find(worktree => worktree.branch === branch && !worktree.prunable);
  if (held) return { cwd: held.path, created: false };

  const main = listed.worktrees[0]?.path ?? cwd;
  const place = join(dirname(main), `${basename(main)}-pr-${number}`);
  const tracking = `refs/remotes/${remote}/${branch}`;
  const fetched = await runGitCommand(['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, `+refs/heads/${branch}:${tracking}`], { cwd, timeoutMs: FETCH_MS }).catch(() => null);
  if (fetched?.exitCode !== 0) throw new ForgeError('git_error', `无法从 ${remote} 获取分支 ${branch}`);
  const local = await readGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]) !== null;
  const inspected = await inspectGitRepo(cwd);
  if (!inspected.ok) throw new ForgeError('git_error', inspected.error);
  const added = await addGitWorktree({
    cwd, worktreePath: place, ...(local ? { branch } : { newBranch: branch, startPoint: `${remote}/${branch}` }),
  });
  if (!added.ok) throw new ForgeError('git_error', added.error);
  return { cwd: added.path, created: true };
}

async function namedRemotes(cwd: string): Promise<{ name: string; path: string }[]> {
  const names = (await readGit(cwd, ['remote']) ?? '').split(/\r?\n/).filter(name => validateGitRefName(name));
  return Promise.all(names.map(async name => ({ name, path: parseForgeRemote(await readGit(cwd, ['remote', 'get-url', '--push', name]) ?? '')?.path.toLowerCase() ?? '' })));
}
