import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { toolIdForCommand } from '../local-tools/catalog.js';
import { applyLaunchPlanEnv, type LaunchPlan } from '../local-tools/launch-plan.js';
import { localTools } from '../local-tools/service.js';
import { spawnWindowsCodexJob } from '../orchestration/windows-codex-job.js';
import { SPAWN_AGENT_PROCESS_GROUP, killProcessTree, markProcessGroupLeader } from './process-tree.js';
import { StreamingSecretRedactor } from './secret-redaction.js';

export { npmShimEntry, npmShimExecutable } from '../local-tools/launch-plan.js';

export type AgentChild = ChildProcessWithoutNullStreams;

/** Where a CLI starts from on this machine (a program the person chose wins), or null when it cannot start. */
export function resolveAgentCommand(command: string): string | null {
  const id = toolIdForCommand(command);
  if (!id) return localTools.resolveCommand(command);
  const status = localTools.get(id);
  return status.launch ? status.path : null;
}

/** Environment for an agent process: the person's own, minus AhaStudio's terminal and token plumbing. */
export function agentEnvironment(
  extra: Readonly<Record<string, string>> = {},
  envToDelete: readonly string[] = [],
  launch?: Pick<LaunchPlan, 'env' | 'pathPrepend'>,
): NodeJS.ProcessEnv {
  let env: NodeJS.ProcessEnv = { ...process.env, PATH: localTools.augmentedPath() };
  const drop = new Set(envToDelete.map((key) => key.toUpperCase()));
  const stripDisallowed = (target: NodeJS.ProcessEnv) => {
    for (const key of Object.keys(target)) {
      const upper = key.toUpperCase();
      if (upper.startsWith('AHA_') || upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR' || drop.has(upper)) delete target[key];
    }
  };
  stripDisallowed(env);
  if (process.platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key !== 'PATH' && key.toUpperCase() === 'PATH') delete env[key];
    }
  }
  if (launch) {
    env = applyLaunchPlanEnv(env, launch, process.platform);
    stripDisallowed(env);
  }
  if (process.platform !== 'win32') return { ...env, ...extra };
  for (const [key, value] of Object.entries(extra)) {
    const targetKey = key.toUpperCase() === 'PATH' ? 'PATH' : key;
    for (const existing of Object.keys(env)) {
      if (existing !== targetKey && existing.toUpperCase() === targetKey.toUpperCase()) delete env[existing];
    }
    env[targetKey] = value;
  }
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
  // npm shims run through node (or the package's own exe) so no shell sits between us and the CLI.
  const launch = localTools.launchCommand(input.command);
  const file = launch.file;
  const args = [...launch.args, ...input.args];
  const env = agentEnvironment(input.env, input.envToDelete, launch);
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
