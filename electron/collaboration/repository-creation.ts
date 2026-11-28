import { basename } from 'node:path';
import { errorMessage, redactSecrets } from '../format-error.js';
import { runGitCommand } from '../git/git-exec.js';
import { requireGitHubLogin, type GitHubCli } from './github-cli.js';
import { normalizeGithubRepository } from './repository-identity.js';

const publicationKey = 'ahastation.repositoryPublication';

export interface RepositoryPublication {
  stage: 'created' | 'pushed';
  url: string;
  error?: string;
}

export interface PrivateRepositorySetup {
  suggestedName?: string;
  publication?: RepositoryPublication;
}

function safePublicationError(message: string): string {
  return redactSecrets(message
    .replace(/(\bauthorization\s*:\s*)(?:basic|bearer)\s+[^\s'"<>]+/gi, '$1[REDACTED]')
    .replace(/((?:https?|ssh):\/\/)[^\s/@'"<>]+@/gi, '$1[REDACTED]@')
    .replace(/\b(?:gh[pousr]_|github_pat_)[\w]+\b/gi, '[REDACTED]')
    .replace(/\b((?:access_?token|token|password)\s*=\s*)[^\s&#'"<>]+/gi, '$1[REDACTED]'))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 800);
}

export async function readRepositoryPublication(cwd: string): Promise<RepositoryPublication | undefined> {
  const result = await runGitCommand(['config', '--local', '--get', publicationKey], { cwd, readOnly: true });
  if (result.exitCode !== 0 || result.truncated) return;
  try {
    const { stage, url, error } = JSON.parse(result.stdout) as Partial<RepositoryPublication>;
    if (stage !== 'created' && stage !== 'pushed') return;
    const canonicalUrl = normalizeGithubRepository(url ?? '').canonicalUrl;
    return { stage, url: canonicalUrl, ...(typeof error === 'string' ? { error: safePublicationError(error) } : {}) };
  } catch { /* Ignore invalid local Git configuration. */ }
}

export async function saveRepositoryPublication(cwd: string, publication?: RepositoryPublication): Promise<void> {
  const value = publication && JSON.stringify({ ...publication,
    ...(publication.error ? { error: safePublicationError(publication.error) } : {}) });
  const args = value ? ['--replace-all', publicationKey, value] : ['--unset-all', publicationKey];
  const result = await runGitCommand(['config', '--local', ...args], { cwd });
  if (result.exitCode !== 0 && (value || result.exitCode !== 5)) throw new Error('无法更新本机仓库的发布记录。');
}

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
}): Promise<{ status: 'cancelled' } | { status: 'created' | 'pushed'; url: string }> {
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
  const publication: RepositoryPublication = { stage: 'created', url: canonicalUrl };
  await saveRepositoryPublication(plan.path, publication);
  try {
    if (!await input.confirmPush(canonicalUrl, plan.branch, plan.commit)) return { status: 'created', url: canonicalUrl };
    input.assertCurrent();
    if (JSON.stringify(await repositorySetup(input.cwd)) !== JSON.stringify(plan)) {
      throw new Error('本机分支或远端设置已变化。');
    }
    const git = async (args: string[], failure: string) => {
      const result = await runGitCommand(args, { cwd: plan.path, timeoutMs: 45_000 });
      if (result.exitCode !== 0) {
        const detail = safePublicationError(result.stderr || result.stdout);
        throw new Error(failure + (detail ? '\n' + detail : ''));
      }
      return result.stdout.trim();
    };
    const remotes = (await git(['remote'], '无法读取本机 Git 远端。')).split(/\r?\n/);
    if (remotes.includes('origin')) {
      let previousOrigin = 'origin-before-ahastation';
      for (let index = 2; remotes.includes(previousOrigin); index++) previousOrigin = 'origin-before-ahastation-' + index;
      await git(['remote', 'rename', 'origin', previousOrigin], '无法保留原有的 origin。');
    }
    await git(['remote', 'add', 'origin', canonicalUrl], '无法添加 origin。');
    await git(['push', '--porcelain', 'origin', plan.commit + ':refs/heads/' + plan.branch], '首次推送失败。');
    publication.stage = 'pushed';
    await saveRepositoryPublication(plan.path, publication);
    await input.github(['repo', 'edit', fullName, '--default-branch', plan.branch]).catch(() => {
      throw new Error('无法设置 GitHub 默认分支。');
    });
  } catch (error) {
    const detail = safePublicationError(errorMessage(error));
    await saveRepositoryPublication(plan.path, { ...publication, error: detail });
    throw new Error(detail);
  }
  return { status: 'pushed', url: canonicalUrl };
}
