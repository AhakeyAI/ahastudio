import { lstat, readdir, realpath, rmdir, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { FULL_GIT_OID, resolveBranchRefOid, runGitCommand, validateGitRefName } from './git-exec.js';
import { gitWrite, inspectGitRepo, listGitWorktrees } from './git-service.js';
import { gitChanged, gitError, isSetupReserved, safeGitError, withGitLocks } from './git-lock.js';
import { repoIdentityOf } from './git-compare.js';

// M1 deletes only a local branch proved contained by the displayed current HEAD.
export function deleteMergedBranch(input: { cwd: string; identity: string; branch: string; oid: string }) {
  return gitWrite(input, true, async repo => {
    const cwd = repo.rootPath;
    const branch = validateGitRefName(input.branch);
    if (!branch || !repo.head || !repo.branch || branch === repo.branch) return gitError('不能删除当前分支或分离状态下的分支');
    const source = await resolveBranchRefOid(cwd, branch);
    if (!source || source !== input.oid) return gitError('待删除分支已变化');
    const proof = await runGitCommand(['--no-replace-objects', 'merge-base', '--is-ancestor', source, repo.head], { cwd, readOnly: true });
    if (proof.exitCode !== 0) return gitError('无法证明该分支已合入当前分支，已保留');
    const listed = await listGitWorktrees(cwd);
    if (!listed.ok || !listed.worktrees.length || listed.worktrees.some(w => w.branch === branch)) return gitError('工作树占用或状态未知');
    const head = await runGitCommand(['symbolic-ref', '--quiet', 'HEAD'], { cwd, readOnly: true });
    if (head.stdout.trim() !== 'refs/heads/' + repo.branch || await resolveBranchRefOid(cwd, repo.branch) !== repo.head) return gitError('目标分支已变化');
    // Compare both tips in one transaction; another Git client can move either ref.
    const result = await runGitCommand(['update-ref', '--no-deref', '--stdin'], {
      cwd, stdin: 'verify refs/heads/' + repo.branch + ' ' + repo.head + '\ndelete refs/heads/' + branch + ' ' + source + '\n',
    });
    return result.exitCode === 0 ? { ok: true as const } : gitError(result.stderr || '分支删除失败');
  });
}

// ---------------------------------------------------------------- unified cleanup proof (M2)

/**
 * One cleanup rule for every automatic entrypoint (GitCleanup, Swarm member cleanup, Workstream
 * archive, runner reclaim, orphan branches). Anything unknown keeps the object with a reason. A
 * branch is deletable only when its tip is contained by the explicit delivery target, or it has no
 * commits since its assignment base; being pushed, a clean tree, task completion, or a temporary
 * integration merge never suffices.
 */

export type ContainmentProof =
  | { proven: true; via: 'contained'; tipOid: string; targetRef: string; targetOid: string }
  | { proven: true; via: 'no-unique-commits'; tipOid: string; baseCommit: string }
  | { proven: true; via: 'merged-pull-request'; tipOid: string; url: string }
  | { proven: false; code: 'target_missing' | 'target_moved' | 'not_contained' | 'own_upstream' | 'invalid_input' | 'unknown'; reason: string };

/**
 * A pull request the caller just read as merged, from this repository. Squash and rebase merges leave new commits
 * in the target, so ancestry cannot show them; this module never asks the network itself.
 */
export interface MergedPullRequest {
  url: string;
  number: number;
  baseBranch: string;
  /** What the branch was at when it was merged. */
  headOid: string;
}

function fullTargetRef(ref: string): string | null {
  const trimmed = ref.trim();
  if (trimmed.startsWith('refs/heads/') || trimmed.startsWith('refs/remotes/')) {
    return validateGitRefName(trimmed) ? trimmed : null;
  }
  const valid = validateGitRefName(trimmed);
  return valid && !valid.startsWith('refs/') ? `refs/heads/${valid}` : null;
}

async function refOid(cwd: string, fullRef: string): Promise<string | null> {
  const res = await runGitCommand(['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', `${fullRef}^{commit}`], { cwd, readOnly: true }).catch(() => null);
  const oid = res && res.exitCode === 0 ? res.stdout.trim().toLowerCase() : '';
  return FULL_GIT_OID.test(oid) ? oid : null;
}

async function ancestor(cwd: string, a: string, b: string): Promise<boolean | null> {
  const res = await runGitCommand(['--no-replace-objects', 'merge-base', '--is-ancestor', a, b], { cwd, readOnly: true }).catch(() => null);
  return !res ? null : res.exitCode === 0 ? true : res.exitCode === 1 ? false : null;
}

async function symbolicFull(cwd: string, rev: string): Promise<string | null> {
  const res = await runGitCommand(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', rev], { cwd, readOnly: true }).catch(() => null);
  const ref = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return ref.startsWith('refs/') ? ref : null;
}

/**
 * Refs that only show where the branch itself was pushed: never a delivery target. `@{push}` and
 * `@{upstream}` take the short branch name (`aha/t@{push}`; Git rejects `refs/heads/aha/t@{push}`).
 * The upstream counts only when it is the push destination or carries the branch's own name: a
 * branch started from `origin/main` tracks it, and `origin/main` may well be the real target.
 */
async function ownRefs(cwd: string, branch: string): Promise<{ exact: Set<string>; remotePattern: RegExp }> {
  const exact = new Set<string>([`refs/heads/${branch}`]);
  const push = await symbolicFull(cwd, `${branch}@{push}`);
  if (push) exact.add(push);
  const upstream = await symbolicFull(cwd, `${branch}@{upstream}`);
  if (upstream && (upstream === push || upstream.endsWith(`/${branch}`))) exact.add(upstream);
  const escaped = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { exact, remotePattern: new RegExp(`^refs/remotes/[^/]+/${escaped}$`) };
}

/** Whether some ref other than `refs/heads/<excluded>` contains `oid` (null when unknown). */
async function reachableFromOtherRef(cwd: string, oid: string, excluded: string | null): Promise<boolean | null> {
  const res = await runGitCommand(['--no-replace-objects', 'for-each-ref', '--contains', oid, '--format=%(refname)'], { cwd, readOnly: true }).catch(() => null);
  if (!res || res.exitCode !== 0 || res.truncated) return null;
  return res.stdout.split(/\r?\n/).some((ref) => ref && ref !== (excluded ? `refs/heads/${excluded}` : ''));
}

export async function proveBranchContainedByTarget(input: {
  cwd: string;
  tipOid: string;
  /** The branch being proved; its own ref, upstream and push refs never count as the target. */
  sourceBranch?: string | null;
  /** The explicit delivery target (`main`, `refs/heads/main`, `refs/remotes/origin/main`); never the branch's own upstream. */
  targetRef?: string | null;
  expectedTargetOid?: string | null;
  /** Assignment base commit: a tip that is an ancestor of it has no unique work. */
  baseCommit?: string | null;
  mergedPullRequest?: MergedPullRequest | null;
}): Promise<ContainmentProof> {
  const tip = input.tipOid?.toLowerCase();
  if (!tip || !FULL_GIT_OID.test(tip)) return { proven: false, code: 'invalid_input', reason: '分支顶端必须是完整 OID' };
  let failure: ContainmentProof = { proven: false, code: 'target_missing', reason: '没有指定交付目标' };
  const source = input.sourceBranch ? validateGitRefName(input.sourceBranch) : null;
  if (input.sourceBranch && !source) return { proven: false, code: 'invalid_input', reason: '分支名无效' };
  if (input.targetRef) {
    const ref = fullTargetRef(input.targetRef);
    const own = ref && source ? await ownRefs(input.cwd, source) : null;
    const targetOid = ref ? await refOid(input.cwd, ref) : null;
    if (ref && own && (own.exact.has(ref) || own.remotePattern.test(ref))) {
      failure = { proven: false, code: 'own_upstream', reason: '分支自己的推送目标或 upstream 不能作为交付目标' };
    } else if (!ref || !targetOid) {
      failure = { proven: false, code: 'target_missing', reason: '交付目标不存在' };
    } else if (input.expectedTargetOid && input.expectedTargetOid.toLowerCase() !== targetOid) {
      failure = { proven: false, code: 'target_moved', reason: '交付目标已移动' };
    } else {
      const contained = await ancestor(input.cwd, tip, targetOid);
      if (contained) return { proven: true, via: 'contained', tipOid: tip, targetRef: ref, targetOid };
      failure = contained === null
        ? { proven: false, code: 'unknown', reason: '无法判断是否已合入交付目标' }
        : { proven: false, code: 'not_contained', reason: '分支有未合入交付目标的提交' };
      const pr = input.mergedPullRequest;
      if (pr && ref === `refs/heads/${pr.baseBranch}`) {
        // Exactly what was merged: one commit more and the branch holds work nobody took.
        if (pr.headOid.toLowerCase() === tip) return { proven: true, via: 'merged-pull-request', tipOid: tip, url: pr.url };
        failure = { ...failure, reason: `PR #${pr.number} 已合入，但分支和合入时的提交不同` };
      }
    }
  }
  const base = input.baseCommit?.toLowerCase();
  if (base && FULL_GIT_OID.test(base)) {
    const noUnique = await ancestor(input.cwd, tip, base);
    if (noUnique === null) return { proven: false, code: 'unknown', reason: '无法核对分配起点' };
    if (noUnique) {
      // The base itself must survive through another ref, or the commits go with the branch.
      const kept = await reachableFromOtherRef(input.cwd, base, source);
      if (kept) return { proven: true, via: 'no-unique-commits', tipOid: tip, baseCommit: base };
      return { proven: false, code: kept === null ? 'unknown' : 'not_contained', reason: '分配起点不再被其他引用包含' };
    }
  }
  return failure;
}

export interface WorktreeCleanupInput {
  /** Any directory of the repository (normally the main checkout). */
  repoPath: string;
  /** `repoIdentityOf(commonDir)` recorded at assignment; a mismatch keeps everything. */
  expectedRepoIdentity?: string | null;
  worktreePath: string;
  branch: string | null;
  ownsWorktree: boolean;
  ownsBranch: boolean;
  expectedBranchOid?: string | null;
  baseCommit?: string | null;
  deliveryTarget?: { ref: string; expectedOid?: string | null } | null;
  /** Proves the branch only; a detached worktree HEAD still needs the target or the base. */
  mergedPullRequest?: MergedPullRequest | null;
  /** Caller-known activity; `undefined`/`null` counts as unknown and keeps the worktree. */
  activity: {
    /** Agents using the directory, including members that inherited it as cwd. */
    users?: boolean | null;
    terminals?: boolean | null;
    setup?: boolean | null;
    gitWrite?: boolean | null;
    /** Paused or taken over by the person. */
    paused?: boolean | null;
  };
  /** The task created `node_modules` as a junction to the main checkout's `node_modules`. */
  nodeModulesJunction?: { created: boolean; expectedTarget: string } | null;
  /** Ignored repo-relative paths (a trailing `/` covers a directory) the task may discard. */
  disposableIgnored?: string[];
}

export interface CleanupDecision { allowed: boolean; reasons: string[] }

export interface WorktreeCleanupEvaluation {
  ok: true;
  repoIdentity: string;
  mainRoot: string;
  worktreePresent: boolean;
  worktree: CleanupDecision;
  branch: CleanupDecision & { tipOid: string | null; proof: ContainmentProof | null };
  /** Verified task-created junctions to unlink (never followed) before removing the directory. */
  junctions: string[];
}

const ACTIVITY_LABELS: Record<keyof WorktreeCleanupInput['activity'], string> = {
  users: '仍有使用者', terminals: '有活跃终端', setup: '正在初始化', gitWrite: '有进行中的 Git 写入', paused: '已暂停或被接管',
};
const MAX_WALK_ENTRIES = 200_000;
const IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG', 'index.lock'];

function samePathText(a: string, b: string) {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

async function sameDirectory(a: string, b: string) {
  if (samePathText(a, b)) return true;
  const [ra, rb] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return !!ra && !!rb && samePathText(ra, rb);
}

/** Links (symlinks, junctions) below `root`, never followed; null when the walk was incomplete. */
async function findLinks(root: string): Promise<string[] | null> {
  const links: string[] = [];
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) {
      if (++seen > MAX_WALK_ENTRIES) return null;
      const full = join(dir, entry.name);
      if (dir === root && entry.name === '.git') continue;
      if (entry.isSymbolicLink()) links.push(full);
      else if (entry.isDirectory()) {
        // Windows junctions can surface as directories through some APIs; lstat decides.
        const st = await lstat(full).catch(() => null);
        if (!st) return null;
        if (st.isSymbolicLink()) links.push(full);
        else stack.push(full);
      }
    }
  }
  return links;
}

async function inProgressOps(cwd: string): Promise<string[] | null> {
  const found: string[] = [];
  for (const name of IN_PROGRESS) {
    const res = await runGitCommand(['rev-parse', '--path-format=absolute', '--git-path', name], { cwd, readOnly: true }).catch(() => null);
    const path = res && res.exitCode === 0 ? res.stdout.trim() : '';
    if (!path) return null;
    const exists = await lstat(resolve(cwd, path)).then(() => true, (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : null));
    if (exists === null) return null;
    if (exists) found.push(name);
  }
  return found;
}

/** `git status --ignored` entries as `{ xy, path }`, or null. */
async function statusWithIgnored(cwd: string): Promise<{ xy: string; path: string }[] | null> {
  const res = await runGitCommand(['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z', '--ignored', '-unormal', '--no-renames'], { cwd, readOnly: true }).catch(() => null);
  if (!res || res.exitCode !== 0 || res.truncated) return null;
  return res.stdout.split('\0').filter(Boolean).map((line) => ({ xy: line.slice(0, 2), path: line.slice(3) }));
}

function relFrom(root: string, full: string) {
  return relative(root, full).split(sep).join('/');
}

async function evaluateInside(input: WorktreeCleanupInput, repo: { rootPath: string; commonDir: string }): Promise<WorktreeCleanupEvaluation | { ok: false; error: string }> {
  const identity = await repoIdentityOf(repo.commonDir);
  const listed = await listGitWorktrees(repo.rootPath);
  if (!listed.ok) return { ok: false, error: listed.error };
  const main = listed.worktrees.find((wt) => wt.isMainWorktree);
  if (!main) return { ok: false, error: '无法确定主工作区' };
  const wtReasons: string[] = [];
  const branchReasons: string[] = [];
  const junctions: string[] = [];
  if (input.expectedRepoIdentity && input.expectedRepoIdentity !== identity) {
    const reasons = ['仓库身份不一致'];
    return { ok: true, repoIdentity: identity, mainRoot: main.path, worktreePresent: false, junctions, worktree: { allowed: false, reasons }, branch: { allowed: false, reasons, tipOid: null, proof: null } };
  }

  let entry = null;
  for (const wt of listed.worktrees) if (await sameDirectory(wt.path, input.worktreePath)) { entry = wt; break; }
  const onDisk = await lstat(input.worktreePath).then(() => true, () => false);
  const present = !!entry;
  const branch = input.branch ? validateGitRefName(input.branch) : null;

  if (!present) {
    wtReasons.push(onDisk ? '目录存在但不是该仓库注册的工作树' : '工作树已不存在');
  } else {
    if (entry!.isMainWorktree) wtReasons.push('不能删除主工作区');
    if (!input.ownsWorktree) wtReasons.push('工作树不归本任务所有');
    if (entry!.locked) wtReasons.push('工作树已锁定');
    if (branch && entry!.branchRef !== `refs/heads/${branch}`) wtReasons.push('工作树当前分支与记录不一致');
    if (!branch && !entry!.detached) wtReasons.push('工作树分支未记录');
    if (input.expectedBranchOid && entry!.head.toLowerCase() !== input.expectedBranchOid.toLowerCase()) wtReasons.push('工作树 HEAD 已变化');
    for (const key of Object.keys(ACTIVITY_LABELS) as (keyof typeof ACTIVITY_LABELS)[]) {
      const value = input.activity?.[key];
      if (value === true) wtReasons.push(ACTIVITY_LABELS[key]);
      else if (value !== false) wtReasons.push(`无法确认：${ACTIVITY_LABELS[key]}`);
    }
    if (await isSetupReserved(entry!.path)) wtReasons.push('正在初始化');
    const ops = await inProgressOps(entry!.path);
    if (!ops) wtReasons.push('无法检查进行中的 Git 操作');
    else if (ops.length) wtReasons.push('有进行中的 Git 操作：' + ops.join(', '));

    const status = await statusWithIgnored(entry!.path);
    const disposable = (input.disposableIgnored ?? []).map((p) => p.replace(/\\/g, '/'));
    const isDisposable = (p: string) => disposable.some((d) => (d.endsWith('/') ? p === d || p.startsWith(d) : p === d));
    // The link walk reads every directory: skip it when the worktree is kept anyway (a plain change, not a link).
    let keptAnyway = wtReasons.length > 0 || !status;
    for (const s of status ?? []) {
      if (keptAnyway) break;
      if (s.path === 'node_modules' || s.path === 'node_modules/' || (s.xy === '!!' && isDisposable(s.path))) continue;
      keptAnyway = await lstat(resolve(entry!.path, s.path)).then((st) => !st.isSymbolicLink(), () => false);
    }
    const links = keptAnyway ? [] : await findLinks(entry!.path);
    let verifiedJunction: string | null = null;
    if (!links) wtReasons.push('无法完整检查目录链接');
    else {
      for (const link of links) {
        const rel = relFrom(entry!.path, link);
        const nm = input.nodeModulesJunction;
        if (rel === 'node_modules' && nm?.created && nm.expectedTarget) {
          const [target, expected] = await Promise.all([realpath(link).catch(() => null), realpath(nm.expectedTarget).catch(() => null)]);
          if (target && expected && samePathText(target, expected) && !samePathText(target, entry!.path)) {
            verifiedJunction = link;
            junctions.push(link);
            continue;
          }
        }
        wtReasons.push(`未知的目录链接：${rel}`);
      }
    }
    if (!status) wtReasons.push('无法读取工作树状态');
    else {
      const isJunction = (p: string) => verifiedJunction !== null && (p === 'node_modules' || p === 'node_modules/');
      const changed = status.filter((s) => s.xy !== '!!' && !(s.xy === '??' && isJunction(s.path)));
      if (changed.length) wtReasons.push(`有未提交或未跟踪的文件（${changed.length}）`);
      const ignored = status.filter((s) => s.xy === '!!' && !isJunction(s.path) && !isDisposable(s.path));
      if (ignored.length) wtReasons.push('有被忽略的本地文件：' + ignored.slice(0, 5).map((s) => s.path).join(', '));
    }
    // Removing the directory drops its HEAD and reflog: a detached HEAD, or one that is not the
    // recorded branch tip, must be reachable from the delivery target or the assignment base.
    const head = entry!.head.toLowerCase();
    const branchTip = branch ? (await resolveBranchRefOid(repo.rootPath, branch))?.toLowerCase() ?? null : null;
    const heldByBranch = !!branch && entry!.branchRef === `refs/heads/${branch}` && branchTip === head;
    if (!heldByBranch) {
      if (!FULL_GIT_OID.test(head)) wtReasons.push('无法读取工作树 HEAD');
      else {
        const headProof = await proveBranchContainedByTarget({
          cwd: repo.rootPath, tipOid: head, sourceBranch: branch, targetRef: input.deliveryTarget?.ref ?? null,
          expectedTargetOid: input.deliveryTarget?.expectedOid ?? null, baseCommit: input.baseCommit ?? null,
        });
        if (!headProof.proven) wtReasons.push('工作树 HEAD 的提交未被交付目标或分配起点包含：' + headProof.reason);
      }
    }
  }
  const worktreeAllowed = present && wtReasons.length === 0;

  let tipOid: string | null = null;
  let proof: ContainmentProof | null = null;
  if (!input.branch) branchReasons.push('没有记录分支');
  else if (!branch) branchReasons.push('分支名无效');
  else {
    if (!input.ownsBranch) branchReasons.push('分支不归本任务所有');
    tipOid = await resolveBranchRefOid(repo.rootPath, branch);
    if (!tipOid) branchReasons.push('分支不存在');
    else {
      tipOid = tipOid.toLowerCase();
      if (input.expectedBranchOid && input.expectedBranchOid.toLowerCase() !== tipOid) branchReasons.push('分支已移动');
      const holders = listed.worktrees.filter((wt) => wt.branchRef === `refs/heads/${branch}`);
      const others = [];
      for (const wt of holders) if (!(entry && await sameDirectory(wt.path, entry.path))) others.push(wt);
      if (others.length) branchReasons.push('分支被其他工作树检出');
      if (present && entry!.branchRef === `refs/heads/${branch}` && !worktreeAllowed) branchReasons.push('分支所在工作树需保留');
      const targetShort = input.deliveryTarget?.ref ? fullTargetRef(input.deliveryTarget.ref) : null;
      if (targetShort === `refs/heads/${branch}`) branchReasons.push('分支就是交付目标');
      proof = await proveBranchContainedByTarget({
        cwd: repo.rootPath, tipOid, sourceBranch: branch, targetRef: input.deliveryTarget?.ref ?? null,
        expectedTargetOid: input.deliveryTarget?.expectedOid ?? null, baseCommit: input.baseCommit ?? null,
        mergedPullRequest: input.mergedPullRequest ?? null,
      });
      if (!proof.proven) branchReasons.push(proof.reason);
    }
  }
  return {
    ok: true,
    repoIdentity: identity,
    mainRoot: main.path,
    worktreePresent: present,
    junctions: worktreeAllowed ? junctions : [],
    worktree: { allowed: worktreeAllowed, reasons: wtReasons },
    branch: { allowed: branchReasons.length === 0, reasons: branchReasons, tipOid, proof },
  };
}

/** Read-only evaluation: what a cleanup would remove and why anything is kept. */
export async function evaluateWorktreeCleanup(input: WorktreeCleanupInput): Promise<WorktreeCleanupEvaluation | { ok: false; error: string }> {
  try {
    const repo = await inspectGitRepo(input.repoPath);
    if (!repo.ok || !repo.rootPath || !repo.commonDir) return { ok: false, error: '当前目录不是 Git 仓库' };
    return await evaluateInside(input, { rootPath: repo.rootPath, commonDir: repo.commonDir });
  } catch (error) {
    return { ok: false, error: safeGitError(error) };
  }
}

export interface SafeCleanupResult {
  ok: true;
  worktreeRemoved: boolean;
  branchDeleted: boolean;
  unlinkedJunctions: string[];
  /** Junctions re-created because the directory removal failed after they were unlinked. */
  restoredJunctions: string[];
  kept: { object: 'worktree' | 'branch'; reasons: string[] }[];
  evaluation: WorktreeCleanupEvaluation;
}

async function unlinkJunction(path: string): Promise<boolean> {
  const st = await lstat(path).catch(() => null);
  if (!st || !st.isSymbolicLink()) return false;
  // unlink / non-recursive rmdir remove the link itself and never touch its target.
  try { await unlink(path); } catch { try { await rmdir(path); } catch { return false; } }
  return !(await lstat(path).then(() => true, () => false));
}

/** Evaluates and acts under the repository + worktree locks; directory and branch are decided separately. */
export async function executeSafeCleanup(input: WorktreeCleanupInput): Promise<SafeCleanupResult | { ok: false; error: string }> {
  try {
    const repo = await inspectGitRepo(input.repoPath);
    if (!repo.ok || !repo.rootPath || !repo.commonDir) return { ok: false, error: '当前目录不是 Git 仓库' };
    const { rootPath, commonDir } = repo;
    return await withGitLocks(commonDir, [input.worktreePath], async () => {
      try {
        const evaluation = await evaluateInside(input, { rootPath, commonDir });
        if (!evaluation.ok) return evaluation;
        const kept: SafeCleanupResult['kept'] = [];
        const unlinked: string[] = [];
        const restored: string[] = [];
        let worktreeRemoved = false;
        if (evaluation.worktree.allowed) {
          const expected = input.nodeModulesJunction?.expectedTarget ?? null;
          let linksOk = true;
          for (const link of evaluation.junctions) {
            if (await unlinkJunction(link)) unlinked.push(link);
            else { linksOk = false; break; }
          }
          if (expected && unlinked.length && !(await stat(expected).then((s) => s.isDirectory(), () => false))) {
            linksOk = false;
          }
          let removeError: string | null = null;
          if (!linksOk) removeError = '无法安全解除 node_modules 链接';
          else {
            const res = await runGitCommand(['worktree', 'remove', '--', resolve(input.worktreePath)], { cwd: evaluation.mainRoot, timeoutMs: 60_000 });
            worktreeRemoved = res.exitCode === 0;
            if (!worktreeRemoved) removeError = safeGitError(res.stderr || '移除工作树失败');
          }
          if (removeError) {
            const reasons = [removeError];
            // The worktree survives: put back the dependency link we took away.
            for (const link of unlinked) {
              if (!expected || await lstat(link).then(() => true, () => false)) continue;
              if (!(await lstat(dirname(link)).then((s) => s.isDirectory(), () => false))) continue;
              try {
                await symlink(expected, link, 'junction');
                restored.push(link);
              } catch {
                reasons.push(`无法恢复 ${link} 链接`);
              }
            }
            kept.push({ object: 'worktree', reasons });
          }
        } else kept.push({ object: 'worktree', reasons: evaluation.worktree.reasons });

        let branchDeleted = false;
        const branch = input.branch ? validateGitRefName(input.branch) : null;
        const proof = evaluation.branch.proof;
        if (evaluation.branch.allowed && branch && evaluation.branch.tipOid && proof?.proven) {
          const listed = await listGitWorktrees(evaluation.mainRoot);
          if (!listed.ok || listed.worktrees.some((wt) => wt.branchRef === `refs/heads/${branch}`)) {
            kept.push({ object: 'branch', reasons: ['分支仍被工作树检出或状态未知'] });
          } else {
            const verify = proof.via === 'contained' ? `verify ${proof.targetRef} ${proof.targetOid}\n` : '';
            const res = await runGitCommand(['update-ref', '--no-deref', '--stdin'], {
              cwd: evaluation.mainRoot, stdin: `${verify}delete refs/heads/${branch} ${evaluation.branch.tipOid}\n`,
            });
            branchDeleted = res.exitCode === 0;
            if (!branchDeleted) kept.push({ object: 'branch', reasons: [safeGitError(res.stderr || '分支或目标已变化')] });
          }
        } else kept.push({ object: 'branch', reasons: evaluation.branch.reasons });
        return { ok: true as const, worktreeRemoved, branchDeleted, unlinkedJunctions: unlinked, restoredJunctions: restored, kept, evaluation };
      } finally {
        gitChanged(rootPath, commonDir);
      }
    });
  } catch (error) {
    return { ok: false, error: safeGitError(error) };
  }
}
