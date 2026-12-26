import { mkdir, lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { runNetworkGitCommand, validateLocalDirectoryPath } from '../git/git-exec.js';
import { HubHttpError } from './connection.js';
import { inspectProjectMount, sameProjectPath } from './local-project-access.js';
import { normalizeGithubRepository } from './repository-identity.js';
import type { GitHubCli } from './github-cli.js';
import type { HubEntity } from './protocol.js';
import type { StableRepositoryIdentity } from './project-identity.js';
import type { PreparationFailure } from './state.js';

const markerName = 'ahastation-managed-repository.json';
const temporaryMarker = '.ahastation-preparation';
const networkFailure = /timed? out|超时|resolve host|failed to connect|connection (?:was )?(?:reset|closed|refused)|ECONN|ENET|EAI_AGAIN|TLS|schannel|SSL|HTTP (?:408|429|5\d\d)|\bdial tcp\b|\bEOF\b|context deadline exceeded|\bconnectex\b/i;
const credentialFailure = /HTTP(?:\/\d(?:\.\d)?)?\s+401\b|bad credentials|not logged in|not authenticated|please (?:run|execute) .?gh auth login|to get started.*gh auth login|(?:token|credentials?) (?:is |are )?(?:invalid|expired|revoked)|could not read (?:username|password)|authentication failed/i;
const repositoryUnavailable = /HTTP(?:\/\d(?:\.\d)?)?\s+404\b|repository not found/i;

export function isPreparationNetworkFailure(error: unknown): boolean {
  if (error instanceof HubHttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500 ||
      error.code === 'CONNECTION_GENERATION_CHANGED';
  }
  const processError = error instanceof Error ? error as NodeJS.ErrnoException & { killed?: boolean } : undefined;
  return processError?.killed === true || networkFailure.test(String(error) + ' ' + (processError?.code ?? '')) ||
    (error instanceof TypeError && error.message === 'fetch failed');
}

export class RepositoryPreparationError extends Error {
  constructor(readonly code: PreparationFailure, message: string, readonly retry = false) { super(message); }
}

async function entry(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function checkPlainDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !sameProjectPath(path, await realpath(path))) {
    throw new RepositoryPreparationError('TARGET_EXISTS', '托管路径包含链接或不是普通目录。');
  }
}

async function verifiedPrivateRepository(project: HubEntity, gh: GitHubCli, signal: AbortSignal) {
  const expected = project.repositoryIdentity as StableRepositoryIdentity | undefined;
  if (expected?.provider !== 'github' || !expected.owner || !expected.repo) {
    throw new RepositoryPreparationError('PREPARE_FAILED', '共享项目缺少 GitHub 仓库身份。');
  }
  const repository = normalizeGithubRepository('https://github.com/' + expected.owner + '/' + expected.repo);
  const [owner, repo] = new URL(repository.canonicalUrl).pathname.slice(1).split('/');
  const metadata = async (resource: string, repositoryMayBeNew = false) => {
    try { return JSON.parse(await gh(['api', '--hostname', 'github.com', resource], signal)); }
    catch (error) {
      signal.throwIfAborted();
      if (credentialFailure.test(String(error))) throw new RepositoryPreparationError('CREDENTIAL_MISSING', 'GitHub 凭据缺失或失效。');
      if (isPreparationNetworkFailure(error)) throw new RepositoryPreparationError('PREPARE_FAILED', 'GitHub 网络请求失败。', true);
      if (repositoryMayBeNew && repositoryUnavailable.test(String(error))) {
        throw new RepositoryPreparationError('PREPARE_FAILED', 'GitHub 暂未返回仓库，稍后重试。', true);
      }
      throw new RepositoryPreparationError('PREPARE_FAILED', 'GitHub 无法验证仓库访问权限。');
    }
  };
  const current = await metadata('user');
  if (typeof current.login !== 'string') {
    throw new RepositoryPreparationError('PREPARE_FAILED', '无法确认当前 GitHub 登录。');
  }
  if (current.type !== 'User' || current.login.toLowerCase() !== owner) {
    throw new RepositoryPreparationError('REPOSITORY_NOT_OWNED', '仓库不属于本机 GitHub 登录账号。');
  }
  const result = await metadata('repos/' + owner + '/' + repo, true);
  if (result.owner?.type !== 'User' || result.owner?.login?.toLowerCase() !== current.login.toLowerCase() ||
      result.full_name?.toLowerCase() !== owner + '/' + repo) {
    throw new RepositoryPreparationError('REPOSITORY_NOT_OWNED', '仓库所有者或名称与共享项目不符。');
  }
  if (result.private !== true) throw new RepositoryPreparationError('REPOSITORY_NOT_PRIVATE', '仓库必须是私有仓库。');
  if (result.permissions?.push !== true) {
    throw new RepositoryPreparationError('PREPARE_FAILED', '当前 GitHub 登录没有成果推送权限。');
  }
  return { owner, repo, canonicalUrl: repository.canonicalUrl };
}

const stagePrefix = '.aha-prepare-';
const stageRemovalOptions = { recursive: true, force: true, maxRetries: 4, retryDelay: 150 } as const;

async function ownsPreparationStage(stage: string, operationId: string): Promise<boolean> {
  if (!operationId || basename(stage) !== stagePrefix + operationId || !await entry(stage)) return false;
  await checkPlainDirectory(stage);
  const marker = join(stage, temporaryMarker);
  return (await entry(marker))?.isFile() === true && await readFile(marker, 'utf8') === operationId;
}

export async function removePreparationStage(stage: string, operationId: string): Promise<void> {
  if (await ownsPreparationStage(stage, operationId)) await rm(stage, stageRemovalOptions);
}

export type RepositoryClone = (canonicalUrl: string, checkout: string, cwd: string, signal: AbortSignal) =>
  ReturnType<typeof runNetworkGitCommand>;

export const cloneRepository: RepositoryClone = (canonicalUrl, checkout, cwd, signal) =>
  runNetworkGitCommand(['-c', 'core.hooksPath=/dev/null', '-c', 'fetch.fsckObjects=true', 'clone', '-o', 'origin', '--template=', '--no-recurse-submodules', '--', canonicalUrl, checkout], {
    cwd, timeoutMs: 600_000, signal,
    beforeRetry: async () => {
      const stage = dirname(checkout);
      if (basename(checkout) !== 'repo' || !await ownsPreparationStage(stage, basename(stage).slice(stagePrefix.length))) {
        throw new Error('Clone staging directory is no longer owned by this operation');
      }
      await rm(checkout, stageRemovalOptions);
    },
  });

export async function prepareRepositoryDirectory(input: {
  project: HubEntity;
  directory: string | ((claim: boolean) => Promise<string>);
  operationId: string;
  gitHubCli: GitHubCli;
  clone: RepositoryClone;
  signal: AbortSignal;
  current(): void;
  recordStage(path: string): Promise<void>;
}): Promise<string> {
  const { project, operationId, gitHubCli, current, recordStage } = input;
  const repository = await verifiedPrivateRepository(project, gitHubCli, input.signal);
  current();
  const directory = typeof input.directory === 'function' ? await input.directory(false) : input.directory;
  const claim = async () => {
    current();
    if (typeof input.directory === 'function' && await input.directory(true) !== directory) {
      throw new Error('托管目录已变化。');
    }
  };
  const parent = join(directory, repository.owner);
  const target = join(parent, repository.repo);
  if (!validateLocalDirectoryPath(target) || /\.$/.test(repository.repo)) {
    throw new RepositoryPreparationError('TARGET_EXISTS', '仓库名称不能用作本机托管目录。');
  }
  await mkdir(directory, { recursive: true });
  await checkPlainDirectory(directory);
  await mkdir(parent, { recursive: true });
  await checkPlainDirectory(parent);

  if (await entry(target)) {
    try {
      await checkPlainDirectory(target);
      const git = join(target, '.git');
      await checkPlainDirectory(git);
      const marker = join(git, markerName);
      if (!(await entry(marker))?.isFile()) throw new Error('No preparation marker');
      const saved = JSON.parse(await readFile(marker, 'utf8')) as { repositoryIdentity?: unknown };
      const mount = await inspectProjectMount(project, target);
      if (JSON.stringify(saved.repositoryIdentity) !== JSON.stringify(mount.repositoryIdentity)) {
        throw new Error('Repository marker differs from the Git history');
      }
      await claim();
      current();
      return target;
    } catch {
      throw new RepositoryPreparationError('TARGET_EXISTS', '目标目录已存在，且无法验证为 AhaStation 托管仓库。');
    }
  }

  const stage = join(parent, stagePrefix + operationId);
  await recordStage(stage);
  current();
  await mkdir(stage, { mode: 0o700 });
  await writeFile(join(stage, temporaryMarker), operationId, { flag: 'wx', mode: 0o600 });
  const checkout = join(stage, 'repo');
  try {
    const clone = await input.clone(repository.canonicalUrl, checkout, parent, input.signal).catch(error => {
      throw new RepositoryPreparationError('PREPARE_FAILED', '克隆仓库失败或超时。', isPreparationNetworkFailure(error));
    });
    if (clone.exitCode !== 0) {
      if (credentialFailure.test(clone.stderr)) throw new RepositoryPreparationError('CREDENTIAL_MISSING', 'GitHub 凭据缺失或失效。');
      throw new RepositoryPreparationError('PREPARE_FAILED', '克隆仓库失败。',
        isPreparationNetworkFailure(clone.stderr) || repositoryUnavailable.test(clone.stderr));
    }
    current();
    const mount = await inspectProjectMount(project, checkout);
    await writeFile(join(mount.commonDirectory, markerName), JSON.stringify({ repositoryIdentity: mount.repositoryIdentity }), { flag: 'wx', mode: 0o600 });
    await checkPlainDirectory(dirname(target));
    if (await entry(target)) throw new RepositoryPreparationError('TARGET_EXISTS', '目标目录已存在。');
    await claim();
    current();
    try { await rename(checkout, target); }
    catch (error) {
      if (await entry(target)) throw new RepositoryPreparationError('TARGET_EXISTS', '目标目录已存在。');
      throw error;
    }
    return target;
  } finally {
    await removePreparationStage(stage, operationId);
  }
}
