import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CrashBreadcrumbs } from './crash-breadcrumbs.js';
import { RateLimiter } from './crash-breadcrumbs.js';
import { serializeError } from './redaction.js';
import type { LoggerLike } from './runtime-logger.js';

/**
 * Process-level crash guards shared by the Electron main process and the terminal daemon. Pure
 * Node: the Electron-specific wiring (dialogs, windows, `app.exit`) is injected by the caller.
 */

const BENIGN_CODES = new Set(['EIO', 'EPIPE']);

/**
 * A PTY that closed under a pending read (`read EIO`) or a pipe whose reader went away (`EPIPE`)
 * is expected during terminal teardown and must not end the process.
 */
export function isBenignStreamError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === 'string') return BENIGN_CODES.has(code);
  const message = (error as Error).message;
  return typeof message === 'string' && /^(?:read|write) (?:EIO|EPIPE)$/.test(message);
}

type GuardTarget = Pick<NodeJS.Process, 'on' | 'off'> & {
  stdout?: { on?: NodeJS.WritableStream['on']; off?: NodeJS.WritableStream['off'] } | null;
  stderr?: { on?: NodeJS.WritableStream['on']; off?: NodeJS.WritableStream['off'] } | null;
};

export interface ProcessGuardOptions {
  processName: string;
  logger: LoggerLike;
  breadcrumbs?: CrashBreadcrumbs | null;
  /** Ends the process after a fatal error was recorded. Must not show a modal. */
  exit: (code: number) => void;
  /** Best-effort synchronous cleanup between recording a fatal error and exiting. */
  beforeFatalExit?: (error: unknown) => void;
  rejectionLimiter?: RateLimiter;
  benignLimiter?: RateLimiter;
  target?: GuardTarget;
}

export interface ProcessGuards {
  handleUncaughtException(error: unknown): void;
  handleUnhandledRejection(reason: unknown): void;
  /** True once a fatal error started the controlled exit. */
  readonly exiting: boolean;
  dispose(): void;
}

export function installProcessGuards(options: ProcessGuardOptions): ProcessGuards {
  const target = options.target ?? process;
  const { logger, breadcrumbs, processName } = options;
  const rejections = options.rejectionLimiter ?? new RateLimiter({ limit: 20, windowMs: 60_000 });
  const benign = options.benignLimiter ?? new RateLimiter({ limit: 10, windowMs: 60_000 });
  let exiting = false;

  const noteBenign = (source: string, error: unknown) => {
    const verdict = benign.take(source);
    if (!verdict.allowed) return;
    try {
      logger.warn('process-guard', `${processName}: ignored benign ${source} error`, {
        error: serializeError(error, 2_000),
        ...(verdict.suppressedSinceLast ? { suppressedSinceLast: verdict.suppressedSinceLast } : {}),
      });
    } catch { /* never throws */ }
  };

  const handleUncaughtException = (error: unknown) => {
    if (isBenignStreamError(error)) {
      noteBenign('uncaughtException', error);
      return;
    }
    if (exiting) {
      // A second fatal error while the first one is being handled: record and leave at once.
      try { logger.fatalSync('process-guard', `${processName}: uncaught exception during fatal exit`, serializeError(error)); } catch { /* ignore */ }
      try { options.exit(1); } catch { /* ignore */ }
      return;
    }
    exiting = true;
    const detail = serializeError(error);
    try { breadcrumbs?.record({ kind: 'uncaught-exception', severity: 'fatal', message: `${detail.name}: ${detail.message}`, detail }, { sync: true }); } catch { /* ignore */ }
    try { logger.fatalSync('process-guard', `${processName}: uncaught exception, exiting`, detail); } catch { /* ignore */ }
    try { options.beforeFatalExit?.(error); } catch (cleanupError) {
      try { logger.fatalSync('process-guard', 'fatal cleanup failed', serializeError(cleanupError)); } catch { /* ignore */ }
    }
    try { options.exit(1); } catch { /* ignore */ }
  };

  const handleUnhandledRejection = (reason: unknown) => {
    if (isBenignStreamError(reason)) {
      noteBenign('unhandledRejection', reason);
      return;
    }
    const verdict = rejections.take('unhandledRejection');
    if (!verdict.allowed) return;
    const detail = serializeError(reason);
    const extra = verdict.suppressedSinceLast ? { suppressedSinceLast: verdict.suppressedSinceLast } : {};
    try {
      breadcrumbs?.record({ kind: 'unhandled-rejection', severity: 'error', message: `${detail.name}: ${detail.message}`, detail, ...extra });
    } catch { /* ignore */ }
    try { logger.error('process-guard', `${processName}: unhandled promise rejection`, { ...detail, ...extra }); } catch { /* ignore */ }
  };

  const onStdout = (error: unknown) => noteBenign('stdout', error);
  const onStderr = (error: unknown) => noteBenign('stderr', error);
  const onUncaught = (error: unknown) => handleUncaughtException(error);
  const onRejection = (reason: unknown) => handleUnhandledRejection(reason);

  target.on('uncaughtException', onUncaught);
  target.on('unhandledRejection', onRejection);
  try { target.stdout?.on?.('error', onStdout); } catch { /* no stdout */ }
  try { target.stderr?.on?.('error', onStderr); } catch { /* no stderr */ }

  return {
    handleUncaughtException,
    handleUnhandledRejection,
    get exiting() { return exiting; },
    dispose() {
      target.off('uncaughtException', onUncaught);
      target.off('unhandledRejection', onRejection);
      try { target.stdout?.off?.('error', onStdout); } catch { /* ignore */ }
      try { target.stderr?.off?.('error', onStderr); } catch { /* ignore */ }
    },
  };
}

/**
 * Circuit breaker for automatic recovery (renderer reloads): at most `maxAttempts` automatic
 * attempts in `windowMs`, after which the caller must ask the person.
 */
export class RecoveryBreaker {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private attempts: number[] = [];

  constructor(options: { maxAttempts?: number; windowMs?: number; now?: () => number } = {}) {
    this.maxAttempts = Math.max(0, options.maxAttempts ?? 2);
    this.windowMs = Math.max(1, options.windowMs ?? 60_000);
    this.now = options.now ?? Date.now;
  }

  /** `auto` records an automatic attempt; `ask` means the budget for this window is spent. */
  next(): 'auto' | 'ask' {
    const now = this.now();
    this.attempts = this.attempts.filter(at => now - at < this.windowMs);
    if (this.attempts.length >= this.maxAttempts) return 'ask';
    this.attempts.push(now);
    return 'auto';
  }

  reset(): void {
    this.attempts = [];
  }
}

/** Measures how long a window stayed unresponsive. */
export class HangTracker {
  private since: number | null = null;
  constructor(private readonly now: () => number = Date.now) {}

  /** True when this call started a new hang. */
  begin(): boolean {
    if (this.since !== null) return false;
    this.since = this.now();
    return true;
  }

  /** Duration of the hang that just ended, or null when none was running. */
  end(): number | null {
    if (this.since === null) return null;
    const duration = this.now() - this.since;
    this.since = null;
    return duration;
  }

  get hangingSince(): number | null { return this.since; }
}

export const DEFAULT_QUIT_TIMEOUT_MS = 15_000;

/** `AHA_QUIT_TIMEOUT_MS` overrides the quit deadline (tests, slow machines); bounded to 0.1s–10min. */
export function resolveQuitTimeoutMs(env: Record<string, string | undefined> = process.env, fallback = DEFAULT_QUIT_TIMEOUT_MS): number {
  const raw = Number(env.AHA_QUIT_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(600_000, Math.max(100, Math.floor(raw)));
}

/** Named shutdown phases, so a timed-out quit can say where it got stuck. */
export class PhaseTracker {
  private phase = 'idle';
  private startedAt: number;
  private readonly done: Array<{ phase: string; ms: number }> = [];

  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  enter(phase: string): void {
    const at = this.now();
    if (this.phase !== 'idle') this.done.push({ phase: this.phase, ms: at - this.startedAt });
    this.phase = phase;
    this.startedAt = at;
  }

  snapshot(): { current: string; currentMs: number; completed: Array<{ phase: string; ms: number }> } {
    return { current: this.phase, currentMs: this.now() - this.startedAt, completed: [...this.done] };
  }
}

/**
 * Runs `work` with a hard deadline. On timeout `onTimeout` runs once and the result reports it;
 * the work keeps running in the background (it cannot be cancelled), but nobody waits for it.
 */
export async function withDeadline<T>(
  work: Promise<T>,
  ms: number,
  onTimeout: () => void,
): Promise<{ timedOut: false; value: T } | { timedOut: true } | { timedOut: false; error: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    const outcome = await Promise.race([
      work.then(value => ({ value }), error => ({ error })),
      deadline,
    ]);
    if (outcome === 'timeout') {
      try { onTimeout(); } catch { /* ignore */ }
      return { timedOut: true };
    }
    if ('error' in outcome) return { timedOut: false, error: outcome.error };
    return { timedOut: false, value: outcome.value };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A bounded shutdown missed its deadline; the Profile may still be open, so nothing may overwrite it. */
export class ShutdownTimeoutError extends Error {
  readonly code = 'SHUTDOWN_TIMEOUT';

  constructor(readonly timeoutMs: number, readonly phase: string) {
    super(`关闭运行任务超过 ${Math.round(timeoutMs / 100) / 10} 秒仍未完成（停在 ${phase}），已中止本次操作以保护数据`);
    this.name = 'ShutdownTimeoutError';
  }
}

/**
 * Like `withDeadline`, but a miss throws `ShutdownTimeoutError` (after `onTimeout`) and a failure
 * rethrows, for callers that must not continue unless the work is confirmed finished.
 */
export async function requireWithinDeadline<T>(
  work: Promise<T>,
  ms: number,
  options: { phase: () => string; onTimeout: () => void },
): Promise<T> {
  const outcome = await withDeadline(work, ms, options.onTimeout);
  if (outcome.timedOut) throw new ShutdownTimeoutError(ms, options.phase());
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

export interface GpuHealthRecord {
  version: 1;
  /** Timestamps of recent abnormal GPU process exits. */
  crashes: number[];
  /** Set when the person chose software rendering; cleared after `softwareRenderingTtlMs`. */
  softwareRenderingSince?: number;
}

export const GPU_HEALTH_DEFAULTS = {
  crashThreshold: 2,
  crashWindowMs: 24 * 60 * 60 * 1000,
  softwareRenderingTtlMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export function readGpuHealth(file: string): GpuHealthRecord {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<GpuHealthRecord>;
    return {
      version: 1,
      crashes: Array.isArray(parsed.crashes) ? parsed.crashes.filter((at): at is number => typeof at === 'number').slice(-20) : [],
      ...(typeof parsed.softwareRenderingSince === 'number' ? { softwareRenderingSince: parsed.softwareRenderingSince } : {}),
    };
  } catch {
    return { version: 1, crashes: [] };
  }
}

function writeGpuHealth(file: string, record: GpuHealthRecord): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, file);
  } catch { /* best effort */ }
}

/** True while a software-rendering choice is in force. */
export function softwareRenderingActive(record: GpuHealthRecord, now = Date.now()): boolean {
  return typeof record.softwareRenderingSince === 'number'
    && now - record.softwareRenderingSince < GPU_HEALTH_DEFAULTS.softwareRenderingTtlMs;
}

/** Persists one abnormal GPU exit; `repeated` means the person should be offered software rendering. */
export function recordGpuCrash(file: string, now = Date.now()): { record: GpuHealthRecord; repeated: boolean } {
  const current = readGpuHealth(file);
  const crashes = [...current.crashes.filter(at => now - at < GPU_HEALTH_DEFAULTS.crashWindowMs), now].slice(-20);
  const record: GpuHealthRecord = { ...current, crashes };
  writeGpuHealth(file, record);
  return { record, repeated: crashes.length >= GPU_HEALTH_DEFAULTS.crashThreshold && !softwareRenderingActive(record, now) };
}

export function chooseSoftwareRendering(file: string, now = Date.now()): void {
  writeGpuHealth(file, { version: 1, crashes: [], softwareRenderingSince: now });
}
