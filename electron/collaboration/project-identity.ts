import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { normalizeGithubRepository } from './repository-identity.js';

export interface StableRepositoryIdentity {
  provider: 'github' | 'none';
  owner?: string;
  repo?: string;
  initialCommit: string;
  objectFormat: 'sha1' | 'sha256';
}
export type ProjectDiscovery =
  | { status: 'resolved'; path: string; commonDirectory: string; repositoryIdentity: StableRepositoryIdentity; repository?: { provider: 'github'; canonicalUrl: string } }
  | { status: 'directory'; path: string }
  | { status: 'identity-unresolved'; path: string; reason: string };

const execute = promisify(execFile);
async function readGit(cwd: string, args: string[]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE',
    'GIT_REPLACE_REF_BASE', 'GIT_NAMESPACE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  const { stdout } = await execute('git', ['-C', cwd, ...args], {
    windowsHide: true, timeout: 5000, maxBuffer: 65536,
    env,
  });
  return stdout.trim();
}

/** Local read-only evidence. It neither fetches history nor grants project access. */
export async function discoverProject(input: string): Promise<ProjectDiscovery> {
  const selected = await realpath(input);
  if (!(await stat(selected)).isDirectory()) throw new Error('请选择本机目录');
  const unresolved = (reason: string): ProjectDiscovery => ({ status: 'identity-unresolved', path: selected, reason });
  let top: string;
  try { top = await readGit(selected, ['rev-parse', '--show-toplevel']); }
  catch (error) {
    // Git failures (including safe.directory/permissions) are not non-Git evidence.
    const stderr = String((error as { stderr?: unknown }).stderr ?? '');
    if (/not a git repository/i.test(stderr)) return { status: 'directory', path: selected };
    return unresolved('Git 身份查询失败；没有联网补历史或按路径猜测身份');
  }
  try {
    const path = await realpath(top);
    const commonDirectory = await realpath(await readGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    try {
      const grafts = await readFile(await readGit(path, ['rev-parse', '--path-format=absolute', '--git-path', 'info/grafts']), 'utf8');
      if (grafts.split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith('#'))) return unresolved('本机 graft 修改了历史图，不能确认原始根提交');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (await readGit(path, ['rev-parse', '--is-shallow-repository']) !== 'false') return unresolved('浅克隆缺少完整根提交');
    const objectFormat = await readGit(path, ['rev-parse', '--show-object-format']);
    if (objectFormat !== 'sha1' && objectFormat !== 'sha256') return unresolved('不支持的 Git 对象格式');
    const roots = (await readGit(path, ['rev-list', '--max-parents=0', 'HEAD'])).split(/\r?\n/).filter(Boolean);
    const oid = objectFormat === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/;
    if (roots.length !== 1 || !oid.test(roots[0])) return unresolved('没有唯一、完整、已证实的初始提交');
    if (await readGit(path, ['cat-file', '-t', roots[0]]) !== 'commit') return unresolved('根提交对象不可用');
    const remotes = (await readGit(path, ['remote'])).split(/\r?\n/);
    const base = { initialCommit: roots[0], objectFormat: objectFormat as 'sha1' | 'sha256' };
    if (!remotes.includes('origin')) return { status: 'resolved', path, commonDirectory,
      repositoryIdentity: { provider: 'none', ...base } };
    const repository = normalizeGithubRepository(await readGit(path, ['config', '--get', 'remote.origin.url']));
    const [owner, repo] = new URL(repository.canonicalUrl).pathname.slice(1).split('/');
    return { status: 'resolved', path, commonDirectory, repository,
      repositoryIdentity: { provider: 'github', owner, repo, ...base } };
  } catch { return unresolved('Git 历史或 origin 未解析；保留本机候选，等待明确选择'); }
}
