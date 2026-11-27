import { basename } from 'node:path';
import { runGitCommand } from '../git/git-exec.js';
import { requireGitHubLogin, type GitHubCli } from './github-cli.js';
import { normalizeGithubRepository } from './repository-identity.js';

export async function repositorySetup(cwd: string) {
  const git = (args: string[]) => runGitCommand(args, { cwd, readOnly: true });
  const root = await git(['rev-parse', '--show-toplevel']);
  if (root.exitCode !== 0 || !root.stdout.trim()) return undefined;
  const remotes = await git(['config', '--get-regexp', '^remote\\..*\\.url$']);
  if ((remotes.exitCode !== 0 && remotes.exitCode !== 1) || remotes.truncated) return undefined;
  for (const line of remotes.stdout.trim().split(/\r?\n/)) {
    const url = line.match(/^\S+\s+(.+)$/)?.[1];
    if (!url) continue;
    try {
      normalizeGithubRepository(url);
      return undefined;
    } catch { /* Keep existing non-GitHub remotes. */ }
  }
  const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const revision = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
  return {
    path: root.stdout.trim(), suggestedName: basename(root.stdout.trim()).replace(/[^A-Za-z0-9_.-]/g, '-'),
    branch: branch.exitCode === 0 ? branch.stdout.trim() : '',
    commit: revision.exitCode === 0 ? revision.stdout.trim() : '',
    remotes: remotes.stdout.trim(),
  };
}

export async function createPrivateRepository(input: {
  cwd: string;
  name: string;
  github: GitHubCli;
  confirmCreate(url: string): Promise<boolean>;
  confirmPush(url: string, branch: string, commit: string): Promise<boolean>;
  assertCurrent(): void;
}): Promise<{ status: 'cancelled' | 'created' | 'pushed'; url?: string }> {
  const plan = await repositorySetup(input.cwd);
  if (!plan) throw new Error('需要选中没有 GitHub 远端的本机 Git 仓库。');
  if (!plan.branch || !plan.commit) throw new Error('请先在当前分支创建一条提交。');
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(input.name) || ['.', '..'].includes(input.name) || /\.git$/i.test(input.name)) {
    throw new Error('仓库名只能使用字母、数字、点、短横线和下划线。');
  }
  await requireGitHubLogin(input.github);
  const session = JSON.parse(await input.github(['api', '--hostname', 'github.com', 'user']));
  if (session.type !== 'User' || typeof session.login !== 'string') throw new Error('请使用已登录的 GitHub 个人账号。');
  const { canonicalUrl } = normalizeGithubRepository('https://github.com/' + session.login + '/' + input.name);
  if (!await input.confirmCreate(canonicalUrl)) return { status: 'cancelled' };
  input.assertCurrent();
  if (JSON.stringify(await repositorySetup(input.cwd)) !== JSON.stringify(plan)) throw new Error('本机仓库状态已变化，请重新确认。');
  const fullName = session.login + '/' + input.name;
  await input.github(['repo', 'create', fullName, '--private']).catch(() => {
    throw new Error('创建 GitHub 私有仓库失败，请核对仓库名和当前账号。');
  });
  if (!await input.confirmPush(canonicalUrl, plan.branch, plan.commit)) return { status: 'created', url: canonicalUrl };
  input.assertCurrent();
  if (JSON.stringify(await repositorySetup(input.cwd)) !== JSON.stringify(plan)) {
    throw new Error('GitHub 仓库已创建。本机分支或远端设置已变化，请重新确认后推送。');
  }
  const git = async (args: string[], failure: string) => {
    const result = await runGitCommand(args, { cwd: plan.path, timeoutMs: 45_000 });
    if (result.exitCode !== 0) throw new Error(failure);
    return result.stdout.trim();
  };
  const remotes = (await git(['remote'], '无法读取本机 Git 远端。')).split(/\r?\n/);
  if (remotes.includes('origin')) {
    let previousOrigin = 'origin-before-ahastation';
    for (let index = 2; remotes.includes(previousOrigin); index++) previousOrigin = 'origin-before-ahastation-' + index;
    await git(['remote', 'rename', 'origin', previousOrigin], '无法保留原有的 origin。');
  }
  await git(['remote', 'add', 'origin', canonicalUrl], 'GitHub 仓库已创建，添加 origin 失败。');
  await git(['push', '--porcelain', 'origin', plan.commit + ':refs/heads/' + plan.branch], '推送到新 GitHub 仓库失败。请核对当前 Git 凭据。');
  await input.github(['repo', 'edit', fullName, '--default-branch', plan.branch]).catch(() => {
    throw new Error('分支已推送。请在 GitHub 将该分支设为默认分支，再建立共享项目。');
  });
  return { status: 'pushed', url: canonicalUrl };
}
