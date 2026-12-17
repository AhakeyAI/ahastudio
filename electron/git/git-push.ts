import { FULL_GIT_OID, runGitCommand, validateGitRefName } from './git-exec.js';
import { safeGitError } from './git-lock.js';

/**
 * Managed push (git-workflow-2 §2.2 / §2.4): pushes one pinned commit to one explicit branch ref of
 * one named remote. Never forces, never deletes, never uses a refspec from config. An outcome the
 * transport could not report is settled with `ls-remote`, never by retrying.
 */

export interface RemoteIdentity {
  name: string;
  /** Push URL with any userinfo removed; never carries credentials. */
  url: string | null;
}

/** Removes userinfo and any query string (`?token=...`) from a remote URL before it is persisted or shown. */
export function stripCredentials(url: string): string {
  const trimmed = url.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = '';
      parsed.password = '';
    }
    const hadQuery = parsed.search !== '' || /\?/.test(trimmed);
    parsed.search = '';
    parsed.hash = '';
    return hadQuery ? `${parsed.toString()}?[隐藏]` : parsed.toString();
  } catch {
    // scp-like `user@host:path` keeps the user (no secret); anything else is reported redacted.
    return safeGitError(trimmed);
  }
}

/** The remote's single push URL without credentials, or null when the remote is missing or ambiguous. */
export async function readRemoteIdentity(cwd: string, remote: string): Promise<RemoteIdentity | null> {
  const name = validateGitRefName(remote);
  if (!name || name.includes('/')) return null;
  const res = await runGitCommand(['remote', 'get-url', '--push', '--all', name], { cwd, readOnly: true, timeoutMs: 10_000 }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  const urls = res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (urls.length !== 1) return null;
  return { name, url: stripCredentials(urls[0]!) };
}

/** The OID a remote branch points at (`null` = absent), or `undefined` when the remote could not be read. */
export async function remoteBranchOid(cwd: string, remote: string, destinationRef: string, timeoutMs = 30_000): Promise<string | null | undefined> {
  const name = validateGitRefName(remote);
  const ref = validateGitRefName(destinationRef);
  if (!name || !ref || !ref.startsWith('refs/heads/')) return undefined;
  const res = await runGitCommand(['ls-remote', '--refs', '--', name, ref], { cwd, readOnly: true, timeoutMs }).catch(() => null);
  if (!res || res.exitCode !== 0 || res.truncated) return undefined;
  for (const line of res.stdout.split(/\r?\n/)) {
    const [oid, found] = line.trim().split(/\s+/);
    if (found === ref && oid && FULL_GIT_OID.test(oid)) return oid.toLowerCase();
  }
  return null;
}

export type PinnedPushResult =
  | { ok: true; status: 'pushed' | 'up-to-date'; remoteOid: string; verifiedBy: 'push' | 'ls-remote' }
  | { ok: false; status: 'rejected' | 'invalid_input' | 'unknown'; error: string; remoteOid?: string | null };

/**
 * `git push <remote> <sourceOid>:<destinationRef>` with hooks enabled. When Git cannot report the
 * outcome (timeout, transport loss) the remote ref is read back once: equal to `sourceOid` means
 * pushed, anything else stays `unknown` and is never retried here.
 */
export async function pushPinnedCommit(input: {
  cwd: string;
  remote: string;
  sourceOid: string;
  destinationRef: string;
  timeoutMs?: number;
}): Promise<PinnedPushResult> {
  const source = input.sourceOid?.toLowerCase() ?? '';
  if (!FULL_GIT_OID.test(source)) return { ok: false, status: 'invalid_input', error: '必须提供完整的源提交 OID' };
  const remote = validateGitRefName(input.remote);
  if (!remote || remote.includes('/')) return { ok: false, status: 'invalid_input', error: '无效的远程名' };
  const ref = validateGitRefName(input.destinationRef);
  if (!ref || !ref.startsWith('refs/heads/') || ref.length <= 11) return { ok: false, status: 'invalid_input', error: '推送目标必须是 refs/heads/<branch>' };
  let res;
  try {
    // Config such as push.followTags / push.recurseSubmodules must never add refs or remotes to a pinned push.
    res = await runGitCommand(['push', '--porcelain', '--no-follow-tags', '--no-recurse-submodules', '--', remote, `${source}:${ref}`], { cwd: input.cwd, timeoutMs: input.timeoutMs ?? 120_000 });
  } catch (error) {
    res = null;
    const after = await remoteBranchOid(input.cwd, remote, ref);
    if (after === source) return { ok: true, status: 'pushed', remoteOid: source, verifiedBy: 'ls-remote' };
    return { ok: false, status: 'unknown', error: safeGitError(error), remoteOid: after ?? null };
  }
  const out = `${res.stdout}\n${res.stderr}`;
  if (res.exitCode === 0) {
    return { ok: true, status: /\[up to date\]/.test(out) ? 'up-to-date' : 'pushed', remoteOid: source, verifiedBy: 'push' };
  }
  if (/\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first|pre-push hook/i.test(out)) {
    return { ok: false, status: 'rejected', error: safeGitError(res.stderr || res.stdout || '推送被拒绝') };
  }
  const after = await remoteBranchOid(input.cwd, remote, ref);
  if (after === source) return { ok: true, status: 'pushed', remoteOid: source, verifiedBy: 'ls-remote' };
  return { ok: false, status: after === undefined ? 'unknown' : 'rejected', error: safeGitError(res.stderr || res.stdout || '推送失败'), remoteOid: after ?? null };
}
