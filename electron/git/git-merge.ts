import { lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FULL_GIT_OID, gitCapabilities, resolveBranchRefOid, runGitCommand, validateGitRefName, validateRepoRelativePath, WORKTREE_ADD } from './git-exec.js';
import { gitChanged, safeGitError, withGitLocks } from './git-lock.js';
import { listGitWorktrees } from './git-service.js';
import {
  bindRepository,
  isAncestor,
  mergeBaseOf,
  resolveCommitOid,
  type BoundRepository,
} from './git-compare.js';

/**
 * Merge preview and the `aha/integration/<id>` worktree engine (ADR D7.1). Every
 * write runs under `withGitLocks(commonDir, [worktree])` and re-verifies full OIDs inside the lock.
 * Nothing here stashes, resets hard, or overwrites user files; unsafe states return an explicit
 * status and leave the working tree as it is.
 */

// ---------------------------------------------------------------- preview

export type MergePreviewStatus =
  | 'fast-forward'
  | 'mergeable'
  | 'conflict'
  | 'already-merged'
  | 'unrelated-histories'
  | 'unsupported'
  | 'unknown';

export interface MergePreviewBinding {
  repoIdentity: string;
  sourceRef: string;
  sourceOid: string;
  targetRef: string;
  targetOid: string;
}

export interface MergePreview {
  ok: true;
  status: MergePreviewStatus;
  binding: MergePreviewBinding;
  mergeBase: string | null;
  /** Exact conflicted paths (only for `conflict`). */
  conflictFiles: string[];
  /** Tree of the simulated merge (`mergeable` / `conflict`); its objects were written to a discarded store. */
  treeOid: string | null;
  reason?: string;
}

export type MergeError = { ok: false; code: string; error: string };

export async function previewGitMerge(input: {
  cwd: string;
  sourceRef: string;
  targetRef: string;
  expectedSourceOid?: string | null;
  expectedTargetOid?: string | null;
  timeoutMs?: number;
}): Promise<MergePreview | MergeError> {
  const repo = await bindRepository(input.cwd);
  if ('ok' in repo) return repo;
  const cwd = repo.rootPath;
  const [sourceOid, targetOid] = await Promise.all([resolveCommitOid(cwd, input.sourceRef), resolveCommitOid(cwd, input.targetRef)]);
  if (!sourceOid) return { ok: false, code: 'source_missing', error: '无法解析源分支' };
  if (!targetOid) return { ok: false, code: 'target_missing', error: '无法解析目标分支' };
  if ((input.expectedSourceOid && input.expectedSourceOid.toLowerCase() !== sourceOid)
    || (input.expectedTargetOid && input.expectedTargetOid.toLowerCase() !== targetOid)) {
    return { ok: false, code: 'stale_oid', error: '源或目标已变化，请重新预览' };
  }
  const binding: MergePreviewBinding = { repoIdentity: repo.repoIdentity, sourceRef: input.sourceRef, sourceOid, targetRef: input.targetRef, targetOid };
  const result = (status: MergePreviewStatus, extra: Partial<MergePreview> = {}): MergePreview =>
    ({ ok: true, status, binding, mergeBase: null, conflictFiles: [], treeOid: null, ...extra });

  const mergeBase = await mergeBaseOf(cwd, sourceOid, targetOid);
  if (mergeBase === undefined) return result('unknown', { reason: '无法计算共同祖先' });
  if (mergeBase === null) return result('unrelated-histories');
  if (mergeBase === sourceOid) return result('already-merged', { mergeBase });
  if (mergeBase === targetOid) return result('fast-forward', { mergeBase });

  const caps = await gitCapabilities(cwd).catch(() => null);
  if (!caps) return result('unknown', { mergeBase, reason: '无法探测 Git 能力' });
  if (!caps.mergeTree) return result('unsupported', { mergeBase, reason: caps.version });

  // merge-tree --write-tree writes blobs/trees; keep them out of the shared object store.
  let scratch: string | null = null;
  try {
    scratch = await mkdtemp(join(tmpdir(), 'aha-merge-preview-'));
    const objects = join(scratch, 'objects');
    await mkdir(objects);
    const res = await runGitCommand(
      ['--no-replace-objects', 'merge-tree', '--write-tree', '--name-only', '-z', targetOid, sourceOid],
      {
        cwd,
        readOnly: true,
        timeoutMs: input.timeoutMs ?? 30_000,
        env: { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternateObjectDirectory(resolve(repo.commonDir, 'objects')) },
      },
    );
    return { ...classifyMergeTree(res), binding, mergeBase } as MergePreview;
  } catch (error) {
    return result('unknown', { mergeBase, reason: safeGitError(error) });
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

/**
 * One entry for `GIT_ALTERNATE_OBJECT_DIRECTORIES`. Git splits the variable on the platform path
 * delimiter and reads an entry starting with `"` as a C-style quoted string, so a path containing
 * either must be quoted or it would name a different (possibly attacker-chosen) object store.
 */
export function alternateObjectDirectory(path: string, platform: NodeJS.Platform = process.platform): string {
  const delimiter = platform === 'win32' ? ';' : ':';
  if (!path.includes(delimiter) && !path.includes('"')) return path;
  const escaped = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** Strict classification of `merge-tree --write-tree --name-only -z`; anything odd is `unknown`. */
export function classifyMergeTree(res: { exitCode: number | null; stdout: string; truncated: boolean }):
  Pick<MergePreview, 'ok' | 'status' | 'conflictFiles' | 'treeOid'> & { reason?: string } {
  const unknown = (reason: string) => ({ ok: true as const, status: 'unknown' as const, conflictFiles: [], treeOid: null, reason });
  if (res.truncated) return unknown('输出被截断');
  const tokens = res.stdout.split('\0');
  const tree = tokens[0]?.trim() ?? '';
  if (!FULL_GIT_OID.test(tree)) return unknown('无法解析 merge-tree 输出');
  if (res.exitCode === 0) return { ok: true, status: 'mergeable', conflictFiles: [], treeOid: tree };
  if (res.exitCode !== 1) return unknown('merge-tree 退出码 ' + res.exitCode);
  const files: string[] = [];
  for (let i = 1; i < tokens.length && tokens[i] !== ''; i += 1) files.push(tokens[i]!);
  if (!files.length) return unknown('冲突文件列表为空');
  return { ok: true, status: 'conflict', conflictFiles: [...new Set(files)], treeOid: tree };
}

/** Whether a preview still describes the repository: any moved ref or other repo invalidates it. */
export async function isPreviewCurrent(cwd: string, binding: MergePreviewBinding): Promise<boolean> {
  const repo = await bindRepository(cwd);
  if ('ok' in repo || repo.repoIdentity !== binding.repoIdentity) return false;
  const [source, target] = await Promise.all([resolveCommitOid(repo.rootPath, binding.sourceRef), resolveCommitOid(repo.rootPath, binding.targetRef)]);
  return source === binding.sourceOid && target === binding.targetOid;
}

// ---------------------------------------------------------------- shared probes

const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'index.lock'];

async function gitPath(cwd: string, name: string): Promise<string | null> {
  const res = await runGitCommand(['rev-parse', '--path-format=absolute', '--git-path', name], { cwd, readOnly: true }).catch(() => null);
  const out = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return out ? resolve(cwd, out) : null;
}

/** Names of Git operations in progress in a worktree, or null when it could not be checked. */
export async function inProgressGitOperations(cwd: string): Promise<string[] | null> {
  const found: string[] = [];
  for (const name of IN_PROGRESS_MARKERS) {
    const path = await gitPath(cwd, name);
    if (!path) return null;
    const exists = await stat(path).then(() => true, (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : null));
    if (exists === null) return null;
    if (exists) found.push(name);
  }
  return found;
}

async function headOid(cwd: string): Promise<string | null> {
  return resolveCommitOid(cwd, 'HEAD');
}

async function mergeHeadOid(cwd: string): Promise<string | null> {
  const res = await runGitCommand(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD^{commit}'], { cwd, readOnly: true }).catch(() => null);
  const oid = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return FULL_GIT_OID.test(oid) ? oid.toLowerCase() : null;
}

async function nulList(cwd: string, args: string[]): Promise<string[] | null> {
  const res = await runGitCommand(['-c', 'core.quotePath=false', ...args], { cwd, readOnly: true }).catch(() => null);
  if (!res || res.exitCode !== 0 || res.truncated) return null;
  return res.stdout.split('\0').filter(Boolean);
}

export function unmergedPaths(cwd: string) {
  return nulList(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']).then((list) => (list ? [...new Set(list)] : null));
}

async function parentsOf(cwd: string, oid: string): Promise<string[] | null> {
  const res = await runGitCommand(['rev-list', '--parents', '-n', '1', oid], { cwd, readOnly: true }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return res.stdout.trim().split(/\s+/).slice(1).map((v) => v.toLowerCase());
}

function samePath(a: string, b: string) {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

async function sameDir(a: string, b: string) {
  if (samePath(a, b)) return true;
  const [ra, rb] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return !!ra && !!rb && samePath(ra, rb);
}

// ---------------------------------------------------------------- integration worktree

const INTEGRATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MARKER_FILE = 'aha-integration.json';

export type IntegrationStatus =
  | 'invalid_input' | 'not_repo' | 'not_owned' | 'head_mismatch' | 'source_mismatch' | 'merge_in_progress'
  | 'no_merge_in_progress' | 'merge_head_mismatch' | 'operation_mismatch' | 'unmerged_paths' | 'unresolved_markers'
  | 'dirty' | 'external_changes' | 'not_fast_forward' | 'target_moved' | 'target_dirty' | 'target_busy'
  | 'already_pushed' | 'hook_failed' | 'git_failed' | 'unknown';

export interface IntegrationFailure {
  ok: false;
  status: IntegrationStatus;
  error: string;
  worktreePath?: string;
  paths?: string[];
  /** Set when a merge is left in progress (e.g. a hook refused the merge commit) so continue / abort can address it. */
  headOid?: string;
  mergeHeadOid?: string;
  operationId?: string;
}

interface PendingMerge {
  operationId: string;
  sourceOid: string;
  headOid: string;
  mergeHeadOid: string | null;
  conflictFiles: string[];
  /** Paths the conflicted merge itself changed; anything else changed later is an external write. */
  touched: string[];
  /**
   * Stage-0 index blob (null = absent) of every touched path Git merged cleanly, as the merge left
   * it; continue refuses if any of them changed. Missing on records written before it existed.
   */
  cleanTouchedBlobs?: Record<string, string | null>;
  startedAt: string;
}

const LS_FILES_CHUNK = 100;

/** Index entries of `paths`: stage-0 blob, null when absent, `unmerged` when at a higher stage. Null if unreadable. */
async function indexBlobs(cwd: string, paths: string[]): Promise<Record<string, string | null> | null> {
  const out: Record<string, string | null> = {};
  for (const path of paths) out[path] = null;
  for (let i = 0; i < paths.length; i += LS_FILES_CHUNK) {
    const chunk = paths.slice(i, i + LS_FILES_CHUNK).map((p) => `:(literal)${p}`);
    const records = await nulList(cwd, ['ls-files', '-s', '-z', '--', ...chunk]);
    if (!records) return null;
    for (const record of records) {
      const match = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t(.+)$/s.exec(record);
      if (!match) return null;
      if (!Object.hasOwn(out, match[4]!)) continue;
      out[match[4]!] = match[3] === '0' ? match[2]!.toLowerCase() : 'unmerged';
    }
  }
  return out;
}

/** The pending-merge record for a merge Git left in progress: what it touched and the clean results. */
async function inProgressRecord(cwd: string, pending: PendingMerge, mergeHead: string, conflicts: string[]): Promise<PendingMerge> {
  const changed = await nulList(cwd, ['diff', '--name-only', '-z', 'HEAD']);
  const touched = [...new Set([...(changed ?? []), ...conflicts])];
  const clean = touched.filter((path) => !conflicts.includes(path));
  // Unreadable: record nothing as clean-touched so continue sees every change as external (fails closed).
  const blobs = changed ? await indexBlobs(cwd, clean) : null;
  return {
    ...pending, mergeHeadOid: mergeHead, conflictFiles: conflicts,
    touched: blobs ? touched : conflicts, cleanTouchedBlobs: blobs ?? {},
  };
}

interface IntegrationMarker {
  version: 1;
  integrationId: string;
  branch: string;
  targetRef: string;
  baseTargetOid: string;
  createdAt: string;
  pendingMerge: PendingMerge | null;
}

function fail(status: IntegrationStatus, error: string, extra: Partial<IntegrationFailure> = {}): IntegrationFailure {
  return { ok: false, status, error, ...extra };
}

export function integrationBranchName(integrationId: string): string | null {
  return INTEGRATION_ID.test(integrationId) ? `aha/integration/${integrationId}` : null;
}

interface Located {
  repo: BoundRepository;
  mainRoot: string;
  branch: string;
  path: string;
}

async function locate(input: { cwd: string; integrationId: string; worktreePath?: string | null }): Promise<Located | IntegrationFailure> {
  const branch = integrationBranchName(input.integrationId);
  if (!branch) return fail('invalid_input', '无效的整合 ID');
  const repo = await bindRepository(input.cwd);
  if ('ok' in repo) return fail('not_repo', repo.error);
  const listed = await listGitWorktrees(repo.rootPath);
  if (!listed.ok) return fail('unknown', listed.error);
  const main = listed.worktrees.find((wt) => wt.isMainWorktree);
  if (!main) return fail('unknown', '无法确定主工作区');
  const root = resolve(`${main.path}.aha-worktrees`);
  const path = resolve(input.worktreePath ?? join(root, `integration-${input.integrationId}`));
  if (!strictlyInside(root, path)) return fail('invalid_input', '整合工作树必须位于 .aha-worktrees 目录内', { worktreePath: path });
  return { repo, mainRoot: main.path, branch, path };
}

function strictlyInside(root: string, target: string): boolean {
  const norm = (v: string) => (process.platform === 'win32' ? resolve(v).toLowerCase() : resolve(v));
  const rel = relative(norm(root), norm(target));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function markerPath(worktree: string): Promise<string | null> {
  const res = await runGitCommand(['rev-parse', '--absolute-git-dir'], { cwd: worktree, readOnly: true }).catch(() => null);
  const dir = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return dir ? join(resolve(dir), MARKER_FILE) : null;
}

async function readMarker(worktree: string): Promise<IntegrationMarker | null> {
  const path = await markerPath(worktree);
  if (!path) return null;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as IntegrationMarker;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch { return null; }
}

async function writeMarker(worktree: string, marker: IntegrationMarker): Promise<void> {
  const path = await markerPath(worktree);
  if (!path) throw new Error('无法定位整合工作树的 Git 目录');
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(marker, null, 2), 'utf8');
  await rename(tmp, path);
}

interface Owned { marker: IntegrationMarker; head: string; path: string }

/** Inside the lock: the directory is the registered worktree of our branch and carries our marker. */
async function verifyOwned(loc: Located): Promise<Owned | IntegrationFailure> {
  const listed = await listGitWorktrees(loc.mainRoot);
  if (!listed.ok) return fail('unknown', listed.error);
  let entry = null;
  for (const wt of listed.worktrees) if (await sameDir(wt.path, loc.path)) { entry = wt; break; }
  if (!entry || entry.isMainWorktree) return fail('not_owned', '整合工作树不存在或未注册', { worktreePath: loc.path });
  if (entry.branchRef !== `refs/heads/${loc.branch}`) return fail('not_owned', '整合工作树不在整合分支上', { worktreePath: loc.path });
  const marker = await readMarker(entry.path);
  if (!marker || marker.integrationId !== loc.branch.slice('aha/integration/'.length) || marker.branch !== loc.branch) {
    return fail('not_owned', '整合工作树归属无法确认', { worktreePath: loc.path });
  }
  const head = await headOid(entry.path);
  if (!head) return fail('unknown', '无法读取整合 HEAD', { worktreePath: loc.path });
  return { marker, head, path: entry.path };
}

function lockedOn<T>(loc: Located, extra: string[], action: () => Promise<T>) {
  return withGitLocks(loc.repo.commonDir, [loc.path, ...extra], async () => {
    try { return await action(); } finally { gitChanged(loc.path, loc.repo.commonDir); }
  });
}

type Reconciled = { owned: Owned; outcome: 'none' | 'merged' | 'aborted' | 'adopted'; operationId?: string };

/**
 * Brings the marker's pending merge in line with what Git shows, so a crash, a hook, or a person
 * finishing / undoing the merge by hand never leaves the integration stuck:
 * - HEAD is the exact two-parent merge [headOid, sourceOid] and no merge is in progress: merged.
 * - HEAD is still headOid with MERGE_HEAD = sourceOid but the record never saw it (crash, hook
 *   refusing the merge commit): adopt MERGE_HEAD so continue / abort can address it.
 * - HEAD is still headOid, nothing in progress, no tracked change: the merge never happened or was
 *   undone outside the engine; clear the record.
 * Anything else is left for the caller to refuse.
 */
async function reconcilePendingMerge(owned: Owned): Promise<Reconciled> {
  const pending = owned.marker.pendingMerge;
  if (!pending) return { owned, outcome: 'none' };
  const cwd = owned.path;
  const replace = async (next: PendingMerge | null, outcome: Reconciled['outcome']): Promise<Reconciled> => {
    const marker = { ...owned.marker, pendingMerge: next };
    await writeMarker(cwd, marker);
    return { owned: { ...owned, marker }, outcome, operationId: pending.operationId };
  };
  const mergeHead = await mergeHeadOid(cwd);
  if (owned.head !== pending.headOid) {
    if (mergeHead) return { owned, outcome: 'none' };
    const parents = await parentsOf(cwd, owned.head);
    if (parents && parents.length === 2 && parents[0] === pending.headOid && parents[1] === pending.sourceOid) return replace(null, 'merged');
    return { owned, outcome: 'none' };
  }
  if (mergeHead) {
    if (pending.mergeHeadOid || mergeHead !== pending.sourceOid) return { owned, outcome: 'none' };
    const conflicts = await unmergedPaths(cwd);
    if (!conflicts) return { owned, outcome: 'none' };
    return replace(await inProgressRecord(cwd, pending, mergeHead, conflicts), 'adopted');
  }
  const ops = await inProgressGitOperations(cwd);
  const changed = await nulList(cwd, ['diff', '--name-only', '-z', 'HEAD']);
  if (!ops || ops.length || !changed || changed.length) return { owned, outcome: 'none' };
  return replace(null, 'aborted');
}

async function verifyOwnedReconciled(loc: Located): Promise<Reconciled | IntegrationFailure> {
  const owned = await verifyOwned(loc);
  if ('ok' in owned) return owned;
  return reconcilePendingMerge(owned);
}

function guard<T>(promise: Promise<T>): Promise<T | IntegrationFailure> {
  return promise.catch((error) => fail('unknown', safeGitError(error)));
}

export interface IntegrationHandle {
  /** Any directory of the repository. */
  cwd: string;
  integrationId: string;
  /** Defaults to `<main>.aha-worktrees/integration-<id>`. */
  worktreePath?: string | null;
}

export async function prepareIntegrationWorktree(input: IntegrationHandle & { targetRef: string; targetOid: string }): Promise<
  { ok: true; status: 'created' | 'recovered'; worktreePath: string; branch: string; headOid: string; repoIdentity: string } | IntegrationFailure
> {
  if (!FULL_GIT_OID.test(input.targetOid ?? '')) return fail('invalid_input', '目标 OID 必须是完整 OID');
  const targetRef = validateGitRefName(input.targetRef);
  if (!targetRef) return fail('invalid_input', '无效的目标分支');
  const loc = await locate(input);
  if ('ok' in loc) return loc;
  const targetOid = input.targetOid.toLowerCase();
  return guard(lockedOn(loc, [], async () => {
    if (await resolveCommitOid(loc.mainRoot, targetOid) !== targetOid) return fail('invalid_input', '目标提交不存在');
    const listed = await listGitWorktrees(loc.mainRoot);
    if (!listed.ok) return fail('unknown', listed.error);
    let atPath = null;
    for (const wt of listed.worktrees) if (await sameDir(wt.path, loc.path)) { atPath = wt; break; }
    const branchHolder = listed.worktrees.find((wt) => wt.branchRef === `refs/heads/${loc.branch}`);
    if (atPath) {
      const reconciled = await verifyOwnedReconciled(loc);
      if ('ok' in reconciled) return reconciled;
      const { owned } = reconciled;
      if (owned.marker.targetRef !== targetRef) return fail('not_owned', '已有整合工作树属于另一个目标分支', { worktreePath: owned.path });
      if (owned.marker.baseTargetOid !== targetOid && !(await isAncestor(loc.mainRoot, targetOid, owned.head))) {
        return fail('not_owned', '已有整合工作树不是从该目标创建的', { worktreePath: owned.path });
      }
      return { ok: true as const, status: 'recovered' as const, worktreePath: owned.path, branch: loc.branch, headOid: owned.head, repoIdentity: loc.repo.repoIdentity };
    }
    if (branchHolder) return fail('not_owned', '整合分支已被其他工作树检出', { worktreePath: branchHolder.path });
    if (await stat(loc.path).then(() => true, () => false)) return fail('not_owned', '目标目录已存在且不属于该整合', { worktreePath: loc.path });
    const existing = await resolveBranchRefOid(loc.mainRoot, loc.branch);
    if (existing && (await isAncestor(loc.mainRoot, targetOid, existing)) !== true) {
      return fail('not_owned', '同名整合分支不包含目标提交，已保留');
    }
    await mkdir(dirname(loc.path), { recursive: true });
    const args = existing
      ? [...WORKTREE_ADD, loc.path, loc.branch]
      : [...WORKTREE_ADD, '--no-track', '-b', loc.branch, loc.path, targetOid];
    const added = await runGitCommand(args, { cwd: loc.mainRoot, timeoutMs: 60_000 });
    if (added.exitCode !== 0) return fail('git_failed', safeGitError(added.stderr || added.stdout || '创建整合工作树失败'));
    await writeMarker(loc.path, {
      version: 1, integrationId: input.integrationId, branch: loc.branch, targetRef, baseTargetOid: targetOid,
      createdAt: new Date().toISOString(), pendingMerge: null,
    });
    const owned = await verifyOwned(loc);
    if ('ok' in owned) return owned;
    return { ok: true as const, status: existing ? 'recovered' as const : 'created' as const, worktreePath: owned.path, branch: loc.branch, headOid: owned.head, repoIdentity: loc.repo.repoIdentity };
  }));
}

export type MergeStrategy = 'auto' | 'no-ff' | 'ff-only';

export type IntegrationMergeResult =
  | { ok: true; status: 'fast-forward' | 'merged' | 'already-merged'; worktreePath: string; headOid: string }
  | { ok: false; status: 'conflict'; error: string; worktreePath: string; conflictFiles: string[]; headOid: string; mergeHeadOid: string; operationId: string }
  | IntegrationFailure;

export async function mergeIntoIntegration(input: IntegrationHandle & {
  operationId: string;
  expectedHeadOid: string;
  sourceOid: string;
  sourceRef?: string | null;
  strategy?: MergeStrategy;
  message?: string;
}): Promise<IntegrationMergeResult> {
  if (!input.operationId?.trim()) return fail('invalid_input', '缺少操作 ID');
  if (!FULL_GIT_OID.test(input.sourceOid ?? '') || !FULL_GIT_OID.test(input.expectedHeadOid ?? '')) return fail('invalid_input', '必须提供完整 OID');
  const loc = await locate(input);
  if ('ok' in loc) return loc;
  const sourceOid = input.sourceOid.toLowerCase();
  const expectedHead = input.expectedHeadOid.toLowerCase();
  const strategy = input.strategy ?? 'auto';
  return guard(lockedOn(loc, [], async (): Promise<IntegrationMergeResult> => {
    const reconciled = await verifyOwnedReconciled(loc);
    if ('ok' in reconciled) return reconciled;
    const { owned } = reconciled;
    const cwd = owned.path;
    if (reconciled.outcome === 'merged' && reconciled.operationId === input.operationId) {
      return { ok: true, status: 'merged', worktreePath: cwd, headOid: owned.head };
    }
    const ops = await inProgressGitOperations(cwd);
    if (!ops) return fail('unknown', '无法检查进行中的 Git 操作', { worktreePath: cwd });
    if (owned.marker.pendingMerge || ops.length) return fail('merge_in_progress', '整合工作树有未完成的操作：' + (ops.join(', ') || '待核对合并'), { worktreePath: cwd });
    if (owned.head !== expectedHead) return fail('head_mismatch', '整合 HEAD 已变化', { worktreePath: cwd });
    if (await resolveCommitOid(cwd, sourceOid) !== sourceOid) return fail('source_mismatch', '源提交不存在');
    if (input.sourceRef && await resolveCommitOid(cwd, input.sourceRef) !== sourceOid) return fail('source_mismatch', '源分支已移动，请重新预览');
    const dirty = await nulList(cwd, ['status', '--porcelain=v1', '-z', '-uno']);
    if (!dirty) return fail('unknown', '无法读取整合工作树状态', { worktreePath: cwd });
    if (dirty.length) return fail('dirty', '整合工作树有未提交的修改', { worktreePath: cwd });

    const merged = await isAncestor(cwd, sourceOid, expectedHead);
    if (merged === null) return fail('unknown', '无法判断合入关系');
    if (merged) return { ok: true, status: 'already-merged', worktreePath: cwd, headOid: expectedHead };
    const ff = await isAncestor(cwd, expectedHead, sourceOid);
    if (ff === null) return fail('unknown', '无法判断快进关系');
    if (ff && strategy !== 'no-ff') {
      const res = await runGitCommand(['merge', '--ff-only', '--no-edit', sourceOid], { cwd, timeoutMs: 60_000 });
      const now = await headOid(cwd);
      if (res.exitCode === 0 && now === sourceOid) return { ok: true, status: 'fast-forward', worktreePath: cwd, headOid: now };
      return fail(now === expectedHead ? 'git_failed' : 'unknown', safeGitError(res.stderr || '快进失败'), { worktreePath: cwd });
    }
    if (!ff && strategy === 'ff-only') return fail('not_fast_forward', '无法快进合入');

    // Persist the pending action before the side effect; a failed write never starts the merge.
    const pending: PendingMerge = {
      operationId: input.operationId, sourceOid, headOid: expectedHead, mergeHeadOid: null, conflictFiles: [], touched: [], startedAt: new Date().toISOString(),
    };
    await writeMarker(cwd, { ...owned.marker, pendingMerge: pending });
    const message = (input.message?.trim() || `Merge ${input.sourceRef ?? sourceOid} into ${loc.branch}`).slice(0, 4000);
    const res = await runGitCommand(['merge', '--no-ff', '--no-edit', '-m', message, sourceOid], { cwd, timeoutMs: 120_000 });
    const now = await headOid(cwd);
    if (res.exitCode === 0) {
      const parents = now ? await parentsOf(cwd, now) : null;
      if (now && parents && parents.length === 2 && parents[0] === expectedHead && parents[1] === sourceOid) {
        await writeMarker(cwd, { ...owned.marker, pendingMerge: null });
        return { ok: true, status: 'merged', worktreePath: cwd, headOid: now };
      }
      return fail('unknown', '合并后结果与预期不符，请核对', { worktreePath: cwd });
    }
    const mergeHead = await mergeHeadOid(cwd);
    const conflicts = await unmergedPaths(cwd);
    if (now === expectedHead && mergeHead === sourceOid && conflicts && conflicts.length) {
      await writeMarker(cwd, { ...owned.marker, pendingMerge: await inProgressRecord(cwd, pending, mergeHead, conflicts) });
      return { ok: false, status: 'conflict', error: '合并冲突', worktreePath: cwd, conflictFiles: conflicts, headOid: expectedHead, mergeHeadOid: mergeHead, operationId: input.operationId };
    }
    if (now === expectedHead && mergeHead === sourceOid && conflicts && !conflicts.length) {
      // The merge itself succeeded but its commit was refused (pre-merge-commit / commit-msg hook):
      // keep the in-progress merge addressable so the person can fix the hook issue and continue or abort.
      await writeMarker(cwd, { ...owned.marker, pendingMerge: await inProgressRecord(cwd, pending, mergeHead, []) });
      return fail('hook_failed', safeGitError(res.stderr || res.stdout || '合并提交被 Hook 拒绝'), {
        worktreePath: cwd, headOid: expectedHead, mergeHeadOid: mergeHead, operationId: input.operationId,
      });
    }
    if (now === expectedHead && !mergeHead) {
      await writeMarker(cwd, { ...owned.marker, pendingMerge: null });
      return fail(/hook/i.test(res.stderr) ? 'hook_failed' : 'git_failed', safeGitError(res.stderr || res.stdout || '合并失败'), { worktreePath: cwd });
    }
    return fail('unknown', '合并结果未知，已保留现场', { worktreePath: cwd });
  }));
}

async function verifyPendingMerge(owned: Owned, input: { operationId: string; expectedHeadOid: string; expectedMergeHeadOid: string }):
  Promise<{ owned: Owned; pending: PendingMerge } | IntegrationFailure> {
  const pending = owned.marker.pendingMerge;
  if (!pending || pending.operationId !== input.operationId) return fail('operation_mismatch', '没有属于该操作的进行中合并', { worktreePath: owned.path });
  const expectedHead = input.expectedHeadOid?.toLowerCase();
  const expectedMergeHead = input.expectedMergeHeadOid?.toLowerCase();
  if (owned.head !== expectedHead || pending.headOid !== expectedHead) return fail('head_mismatch', '整合 HEAD 已变化', { worktreePath: owned.path });
  const mergeHead = await mergeHeadOid(owned.path);
  if (!mergeHead) return fail('no_merge_in_progress', '没有进行中的合并 (MERGE_HEAD 缺失)', { worktreePath: owned.path });
  if (mergeHead !== expectedMergeHead || pending.mergeHeadOid !== expectedMergeHead) return fail('merge_head_mismatch', 'MERGE_HEAD 与预期不符', { worktreePath: owned.path });
  return { owned, pending };
}

const CONFLICT_MARKER = /^(<{7}|>{7})(?: |$)/m;

export async function continueIntegrationMerge(input: IntegrationHandle & {
  operationId: string;
  expectedHeadOid: string;
  expectedMergeHeadOid: string;
  resolvedFiles: string[];
}): Promise<{ ok: true; status: 'merged'; worktreePath: string; headOid: string } | IntegrationFailure> {
  const loc = await locate(input);
  if ('ok' in loc) return loc;
  return guard(lockedOn(loc, [], async () => {
    const reconciled = await verifyOwnedReconciled(loc);
    if ('ok' in reconciled) return reconciled;
    if (reconciled.outcome === 'merged' && reconciled.operationId === input.operationId) {
      return { ok: true as const, status: 'merged' as const, worktreePath: reconciled.owned.path, headOid: reconciled.owned.head };
    }
    if (reconciled.outcome === 'aborted' && reconciled.operationId === input.operationId) {
      // Undone outside the engine: never degrade into a plain commit.
      return fail('no_merge_in_progress', '合并已在外部中止，没有可继续的合并', { worktreePath: reconciled.owned.path });
    }
    const verified = await verifyPendingMerge(reconciled.owned, input);
    if ('ok' in verified) return verified;
    const { owned, pending } = verified;
    const cwd = owned.path;
    const resolved: string[] = [];
    for (const raw of input.resolvedFiles ?? []) {
      const rel = validateRepoRelativePath(raw, cwd);
      if (!rel) return fail('invalid_input', `无效的文件路径: ${raw}`);
      if (!pending.conflictFiles.includes(rel)) return fail('invalid_input', `不是本次合并的冲突文件: ${rel}`);
      if (!resolved.includes(rel)) resolved.push(rel);
    }
    const unmerged = await unmergedPaths(cwd);
    if (!unmerged) return fail('unknown', '无法读取未解决文件');
    const remaining = unmerged.filter((path) => !resolved.includes(path));
    if (remaining.length) return fail('unmerged_paths', '仍有未解决的冲突文件', { worktreePath: cwd, paths: remaining });
    // Every conflicted file, not just the ones named, must be free of markers before the commit.
    for (const rel of pending.conflictFiles) {
      const full = join(cwd, rel);
      const st = await lstat(full).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : undefined));
      if (st === undefined) return fail('unknown', `无法读取 ${rel}`, { worktreePath: cwd, paths: [rel] });
      if (!st || !st.isFile()) continue; // Deleted, or replaced by a directory / link: no text to scan.
      const content = await readFile(full, 'utf8').catch(() => null);
      if (content === null) return fail('unknown', `无法读取 ${rel}`, { worktreePath: cwd, paths: [rel] });
      if (CONFLICT_MARKER.test(content)) return fail('unresolved_markers', `${rel} 仍包含冲突标记`, { worktreePath: cwd, paths: [rel] });
    }
    // Only the merge's own paths may be in the commit or left modified; anything else is an external write.
    const [staged, unstaged] = await Promise.all([
      nulList(cwd, ['diff', '--cached', '--name-only', '-z', 'HEAD']),
      nulList(cwd, ['diff', '--name-only', '-z']),
    ]);
    if (!staged || !unstaged) return fail('unknown', '无法读取整合工作树状态', { worktreePath: cwd });
    const allowed = new Set(pending.touched);
    const external = [...new Set([...staged, ...unstaged])].filter((path) => !allowed.has(path));
    if (external.length) return fail('external_changes', '发现合并之外的修改，已停止提交', { worktreePath: cwd, paths: external });
    // Files Git merged cleanly must still hold exactly the merge result, in the index and on disk.
    const cleanBlobs = pending.cleanTouchedBlobs ?? {};
    const cleanPaths = Object.keys(cleanBlobs);
    const cleanDrift = async (): Promise<string[] | null> => {
      const [current, onDisk] = await Promise.all([indexBlobs(cwd, cleanPaths), nulList(cwd, ['diff', '--name-only', '-z'])]);
      if (!current || !onDisk) return null;
      return cleanPaths.filter((path) => current[path] !== cleanBlobs[path] || onDisk.includes(path));
    };
    const drifted = await cleanDrift();
    if (!drifted) return fail('unknown', '无法核对自动合并的文件', { worktreePath: cwd });
    if (drifted.length) return fail('external_changes', '自动合并的文件被改动，已停止提交', { worktreePath: cwd, paths: drifted });
    if (resolved.length) {
      const added = await runGitCommand(['--literal-pathspecs', 'add', '-A', '--', ...resolved], { cwd });
      if (added.exitCode !== 0) return fail('git_failed', safeGitError(added.stderr || '暂存解决结果失败'), { worktreePath: cwd });
    }
    const after = await unmergedPaths(cwd);
    if (!after || after.length) return fail('unmerged_paths', '仍有未解决的冲突文件', { worktreePath: cwd, paths: after ?? [] });
    const stagedAfter = await nulList(cwd, ['diff', '--cached', '--name-only', '-z', 'HEAD']);
    const strayAfter = stagedAfter ? stagedAfter.filter((path) => !allowed.has(path)) : null;
    if (!strayAfter || strayAfter.length) return fail('external_changes', '暂存区出现合并之外的修改，已停止提交', { worktreePath: cwd, paths: strayAfter ?? [] });
    const driftedAfter = await cleanDrift();
    if (!driftedAfter || driftedAfter.length) return fail('external_changes', '自动合并的文件被改动，已停止提交', { worktreePath: cwd, paths: driftedAfter ?? [] });
    if (await mergeHeadOid(cwd) !== pending.mergeHeadOid) return fail('merge_head_mismatch', 'MERGE_HEAD 已变化', { worktreePath: cwd });
    const commit = await runGitCommand(['commit', '--no-edit'], { cwd, timeoutMs: 120_000 });
    const now = await headOid(cwd);
    if (commit.exitCode !== 0 || !now || now === pending.headOid) {
      return fail(/hook/i.test(commit.stderr) ? 'hook_failed' : 'git_failed', safeGitError(commit.stderr || commit.stdout || '完成合并失败'), { worktreePath: cwd });
    }
    const parents = await parentsOf(cwd, now);
    if (!parents || parents.length !== 2 || parents[0] !== pending.headOid || parents[1] !== pending.mergeHeadOid) {
      return fail('unknown', '合并提交与预期不符，请核对', { worktreePath: cwd });
    }
    await writeMarker(cwd, { ...owned.marker, pendingMerge: null });
    return { ok: true as const, status: 'merged' as const, worktreePath: cwd, headOid: now };
  }));
}


export async function abortIntegrationMerge(input: IntegrationHandle & {
  operationId: string;
  expectedHeadOid: string;
  expectedMergeHeadOid: string;
}): Promise<{ ok: true; status: 'aborted'; worktreePath: string; headOid: string } | IntegrationFailure> {
  const loc = await locate(input);
  if ('ok' in loc) return loc;
  return guard(lockedOn(loc, [], async () => {
    const reconciled = await verifyOwnedReconciled(loc);
    if ('ok' in reconciled) return reconciled;
    if (reconciled.operationId === input.operationId) {
      const { owned } = reconciled;
      if (reconciled.outcome === 'aborted' && owned.head === input.expectedHeadOid?.toLowerCase()) {
        return { ok: true as const, status: 'aborted' as const, worktreePath: owned.path, headOid: owned.head };
      }
      if (reconciled.outcome === 'merged') return fail('head_mismatch', '该合并已经完成，无法中止', { worktreePath: owned.path, headOid: owned.head });
    }
    const verified = await verifyPendingMerge(reconciled.owned, input);
    if ('ok' in verified) return verified;
    const { owned, pending } = verified;
    const cwd = owned.path;
    const changed = await nulList(cwd, ['diff', '--name-only', '-z', 'HEAD']);
    if (!changed) return fail('unknown', '无法读取整合工作树状态', { worktreePath: cwd });
    const external = changed.filter((path) => !pending.touched.includes(path));
    if (external.length) return fail('external_changes', '发现合并之外的修改，已保留现场', { worktreePath: cwd, paths: external });
    const res = await runGitCommand(['merge', '--abort'], { cwd, timeoutMs: 60_000 });
    const now = await headOid(cwd);
    if (res.exitCode !== 0 || now !== pending.headOid || await mergeHeadOid(cwd)) {
      return fail('unknown', safeGitError(res.stderr || '中止合并的结果未知，请核对'), { worktreePath: cwd });
    }
    await writeMarker(cwd, { ...owned.marker, pendingMerge: null });
    return { ok: true as const, status: 'aborted' as const, worktreePath: cwd, headOid: now };
  }));
}

/** `status --porcelain=v1 -z` tokens split into ignored (`!!`) entries and everything else. */
function splitStatus(tokens: string[]): { dirty: string[]; ignored: string[] } {
  const dirty: string[] = [];
  const ignored: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const code = token.slice(0, 2);
    const path = token.slice(3).replace(/\/$/, '');
    if (code === '!!') ignored.push(path);
    else {
      dirty.push(path);
      if (code[0] === 'R' || code[0] === 'C') i += 1;
    }
  }
  return { dirty, ignored };
}

/** Same path, or one is a directory containing the other (an ignored `build/` vs incoming `build/x`). */
function pathsCollide(a: string, b: string): boolean {
  const fold = (v: string) => (process.platform === 'win32' || process.platform === 'darwin' ? v.toLowerCase() : v);
  const x = fold(a);
  const y = fold(b);
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
}

/** A missing, throwing or non-false probe counts as busy: nobody can vouch that the checkout is idle. */
async function checkoutBusy(probe: ((path: string) => boolean | Promise<boolean>) | undefined, path: string): Promise<boolean> {
  try { return !probe || await probe(path) !== false; } catch { return true; }
}

/** Local work in `checkout` that moving it between the two commits would touch; null when it cannot be read. */
async function localConflicts(checkout: string, from: string, to: string): Promise<{ dirty: string[]; edited: string[]; ignored: string[] } | null> {
  // Collapsed directory entries (`node_modules/`) keep large ignored trees to one line each.
  const status = await nulList(checkout, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=traditional']);
  if (!status) return null;
  const { dirty, ignored } = splitStatus(status);
  if (!dirty.length && !ignored.length) return { dirty, edited: [], ignored: [] };
  const incoming = await nulList(checkout, ['diff', '--name-only', '--no-renames', '-z', from, to]);
  if (!incoming) return null;
  const touched = (paths: string[]) => paths.filter((path) => incoming.some((file) => pathsCollide(path, file)));
  return { dirty, edited: touched(dirty), ignored: touched(ignored) };
}

export async function finalizeIntegrationTarget(input: IntegrationHandle & {
  /** The integration HEAD the coordinator / agent verified. */
  verifiedHeadOid: string;
  targetBranch: string;
  expectedTargetOid: string;
  /** Reports whether a worktree checking out the target is occupied (agent, terminal, setup). Missing, throwing, or non-false counts as busy. */
  isWorktreeBusy?: (path: string) => boolean | Promise<boolean>;
  /** The person's own click: their local changes may stay as long as no incoming file touches them. */
  allowUnrelatedChanges?: boolean;
}): Promise<{ ok: true; status: 'finalized'; targetOid: string; updatedWorktree: string | null } | IntegrationFailure> {
  const target = validateGitRefName(input.targetBranch);
  if (!target || target.startsWith('refs/')) return fail('invalid_input', '无效的目标分支');
  if (!FULL_GIT_OID.test(input.verifiedHeadOid ?? '') || !FULL_GIT_OID.test(input.expectedTargetOid ?? '')) return fail('invalid_input', '必须提供完整 OID');
  const verifiedHead = input.verifiedHeadOid.toLowerCase();
  const expectedTarget = input.expectedTargetOid.toLowerCase();
  const loc = await locate(input);
  if ('ok' in loc) return loc;
  const before = await listGitWorktrees(loc.mainRoot);
  if (!before.ok) return fail('unknown', before.error);
  const holders = before.worktrees.filter((wt) => wt.branchRef === `refs/heads/${target}`).map((wt) => wt.path);
  return guard(lockedOn(loc, holders, async () => {
    const reconciled = await verifyOwnedReconciled(loc);
    if ('ok' in reconciled) return reconciled;
    const { owned } = reconciled;
    const ops = await inProgressGitOperations(owned.path);
    if (!ops) return fail('unknown', '无法检查整合工作树');
    if (owned.marker.pendingMerge || ops.length) return fail('merge_in_progress', '整合工作树有未完成的合并');
    if (owned.head !== verifiedHead) return fail('head_mismatch', '整合 HEAD 与已验证的提交不一致');
    const current = await resolveBranchRefOid(loc.mainRoot, target);
    if (current?.toLowerCase() !== expectedTarget) return fail('target_moved', '目标分支已移动，请回到整合树更新并重新验证');
    const ff = await isAncestor(loc.mainRoot, expectedTarget, verifiedHead);
    if (ff !== true) return fail(ff === null ? 'unknown' : 'not_fast_forward', '目标无法快进到整合结果');
    const now = await listGitWorktrees(loc.mainRoot);
    if (!now.ok) return fail('unknown', now.error);
    const checkouts = now.worktrees.filter((wt) => wt.branchRef === `refs/heads/${target}`);
    if (checkouts.length !== holders.length || checkouts.some((wt) => !holders.some((p) => samePath(p, wt.path)))) {
      return fail('target_busy', '目标分支的检出位置已变化，请重试');
    }
    if (checkouts.length > 1) return fail('target_busy', '目标分支被多个工作树检出');
    const checkout = checkouts[0];
    if (checkout) {
      const busy = await checkoutBusy(input.isWorktreeBusy, checkout.path);
      const wtOps = await inProgressGitOperations(checkout.path);
      if (busy || !wtOps || wtOps.length) return fail('target_busy', '目标工作树正在使用中', { worktreePath: checkout.path });
      const local = await localConflicts(checkout.path, expectedTarget, verifiedHead);
      if (!local) return fail('unknown', '无法读取目标工作树状态', { worktreePath: checkout.path });
      if (local.dirty.length && !input.allowUnrelatedChanges) return fail('target_dirty', '目标工作树有未提交的修改', { worktreePath: checkout.path, paths: local.dirty });
      if (local.edited.length) return fail('target_dirty', '目标工作树里你未提交的修改和要合入的文件重叠', { worktreePath: checkout.path, paths: local.edited });
      if (local.ignored.length) return fail('target_dirty', '目标工作树的忽略文件会被更新覆盖，已拒绝', { worktreePath: checkout.path, paths: local.ignored });
      const sym = await runGitCommand(['symbolic-ref', '--quiet', 'HEAD'], { cwd: checkout.path, readOnly: true });
      if (sym.stdout.trim() !== `refs/heads/${target}` || await headOid(checkout.path) !== expectedTarget) {
        return fail('target_moved', '目标工作树已切换或移动');
      }
      const res = await runGitCommand(['merge', '--ff-only', '--no-edit', verifiedHead], { cwd: checkout.path, timeoutMs: 120_000 });
      if (res.exitCode !== 0) return fail('git_failed', safeGitError(res.stderr || '快进目标失败'), { worktreePath: checkout.path });
    } else {
      const res = await runGitCommand(['update-ref', '-m', `aha: finalize ${loc.branch}`, `refs/heads/${target}`, verifiedHead, expectedTarget], { cwd: loc.mainRoot });
      if (res.exitCode !== 0) return fail('target_moved', safeGitError(res.stderr || '目标分支已移动'));
    }
    const after = await resolveBranchRefOid(loc.mainRoot, target);
    if (after?.toLowerCase() !== verifiedHead) return fail('unknown', '目标更新结果未知，请核对');
    if (checkout) gitChanged(checkout.path, loc.repo.commonDir);
    return { ok: true as const, status: 'finalized' as const, targetOid: verifiedHead, updatedWorktree: checkout?.path ?? null };
  }));
}

/**
 * Takes one finished delivery back: the target returns to where it was before. Refused once the target moved on
 * or its remote branch already has the commits. Unstaged local changes in the checkout stay; `reset --keep` would
 * drop what is staged, so staged changes refuse, as do changes to the same files.
 */
export async function undoIntegrationTarget(input: {
  cwd: string; targetBranch: string; beforeOid: string; afterOid: string;
  isWorktreeBusy?: (path: string) => boolean | Promise<boolean>;
}): Promise<{ ok: true; targetOid: string; updatedWorktree: string | null } | IntegrationFailure> {
  const target = validateGitRefName(input.targetBranch);
  if (!target || target.startsWith('refs/')) return fail('invalid_input', '无效的目标分支');
  if (!FULL_GIT_OID.test(input.beforeOid ?? '') || !FULL_GIT_OID.test(input.afterOid ?? '')) return fail('invalid_input', '必须提供完整 OID');
  const before = input.beforeOid.toLowerCase();
  const after = input.afterOid.toLowerCase();
  const repo = await bindRepository(input.cwd);
  if ('ok' in repo) return fail('not_repo', repo.error);
  const ref = `refs/heads/${target}`;
  const holdersOf = async () => {
    const listed = await listGitWorktrees(repo.rootPath);
    return listed.ok ? listed.worktrees.filter((wt) => wt.branchRef === ref).map((wt) => wt.path) : null;
  };
  const holders = await holdersOf();
  if (!holders) return fail('unknown', '无法读取工作树列表');
  return guard(withGitLocks(repo.commonDir, holders, async () => {
    if ((await resolveBranchRefOid(repo.rootPath, target))?.toLowerCase() !== after) return fail('target_moved', `${target} 在合入之后又有变化，不能自动撤销`);
    if (await isAncestor(repo.rootPath, before, after) !== true) return fail('unknown', '无法确认合入前的版本');
    const remote = await runGitCommand(['for-each-ref', '--format=%(refname:short)', '--contains', after, `refs/remotes/*/${target}`], { cwd: repo.rootPath, readOnly: true });
    if (remote.exitCode !== 0) return fail('unknown', '无法确认是否已经推送');
    if (remote.stdout.trim()) return fail('already_pushed', `这次合入已经推送到 ${remote.stdout.trim().split('\n')[0]}，只撤销本地会让两边不一致。请用 git revert 撤销`);
    const now = await holdersOf();
    if (!now || now.length !== holders.length || now.some((path) => !holders.some((held) => samePath(held, path)))) return fail('target_busy', '目标分支的检出位置已变化，请重试');
    if (now.length > 1) return fail('target_busy', '目标分支被多个工作树检出');
    const checkout = now[0] ?? null;
    if (checkout) {
      if (await checkoutBusy(input.isWorktreeBusy, checkout)) return fail('target_busy', '目标工作树正在使用中', { worktreePath: checkout });
      const ops = await inProgressGitOperations(checkout);
      if (!ops || ops.length) return fail('target_busy', '目标工作树有未完成的 Git 操作', { worktreePath: checkout });
      const local = await localConflicts(checkout, after, before);
      const staged = await nulList(checkout, ['diff', '--cached', '--ita-visible-in-index', '--name-only', '-z']);
      if (!local || !staged) return fail('unknown', '无法读取目标工作树状态', { worktreePath: checkout });
      if (local.edited.length) return fail('target_dirty', '目标工作树里你未提交的修改和要撤销的文件重叠', { worktreePath: checkout, paths: local.edited });
      if (local.ignored.length) return fail('target_dirty', '目标工作树的忽略文件会被撤销覆盖', { worktreePath: checkout, paths: local.ignored });
      if (staged.length) return fail('target_dirty', '目标工作树里有已暂存的修改，撤销会丢掉暂存状态，请先提交或取消暂存', { worktreePath: checkout, paths: staged });
      const res = await runGitCommand(['reset', '--keep', before], { cwd: checkout, timeoutMs: 120_000 });
      if (res.exitCode !== 0) return fail('git_failed', safeGitError(res.stderr || '撤销失败'), { worktreePath: checkout });
    } else {
      const res = await runGitCommand(['update-ref', '-m', 'aha: undo delivery', ref, before, after], { cwd: repo.rootPath });
      if (res.exitCode !== 0) return fail('target_moved', safeGitError(res.stderr || '目标分支已移动'));
    }
    if ((await resolveBranchRefOid(repo.rootPath, target))?.toLowerCase() !== before) return fail('unknown', '撤销结果未知，请核对');
    if (checkout) gitChanged(checkout, repo.commonDir);
    return { ok: true as const, targetOid: before, updatedWorktree: checkout };
  }));
}
