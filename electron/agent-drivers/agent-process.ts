import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { augmentedPath, resolveBinaryFromPath } from '../bin-resolve.js';
import { spawnWindowsCodexJob } from '../orchestration/windows-codex-job.js';
import { SPAWN_AGENT_PROCESS_GROUP, killProcessTree, markProcessGroupLeader } from './process-tree.js';
import { StreamingSecretRedactor } from './secret-redaction.js';

export type AgentChild = ChildProcessWithoutNullStreams;

// Both dp0 spellings (npm's `%dp0%\`, Pi's managed installer's `%~dp0`), as Orca's process-host
// windows-cmd-shim-resolution.ts reads them.
const DP0 = String.raw`(?:%~dp0|%dp0%)\\?`;
const SHIM_SCRIPT = new RegExp(`"${DP0}([^"%]+\\.(?:c|m)?js)"`, 'iu');
const SHIM_NATIVE = new RegExp(`"${DP0}(node_modules\\\\[^"%]+\\.exe)"`, 'iu');

/** The JavaScript entry an npm `.cmd` shim runs, so it can be started with node and no shell. */
export function npmShimEntry(shimPath: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string | null {
  let text: string;
  try {
    text = read(shimPath);
  } catch {
    return null;
  }
  const match = SHIM_SCRIPT.exec(text);
  return match ? win32.join(win32.dirname(shimPath), match[1]!) : null;
}

/** The native executable an npm `.cmd` shim runs (Claude Code ships `bin/claude.exe`), so it starts without a shell. */
export function npmShimExecutable(shimPath: string, read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string | null {
  let text: string;
  try {
    text = read(shimPath);
  } catch {
    return null;
  }
  // Only a package's own binary: shims also name `%dp0%\node.exe`, the interpreter for a JS entry.
  const match = SHIM_NATIVE.exec(text);
  return match ? win32.join(win32.dirname(shimPath), match[1]!) : null;
}

/** Where a CLI resolves on this machine, or null when it is not installed. */
export function resolveAgentCommand(command: string): string | null {
  return resolveBinaryFromPath(command);
}

/** Environment for an agent process: the person's own, minus AhaStation's terminal and token plumbing. */
export function agentEnvironment(
  extra: Readonly<Record<string, string>> = {},
  envToDelete: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath() };
  const drop = new Set(envToDelete.map((key) => key.toUpperCase()));
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('AHA_') || upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR' || drop.has(upper)) delete env[key];
  }
  if (process.platform !== 'win32') return { ...env, ...extra };
  for (const key of Object.keys(env)) {
    if (key !== 'PATH' && key.toUpperCase() === 'PATH') delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) env[key.toUpperCase() === 'PATH' ? 'PATH' : key] = value;
  return env;
}

/**
 * Starts an agent CLI with piped stdio. On Windows the process runs in a job that closes with it,
 * and on POSIX in its own process group, so tool processes it started cannot outlive the session;
 * npm shims run through node directly.
 */
export function spawnAgentProcess(input: {
  command: string; args: readonly string[]; cwd: string; env?: Readonly<Record<string, string>>;
  envToDelete?: readonly string[];
}): AgentChild {
  const resolved = resolveAgentCommand(input.command);
  if (!resolved) throw new Error(`没有找到 ${input.command} 命令，请先安装并登录对应 CLI`);
  let file = resolved;
  let args = [...input.args];
  if (/\.(cmd|bat)$/iu.test(resolved)) {
    // A JS entry wins: it is what shims of JS CLIs (Codex, Pi) run; a native exe is the fallback.
    const entry = npmShimEntry(resolved);
    const native = entry && existsSync(entry) ? null : npmShimExecutable(resolved);
    if (native && existsSync(native)) {
      file = native;
    } else {
      const node = resolveBinaryFromPath('node');
      if (!entry || !existsSync(entry) || !node) throw new Error(`无法解析 ${input.command} 的启动脚本`);
      file = node;
      args = [entry, ...args];
    }
  }
  const env = agentEnvironment(input.env, input.envToDelete);
  return process.platform === 'win32'
    ? spawnWindowsCodexJob(file, args, input.cwd, env)
    : markProcessGroupLeader(spawn(file, args, { cwd: input.cwd, env, windowsHide: true, stdio: 'pipe', detached: SPAWN_AGENT_PROCESS_GROUP }));
}

const STDERR_LIMIT = 4 * 1024;
const CHILD_CLOSE_TIMEOUT_MS = 3_000;

/** Lifecycle shared by drivers: bounded stderr for failure messages and a bounded, idempotent teardown. */
export class AgentProcessHandle {
  private stderr = '';
  private readonly stderrRedactor: StreamingSecretRedactor;
  private closePromise: Promise<boolean> | null = null;
  private exited = false;
  readonly closed: Promise<{ code: number | null; signal: string | null }>;
  /** Resolves only when the OS reports the process gone (`exit` / `close`, or a spawn that never started). */
  readonly exitConfirmed: Promise<void>;

  /** `secrets` are redacted as stderr streams in, so the bounded tail never keeps a secret fragment. */
  constructor(readonly child: AgentChild, secrets: readonly string[] = []) {
    this.stderrRedactor = new StreamingSecretRedactor(secrets);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + this.stderrRedactor.push(chunk)).slice(-STDERR_LIMIT);
    });
    child.stderr.on('error', () => {});
    child.stdin.on('error', () => {});
    this.closed = new Promise((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    this.exitConfirmed = new Promise((resolve) => {
      const done = () => {
        this.exited = true;
        resolve();
      };
      if (child.exitCode !== null || child.signalCode !== null) done();
      child.once('exit', done);
      child.once('close', done);
      // An `error` only proves the process is gone when it never started (no pid).
      child.once('error', () => { if (!child.pid) done(); });
    });
  }

  /** True once the OS process is confirmed gone; a closed pipe or a timed-out kill never sets it. */
  get processExited(): boolean {
    return this.exited;
  }

  get exitCode(): number | null {
    return this.child.exitCode;
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }

  stderrTail(redact: (text: string) => string = (text) => text): string {
    return redact(this.stderr + this.stderrRedactor.peek()).slice(-STDERR_LIMIT).trim();
  }

  withStderr(reason: string, redact?: (text: string) => string): string {
    const tail = this.stderrTail(redact);
    return tail && !reason.includes(tail) ? `${reason}\n${tail}` : reason;
  }

  /**
   * Kills the process tree and waits (bounded) for the OS to report it gone. Resolves `true` when the
   * exit was confirmed, `false` when the wait timed out: the process may still be running.
   */
  kill(): Promise<boolean> {
    this.closePromise ??= (async () => {
      try {
        killProcessTree(this.child);
      } catch {
        // Still release the pipes.
      }
      this.child.stdin.destroy();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.exitConfirmed,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CHILD_CLOSE_TIMEOUT_MS); }),
      ]);
      clearTimeout(timer);
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      return this.exited;
    })();
    return this.closePromise;
  }
}
