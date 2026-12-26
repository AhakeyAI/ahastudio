import { localGit as runGitCommand } from './local-git.js';
import { randomUUID } from 'node:crypto';
import { FULL_GIT_OID, isGitAuthenticationError, runNetworkGitCommand } from '../git/git-exec.js';
import { assertEffectivePublicationOrigin, withPublicationGit } from './repository-creation.js';

export interface RemoteSnapshot {
  snapshotOid: string;
  baseCommit: string;
  branch: string;
  attemptId?: string;
}

export class RemoteResultFetchError extends Error {
  constructor(stderr: string, redact: (text: string) => string) {
    const advice = isGitAuthenticationError(stderr)
      ? '认证或访问失败。请在此仓库的终端运行一次 git fetch origin，完成 GitHub 登录并确认仓库访问权限。'
      : /could(?:n.t| not) find (?:remote )?ref|remote branch .* not found|no such ref/i.test(stderr)
        ? '找不到成果分支。请核对该分支是否仍在 origin 上。'
        : /timed? out|超时|resolve host|failed to connect|connection (?:was )?(?:reset|closed|refused)|TLS|schannel|SSL/i.test(stderr)
          ? '网络连接或请求超时。请检查网络和代理后重试。'
          : '请在此仓库的终端运行 git fetch origin，核对 Git 输出。';
    const detail = Array.from(redact(stderr)
      .replace(/((?:https?|ssh):\/\/)[^\s/@'"<>]+@/gi, '$1<redacted>@')
      .replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+)\b/g, '<redacted>')
      .replace(/\b(authorization:\s*bearer\s+|(?:access_?token|token|password)=)[^\s&#'"<>]+/gi, '$1<redacted>')
      .trim()).slice(0, 800).join('');
    super('无法从 origin 拉取远端成果分支。' + advice + (detail ? '\n' + detail : ''));
  }
}

export async function resultBranch(cwd: string, requestId: string, snapshotOid: string): Promise<string> {
  const branch = `aha/remote/${requestId}/${snapshotOid.slice(0, 12)}`;
  if (!/^[a-zA-Z0-9_-]+$/.test(requestId) || !FULL_GIT_OID.test(snapshotOid) ||
      (await runGitCommand(['check-ref-format', `refs/heads/${branch}`], { cwd, readOnly: true })).exitCode !== 0) {
    throw new Error('派发标识或成果分支无效。');
  }
  return branch;
}

export async function verifyResultAncestry(cwd: string, base: string, head: string, alternateObjects?: string): Promise<void> {
  if (!FULL_GIT_OID.test(base) || !FULL_GIT_OID.test(head) || base.length !== head.length ||
      (await runGitCommand(['merge-base', '--is-ancestor', base, head], {
        cwd, readOnly: true, env: { GIT_NO_REPLACE_OBJECTS: '1',
          ...(alternateObjects ? { GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjects } : {}) },
      })).exitCode !== 0) {
    throw new Error('已批准的 baseCommit 不是成果提交的祖先。');
  }
}

export async function publishResult(
  cwd: string, result: RemoteSnapshot, canonicalUrl: string, assertCurrent: () => void,
  networkGit = runNetworkGitCommand,
): Promise<void> {
  const ref = 'refs/heads/' + result.branch;
  assertCurrent();
  const target = await assertEffectivePublicationOrigin(cwd, canonicalUrl);
  const verify = async () => {
    assertCurrent();
    if (await assertEffectivePublicationOrigin(cwd, canonicalUrl) !== target) throw new Error('origin 推送地址已变化。');
    assertCurrent();
  };
  await withPublicationGit(cwd, result.snapshotOid, async env => {
    const options = { cwd, env, timeoutMs: 45_000, beforeRetry: verify };
    await verify();
    const push = await networkGit(['push', '--porcelain', target, result.snapshotOid + ':' + ref], options);
    if (push.exitCode !== 0 || push.truncated) throw new Error('无法推送成果分支。');
    await verify();
    const check = await networkGit(['ls-remote', '--refs', target, ref], { ...options, readOnly: true });
    if (check.exitCode !== 0 || check.truncated || check.stdout.trim() !== result.snapshotOid + '\t' + ref) {
      throw new Error('远端成果分支未能确认指向完整 snapshotOid。');
    }
    assertCurrent();
  });
}

export async function fetchResult(
  cwd: string, requestId: string, snapshot: RemoteSnapshot, redact: (text: string) => string, validate?: () => Promise<void>,
  networkGit = runNetworkGitCommand,
): Promise<void> {
  if (snapshot.branch !== await resultBranch(cwd, requestId, snapshot.snapshotOid)) {
    throw new Error('上报的成果分支与派发和 snapshotOid 不符。');
  }
  const ref = `refs/aha/remote-snapshot/${randomUUID()}`;
  if (validate) await validate();
  const fetched = await networkGit(['-c', 'core.hooksPath=/dev/null', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', 'origin',
    `refs/heads/${snapshot.branch}:${ref}`], { cwd, beforeRetry: validate }).catch(async (error: unknown) => {
      if (validate) await validate();
      throw new RemoteResultFetchError(error instanceof Error ? error.message : '', redact);
    });
  if (fetched.exitCode !== 0) throw new RemoteResultFetchError(fetched.stderr, redact);
  try {
    const resolved = await runGitCommand(['rev-parse', '--verify', `${ref}^{commit}`], { cwd, readOnly: true });
    if (resolved.exitCode !== 0 || resolved.stdout.trim() !== snapshot.snapshotOid) {
      throw new Error('拉到的提交与 Hub 上报的完整 snapshotOid 不符。');
    }
    await verifyResultAncestry(cwd, snapshot.baseCommit, snapshot.snapshotOid);
  } finally {
    await runGitCommand(['update-ref', '-d', ref], { cwd }).catch(() => {});
  }
}

export async function deleteResultBranches(cwd: string, requestId: string, known: string[]): Promise<string[]> {
  if (!/^[a-zA-Z0-9_-]+$/.test(requestId)) return known;
  const prefix = `refs/heads/aha/remote/${requestId}/`;
  const listed = await runNetworkGitCommand(['ls-remote', '--refs', 'origin', prefix + '*'], { cwd, readOnly: true });
  if (listed.exitCode !== 0 || listed.truncated) return known;
  const residual: string[] = [];
  for (const line of listed.stdout.trim().split(/\r?\n/)) {
    const [oid, ref] = line.split('\t');
    if (!/^[a-f0-9]{40}$/.test(oid) || !ref?.startsWith(prefix)) continue;
    const erased = await runNetworkGitCommand(['push', '--porcelain', `--force-with-lease=${ref}:${oid}`, 'origin', ':' + ref],
      { cwd, timeoutMs: 45_000 }).catch(() => undefined);
    if (erased?.exitCode !== 0) residual.push(ref.slice('refs/heads/'.length));
  }
  return residual;
}
