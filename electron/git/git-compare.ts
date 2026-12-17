import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { FULL_GIT_OID, runGitCommand, validateGitRefName, validateRepoRelativePath } from './git-exec.js';
import { inspectGitRepo } from './git-service.js';
import { parsePorcelainV1Status, type GitStatusFileEntry } from './porcelain-parser.js';

/** Branch comparison for managed delivery (git-workflow-2 §2.3). Read-only. */

export type GitCompareError = { ok: false; code: string; error: string };

const MAX_COMMITS = 500;
const MAX_FILES = 5000;

/** Stable identity of a repository shared by all of its worktrees: the canonical common dir. */
export async function repoIdentityOf(commonDir: string): Promise<string> {
  const real = await realpath(resolve(commonDir)).catch(() => resolve(commonDir));
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  return createHash('sha256').update(key).digest('hex');
}

export interface BoundRepository {
  rootPath: string;
  commonDir: string;
  repoIdentity: string;
}

export async function bindRepository(cwd: string): Promise<BoundRepository | GitCompareError> {
  const repo = await inspectGitRepo(cwd).catch(() => null);
  if (!repo || !repo.ok || !repo.rootPath || !repo.commonDir) return { ok: false, code: 'not_repo', error: '当前目录不是 Git 仓库' };
  return { rootPath: repo.rootPath, commonDir: repo.commonDir, repoIdentity: await repoIdentityOf(repo.commonDir) };
}

/** Accepts a full OID, `refs/...`, or a short branch name; never an option or revision expression. */
export function validRevisionInput(ref: string): string | null {
  if (typeof ref !== 'string') return null;
  if (FULL_GIT_OID.test(ref)) return ref.toLowerCase();
  return validateGitRefName(ref);
}

/** Full 40/64-char commit OID for a ref, or null. */
export async function resolveCommitOid(cwd: string, ref: string): Promise<string | null> {
  const valid = validRevisionInput(ref);
  if (!valid) return null;
  const res = await runGitCommand(['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${valid}^{commit}`], { cwd, readOnly: true, timeoutMs: 10_000 }).catch(() => null);
  const oid = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return FULL_GIT_OID.test(oid) ? oid.toLowerCase() : null;
}

/** `true`/`false`, or null when Git could not answer. */
export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean | null> {
  const res = await runGitCommand(['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant], { cwd, readOnly: true }).catch(() => null);
  if (!res) return null;
  return res.exitCode === 0 ? true : res.exitCode === 1 ? false : null;
}

/** Merge base OID, `null` for unrelated histories, or `undefined` when Git could not answer. */
export async function mergeBaseOf(cwd: string, a: string, b: string): Promise<string | null | undefined> {
  const res = await runGitCommand(['--no-replace-objects', 'merge-base', a, b], { cwd, readOnly: true }).catch(() => null);
  if (!res) return undefined;
  const oid = res.stdout.trim();
  if (res.exitCode === 0 && FULL_GIT_OID.test(oid)) return oid.toLowerCase();
  if (res.exitCode === 1 && !oid && !res.stderr.trim()) return null;
  return undefined;
}

export interface CompareCommit { oid: string; subject: string }
export interface CompareFile { status: string; path: string; origPath: string | null }

export interface BranchComparison {
  ok: true;
  repoIdentity: string;
  sourceRef: string;
  sourceOid: string;
  targetRef: string;
  targetOid: string;
  /** null for unrelated histories. */
  mergeBase: string | null;
  /** Commits in `target..source`, newest first. */
  uniqueCommits: CompareCommit[];
  uniqueCommitsTruncated: boolean;
  /** The outcome diff: `merge-base..source` (empty when histories are unrelated). */
  outcomeFiles: CompareFile[];
  outcomeTruncated: boolean;
  /** Uncommitted changes in the source worktree, listed separately; null when no worktree was given or it is not on `sourceRef`. */
  uncommitted: GitStatusFileEntry[] | null;
}

function parseNameStatus(stdout: string): CompareFile[] {
  const parts = stdout.split('\0');
  const files: CompareFile[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const status = parts[i];
    if (!status) continue;
    if (/^[RC]/.test(status)) {
      const origPath = parts[i + 1] ?? '';
      const path = parts[i + 2] ?? '';
      i += 2;
      if (path) files.push({ status: status[0]!, path, origPath });
    } else {
      const path = parts[i + 1] ?? '';
      i += 1;
      if (path) files.push({ status: status[0]!, path, origPath: null });
    }
  }
  return files;
}

async function diffFiles(cwd: string, from: string, to: string): Promise<{ files: CompareFile[]; truncated: boolean } | null> {
  const res = await runGitCommand(['--no-replace-objects', '-c', 'core.quotePath=false', 'diff', '--name-status', '-z', '-M', '--no-ext-diff', from, to, '--'], { cwd, readOnly: true }).catch(() => null);
  if (!res || (res.exitCode !== 0 && !res.truncated)) return null;
  const files = parseNameStatus(res.stdout);
  return { files: files.slice(0, MAX_FILES), truncated: res.truncated || files.length > MAX_FILES };
}

export async function compareBranches(input: {
  cwd: string;
  sourceRef: string;
  targetRef: string;
  /** Worktree checking out the source branch, for its uncommitted changes. */
  sourceWorktreePath?: string | null;
}): Promise<BranchComparison | GitCompareError> {
  const repo = await bindRepository(input.cwd);
  if ('ok' in repo) return repo;
  const cwd = repo.rootPath;
  const [sourceOid, targetOid] = await Promise.all([resolveCommitOid(cwd, input.sourceRef), resolveCommitOid(cwd, input.targetRef)]);
  if (!sourceOid) return { ok: false, code: 'source_missing', error: '无法解析源分支' };
  if (!targetOid) return { ok: false, code: 'target_missing', error: '无法解析目标分支' };
  const mergeBase = await mergeBaseOf(cwd, sourceOid, targetOid);
  if (mergeBase === undefined) return { ok: false, code: 'unknown', error: '无法计算共同祖先' };

  const log = await runGitCommand(['--no-replace-objects', 'log', '-z', '--format=%H%x09%s', `--max-count=${MAX_COMMITS + 1}`, `${targetOid}..${sourceOid}`, '--'], { cwd, readOnly: true }).catch(() => null);
  if (!log || log.exitCode !== 0 || log.truncated) return { ok: false, code: 'unknown', error: '无法读取独有提交' };
  const commits = log.stdout.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    return { oid: line.slice(0, tab).trim(), subject: line.slice(tab + 1) };
  });

  const outcome = mergeBase ? await diffFiles(cwd, mergeBase, sourceOid) : { files: [], truncated: false };
  if (!outcome) return { ok: false, code: 'unknown', error: '无法读取成果差异' };

  let uncommitted: GitStatusFileEntry[] | null = null;
  if (input.sourceWorktreePath) {
    const wt = await inspectGitRepo(input.sourceWorktreePath).catch(() => null);
    if (wt && wt.ok && wt.rootPath && wt.head?.toLowerCase() === sourceOid) {
      const status = await runGitCommand(['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z', '-uall'], { cwd: wt.rootPath, readOnly: true }).catch(() => null);
      if (status && status.exitCode === 0 && !status.truncated) uncommitted = parsePorcelainV1Status(status.stdout).entries;
    }
  }

  return {
    ok: true,
    repoIdentity: repo.repoIdentity,
    sourceRef: input.sourceRef,
    sourceOid,
    targetRef: input.targetRef,
    targetOid,
    mergeBase,
    uniqueCommits: commits.slice(0, MAX_COMMITS),
    uniqueCommitsTruncated: commits.length > MAX_COMMITS,
    outcomeFiles: outcome.files,
    outcomeTruncated: outcome.truncated,
    uncommitted,
  };
}

export interface OverlapHint {
  path: string;
  /** Source refs that change this path since their merge base with the target. */
  sources: string[];
}

/**
 * Files changed by more than one candidate source branch relative to the target. Advisory only:
 * an overlap is not a conflict (use `previewGitMerge` for that).
 */
export async function overlapHints(input: { cwd: string; targetRef: string; sourceRefs: string[] }): Promise<
  { ok: true; targetOid: string; overlaps: OverlapHint[]; incomplete: string[] } | GitCompareError
> {
  const repo = await bindRepository(input.cwd);
  if ('ok' in repo) return repo;
  const cwd = repo.rootPath;
  const targetOid = await resolveCommitOid(cwd, input.targetRef);
  if (!targetOid) return { ok: false, code: 'target_missing', error: '无法解析目标分支' };
  const byPath = new Map<string, Set<string>>();
  const incomplete: string[] = [];
  for (const sourceRef of [...new Set(input.sourceRefs)]) {
    const sourceOid = await resolveCommitOid(cwd, sourceRef);
    const base = sourceOid ? await mergeBaseOf(cwd, sourceOid, targetOid) : undefined;
    const diff = sourceOid && base ? await diffFiles(cwd, base, sourceOid) : null;
    if (!diff || diff.truncated) {
      incomplete.push(sourceRef);
      if (!diff) continue;
    }
    for (const file of diff.files) {
      for (const path of file.origPath ? [file.path, file.origPath] : [file.path]) {
        const set = byPath.get(path) ?? new Set<string>();
        set.add(sourceRef);
        byPath.set(path, set);
      }
    }
  }
  const overlaps = [...byPath].filter(([, set]) => set.size > 1)
    .map(([path, set]) => ({ path, sources: [...set].sort() }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, targetOid, overlaps, incomplete };
}

/** The remote's default branch from the local `refs/remotes/<remote>/HEAD`, or null when unknown. */
export async function resolveRemoteDefaultBranch(cwd: string, remote: string): Promise<string | null> {
  const validRemote = validateGitRefName(remote);
  if (!validRemote || validRemote.includes('/')) return null;
  const res = await runGitCommand(['symbolic-ref', '--quiet', `refs/remotes/${validRemote}/HEAD`], { cwd, readOnly: true }).catch(() => null);
  const ref = res && res.exitCode === 0 ? res.stdout.trim() : '';
  const prefix = `refs/remotes/${validRemote}/`;
  return ref.startsWith(prefix) && ref.length > prefix.length ? ref.slice(prefix.length) : null;
}

const MAX_RANGE_DIFF_BYTES = 512 * 1024;

/**
 * One file's branch outcome diff between two pinned commits (`base..head`, normally
 * `merge-base..branch`). Read-only; both sides must be full OIDs so no revision expression reaches Git.
 */
export async function branchOutcomeDiff(input: { cwd: string; base: string; head: string; path: string; contextLines?: number }): Promise<
  { ok: true; diff: string; truncated: boolean; staged: false; path: string } | GitCompareError
> {
  const repo = await bindRepository(input.cwd);
  if ('ok' in repo) return repo;
  if (!FULL_GIT_OID.test(input.base) || !FULL_GIT_OID.test(input.head)) return { ok: false, code: 'invalid_oid', error: '比较需要完整的提交 OID' };
  const rel = validateRepoRelativePath(input.path, repo.rootPath);
  if (!rel) return { ok: false, code: 'invalid_path', error: '无效的仓库相对路径' };
  const context = Math.max(0, Math.min(50, input.contextLines ?? 3));
  const res = await runGitCommand(
    ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', `-U${context}`, input.base.toLowerCase(), input.head.toLowerCase(), '--', rel],
    { cwd: repo.rootPath, readOnly: true, maxBytes: MAX_RANGE_DIFF_BYTES },
  ).catch(() => null);
  if (!res || (!res.truncated && res.exitCode !== 0)) return { ok: false, code: 'unknown', error: res?.stderr.trim() || '无法读取分支成果差异' };
  return { ok: true, diff: res.stdout, truncated: res.truncated, staged: false, path: rel };
}
