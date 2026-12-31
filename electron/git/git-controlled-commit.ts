import { realpathSync } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FULL_GIT_OID, runGitCommand, validateRepoRelativePath } from './git-exec.js';
import { gitChanged, safeGitError, withGitLocks } from './git-lock.js';
import { inspectGitRepo } from './git-service.js';
import { isAncestor, repoIdentityOf } from './git-compare.js';
import { inProgressGitOperations } from './git-merge.js';
import { parsePorcelainV1Status, type GitStatusFileEntry } from './porcelain-parser.js';

/**
 * Controlled commit for managed sub-agents (ADR D7.1): an explicit path list, verified
 * against a baseline taken at assignment, committed with hooks enabled. A refusal never touches the
 * index or the working tree; a hook failure leaves both exactly as the hook left them.
 */

const HASH_CHUNK = 100;
const MAX_BASELINE_ENTRIES = 20_000;
const MAX_SCAN_BYTES = 1024 * 1024;

export interface BaselineEntry {
  indexStatus: string;
  worktreeStatus: string;
  /** `hash-object --no-filters` of the working-tree file; null when missing or not a file. */
  blob: string | null;
}

export interface WorktreeBaseline {
  version: 1;
  worktreePath: string;
  /** `repoIdentityOf(commonDir)`: a baseline only ever vouches for the repository it was taken in. */
  repoIdentity: string;
  branch: string | null;
  headOid: string;
  capturedAt: string;
  /** Every path that differed from HEAD (tracked or untracked) when the agent was assigned. */
  entries: Record<string, BaselineEntry>;
  stagedPaths: string[];
  /** Paths produced by worktree setup; never agent output. */
  setupArtifacts: string[];
}

export type ControlledCommitCode =
  | 'invalid_input' | 'sensitive_path' | 'secret_content' | 'path_escape' | 'not_repo' | 'not_writer'
  | 'branch_mismatch' | 'head_mismatch' | 'operation_in_progress' | 'unrelated_staged' | 'partial_staging'
  | 'preexisting_change' | 'mixed_edit' | 'setup_artifact' | 'content_changed' | 'no_changes'
  | 'stage_mismatch' | 'baseline_mismatch' | 'hook_failed' | 'verify_failed' | 'unknown';

export interface ControlledCommitFailure {
  ok: false;
  code: ControlledCommitCode;
  error: string;
  paths?: string[];
  /** The index still holds the staged paths (hook failure or post-stage mismatch). */
  stagedPreserved?: boolean;
  commitOid?: string;
}

function fail(code: ControlledCommitCode, error: string, extra: Partial<ControlledCommitFailure> = {}): ControlledCommitFailure {
  return { ok: false, code, error, ...extra };
}

async function statusEntries(cwd: string): Promise<GitStatusFileEntry[] | null> {
  const res = await runGitCommand(['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '-z', '-uall', '--no-renames'], { cwd, readOnly: true }).catch(() => null);
  if (!res || res.exitCode !== 0 || res.truncated) return null;
  return parsePorcelainV1Status(res.stdout).entries;
}

async function hashFiles(cwd: string, paths: string[]): Promise<Map<string, string | null> | null> {
  const out = new Map<string, string | null>();
  const files: string[] = [];
  for (const path of paths) {
    const st = await lstat(join(cwd, path)).catch(() => null);
    if (st && (st.isFile() || st.isSymbolicLink())) files.push(path);
    else out.set(path, null);
  }
  for (let i = 0; i < files.length; i += HASH_CHUNK) {
    const chunk = files.slice(i, i + HASH_CHUNK);
    const res = await runGitCommand(['hash-object', '--no-filters', '--', ...chunk], { cwd, readOnly: true }).catch(() => null);
    if (!res || res.exitCode !== 0) return null;
    const oids = res.stdout.trim().split(/\r?\n/);
    if (oids.length !== chunk.length || !oids.every((oid) => FULL_GIT_OID.test(oid))) return null;
    chunk.forEach((path, index) => out.set(path, oids[index]!.toLowerCase()));
  }
  return out;
}

function samePath(a: string, b: string) {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

function sameCanonicalDir(a: string, b: string): boolean {
  return samePath(canonicalDir(a), canonicalDir(b));
}

async function sameDir(a: string, b: string) {
  if (samePath(a, b)) return true;
  const [ra, rb] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return !!ra && !!rb && samePath(ra, rb);
}

/**
 * Paths whose staged entry is not the verified content: the working file changed since it was
 * hashed (`--no-filters`), or the index blob is not the clean-filtered hash of that file.
 * Deletions must be absent from the index. Null when it could not be checked.
 */
async function stagedDrift(cwd: string, paths: string[], verified: Map<string, string | null>): Promise<string[] | null> {
  const now = await hashFiles(cwd, paths);
  if (!now) return null;
  const listed = await runGitCommand(['-c', 'core.quotePath=false', 'ls-files', '-s', '-z', '--', ...paths.map((p) => `:(literal)${p}`)], { cwd, readOnly: true }).catch(() => null);
  if (!listed || listed.exitCode !== 0 || listed.truncated) return null;
  const index = new Map<string, { mode: string; oid: string }>();
  for (const record of listed.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t(.+)$/s.exec(record);
    if (!match || match[3] !== '0') return null;
    index.set(match[4]!, { mode: match[1]!, oid: match[2]!.toLowerCase() });
  }
  const regular = paths.filter((p) => verified.get(p) && index.get(p)?.mode !== '120000');
  const filtered = new Map<string, string>();
  for (let i = 0; i < regular.length; i += HASH_CHUNK) {
    const chunk = regular.slice(i, i + HASH_CHUNK);
    const res = await runGitCommand(['hash-object', '--', ...chunk], { cwd, readOnly: true }).catch(() => null);
    if (!res || res.exitCode !== 0) return null;
    const oids = res.stdout.trim().split(/\r?\n/);
    if (oids.length !== chunk.length || !oids.every((oid) => FULL_GIT_OID.test(oid))) return null;
    chunk.forEach((p, n) => filtered.set(p, oids[n]!.toLowerCase()));
  }
  const drift: string[] = [];
  for (const p of paths) {
    const expected = verified.get(p) ?? null;
    const entry = index.get(p);
    if ((now.get(p) ?? null) !== expected) drift.push(p);
    else if (expected === null ? !!entry : !entry) drift.push(p);
    else if (entry && filtered.has(p) && filtered.get(p) !== entry.oid) drift.push(p);
  }
  return drift;
}

async function symbolicBranch(cwd: string): Promise<string | null> {
  const res = await runGitCommand(['symbolic-ref', '--quiet', 'HEAD'], { cwd, readOnly: true }).catch(() => null);
  const ref = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return ref.startsWith('refs/heads/') ? ref.slice(11) : null;
}

async function headOf(cwd: string): Promise<string | null> {
  const res = await runGitCommand(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd, readOnly: true }).catch(() => null);
  const oid = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return FULL_GIT_OID.test(oid) ? oid.toLowerCase() : null;
}

export interface KnownWorktreeRepo {
  rootPath: string;
  commonDir: string;
  branch: string | null;
  head: string | null;
}

/**
 * Snapshot of a worktree when an agent is assigned to it, so pre-existing or setup-generated
 * changes are never claimed as the agent's output.
 */
export async function captureWorktreeBaseline(input: {
  worktreePath: string;
  setupArtifacts?: string[];
  repo?: KnownWorktreeRepo;
}): Promise<
  { ok: true; baseline: WorktreeBaseline } | ControlledCommitFailure
> {
  const pre = input.repo;
  const preMatches = Boolean(
    pre && pre.rootPath && pre.commonDir && pre.head && FULL_GIT_OID.test(pre.head)
    && sameCanonicalDir(pre.rootPath, input.worktreePath),
  );
  const repo = preMatches && pre
    ? { ok: true as const, rootPath: resolve(pre.rootPath), commonDir: resolve(pre.commonDir), branch: pre.branch, head: pre.head }
    : await inspectGitRepo(input.worktreePath).catch(() => null);
  if (!repo || !repo.ok || !repo.rootPath || !repo.commonDir) return fail('not_repo', '不是 Git 工作树');
  const cwd = repo.rootPath;
  const head = repo.head && FULL_GIT_OID.test(repo.head) ? repo.head.toLowerCase() : null;
  if (!head) return fail('unknown', '无法读取 HEAD');
  const [repoIdentity, entries] = await Promise.all([
    repoIdentityOf(repo.commonDir),
    statusEntries(cwd),
  ]);
  if (!entries) return fail('unknown', '无法读取工作树状态');
  if (entries.length > MAX_BASELINE_ENTRIES) return fail('unknown', '工作树改动过多，无法建立基线');
  const paths = [...new Set(entries.flatMap((e) => (e.origPath ? [e.path, e.origPath] : [e.path])))];
  const blobs = paths.length > 0 ? await hashFiles(cwd, paths) : new Map<string, string | null>();
  if (!blobs) return fail('unknown', '无法计算文件内容摘要');
  const byPath: Record<string, BaselineEntry> = {};
  for (const entry of entries) {
    byPath[entry.path] = { indexStatus: entry.indexStatus, worktreeStatus: entry.worktreeStatus, blob: blobs.get(entry.path) ?? null };
  }
  const setupArtifacts: string[] = [];
  for (const raw of input.setupArtifacts ?? []) {
    const rel = validateRepoRelativePath(raw, cwd);
    if (rel && !setupArtifacts.includes(rel)) setupArtifacts.push(rel);
  }
  return {
    ok: true,
    baseline: {
      version: 1,
      worktreePath: cwd,
      repoIdentity,
      branch: repo.branch,
      headOid: head,
      capturedAt: new Date().toISOString(),
      entries: byPath,
      stagedPaths: entries.filter((e) => e.staged).map((e) => e.path),
      setupArtifacts,
    },
  };
}

const SENSITIVE_NAMES = new Set([
  '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials', '.htpasswd', 'credentials', 'credentials.json',
  'secrets.json', 'secrets.yml', 'secrets.yaml', 'service-account.json', '.dockercfg', 'known_hosts', 'authorized_keys',
]);
const SENSITIVE_EXT = /\.(pem|key|p12|pfx|jks|keystore|ppk|gpg|asc|kdbx)$/i;
const PRIVATE_KEY_NAME = /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i;
const ENV_FILE = /^\.env(\..+)?$/i;
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/i;
const SENSITIVE_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.git']);

/** Whether a repo-relative path names a credential-like file. */
export function isSensitiveCommitPath(rel: string): boolean {
  const segments = rel.split('/');
  if (segments.some((seg) => SENSITIVE_DIRS.has(seg.toLowerCase()))) return true;
  const name = (segments.at(-1) ?? '').toLowerCase();
  if (ENV_FILE.test(name)) return !ENV_TEMPLATE.test(name);
  return SENSITIVE_NAMES.has(name) || SENSITIVE_EXT.test(name) || PRIVATE_KEY_NAME.test(name);
}

// High-confidence credential formats only; ordinary `password: string` code is not a secret.
const SECRET_CONTENT = [
  /\bgh[pousr]_[A-Za-z0-9_]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{32,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@'"]+:[^/\s@'"]{6,}@[^/\s]+/i,
];

/** Whether text contains a credential in a well-known format. */
export function containsSecretLike(text: string): boolean {
  return SECRET_CONTENT.some((pattern) => pattern.test(text));
}

function within(root: string, target: string): boolean {
  const norm = (v: string) => (process.platform === 'win32' ? resolve(v).toLowerCase() : resolve(v));
  const rel = relative(norm(root), norm(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Rejects symlink components, links escaping the worktree, and aliases (case-folded or 8.3 short
 * names) that would make Git stage a different entry than the one named.
 */
async function pathProblem(root: string, rel: string): Promise<string | null> {
  const realRoot = await realpath(root);
  const segments = rel.split('/');
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const parent = current;
    current = join(current, segment);
    const st = await lstat(current).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : undefined));
    if (st === undefined) return `${rel} 无法检查`;
    if (st === null) return null; // A deletion: nothing on disk to alias.
    const names = await readdir(parent).catch(() => null);
    if (!names || !names.includes(segment)) return `${rel} 是路径别名`;
    if (st.isSymbolicLink()) {
      if (i < segments.length - 1) return `${rel} 经过符号链接`;
      const target = await realpath(current).catch(() => null);
      if (!target || !within(realRoot, target)) return `${rel} 指向工作树之外`;
    }
  }
  return null;
}

export interface ControlledCommitInput {
  worktreePath: string;
  baseline: WorktreeBaseline;
  expectedBranch: string;
  expectedHeadOid: string;
  paths: string[];
  message: string;
  /** Confirms the caller is the worktree's current single writer; false or a throw refuses. */
  assertWriter: () => boolean | Promise<boolean>;
  /** Blob OIDs (or null for deletion) the caller reviewed; any other content refuses. */
  expectedBlobs?: Record<string, string | null>;
  /** Never accepted: present only so callers passing them get an explicit refusal. */
  gitArgs?: unknown;
  amend?: unknown;
  noVerify?: unknown;
}

type NormalizedCommit = { message: string; paths: string[]; expectedHead: string; cwd: string; commonDir: string };

async function normalizeCommitInput(input: ControlledCommitInput): Promise<NormalizedCommit | ControlledCommitFailure> {
  if (input.gitArgs !== undefined && !(Array.isArray(input.gitArgs) && input.gitArgs.length === 0)) return fail('invalid_input', '不接受任意 Git 参数');
  if (input.amend) return fail('invalid_input', '不允许 amend');
  if (input.noVerify) return fail('invalid_input', '不允许跳过 Hook');
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return fail('invalid_input', '提交说明不能为空');
  if (!FULL_GIT_OID.test(input.expectedHeadOid ?? '')) return fail('invalid_input', '必须提供完整的预期 HEAD OID');
  if (!input.baseline || input.baseline.version !== 1) return fail('invalid_input', '缺少工作树基线');
  if (!Array.isArray(input.paths) || input.paths.length === 0) return fail('invalid_input', '必须提供明确的文件清单');
  if (typeof input.assertWriter !== 'function') return fail('invalid_input', '缺少写入者校验');

  const repo = await inspectGitRepo(input.worktreePath).catch(() => null);
  if (!repo || !repo.ok || !repo.rootPath || !repo.commonDir) return fail('not_repo', '不是 Git 工作树');
  const cwd = repo.rootPath;
  const paths: string[] = [];
  for (const raw of input.paths) {
    if (typeof raw !== 'string' || raw.startsWith('-') || raw.startsWith(':')) return fail('invalid_input', `无效的文件路径: ${String(raw)}`);
    const rel = validateRepoRelativePath(raw, cwd);
    if (!rel) return fail('path_escape', `路径超出工作树: ${raw}`, { paths: [raw] });
    if (rel.split('/').some((seg) => seg.toLowerCase() === '.git')) return fail('path_escape', `不能提交 .git 路径: ${raw}`, { paths: [raw] });
    if (isSensitiveCommitPath(rel)) return fail('sensitive_path', `疑似凭据文件: ${rel}`, { paths: [rel] });
    if (!paths.includes(rel)) paths.push(rel);
  }
  return { message, paths, expectedHead: input.expectedHeadOid.toLowerCase(), cwd, commonDir: repo.commonDir };
}

/** Every check a controlled commit runs before it touches the index; the caller holds the Git locks. */
async function verifyCommit(input: ControlledCommitInput, n: NormalizedCommit): Promise<{ blobs: Map<string, string | null> } | ControlledCommitFailure> {
  const { cwd, commonDir, paths, expectedHead } = n;
  let writer = false;
  try { writer = (await input.assertWriter()) === true; } catch { writer = false; }
  if (!writer) return fail('not_writer', '调用者不是该工作树的当前写入者');
  const branch = await symbolicBranch(cwd);
  if (!branch || branch !== input.expectedBranch || input.baseline.branch !== input.expectedBranch) {
    return fail('branch_mismatch', '当前分支与分配的分支不一致');
  }
  if (await headOf(cwd) !== expectedHead) return fail('head_mismatch', 'HEAD 已变化，请刷新');
  // The baseline must describe this worktree of this repository at or before the current HEAD;
  // a baseline from elsewhere would let pre-existing edits pass as the agent's output.
  const baseline = input.baseline;
  if (typeof baseline.worktreePath !== 'string' || !(await sameDir(baseline.worktreePath, cwd))) {
    return fail('baseline_mismatch', '基线不属于该工作树');
  }
  if (typeof baseline.repoIdentity !== 'string' || baseline.repoIdentity !== await repoIdentityOf(commonDir)) {
    return fail('baseline_mismatch', '基线不属于该仓库');
  }
  if (!FULL_GIT_OID.test(baseline.headOid ?? '') || (await isAncestor(cwd, baseline.headOid.toLowerCase(), expectedHead)) !== true) {
    return fail('baseline_mismatch', '基线的 HEAD 不是当前 HEAD 的祖先');
  }
  const ops = await inProgressGitOperations(cwd);
  if (!ops) return fail('unknown', '无法检查进行中的 Git 操作');
  if (ops.length) return fail('operation_in_progress', '工作树有进行中的 Git 操作：' + ops.join(', '));

  for (const rel of paths) {
    const problem = await pathProblem(cwd, rel);
    if (problem) return fail('path_escape', problem, { paths: [rel] });
  }

  const entries = await statusEntries(cwd);
  if (!entries) return fail('unknown', '无法读取工作树状态');
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const unrelated = entries.filter((e) => e.staged && !paths.includes(e.path)).map((e) => e.path);
  if (unrelated.length) return fail('unrelated_staged', '暂存区有清单之外的文件，无法安全隔离', { paths: unrelated });
  const partial = paths.filter((p) => { const e = byPath.get(p); return !!e && e.staged && e.unstaged; });
  if (partial.length) return fail('partial_staging', '文件部分暂存，无法安全隔离', { paths: partial });
  const unchanged = paths.filter((p) => !byPath.has(p));
  if (unchanged.length) return fail('no_changes', '文件没有可提交的修改', { paths: unchanged });
  const setup = paths.filter((p) => input.baseline.setupArtifacts.includes(p));
  if (setup.length) return fail('setup_artifact', '文件是工作树初始化产物', { paths: setup });

  const blobs = await hashFiles(cwd, paths);
  if (!blobs) return fail('unknown', '无法计算文件内容摘要');
  const preexisting: string[] = [];
  const mixed: string[] = [];
  for (const p of paths) {
    const before = input.baseline.entries[p];
    if (!before) continue;
    if (before.blob === (blobs.get(p) ?? null)) preexisting.push(p);
    else mixed.push(p);
  }
  if (preexisting.length) return fail('preexisting_change', '文件修改在分配前就已存在', { paths: preexisting });
  if (mixed.length) return fail('mixed_edit', '文件混合了分配前的修改，请先拆分', { paths: mixed });
  if (input.expectedBlobs) {
    const changed = paths.filter((p) => p in input.expectedBlobs! && (input.expectedBlobs![p] ?? null) !== (blobs.get(p) ?? null));
    const unreviewed = paths.filter((p) => !(p in input.expectedBlobs!));
    if (changed.length || unreviewed.length) return fail('content_changed', '文件内容与核对时不一致', { paths: [...changed, ...unreviewed] });
  }
  const leaked: string[] = [];
  for (const p of paths) {
    const st = await lstat(join(cwd, p)).catch(() => null);
    if (!st || !st.isFile() || st.size > MAX_SCAN_BYTES) continue;
    const text = await readFile(join(cwd, p), 'utf8').catch(() => '');
    if (!text.includes('\0') && containsSecretLike(text)) leaked.push(p);
  }
  if (leaked.length) return fail('secret_content', '文件疑似包含凭据', { paths: leaked });
  return { blobs };
}

/**
 * Dry run of `controlledGitCommit`: every check, no index or working-tree change. Used before a
 * person is asked to approve a commit, so an invalid request fails at once instead of waiting.
 */
export async function precheckControlledCommit(input: ControlledCommitInput): Promise<
  { ok: true; paths: string[]; headOid: string; branch: string; blobs: Record<string, string | null> } | ControlledCommitFailure
> {
  const normalized = await normalizeCommitInput(input);
  if ('ok' in normalized) return normalized;
  try {
    return await withGitLocks(normalized.commonDir, [normalized.cwd], async () => {
      const verified = await verifyCommit(input, normalized);
      if ('ok' in verified) return verified;
      return {
        ok: true as const, paths: normalized.paths, headOid: normalized.expectedHead, branch: input.expectedBranch,
        blobs: Object.fromEntries(normalized.paths.map((p) => [p, verified.blobs.get(p) ?? null])),
      };
    });
  } catch (error) {
    return fail('unknown', safeGitError(error));
  }
}

/** Exact state of a commit's paths: HEAD, branch, each file's bytes / kind / mode, and their index entries. */
export interface CommitContentFingerprint {
  headOid: string | null;
  branch: string | null;
  files: Array<{ path: string; kind: 'file' | 'symlink' | 'missing' | 'other'; mode: number | null; blob: string | null }>;
  /** `ls-files -s` records of the paths (staged state), sorted. */
  index: string[];
}

/** Null when the worktree or any path cannot be read: an approval is never bound to unknown content. */
export async function commitContentFingerprint(worktreePath: string, paths: readonly string[]): Promise<CommitContentFingerprint | null> {
  const sorted = [...paths].sort();
  const blobs = await hashFiles(worktreePath, sorted);
  if (!blobs) return null;
  const files: CommitContentFingerprint['files'] = [];
  for (const path of sorted) {
    const st = await lstat(join(worktreePath, path)).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : undefined));
    if (st === undefined) return null;
    const kind = !st ? 'missing' : st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : 'other';
    files.push({ path, kind, mode: st ? st.mode : null, blob: blobs.get(path) ?? null });
  }
  const listed = sorted.length
    ? await runGitCommand(['-c', 'core.quotePath=false', 'ls-files', '-s', '-z', '--', ...sorted.map((p) => `:(literal)${p}`)], { cwd: worktreePath, readOnly: true }).catch(() => null)
    : null;
  if (sorted.length && (!listed || listed.exitCode !== 0 || listed.truncated)) return null;
  const index = listed ? listed.stdout.split('\0').filter(Boolean).sort() : [];
  return { headOid: await headOf(worktreePath), branch: await symbolicBranch(worktreePath), files, index };
}

export async function controlledGitCommit(input: ControlledCommitInput): Promise<
  { ok: true; commitOid: string; parentOid: string; branch: string; files: string[] } | ControlledCommitFailure
> {
  const normalized = await normalizeCommitInput(input);
  if ('ok' in normalized) return normalized;
  const { cwd, commonDir, paths, expectedHead, message } = normalized;

  try {
    return await withGitLocks(commonDir, [cwd], async () => {
      try {
        const verified = await verifyCommit(input, normalized);
        if ('ok' in verified) return verified;
        const { blobs } = verified;

        const added = await runGitCommand(['--literal-pathspecs', 'add', '-A', '--', ...paths], { cwd });
        if (added.exitCode !== 0) return fail('unknown', safeGitError(added.stderr || '暂存失败'), { stagedPreserved: true });
        const staged = await runGitCommand(['-c', 'core.quotePath=false', 'diff', '--cached', '--name-only', '--no-renames', '-z'], { cwd, readOnly: true });
        const stagedSet = staged.exitCode === 0 && !staged.truncated ? staged.stdout.split('\0').filter(Boolean) : null;
        if (!stagedSet || stagedSet.length !== paths.length || !paths.every((p) => stagedSet.includes(p))) {
          return fail('stage_mismatch', '暂存结果与清单不一致，已停止提交', { stagedPreserved: true, paths: stagedSet ?? [] });
        }
        // A writer could change a file between the checks above and `git add`: the index must hold
        // exactly the content that was verified (and reviewed), or nothing is committed.
        const drift = await stagedDrift(cwd, paths, blobs);
        if (drift === null) return fail('stage_mismatch', '无法核对暂存内容，已停止提交', { stagedPreserved: true });
        if (drift.length) return fail('content_changed', '暂存的内容与核对时不一致，已停止提交', { stagedPreserved: true, paths: drift });

        const commit = await runGitCommand(['commit', '-F', '-'], { cwd, stdin: message, timeoutMs: 120_000 });
        const after = await headOf(cwd);
        if (commit.exitCode !== 0) {
          if (!after) return fail('unknown', '提交返回失败后无法读取 HEAD，请核对', { stagedPreserved: true });
          if (after !== expectedHead) return fail('verify_failed', '提交返回失败但 HEAD 已变化，请核对', { commitOid: after });
          return fail('hook_failed', safeGitError(commit.stderr || commit.stdout || '提交失败（Hook 拒绝）'), { stagedPreserved: true });
        }
        if (!after || after === expectedHead) return fail('verify_failed', '提交结果未知，请核对');
        const parents = await runGitCommand(['rev-list', '--parents', '-n', '1', after], { cwd, readOnly: true });
        const parentList = parents.stdout.trim().split(/\s+/).slice(1).map((v) => v.toLowerCase());
        if (parentList.length !== 1 || parentList[0] !== expectedHead || await symbolicBranch(cwd) !== input.expectedBranch) {
          return fail('verify_failed', '提交后分支或父提交与预期不符', { commitOid: after });
        }
        const tree = await runGitCommand(['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', after], { cwd, readOnly: true });
        const files = tree.exitCode === 0 && !tree.truncated ? tree.stdout.split('\0').filter(Boolean) : null;
        if (!files || files.length !== paths.length || !paths.every((p) => files.includes(p))) {
          return fail('verify_failed', '实际提交的文件与清单不一致', { commitOid: after, paths: files ?? [] });
        }
        return { ok: true as const, commitOid: after, parentOid: expectedHead, branch: input.expectedBranch, files };
      } finally {
        gitChanged(cwd, commonDir);
      }
    });
  } catch (error) {
    return fail('unknown', safeGitError(error));
  }
}
