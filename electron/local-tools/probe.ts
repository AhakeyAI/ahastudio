// Runs one short, non-interactive check of a local program: no shell, a time limit, an output cap,
// and the whole process tree ended on timeout or cancel. The caller parses the result and drops it;
// raw output never leaves this module's caller.
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { join } from 'node:path';

export interface ProbeCommand {
  file: string;
  args: readonly string[];
}

export interface ProbeOptions {
  timeoutMs: number;
  /** Bytes kept per stream; output past it is dropped and the run is ended. */
  maxBytes?: number;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  /** Test seam. */
  spawnImpl?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  killTree?: (child: ChildProcess, platform: NodeJS.Platform) => void;
}

export interface ProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  overflow: boolean;
  canceled: boolean;
  /** Why the program could not be started (ENOENT, EACCES…), or null. */
  spawnError: string | null;
  durationMs: number;
}

export const DEFAULT_PROBE_MAX_BYTES = 64 * 1024;

/** Ends `child` and everything it started (npm shims start node, which starts the native CLI). */
export function killProcessTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  const pid = child.pid;
  if (!pid) return;
  if (platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // Already gone, or taskkill missing: fall back to the direct child.
      try { child.kill(); } catch { /* ignore */ }
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

export function runProbe(command: ProbeCommand, options: ProbeOptions): Promise<ProbeResult> {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? DEFAULT_PROBE_MAX_BYTES;
  const started = Date.now();
  const spawnImpl = options.spawnImpl ?? ((file, args, opts) => spawn(file, [...args], opts));
  const killTree = options.killTree ?? killProcessTree;
  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let overflow = false;
    let canceled = false;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let child: ChildProcess;
    const finish = (exitCode: number | null, spawnError: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut, overflow, canceled, spawnError,
        durationMs: Date.now() - started,
      });
    };
    const stop = () => {
      if (child) killTree(child, platform);
    };
    const onAbort = () => {
      canceled = true;
      stop();
      finish(null, null);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
      finish(null, null);
    }, options.timeoutMs);
    timer.unref?.();
    try {
      child = spawnImpl(command.file, command.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        // Own process group on POSIX so the whole tree can be ended.
        detached: platform !== 'win32',
      });
    } catch (error) {
      finish(null, error instanceof Error ? error.message : String(error));
      return;
    }
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (chunks: Buffer[], which: 'out' | 'err') => (chunk: Buffer) => {
      if (settled) return;
      const used = which === 'out' ? outBytes : errBytes;
      const room = maxBytes - used;
      if (room > 0) chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      if (which === 'out') outBytes += chunk.length; else errBytes += chunk.length;
      if (chunk.length > room) {
        overflow = true;
        stop();
        finish(null, null);
      }
    };
    child.stdout?.on('data', collect(out, 'out'));
    child.stderr?.on('data', collect(err, 'err'));
    if (platform !== 'win32' && child.pid && !options.spawnImpl) {
      // Shell startup files can leave a background child holding our pipes on a normal exit.
      child.once('exit', () => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* group already gone */ }
      });
    }
    child.once('error', (error) => finish(null, (error as NodeJS.ErrnoException).code ?? error.message));
    child.once('close', (code) => finish(code, null));
  });
}
