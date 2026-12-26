import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { gitBinary, runGitCommand } from './git-exec.js';
import { parseWorktreeListPorcelain } from './porcelain-parser.js';

let standaloneDataDir: string | undefined;

/** Every Git probe of a launch is bounded; a hung Git (network mount, credential helper) must not freeze the host. */
export const WORKER_GIT_TIMEOUT_MS = 10_000;
/** A prepared environment is reused by the synchronous launch that follows it. */
const PREPARED_TTL_MS = 60_000;

type Prepared = { at: number; env?: Record<string, string>; error?: Error };
const prepared = new Map<string, Prepared>();

type GitProbe = { status: number | null; stdout: string; stderr: string; error?: Error };
type GitStep = { args: string[]; env: Record<string, string> };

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

function cacheKey(cwd: string, userDataDir?: string): string {
  return `${cwd}\0${userDataDir ?? ''}\0${process.env.GIT_CONFIG_COUNT ?? ''}`;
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
 * built moments earlier when there is one; otherwise every Git probe has a hard timeout.
 */
export function workerGitEnvironment(cwd: string, userDataDir?: string, timeoutMs = WORKER_GIT_TIMEOUT_MS): Record<string, string> {
  const binary = gitBinary();
  const key = cacheKey(cwd, userDataDir);
  const hit = prepared.get(key);
  if (hit && Date.now() - hit.at < PREPARED_TTL_MS) {
    if (hit.error) {
      prepared.delete(key);
      throw hit.error;
    }
    if (hit.env) return { ...hit.env };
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
  return step.value;
}

/**
 * Asynchronous preparation for the production launch path: runs the same probes through
 * `runGitCommand` (timeout, process-tree kill) without blocking the main thread, then leaves the
 * result for the synchronous launch that follows. A failure is remembered for that launch so it
 * fails fast instead of blocking on the same hung Git again.
 */
export async function prepareWorkerGitEnvironment(cwd: string, userDataDir?: string, timeoutMs = WORKER_GIT_TIMEOUT_MS): Promise<void> {
  const key = cacheKey(cwd, userDataDir);
  try {
    gitBinary();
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
    prepared.set(key, { at: Date.now(), env: step.value });
  } catch (error) {
    prepared.set(key, { at: Date.now(), error: error instanceof Error ? error : new Error(String(error)) });
    throw error;
  } finally {
    if (prepared.size > 64) {
      const now = Date.now();
      for (const [entryKey, entry] of prepared) if (now - entry.at >= PREPARED_TTL_MS) prepared.delete(entryKey);
    }
  }
}
interface TurnGitSnapshot {
  head?: string;
  statuses: Map<string, string>;
}

export async function readTurnGitSnapshot(cwd: string): Promise<TurnGitSnapshot> {
  const snapshot: TurnGitSnapshot = { statuses: new Map() };
  if (!existsSync(cwd)) return snapshot;
  const read = (args: string[], dir: string) => runGitCommand(args, { cwd: dir, readOnly: true }).catch(error => {
    console.warn('[worker-audit] Git status unavailable:', error);
    return null;
  });
  const list = await read(['worktree', 'list', '--porcelain', '-z'], cwd);
  if (!list || list.exitCode !== 0 || list.truncated) return snapshot;
  await Promise.all(parseWorktreeListPorcelain(list.stdout).map(async tree => {
    if (tree.isBare || tree.prunable) return;
    if (!relative(cwd, tree.path)) {
      snapshot.head = tree.head;
      return;
    }
    if (!tree.isMainWorktree) return;
    const status = await read(['status', '--porcelain=v1', '-z', '--untracked-files=all'], tree.path);
    if (status?.exitCode === 0 && !status.truncated) {
      snapshot.statuses.set(tree.path, createHash('sha256').update(status.stdout).digest('hex'));
    }
  }));
  return snapshot;
}

/** Commits the host made for an agent this run: a HEAD that stands on one of them was not moved behind the host's back. */
const hostCommits = new Set<string>();
export function noteHostCommit(oid: string): void {
  hostCommits.add(oid);
  if (hostCommits.size > 500) hostCommits.delete(hostCommits.values().next().value!);
}

export async function turnGitChanges(cwd: string, before: TurnGitSnapshot): Promise<string[]> {
  const after = await readTurnGitSnapshot(cwd);
  const changes: string[] = [];
  if (before.head && after.head && before.head !== after.head && !hostCommits.has(after.head)) changes.push('成员工作树 HEAD 已移动');
  for (const [path, status] of after.statuses) {
    if (before.statuses.has(path) && before.statuses.get(path) !== status) changes.push(`工作树状态已变化：${path}`);
  }
  return changes;
}
