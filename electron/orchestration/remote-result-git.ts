import { randomUUID } from 'node:crypto';
import { runGitCommand } from '../git/git-exec.js';
import { normalizeGithubRepository } from '../collaboration/repository-identity.js';

export interface RemoteSnapshot {
  snapshotOid: string;
  baseCommit: string;
  branch: string;
  attemptId?: string;
}

export async function resultBranch(cwd: string, requestId: string, snapshotOid: string): Promise<string> {
  const branch = `aha/remote/${requestId}/${snapshotOid.slice(0, 12)}`;
  if (!/^[a-zA-Z0-9_-]+$/.test(requestId) || !/^[a-f0-9]{40}$/.test(snapshotOid) ||
      (await runGitCommand(['check-ref-format', `refs/heads/${branch}`], { cwd, readOnly: true })).exitCode !== 0) {
    throw new Error('派发标识或成果分支无效。');
  }
  return branch;
}

export async function verifyResultAncestry(cwd: string, base: string, head: string): Promise<void> {
  if (!/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head) ||
      (await runGitCommand(['merge-base', '--is-ancestor', base, head], {
        cwd, readOnly: true, env: { GIT_NO_REPLACE_OBJECTS: '1' },
      })).exitCode !== 0) {
    throw new Error('已批准的 baseCommit 不是成果提交的祖先。');
  }
}

export async function verifyPushOrigin(cwd: string, canonicalUrl: string): Promise<void> {
  const paths = await runGitCommand(['config', '--get-all', 'remote.origin.pushurl'], { cwd, readOnly: true });
  if (paths.exitCode === 1) return;
  if (paths.exitCode !== 0 || paths.truncated || paths.stdout.trim().split(/\r?\n/).some(
    value => normalizeGithubRepository(value).canonicalUrl !== canonicalUrl,
  )) {
    throw new Error('origin 的推送地址与授权的共享项目不符。');
  }
}

export async function publishResult(cwd: string, result: RemoteSnapshot): Promise<void> {
  const ref = `refs/heads/${result.branch}`;
  const push = await runGitCommand(['push', '--porcelain', 'origin', `${result.snapshotOid}:${ref}`], { cwd, timeoutMs: 45_000 });
  if (push.exitCode !== 0) throw new Error('无法推送成果分支，请检查 Git 权限、远端连通性和分支限制。');
  const check = await runGitCommand(['ls-remote', '--refs', 'origin', ref], { cwd, readOnly: true });
  if (check.exitCode !== 0 || check.stdout.trim() !== `${result.snapshotOid}\t${ref}`) {
    throw new Error('远端成果分支未能确认指向完整 snapshotOid。');
  }
}

export async function fetchResult(cwd: string, requestId: string, snapshot: RemoteSnapshot): Promise<void> {
  if (snapshot.branch !== await resultBranch(cwd, requestId, snapshot.snapshotOid)) {
    throw new Error('上报的成果分支与派发和 snapshotOid 不符。');
  }
  const ref = `refs/aha/remote-snapshot/${randomUUID()}`;
  const fetched = await runGitCommand(['fetch', '--no-tags', '--no-write-fetch-head', 'origin',
    `refs/heads/${snapshot.branch}:${ref}`], { cwd });
  if (fetched.exitCode !== 0) throw new Error('无法从 origin 拉取远端成果分支。');
  try {
    const resolved = await runGitCommand(['rev-parse', '--verify', `${ref}^{commit}`], { cwd, readOnly: true });
    if (resolved.exitCode !== 0 || resolved.stdout.trim() !== snapshot.snapshotOid) {
      throw new Error('拉到的提交与 Hub 上报的完整 snapshotOid 不符。');
    }
    await verifyResultAncestry(cwd, snapshot.baseCommit, snapshot.snapshotOid);
  } finally {
    await runGitCommand(['update-ref', '-d', ref], { cwd });
  }
}

export async function deleteResultBranches(cwd: string, requestId: string, known: string[]): Promise<string[]> {
  if (!/^[a-zA-Z0-9_-]+$/.test(requestId)) return known;
  const prefix = `refs/heads/aha/remote/${requestId}/`;
  const listed = await runGitCommand(['ls-remote', '--refs', 'origin', prefix + '*'], { cwd, readOnly: true });
  if (listed.exitCode !== 0 || listed.truncated) return known;
  const residual: string[] = [];
  for (const line of listed.stdout.trim().split(/\r?\n/)) {
    const [oid, ref] = line.split('\t');
    if (!/^[a-f0-9]{40}$/.test(oid) || !ref?.startsWith(prefix)) continue;
    const erased = await runGitCommand(['push', '--porcelain', `--force-with-lease=${ref}:${oid}`, 'origin', ':' + ref],
      { cwd, timeoutMs: 45_000 }).catch(() => undefined);
    if (erased?.exitCode !== 0) residual.push(ref.slice('refs/heads/'.length));
  }
  return residual;
}
