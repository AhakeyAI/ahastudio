import { access, readdir, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { errorMessage, redactSecrets } from '../format-error.js';
import { runGitCommand, runNetworkGitCommand } from '../git/git-exec.js';
import { requireGitHubLogin, type GitHubCli } from './github-cli.js';
import { normalizeGithubRepository } from './repository-identity.js';

const publicationKey = 'ahastation.repositoryPublication';
const protectedHomeChildren = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'AppData', 'Library'];

export interface RepositoryPublication {
  stage: 'created' | 'pushed';
  url: string;
  error?: string;
}

export interface PrivateRepositorySetup {
  suggestedName?: string;
  needsGitInit?: boolean;
  needsInitialCommit?: boolean;
  publication?: RepositoryPublication;
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isAncestorOrSame(ancestor: string, child: string): boolean {
  let current = child;
  while (true) {
    if (samePath(current, ancestor)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function sanitizeRepositoryName(raw: string): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .replace(/\.git$/i, '')
    .slice(0, 100);
  return cleaned || 'ahastation-project';
}

async function isSafeToInitializeDirectory(resolvedCwd: string): Promise<boolean> {
  if (dirname(resolvedCwd) === resolvedCwd) return false;
  try {
    const resolvedHome = await realpath(homedir());
    if (isAncestorOrSame(resolvedCwd, resolvedHome)) return false;
    for (const child of protectedHomeChildren) {
      if (samePath(resolvedCwd, join(resolvedHome, child))) return false;
    }
  } catch { /* Continue with remaining checks if home cannot be resolved. */ }
  try {
    if (samePath(resolvedCwd, await realpath(tmpdir()))) return false;
  } catch { /* Ignore temp dir resolution errors. */ }
  try {
    await access(join(resolvedCwd, '.git'));
    return false;
  } catch { /* No existing .git entry. */ }
  try {
    const entries = await readdir(resolvedCwd, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        await access(join(resolvedCwd, entry.name, '.git'));
        return false;
      } catch { /* Child directory is not a Git repository. */ }
    }
  } catch {
    return false;
  }
  return true;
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
  let resolvedCwd: string;
  try {
    const info = await stat(cwd);
    if (!info.isDirectory()) return undefined;
    resolvedCwd = await realpath(cwd);
  } catch {
    return undefined;
  }
  const git = (args: string[]) => runGitCommand(args, { cwd: resolvedCwd, readOnly: true });
  const root = await git(['rev-parse', '--show-toplevel']);
  if (root.exitCode === 0 && root.stdout.trim()) {
    const repoPath = root.stdout.trim();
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
    const branchResult = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const revision = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
    const commit = revision.exitCode === 0 ? revision.stdout.trim() : '';
    const branchName = branchResult.exitCode === 0 ? branchResult.stdout.trim() : '';
    return {
      path: repoPath,
      suggestedName: sanitizeRepositoryName(basename(repoPath)),
      branch: branchName || (!commit ? 'main' : ''),
      commit,
      remotes: remotes.stdout.trim(),
      needsInit: false,
      needsInitialCommit: !commit,
    };
  }
  if (!/not a git repository/i.test(root.stderr)) return undefined;
  if (!await isSafeToInitializeDirectory(resolvedCwd)) return undefined;
  return {
    path: resolvedCwd,
    suggestedName: sanitizeRepositoryName(basename(resolvedCwd)),
    branch: 'main',
    commit: '',
    remotes: '',
    needsInit: true,
    needsInitialCommit: true,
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
  if (!plan) throw new Error('需要选中未绑定 GitHub 远端的本机项目目录或 Git 仓库。');
  if (!plan.branch) throw new Error('请先切换到本地分支后再创建私有仓库。');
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

  const git = async (args: string[], failure: string) => {
    const execute = args[0] === 'push' ? runNetworkGitCommand : runGitCommand;
    const result = await execute(args, { cwd: plan.path, timeoutMs: 45_000 });
    if (result.exitCode !== 0) {
      const detail = safePublicationError(result.stderr || result.stdout);
      throw new Error(failure + (detail ? '\n' + detail : ''));
    }
    return result.stdout.trim();
  };

  let preparedPlan = plan;
  if (plan.needsInit || plan.needsInitialCommit) {
    if (plan.needsInit) {
      const initResult = await runGitCommand(['init', '-b', plan.branch], { cwd: plan.path, timeoutMs: 45_000 });
      if (initResult.exitCode !== 0) {
        await git(['init'], '无法初始化本机 Git 仓库。');
        await git(['symbolic-ref', 'HEAD', 'refs/heads/' + plan.branch], '无法设置默认分支。');
      }
    }
    if (plan.needsInitialCommit) {
      const configuredName = await runGitCommand(['config', '--get', 'user.name'], { cwd: plan.path, readOnly: true });
      const configuredEmail = await runGitCommand(['config', '--get', 'user.email'], { cwd: plan.path, readOnly: true });
      const commitArgs: string[] = [];
      if (configuredName.exitCode !== 0 || !configuredName.stdout.trim()) {
        const fallbackName = typeof session.name === 'string' && session.name.trim() ? session.name.trim() : session.login;
        commitArgs.push('-c', `user.name=${fallbackName}`);
      }
      if (configuredEmail.exitCode !== 0 || !configuredEmail.stdout.trim()) {
        const fallbackEmail = typeof session.email === 'string' && session.email.trim()
          ? session.email.trim()
          : `${session.login}@users.noreply.github.com`;
        commitArgs.push('-c', `user.email=${fallbackEmail}`);
      }
      commitArgs.push('commit', '--allow-empty', '-m', 'chore: initial commit');
      await git(commitArgs, '无法创建初始提交。');
    }
    const refreshed = await repositorySetup(input.cwd);
    if (!refreshed || !refreshed.branch || !refreshed.commit) {
      throw new Error('初始化本机 Git 仓库失败，请检查本机 Git 环境。');
    }
    preparedPlan = refreshed;
  }

  const fullName = session.login + '/' + input.name;
  await input.github(['repo', 'create', fullName, '--private']).catch(() => {
    throw new Error('创建 GitHub 私有仓库失败，请核对仓库名和当前账号。');
  });
  const publication: RepositoryPublication = { stage: 'created', url: canonicalUrl };
  await saveRepositoryPublication(preparedPlan.path, publication);
  try {
    if (!await input.confirmPush(canonicalUrl, preparedPlan.branch, preparedPlan.commit)) return { status: 'created', url: canonicalUrl };
    input.assertCurrent();
    if (JSON.stringify(await repositorySetup(input.cwd)) !== JSON.stringify(preparedPlan)) {
      throw new Error('本机分支或远端设置已变化。');
    }
    const remotes = (await git(['remote'], '无法读取本机 Git 远端。')).split(/\r?\n/);
    if (remotes.includes('origin')) {
      let previousOrigin = 'origin-before-ahastation';
      for (let index = 2; remotes.includes(previousOrigin); index++) previousOrigin = 'origin-before-ahastation-' + index;
      await git(['remote', 'rename', 'origin', previousOrigin], '无法保留原有的 origin。');
    }
    await git(['remote', 'add', 'origin', canonicalUrl], '无法添加 origin。');
    await git(['push', '--porcelain', 'origin', preparedPlan.commit + ':refs/heads/' + preparedPlan.branch], '首次推送失败。');
    publication.stage = 'pushed';
    await saveRepositoryPublication(preparedPlan.path, publication);
    await input.github(['repo', 'edit', fullName, '--default-branch', preparedPlan.branch]).catch(() => {
      throw new Error('无法设置 GitHub 默认分支。');
    });
  } catch (error) {
    const detail = safePublicationError(errorMessage(error));
    await saveRepositoryPublication(preparedPlan.path, { ...publication, error: detail });
    throw new Error(detail);
  }
  return { status: 'pushed', url: canonicalUrl };
}
