import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { gitBinary, runGitCommand } from './git-exec.js';
import { parseWorktreeListPorcelain, type GitWorktreeEntry } from './porcelain-parser.js';

let standaloneDataDir: string | undefined;

/** Every Git probe of a launch is bounded; a hung Git (network mount, credential helper) must not freeze the host. */
export const WORKER_GIT_TIMEOUT_MS = 10_000;
/** A prepared environment is reused by the synchronous launch that follows it. */
const PREPARED_TTL_MS = 60_000;
/** Shared per-repository (`commonDir`) cache TTL; `.git/config` stat signature invalidates earlier on any edit. */
const COMMON_DIR_TTL_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 64;
const MAX_DOTGIT_WALK_DEPTH = 64;

type Prepared = { at: number; env?: Record<string, string>; error?: Error };
type CommonPrepared = { at: number; configSig: string; env: Record<string, string> };

/** One-shot handoff from `prepareWorkerGitEnvironment(cwd)` to the immediate synchronous `workerGitEnvironment(cwd)`. */
const prepared = new Map<string, Prepared>();
/** Shared across all worktrees of the same repository (same `commonDir`), invalidated by `.git/config` stat or TTL. */
const preparedByCommonDir = new Map<string, CommonPrepared>();

type GitProbe = { status: number | null; stdout: string; stderr: string; error?: Error };
type GitStep = { args: string[]; env: Record<string, string> };

export interface ResolvedGitCommonDir {
  realCwd: string;
  dotGitPath: string;
  dotGitSig: string;
  gitDir: string;
  commonDir: string;
}

function normPathKey(path: string): string {
  const n = normalize(resolve(path));
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function canonicalPathKey(path: string): string {
  try {
    return normPathKey(realpathSync.native(path));
  } catch {
    return normPathKey(path);
  }
}

/**
 * Pure-filesystem resolution of a directory's Git `commonDir` (handling both main checkouts and
 * linked worktrees via `.git` + `commondir`). Returns null when custom Git env overrides are set
 * or the directory is not a standard worktree, letting callers fall back to `git`.
 */
export function resolveGitCommonDirSync(cwd: string): ResolvedGitCommonDir | null {
  if (
    process.env.GIT_DIR ||
    process.env.GIT_COMMON_DIR ||
    process.env.GIT_CEILING_DIRECTORIES ||
    process.env.GIT_WORK_TREE
  ) {
    return null;
  }
  try {
    const realCwd = realpathSync.native(cwd);
    if (!statSync(realCwd).isDirectory()) return null;
    let dir = realCwd;
    for (let depth = 0; depth < MAX_DOTGIT_WALK_DEPTH; depth += 1) {
      const dotGit = join(dir, '.git');
      let st: import('node:fs').BigIntStats | null = null;
      try {
        st = statSync(dotGit, { bigint: true });
      } catch {
        st = null;
      }
      if (st) {
        const dotGitSig = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
        let gitDir: string;
        if (st.isDirectory()) {
          gitDir = dotGit;
        } else if (st.isFile()) {
          const raw = readFileSync(dotGit, 'utf8');
          const match = /^gitdir:\s*(.+?)\s*$/m.exec(raw);
          if (!match?.[1]) return null;
          gitDir = resolve(dir, match[1]);
          if (!statSync(gitDir).isDirectory()) return null;
        } else {
          return null;
        }
        const commondirFile = join(gitDir, 'commondir');
        let commonDir: string;
        if (existsSync(commondirFile)) {
          const relCommon = readFileSync(commondirFile, 'utf8').trim();
          if (!relCommon) return null;
          commonDir = resolve(gitDir, relCommon);
        } else {
          if (!existsSync(join(gitDir, 'HEAD'))) return null;
          commonDir = gitDir;
        }
        const realCommonDir = realpathSync.native(commonDir);
        if (!statSync(realCommonDir).isDirectory()) return null;
        return { realCwd, dotGitPath: dotGit, dotGitSig, gitDir, commonDir: realCommonDir };
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    return null;
  }
  return null;
}

const GIT_CONFIG_INCLUDE_RE = /^\s*\[include(?:If\b|[\s\]])/im;
const EXTERNAL_GIT_CONFIG_ENV = new Set([
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
]);

function gitConfigSignature(commonDir: string): string | null {
  try {
    const st = statSync(join(commonDir, 'config'), { bigint: true });
    if (!st.isFile()) return null;
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
  } catch {
    return null;
  }
}

function configHasIncludes(commonDir: string): boolean {
  try {
    return GIT_CONFIG_INCLUDE_RE.test(readFileSync(join(commonDir, 'config'), 'utf8'));
  } catch {
    // Fail closed: if `<commonDir>/config` cannot be inspected, do not share across worktrees.
    return true;
  }
}

function resolveCacheableCommonDir(cwd: string): string | null {
  const resolved = resolveGitCommonDirSync(cwd);
  if (!resolved) return null;
  // Worktree-local `config.worktree` (extensions.worktreeConfig) may define worktree-specific remotes/pushurls.
  if (existsSync(join(resolved.gitDir, 'config.worktree'))) return null;
  return resolved.commonDir;
}

function gitConfigEnvState(): { hasExternalOverride: boolean; digest: string } {
  const pairs: Array<[string, string]> = [];
  let hasExternalOverride = false;
  for (const [rawKey, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const key = process.platform === 'win32' ? rawKey.toUpperCase() : rawKey;
    if (EXTERNAL_GIT_CONFIG_ENV.has(key)) {
      hasExternalOverride = true;
      pairs.push([key, value]);
    } else if (key === 'GIT_CONFIG_COUNT') {
      if ((Number.parseInt(value, 10) || 0) > 0) hasExternalOverride = true;
      pairs.push([key, value]);
    } else if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) {
      hasExternalOverride = true;
      pairs.push([key, value]);
    }
  }
  if (pairs.length === 0) return { hasExternalOverride: false, digest: '' };
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash('sha256');
  for (const [k, v] of pairs) {
    hash.update(k);
    hash.update('=');
    hash.update(v);
    hash.update('\0');
  }
  return { hasExternalOverride, digest: hash.digest('hex') };
}

function hooksDir(userDataDir?: string): string {
  const dir = join(userDataDir ?? (standaloneDataDir ??= mkdtempSync(join(tmpdir(), 'aha-worker-'))), 'worker-git-hooks');
  const hooks: Record<string, string> = {
    'pre-commit': '#!/bin/sh\necho "Use the GitCommit tool instead of git commit; when it refuses, leave changes uncommitted." >&2\nexit 1\n',
    'pre-push': '#!/bin/sh\necho "Pushing is disabled in the shell; use the GitPush tool." >&2\nexit 1\n',
  };
  for (const [name, content] of Object.entries(hooks)) {
    const hook = join(dir, name);
    if (!existsSync(hook) || readFileSync(hook, 'utf8') !== content) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(hook, content, { mode: 0o755 });
    }
  }
  return dir;
}

function cacheKey(target: string, userDataDir: string | undefined, binary: string, envDigest: string): string {
  return `${target}\0${userDataDir ?? ''}\0${envDigest}\0${binary}`;
}

function pruneCaches(now: number): void {
  if (prepared.size > MAX_CACHE_ENTRIES) {
    for (const [entryKey, entry] of prepared) {
      if (now - entry.at >= PREPARED_TTL_MS) prepared.delete(entryKey);
    }
    while (prepared.size > MAX_CACHE_ENTRIES) {
      const oldest = prepared.keys().next().value;
      if (oldest === undefined) break;
      prepared.delete(oldest);
    }
  }
  if (preparedByCommonDir.size > MAX_CACHE_ENTRIES) {
    for (const [entryKey, entry] of preparedByCommonDir) {
      if (now - entry.at >= COMMON_DIR_TTL_MS) preparedByCommonDir.delete(entryKey);
    }
    while (preparedByCommonDir.size > MAX_CACHE_ENTRIES) {
      const oldest = preparedByCommonDir.keys().next().value;
      if (oldest === undefined) break;
      preparedByCommonDir.delete(oldest);
    }
  }
}

function lookupCommonDirCache(commonDir: string, userDataDir: string | undefined, binary: string, envDigest: string): Record<string, string> | null {
  const configSig = gitConfigSignature(commonDir);
  if (!configSig) return null;
  const key = cacheKey(normPathKey(commonDir), userDataDir, binary, envDigest);
  const hit = preparedByCommonDir.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= COMMON_DIR_TTL_MS || hit.configSig !== configSig) {
    preparedByCommonDir.delete(key);
    return null;
  }
  return hit.env;
}

function storeCommonDirCache(
  commonDir: string,
  userDataDir: string | undefined,
  binary: string,
  envDigest: string,
  env: Record<string, string>,
  now: number,
): void {
  const key = cacheKey(normPathKey(commonDir), userDataDir, binary, envDigest);
  const configSig = gitConfigSignature(commonDir);
  if (!configSig || configHasIncludes(commonDir)) {
    preparedByCommonDir.delete(key);
    return;
  }
  preparedByCommonDir.set(key, { at: now, configSig, env: { ...env } });
}

/**
 * The sub-agent Git environment (hooks that refuse commits/pushes, blocked push URLs), written once
 * as a generator of Git probes so the synchronous and asynchronous runners share every step.
 */
function* buildEnvironment(dir: string): Generator<GitStep, Record<string, string>, GitProbe> {
  let count = Math.max(0, Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '', 10) || 0);
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(count) };
  const remotes = yield { args: ['remote'], env: { ...env } };
  if (remotes.error) throw remotes.error;
  if (remotes.status !== 0 && !remotes.stderr.includes('not a git repository')) throw new Error(remotes.stderr);
  const add = (key: string, value: string) => {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count++}`] = value;
    env.GIT_CONFIG_COUNT = String(count);
  };
  add('core.hooksPath', dir);
  const blocked = 'aha-blocked://push-disabled';
  for (const remote of remotes.stdout.split(/\r?\n/).filter(Boolean)) {
    const key = `remote.${remote}.pushurl`;
    const pushUrls = (): GitStep => ({ args: ['remote', 'get-url', '--push', '--all', remote], env: { ...env } });
    const isBlocked = (probe: GitProbe) => probe.status === 0 && probe.stdout.trimEnd() === blocked;
    add(key, blocked);
    if (!isBlocked(yield pushUrls())) {
      // Older Git versions retain earlier push URLs even after an empty value.
      add(key, '');
      add(key, blocked);
      if (!isBlocked(yield pushUrls())) console.warn(`[worker-git] unable to block the push URL of ${remote}; launching without push blocking`);
    }
  }
  return env;
}

/**
 * Synchronous variant used at launch time. Takes the environment `prepareWorkerGitEnvironment`
 * built moments earlier when there is one, or shares a fresh per-`commonDir` entry across sibling
 * worktrees; otherwise every Git probe has a hard timeout.
 */
export function workerGitEnvironment(cwd: string, userDataDir?: string, timeoutMs = WORKER_GIT_TIMEOUT_MS): Record<string, string> {
  const binary = gitBinary();
  const envState = gitConfigEnvState();
  const key = cacheKey(cwd, userDataDir, binary, envState.digest);
  const hit = prepared.get(key);
  if (hit && Date.now() - hit.at < PREPARED_TTL_MS) {
    prepared.delete(key);
    if (hit.error) throw hit.error;
    if (hit.env) return { ...hit.env };
  }
  const commonDir = envState.hasExternalOverride ? null : resolveCacheableCommonDir(cwd);
  if (commonDir) {
    const shared = lookupCommonDirCache(commonDir, userDataDir, binary, envState.digest);
    if (shared) {
      hooksDir(userDataDir);
      return { ...shared };
    }
  }
  const steps = buildEnvironment(hooksDir(userDataDir));
  let step = steps.next();
  while (!step.done) {
    const result = spawnSync(binary, step.value.args, {
      cwd, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL',
      env: { ...process.env, ...step.value.env, LC_ALL: 'C' },
    });
    step = steps.next({ status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', ...(result.error ? { error: result.error } : {}) });
  }
  if (commonDir) {
    const now = Date.now();
    storeCommonDirCache(commonDir, userDataDir, binary, envState.digest, { ...step.value }, now);
    pruneCaches(now);
  }
  return { ...step.value };
}

/**
 * Asynchronous preparation for the production launch path: runs the same probes through
 * `runGitCommand` (timeout, process-tree kill) without blocking the main thread, then leaves the
 * result for the synchronous launch that follows. Reuses a fresh per-`commonDir` entry across
 * sibling worktrees of the same repository (0 Git processes while `.git/config` is unchanged).
 * A failure is remembered for that launch so it fails fast instead of blocking on the same hung Git again.
 */
export async function prepareWorkerGitEnvironment(
  cwd: string,
  userDataDir?: string,
  timeoutMs = WORKER_GIT_TIMEOUT_MS,
  opts?: { commonDir?: string },
): Promise<void> {
  void opts;
  const binary = gitBinary();
  const envState = gitConfigEnvState();
  const key = cacheKey(cwd, userDataDir, binary, envState.digest);
  const commonDir = envState.hasExternalOverride ? null : resolveCacheableCommonDir(cwd);
  if (commonDir) {
    const shared = lookupCommonDirCache(commonDir, userDataDir, binary, envState.digest);
    if (shared) {
      hooksDir(userDataDir);
      const now = Date.now();
      prepared.set(key, { at: now, env: { ...shared } });
      pruneCaches(now);
      return;
    }
  }
  try {
    const steps = buildEnvironment(hooksDir(userDataDir));
    let step = steps.next();
    while (!step.done) {
      let probe: GitProbe;
      try {
        const result = await runGitCommand(step.value.args, { cwd, readOnly: true, timeoutMs, env: step.value.env });
        probe = { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        probe = { status: null, stdout: '', stderr: '', error: error instanceof Error ? error : new Error(String(error)) };
      }
      step = steps.next(probe);
    }
    const now = Date.now();
    prepared.set(key, { at: now, env: { ...step.value } });
    if (commonDir) storeCommonDirCache(commonDir, userDataDir, binary, envState.digest, { ...step.value }, now);
  } catch (error) {
    prepared.set(key, { at: Date.now(), error: error instanceof Error ? error : new Error(String(error)) });
    throw error;
  } finally {
    pruneCaches(Date.now());
  }
}

interface TurnGitSnapshot {
  head?: string;
  statuses: Map<string, string>;
}

/**
 * Same-tick microtask batching for simultaneous `readTurnGitSnapshot` probes (e.g. `Promise.all`
 * across sibling worktrees). Entries are evicted at the end of the current microtask turn so
 * later turns never reuse an older `worktree list` or main checkout `status` snapshot.
 */
const batchWorktreeLists = new Map<string, Promise<GitWorktreeEntry[] | null>>();
const batchMainStatuses = new Map<string, Promise<string | null>>();

function readAuditGit(args: string[], dir: string) {
  return runGitCommand(args, { cwd: dir, readOnly: true }).catch(error => {
    console.warn('[worker-audit] Git status unavailable:', error);
    return null;
  });
}

function fetchWorktreeList(cwd: string, dedupe: boolean): Promise<GitWorktreeEntry[] | null> {
  const key = dedupe ? canonicalPathKey(resolveGitCommonDirSync(cwd)?.commonDir ?? cwd) : null;
  if (key) {
    const existing = batchWorktreeLists.get(key);
    if (existing) return existing;
  }
  const run = readAuditGit(['worktree', 'list', '--porcelain', '-z'], cwd).then(list => {
    if (!list || list.exitCode !== 0 || list.truncated) return null;
    return parseWorktreeListPorcelain(list.stdout);
  });
  if (key) {
    batchWorktreeLists.set(key, run);
    queueMicrotask(() => {
      if (batchWorktreeLists.get(key) === run) batchWorktreeLists.delete(key);
    });
  }
  return run;
}

function fetchMainStatusHash(mainPath: string, dedupe: boolean): Promise<string | null> {
  const key = dedupe ? canonicalPathKey(mainPath) : null;
  if (key) {
    const existing = batchMainStatuses.get(key);
    if (existing) return existing;
  }
  const run = readAuditGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], mainPath).then(status => {
    if (status?.exitCode === 0 && !status.truncated) {
      return createHash('sha256').update(status.stdout).digest('hex');
    }
    return null;
  });
  if (key) {
    batchMainStatuses.set(key, run);
    queueMicrotask(() => {
      if (batchMainStatuses.get(key) === run) batchMainStatuses.delete(key);
    });
  }
  return run;
}

async function readTurnGitSnapshotInternal(cwd: string, dedupe: boolean): Promise<TurnGitSnapshot> {
  const snapshot: TurnGitSnapshot = { statuses: new Map() };
  if (!existsSync(cwd)) return snapshot;
  const trees = await fetchWorktreeList(cwd, dedupe);
  if (!trees) return snapshot;
  const cwdKey = canonicalPathKey(cwd);
  await Promise.all(trees.map(async tree => {
    if (tree.isBare || tree.prunable) return;
    if (canonicalPathKey(tree.path) === cwdKey) {
      snapshot.head = tree.head;
      return;
    }
    if (!tree.isMainWorktree) return;
    const hash = await fetchMainStatusHash(tree.path, dedupe);
    if (hash !== null) snapshot.statuses.set(tree.path, hash);
  }));
  return snapshot;
}

export async function readTurnGitSnapshot(cwd: string): Promise<TurnGitSnapshot> {
  return readTurnGitSnapshotInternal(cwd, true);
}

/** Commits the host made for an agent this run: a HEAD that stands on one of them was not moved behind the host's back. */
const hostCommits = new Set<string>();
export function noteHostCommit(oid: string): void {
  hostCommits.add(oid);
  if (hostCommits.size > 500) hostCommits.delete(hostCommits.values().next().value!);
}

export async function turnGitChanges(cwd: string, before: TurnGitSnapshot): Promise<string[]> {
  // Post-turn audit must never join an earlier in-flight pre-turn snapshot.
  const after = await readTurnGitSnapshotInternal(cwd, false);
  const changes: string[] = [];
  if (before.head && after.head && before.head !== after.head && !hostCommits.has(after.head)) changes.push('成员工作树 HEAD 已移动');
  for (const [path, status] of after.statuses) {
    if (before.statuses.has(path) && before.statuses.get(path) !== status) changes.push(`工作树状态已变化：${path}`);
  }
  return changes;
}
