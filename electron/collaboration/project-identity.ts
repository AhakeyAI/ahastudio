import { runGitCommand } from '../git/git-exec.js';
import { gitGuards, localGitEnv } from './local-git.js';
import { readFile, realpath, stat } from 'node:fs/promises';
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

async function readGit(cwd: string, args: string[], routing = false): Promise<string> {
  const env = { ...localGitEnv };
  if (routing) {
    // Inspect effective URLs with user routing rules, but never use those rules for local object operations.
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
      GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS });
  }
  const result = await runGitCommand([...gitGuards, ...args], { cwd, env, readOnly: true, timeoutMs: 5000, maxBytes: 65536 });
  if (result.exitCode !== 0 || result.truncated) throw Object.assign(new Error('Git 查询失败'), { stderr: result.stderr });
  return result.stdout.trim();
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
    const raw = await readGit(path, ['config', '--get-all', 'remote.origin.url'], true);
    if (/[\r\n]/.test(raw)) return unresolved('origin 含多个地址');
    const repository = normalizeGithubRepository(raw);
    for (const options of [[], ['--push']]) {
      const address = await readGit(path, ['remote', 'get-url', ...options, '--all', 'origin'], true);
      if (/[\r\n]/.test(address) || normalizeGithubRepository(address).canonicalUrl !== repository.canonicalUrl) {
        return unresolved('origin 实际地址与授权不符');
      }
    }
    const [owner, repo] = new URL(repository.canonicalUrl).pathname.slice(1).split('/');
    return { status: 'resolved', path, commonDirectory, repository,
      repositoryIdentity: { provider: 'github', owner, repo, ...base } };
  } catch { return unresolved('Git 历史或 origin 未解析；保留本机候选，等待明确选择'); }
}
