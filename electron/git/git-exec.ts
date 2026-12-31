// Non-interactive Git environment adapted from stablyai/orca git-no-prompt-env.ts (MIT, THIRD_PARTY_NOTICES.md).
import { spawnWindowsCodexJob } from '../orchestration/windows-codex-job.js';
import { execFile, spawn } from 'node:child_process';
import { killProcessTree, markProcessGroupLeader, SPAWN_AGENT_PROCESS_GROUP } from '../agent-drivers/process-tree.js';
import { basename, join, isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { augmentedPath } from '../bin-resolve.js';
import { localTools } from '../local-tools/service.js';
import { isUncOrDevicePath } from '../shared/path-safety.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const WINDOWS_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;

/** The Git program every host Git command runs (a program the person chose wins). */
export function gitBinary(): string {
  return localTools.requireRuntimePath('git');
}

export function hasWindowsReservedDeviceSegment(candidate: string): boolean {
  if (process.platform !== 'win32') return false;
  const segments = candidate.split(/[\\/]/).filter(Boolean);
  for (const seg of segments) {
    const base = basename(seg).split(':')[0] ?? '';
    if (WINDOWS_DEVICE_RE.test(base)) {
      return true;
    }
  }
  return false;
}

export function hasAlternateDataStreamColon(candidate: string): boolean {
  if (process.platform !== 'win32') return false;
  const withoutDrive = candidate.replace(/^[a-zA-Z]:/, '');
  return withoutDrive.includes(':');
}

/** `worktree add` prefix: parallel checkout (a worker per core) checks out large repositories several times faster. */
export const WORKTREE_ADD = ['-c', 'checkout.workers=0', 'worktree', 'add'] as const;

export const FULL_GIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export interface GitCommandOptions {
  cwd: string;
  stdin?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  readOnly?: boolean;
  env?: Record<string, string>;
}

export interface GitCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export function runGitCommand(args: string[], opts: GitCommandOptions): Promise<GitCommandResult> {
  if (opts.signal?.aborted) return Promise.reject(opts.signal.reason);
  const network = ['fetch', 'pull', 'push', 'ls-remote'].includes(args[0]);
  const timeoutMs = opts.timeoutMs ?? (network ? 120_000 : args[0] === 'commit' ? 60_000 : DEFAULT_TIMEOUT_MS);
  if (timeoutMs <= 0) {
    return Promise.reject(new Error('Git 命令超时 (' + timeoutMs + 'ms)' + (opts.readOnly ? '' : '，结果未知，请先刷新核对')));
  }
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  return new Promise((resolvePromise, rejectPromise) => {
    const gitBin = gitBinary();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: augmentedPath(),
      ...(opts.readOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
      ...opts.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      LC_ALL: 'C.UTF-8',
    };
    for (const key of Object.keys(env)) {
      if (/^(GIT_ASK_YESNO|GIT_ASKPASS|SSH_ASKPASS)$/i.test(key)) delete env[key];
    }
    if (network && !env.GIT_SSH_COMMAND && !env.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
    // The job closes the whole tree even when a hook has outlived Git.
    const job = process.platform === 'win32' && isAbsolute(gitBin) && (network || args[0] === 'commit');
    const child = job ? spawnWindowsCodexJob(gitBin, args, opts.cwd, env)
      : markProcessGroupLeader(spawn(gitBin, args, {
        detached: SPAWN_AGENT_PROCESS_GROUP, cwd: opts.cwd, shell: false, windowsHide: true, env,
      }));

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let stopping = false;
    let failure: Error | undefined;
    // Keep the caller's lock until close, even when cancellation precedes OS exit.
    const killChild = () => {
      if (stopping) return;
      stopping = true;
      if (!job && process.platform === 'win32' && child.pid && child.exitCode === null && child.signalCode === null) {
        execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
          error => { if (error) killProcessTree(child); });
      } else killProcessTree(child);
    };
    const stop = (reason: string) => {
      failure ??= new Error(reason + (opts.readOnly ? '' : '，结果未知，请先刷新核对'));
      killChild();
    };
    const abort = () => stop('Git 操作已取消');
    opts.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('Git 命令超时 (' + timeoutMs + 'ms)'), timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes - stdoutBytes;
      if (remaining <= 0) {
        truncated = true;
        killChild();
        return;
      }
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
        killChild();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const stderrCap = 256 * 1024;
      const remaining = stderrCap - stderrBytes;
      if (remaining <= 0) return;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', abort);
      return true;
    };

    child.on('error', (error) => {
      failure ??= error;
      // No pid means no process was created, and Node does not promise a later 'close'; waiting
      // for it would hold the caller's Git lock forever. With a pid, keep waiting for the OS exit.
      if (!child.pid && settle()) rejectPromise(failure);
    });

    child.on('close', (exitCode) => {
      if (!settle()) return;
      if (failure) return rejectPromise(failure);
      resolvePromise({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
      });
    });

    child.stdin?.on('error', () => {
      // Ignore EPIPE when git exits early without consuming stdin.
    });
    if (opts.stdin !== undefined) {
      child.stdin?.end(opts.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

const probes = new Map<string, Promise<{ version: string; mergeTree: boolean }>>();
export async function gitCapabilities(cwd: string) {
  const bin = gitBinary();
  let probe = probes.get(bin);
  if (!probe) {
    probe = Promise.all([['--version'], ['merge-tree', '-h']].map(args => runGitCommand(args, { cwd, readOnly: true })))
      .then(([version, help]) => ({
        version: version.stdout.trim(),
        mergeTree: ['--write-tree', '--name-only', '-z'].every(flag => (help.stdout + help.stderr).includes(flag)),
      })).catch(error => { probes.delete(bin); throw error; });
    probes.set(bin, probe);
  }
  return probe;
}

export function validateLocalDirectoryPath(rawPath: string): string | null {
  if (typeof rawPath !== 'string') return null;
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (isUncOrDevicePath(trimmed) || trimmed.includes('://')) return null;
  if (hasWindowsReservedDeviceSegment(trimmed) || hasAlternateDataStreamColon(trimmed)) {
    return null;
  }
  if (process.platform === 'win32') {
    if (!WINDOWS_DRIVE_ABS_RE.test(trimmed)) return null;
  } else if (!isAbsolute(trimmed)) {
    return null;
  }
  return normalize(trimmed);
}

export function validateRepoRelativePath(rawPath: string, repoRoot: string): string | null {
  if (typeof rawPath !== 'string') return null;
  if (!rawPath || rawPath.length > 1024 || rawPath.includes('\0') || /[\r\n]/.test(rawPath)) {
    return null;
  }
  if (!rawPath.trim()) return null;
  if (isUncOrDevicePath(rawPath) || isAbsolute(rawPath) || /^[a-zA-Z]:/.test(rawPath)) {
    return null;
  }
  if (hasWindowsReservedDeviceSegment(rawPath) || hasAlternateDataStreamColon(rawPath)) {
    return null;
  }

  const resolvedRoot = resolve(repoRoot);
  const resolvedTarget = resolve(resolvedRoot, rawPath);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }

  const normalizedRel = rel.split(sep).join('/');
  if (normalizedRel === '.git' || normalizedRel.startsWith('.git/')) {
    return null;
  }
  return normalizedRel;
}

export function validateGitRefName(rawRef: string): string | null {
  if (typeof rawRef !== 'string') return null;
  if (!rawRef || rawRef.length > 256) return null;
  if (rawRef !== rawRef.trim()) return null;
  if (rawRef.startsWith('-') || rawRef === '@') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\s]/.test(rawRef)) return null;
  if (rawRef.includes('..') || rawRef.includes('@{') || rawRef.includes('\\')) return null;
  if (/[~^:?*[\]]/.test(rawRef)) return null;
  if (rawRef.startsWith('/') || rawRef.endsWith('/') || rawRef.includes('//')) return null;
  if (rawRef.endsWith('.')) return null;

  const segments = rawRef.split('/');
  for (const segment of segments) {
    if (!segment || segment.startsWith('.') || segment.endsWith('.') || segment.endsWith('.lock')) {
      return null;
    }
  }
  return rawRef;
}

/** Resolves a local branch head commit OID, or null when the branch is missing or invalid. */
export async function resolveBranchRefOid(
  repoRootPath: string,
  branchName?: string | null,
): Promise<string | null> {
  const trimmed = branchName?.trim();
  if (!trimmed) return null;
  const valid = validateGitRefName(trimmed);
  if (!valid) return null;
  const res = await runGitCommand(['rev-parse', '--verify', `refs/heads/${valid}^{commit}`], {
    cwd: repoRootPath,
    readOnly: true,
    timeoutMs: 10_000,
  }).catch(() => null);
  const sha = res && res.exitCode === 0 ? res.stdout.trim() : '';
  return FULL_GIT_OID.test(sha) ? sha : null;
}
