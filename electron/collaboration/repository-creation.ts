import { copyFile, mkdtemp, readdir, realpath, rm, stat, lstat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { errorMessage, redactSecrets } from '../format-error.js';
import { runGitCommand, runNetworkGitCommand, type GitCommandOptions } from '../git/git-exec.js';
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

async function isSafeToInitializeDirectory(resolvedCwd: string, allowOwnGit = false): Promise<boolean> {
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
    const metadata = await lstat(join(resolvedCwd, '.git'));
    if (!allowOwnGit || !metadata.isDirectory() || metadata.isSymbolicLink()) return false;
  } catch { /* No existing .git entry. */ }
  try {
    const folders = [resolvedCwd];
    while (folders.length) {
      const folder = folders.pop()!;
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (samePath(entry.name, '.git')) {
          if (folder !== resolvedCwd || !allowOwnGit) return false;
        } else if (entry.isDirectory()) {
          folders.push(join(folder, entry.name));
        }
      }
    }
  } catch {
    return false;
  }
  return true;
}

export function safePublicationError(message: string): string {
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
    const remoteNames = await git(['remote']);
    if (remoteNames.exitCode !== 0 || remoteNames.truncated) return undefined;
    const hasOrigin = remoteNames.stdout.trim().split(/\r?\n/).includes('origin');
    const remotes = await git(['config', '--get-regexp', '^remote\\..*\\.url$']);
    if ((remotes.exitCode !== 0 && remotes.exitCode !== 1) || remotes.truncated) return undefined;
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
      hasOrigin,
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
    hasOrigin: false,
    needsInit: true,
    needsInitialCommit: true,
  };
}

async function initializeRepository(
  plan: NonNullable<Awaited<ReturnType<typeof repositorySetup>>>,
  fallback: { name: string; email: string }, message: string,
) {
  const git = (args: string[]) => runGitCommand(args, { cwd: plan.path, timeoutMs: 45_000 });
  if (plan.needsInit && (await git(['init', '--template=', '-b', plan.branch])).exitCode !== 0) {
    throw new Error('无法初始化本机 Git 仓库。');
  }
  if (plan.needsInitialCommit) {
    const args: string[] = [];
    for (const [key, value] of Object.entries(fallback)) {
      const result = await git(['config', '--get', 'user.' + key]);
      if (result.exitCode !== 0 || !result.stdout.trim()) args.push('-c', 'user.' + key + '=' + value);
    }
    if ((await git([...args, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '--only', '--allow-empty', '-m', message])).exitCode !== 0) {
      throw new Error('无法创建初始提交。');
    }
  }
  const result = await repositorySetup(plan.path);
  if (!result?.branch || !result.commit) throw new Error('初始化本机 Git 仓库失败。');
  return result;
}

export async function initializeLocalCollaborationRepository(cwd: string) {
  const plan = await repositorySetup(cwd);
  if (!plan || !plan.branch || plan.remotes || plan.hasOrigin) throw new Error('请选择纯本地项目目录。');
  if (!plan.needsInitialCommit) return plan;
  await assertSafeInitialization(cwd, plan);
  return initializeRepository(plan, { name: 'AhaStation', email: 'ahastation@localhost' }, 'init');
}

async function assertSafeInitialization(cwd: string, plan: NonNullable<Awaited<ReturnType<typeof repositorySetup>>>) {
  const path = await realpath(plan.path);
  if (!samePath(await realpath(cwd), path) || !(await isSafeToInitializeDirectory(path, !plan.needsInit))) {
    throw new Error('此位置不能自动初始化 Git 仓库。');
  }
  const parent = await runGitCommand(['rev-parse', '--show-toplevel'], { cwd: dirname(plan.path), readOnly: true });
  if (parent.exitCode === 0 || !/not a git repository/i.test(parent.stderr)) {
    throw new Error('不能在父级 Git 仓库中自动初始化共享项目。');
  }
}

type PublicationConfirmation = {
  cwd: string;
  github: GitHubCli;
  networkGit?: typeof runNetworkGitCommand;
  confirmPush(url: string, branch: string, commit: string): Promise<boolean>;
  assertCurrent(): void;
};

export async function createPrivateRepository(input: PublicationConfirmation & {
  name: string;
  confirmCreate(url: string): Promise<boolean>;
}): Promise<{ status: 'cancelled' } | { status: 'created' | 'pushed'; url: string }> {
  const plan = await repositorySetup(input.cwd);
  if (!plan || plan.hasOrigin || !samePath(await realpath(input.cwd), await realpath(plan.path))) {
    throw new Error('请选择未绑定 origin 的本机仓库根目录。');
  }
  if (await readRepositoryPublication(plan.path)) throw new Error('该项目已有 GitHub 仓库创建记录。');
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

  if (plan.needsInitialCommit) await assertSafeInitialization(input.cwd, plan);
  input.assertCurrent();
  const preparedPlan = await initializeRepository(plan, {
    name: (typeof session.name === 'string' && session.name.trim()) || session.login,
    email: (typeof session.email === 'string' && session.email.trim()) || session.login + '@users.noreply.github.com',
  }, 'chore: initial commit');

  input.assertCurrent();
  const fullName = session.login + '/' + input.name;
  await input.github(['repo', 'create', fullName, '--private']).catch(() => {
    throw new Error('创建 GitHub 私有仓库失败，请核对仓库名和当前账号。');
  });
  const publication: RepositoryPublication = { stage: 'created', url: canonicalUrl };
  await saveRepositoryPublication(preparedPlan.path, publication);
  return pushPrivateRepository(input, preparedPlan, publication);
}

export async function resumePrivateRepository(input: PublicationConfirmation) {
  const plan = await repositorySetup(input.cwd);
  if (!plan?.branch || !plan.commit || !samePath(await realpath(input.cwd), await realpath(plan.path))) {
    throw new Error('请选择有本地分支和提交的仓库根目录。');
  }
  const publication = await readRepositoryPublication(plan.path);
  if (publication?.stage !== 'created') throw new Error('当前仓库没有待续办的首次推送。');
  return pushPrivateRepository(input, plan, publication, true);
}

async function assertPublicationOrigin(cwd: string, url: string, hasOrigin: boolean) {
  for (const field of ['url', 'pushurl']) {
    const result = await runGitCommand(['config', '--get-all', 'remote.origin.' + field], { cwd, readOnly: true });
    if (result.exitCode === 1 && (field === 'pushurl' || !hasOrigin)) continue;
    const values = result.stdout.trim().split(/\r?\n/);
    const valid = hasOrigin && result.exitCode === 0 && !result.truncated && values.every(value => {
      try { return normalizeGithubRepository(value).canonicalUrl === url; }
      catch { return false; }
    });
    if (!valid) throw new Error('origin 地址与已创建的私有 GitHub 仓库不一致。');
  }
}

export async function assertEffectivePublicationOrigin(cwd: string, url: string) {
  let target = url;
  for (const options of [['--push', '--all'], ['--all']]) {
    const result = await runGitCommand(['remote', 'get-url', ...options, 'origin'], { cwd, readOnly: true });
    const addresses = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
    const valid = result.exitCode === 0 && !result.truncated && addresses.length === 1 && addresses.every(address => {
      try { return normalizeGithubRepository(address).canonicalUrl === url; }
      catch { return false; }
    });
    if (!valid) throw new Error('Git 实际解析的 origin 地址与已确认的私有仓库不一致。');
    if (options.includes('--push') && /^(ssh:|git@)/i.test(addresses[0])) target = addresses[0];
  }
  return target;
}

export async function withPublicationGit<T>(
  cwd: string, commit: string, run: (env: NonNullable<GitCommandOptions['env']>) => Promise<T>,
): Promise<T> {
  const gitPath = async (name: string) => {
    const result = await runGitCommand(['rev-parse', '--path-format=absolute', '--git-path', name], { cwd, readOnly: true });
    const path = result.stdout.replace(/\r?\n$/, '');
    if (result.exitCode !== 0 || result.truncated || /[\r\n]/.test(path) || !isAbsolute(path)) {
      throw new Error('无法确定获批提交的 Git 对象位置。');
    }
    return path;
  };
  const [objects, shallow] = await Promise.all([gitPath('objects'), gitPath('shallow')]);
  const directory = await mkdtemp(join(tmpdir(), 'aha-publication-'));
  try {
    // The network commands must not reload routing configuration from the source repository or user/system config.
    const env = {
      GIT_DIR: join(directory, 'repo.git'), GIT_COMMON_DIR: undefined, GIT_WORK_TREE: undefined,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'global'), GIT_CONFIG: undefined,
      GIT_CONFIG_COUNT: '2', GIT_CONFIG_PARAMETERS: undefined,
      GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential',
      GIT_CONFIG_KEY_1: 'http.followRedirects', GIT_CONFIG_VALUE_1: 'false',
      GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
      GIT_SHALLOW_FILE: undefined, GIT_NO_REPLACE_OBJECTS: '1',
    };
    // Only import known credential brokers and TLS/proxy settings, never shell helpers,
    // URL rewrites, includes, hooks or repository-local configuration.
    const settings = await runGitCommand(['config', '--null', '--show-scope', '--get-regexp',
      '^(credential(\\.https://github\\.com)?\\.helper|http(\\.https://github\\.com)?\\.(proxy|sslcainfo|sslbackend))$'],
    { cwd: directory, readOnly: true, env: { GIT_DIR: undefined, GIT_COMMON_DIR: undefined, GIT_WORK_TREE: undefined } });
    const values = settings.stdout.split('\0');
    const safe = new Map<string, string>();
    if (!settings.truncated && settings.exitCode === 0) for (let i = 0; i + 1 < values.length; i += 2) {
      if (!['system', 'global'].includes(values[i])) continue;
      const [name, value, ...extra] = values[i + 1].split('\n');
      if (extra.length) continue;
      if (!value || /[\r\n]/.test(value)) continue;
      const key = name.split('.').at(-1)!;
      if (key === 'helper') {
        if (/^(manager(-core)?|osxkeychain|libsecret|wincred|cache|store)$/.test(value)) env.GIT_CONFIG_VALUE_0 = value;
      } else if (key !== 'sslbackend' || /^(schannel|openssl)$/.test(value)) safe.set(name, value);
    }
    safe.set('core.hooksPath', '/dev/null');
    for (const [name, value] of safe) {
      const index = Number(env.GIT_CONFIG_COUNT);
      Object.assign(env, { ['GIT_CONFIG_KEY_' + index]: name, ['GIT_CONFIG_VALUE_' + index]: value });
      env.GIT_CONFIG_COUNT = String(index + 1);
    }
    await writeFile(env.GIT_CONFIG_GLOBAL, '', { flag: 'wx', mode: 0o600 });
    const init = await runGitCommand(['init', '--bare', '--template=',
      '--object-format=' + (commit.length === 64 ? 'sha256' : 'sha1')], { cwd: directory, env });
    if (init.exitCode !== 0 || init.truncated) throw new Error('无法准备隔离的首次推送环境。');
    await writeFile(join(env.GIT_DIR, 'objects', 'info', 'alternates'), objects + '\n');
    await copyFile(shallow, join(env.GIT_DIR, 'shallow')).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    return await run(env);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

async function pushPrivateRepository(input: PublicationConfirmation,
  preparedPlan: NonNullable<Awaited<ReturnType<typeof repositorySetup>>>,
  publication: RepositoryPublication, resume = false,
): Promise<{ status: 'created' | 'pushed'; url: string }> {
  const canonicalUrl = publication.url;
  const fullName = new URL(canonicalUrl).pathname.slice(1);
  const cwd = preparedPlan.path;
  let pushAttempted = false;
  const verify = async () => {
    input.assertCurrent();
    const livePlan = await repositorySetup(input.cwd);
    const live = await readRepositoryPublication(cwd);
    if (!livePlan || livePlan.path !== cwd || livePlan.branch !== preparedPlan.branch || livePlan.commit !== preparedPlan.commit ||
        live?.url !== canonicalUrl || live.stage !== 'created') {
      throw new Error('本机仓库或获批的首次推送状态已变化，请重新确认。');
    }
    await assertEffectivePublicationOrigin(cwd, canonicalUrl);
    input.assertCurrent();
  };
  try {
    await assertPublicationOrigin(cwd, canonicalUrl, preparedPlan.hasOrigin);
    if (resume) {
      const repo = await input.github(['repo', 'view', fullName, '--json', 'isPrivate,url']).then(value => {
        const parsed = JSON.parse(value);
        return parsed.isPrivate === true && normalizeGithubRepository(parsed.url).canonicalUrl === canonicalUrl;
      }).catch(() => false);
      if (!repo) throw new Error('无法确认记录指向可访问的 GitHub 私有仓库。');
    }
    if (!await input.confirmPush(canonicalUrl, preparedPlan.branch, preparedPlan.commit)) return { status: 'created', url: canonicalUrl };
    input.assertCurrent();
    if (JSON.stringify(await repositorySetup(input.cwd)) !== JSON.stringify(preparedPlan)) {
      throw new Error('本机分支或远端设置已变化。');
    }
    const live = await readRepositoryPublication(cwd);
    if (live?.url !== canonicalUrl || live.stage !== 'created') throw new Error('私有仓库发布记录已变化。');
    await assertPublicationOrigin(cwd, canonicalUrl, preparedPlan.hasOrigin);
    input.assertCurrent();
    if (!preparedPlan.hasOrigin) {
      const added = await runGitCommand(['remote', 'add', 'origin', canonicalUrl], { cwd });
      if (added.exitCode !== 0 || added.truncated) throw new Error('无法添加 origin。');
    }
    const ref = 'refs/heads/' + preparedPlan.branch;
    await withPublicationGit(cwd, preparedPlan.commit, async env => {
      const git = async (args: string[], failure: string) => {
        const result = await (input.networkGit ?? runNetworkGitCommand)(args, { cwd, env, timeoutMs: 45_000, beforeRetry: verify });
        if (result.exitCode !== 0 || result.truncated) {
          const detail = safePublicationError(result.stderr || result.stdout);
          throw new Error(failure + (detail ? '\n' + detail : ''));
        }
        return result.stdout.trim();
      };
      // Use the approved canonical HTTPS address in both operations. GitHub CLI provides credentials
      // without bringing the source repository's remote helpers, hooks or URL rewrites into this context.
      await verify();
      pushAttempted = true;
      await git(['push', '--porcelain', canonicalUrl, preparedPlan.commit + ':' + ref], '首次推送失败。');
      input.assertCurrent();
      const actual = await git(['ls-remote', '--refs', canonicalUrl, ref], '无法核对已推送的分支。');
      if (actual !== preparedPlan.commit + '\t' + ref) throw new Error('远端分支未确认指向获批提交。');
    });
    publication.stage = 'pushed';
    await saveRepositoryPublication(preparedPlan.path, publication);
    await input.github(['repo', 'edit', fullName, '--default-branch', preparedPlan.branch]).catch(() => {
      throw new Error('无法设置 GitHub 默认分支。');
    });
  } catch (error) {
    const detail = safePublicationError(errorMessage(error));
    const live = await readRepositoryPublication(cwd).catch(() => undefined);
    if (live?.url === canonicalUrl && live.stage === publication.stage) {
      await saveRepositoryPublication(cwd, { ...publication, error: detail });
    }
    const status = publication.stage === 'pushed' ? '提交已确认推送。' :
      pushAttempted ? '仓库已创建，首次推送结果未确认。' : '仓库已创建，尚未推送。';
    throw new Error(status + '\n' + detail);
  }
  return { status: 'pushed', url: canonicalUrl };
}
