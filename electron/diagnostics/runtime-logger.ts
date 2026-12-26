import { MiB, RotatingFile, type RotatingFileOptions } from './rotating-file.js';
import { redactText, safeJson, serializeError } from './redaction.js';
import { join } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** The per-process files under `<runtime>/logs/`. */
export const LOG_FILES = {
  main: 'main.log',
  terminalDaemon: 'terminal-daemon.log',
  renderer: 'renderer-errors.log',
} as const;

export const LOG_DEFAULTS = {
  maxFileBytes: 5 * MiB,
  maxFiles: 5,
  /** main + daemon + renderer streams at 5 x 5 MiB each, plus breadcrumbs, stay under this. */
  totalCapBytes: 100 * MiB,
  maxLineChars: 64 * 1024,
  /** Lines waiting for an async write beyond this are dropped and counted, never buffered forever. */
  maxBufferedChars: 2 * MiB,
} as const;

export interface RuntimeLoggerOptions extends Omit<RotatingFileOptions, 'file'> {
  dir: string;
  fileName: string;
  /** Extra redaction applied after the shared redaction (tests, per-process secrets). */
  redact?: (text: string) => string;
  now?: () => number;
  maxLineChars?: number;
}

export interface LoggerLike {
  debug(scope: string, message: string, detail?: unknown): void;
  info(scope: string, message: string, detail?: unknown): void;
  warn(scope: string, message: string, detail?: unknown): void;
  error(scope: string, message: string, detail?: unknown): void;
  /** Synchronous write for paths that may end the process right after. */
  fatalSync(scope: string, message: string, detail?: unknown): void;
}

/**
 * Rotating, redacted, never-throwing line logger. Ordinary lines are batched and written
 * asynchronously; `fatalSync` / `flushSync` write synchronously so a crash path leaves a record
 * even when the process exits on the next line.
 */
export class RuntimeLogger implements LoggerLike {
  readonly file: string;
  private readonly sink: RotatingFile;
  private readonly redact: (text: string) => string;
  private readonly now: () => number;
  private readonly maxLineChars: number;
  private buffer: string[] = [];
  private bufferedChars = 0;
  private dropped = 0;
  private draining: Promise<void> | null = null;

  constructor(options: RuntimeLoggerOptions) {
    this.file = join(options.dir, options.fileName);
    this.sink = new RotatingFile({
      file: this.file,
      maxFileBytes: options.maxFileBytes ?? LOG_DEFAULTS.maxFileBytes,
      maxFiles: options.maxFiles ?? LOG_DEFAULTS.maxFiles,
      totalCapBytes: options.totalCapBytes ?? LOG_DEFAULTS.totalCapBytes,
    });
    const extra = options.redact;
    this.redact = extra ? (text) => extra(redactText(text)) : (text) => redactText(text);
    this.now = options.now ?? Date.now;
    this.maxLineChars = options.maxLineChars ?? LOG_DEFAULTS.maxLineChars;
  }

  get writeFailures(): number { return this.sink.failureCount; }

  debug(scope: string, message: string, detail?: unknown): void { this.write('debug', scope, message, detail); }
  info(scope: string, message: string, detail?: unknown): void { this.write('info', scope, message, detail); }
  warn(scope: string, message: string, detail?: unknown): void { this.write('warn', scope, message, detail); }
  error(scope: string, message: string, detail?: unknown): void { this.write('error', scope, message, detail); }

  fatalSync(scope: string, message: string, detail?: unknown): void {
    this.write('fatal', scope, message, detail, true);
  }

  write(level: LogLevel, scope: string, message: string, detail?: unknown, sync = false): void {
    let line: string;
    try {
      line = this.format(level, scope, message, detail);
    } catch {
      return;
    }
    if (sync) {
      this.flushSync();
      this.sink.appendSync(line);
      return;
    }
    if (this.bufferedChars + line.length > LOG_DEFAULTS.maxBufferedChars) {
      this.dropped += 1;
      return;
    }
    this.buffer.push(line);
    this.bufferedChars += line.length;
    if (!this.draining) this.draining = this.drain();
  }

  /** Writes every buffered line synchronously. */
  flushSync(): void {
    const chunk = this.takeBuffer();
    if (chunk) this.sink.appendSync(chunk);
  }

  /** Resolves once every line logged so far reached the file (or failed). */
  async flush(): Promise<void> {
    while (this.draining) await this.draining;
    await this.sink.flush();
  }

  private takeBuffer(): string {
    if (this.buffer.length === 0 && this.dropped === 0) return '';
    let chunk = this.buffer.join('');
    if (this.dropped > 0) {
      chunk += this.format('warn', 'logger', `dropped ${this.dropped} log line(s) while the disk was slow`);
      this.dropped = 0;
    }
    this.buffer = [];
    this.bufferedChars = 0;
    return chunk;
  }

  private async drain(): Promise<void> {
    try {
      // Yield once so lines logged in the same tick land in one write.
      await Promise.resolve();
      for (let chunk = this.takeBuffer(); chunk; chunk = this.takeBuffer()) {
        await this.sink.append(chunk);
      }
    } finally {
      this.draining = null;
    }
  }

  private format(level: LogLevel, scope: string, message: string, detail?: unknown): string {
    let text = `${new Date(this.now()).toISOString()} ${level.toUpperCase().padEnd(5)} [${process.pid}] [${scope}] ${message}`;
    if (detail !== undefined) {
      text += ` | ${detail instanceof Error ? safeJson(serializeError(detail)) : typeof detail === 'string' ? detail : safeJson(detail)}`;
    }
    text = this.redact(text);
    if (text.length > this.maxLineChars) text = `${text.slice(0, this.maxLineChars)} …[truncated ${text.length - this.maxLineChars} chars]`;
    return `${text.replace(/\r?\n/g, '\n    ')}\n`;
  }
}

let defaultLogger: LoggerLike | null = null;

/** Sets the process-wide logger used by headless modules that log without plumbing a logger. */
export function setRuntimeLogger(logger: LoggerLike | null): void {
  defaultLogger = logger;
}

export function getRuntimeLogger(): LoggerLike | null {
  return defaultLogger;
}

/**
 * Logs through the process logger when one is installed, else to the console. Never both, so a
 * mirrored console never records the same line twice.
 */
export const runtimeLog: LoggerLike = {
  debug: (scope, message, detail) => route('debug', scope, message, detail),
  info: (scope, message, detail) => route('info', scope, message, detail),
  warn: (scope, message, detail) => route('warn', scope, message, detail),
  error: (scope, message, detail) => route('error', scope, message, detail),
  fatalSync: (scope, message, detail) => route('fatal', scope, message, detail),
};

function route(level: LogLevel, scope: string, message: string, detail?: unknown): void {
  try {
    const logger = defaultLogger;
    if (logger) {
      if (level === 'fatal') logger.fatalSync(scope, message, detail);
      else logger[level](scope, message, detail);
      return;
    }
    const line = `[${scope}] ${message}`;
    if (level === 'debug' || level === 'info') return;
    if (level === 'warn') console.warn(line, detail ?? '');
    else console.error(line, detail ?? '');
  } catch { /* logging never throws */ }
}

type ConsoleMethod = 'warn' | 'error';

/**
 * Mirrors `console.warn` / `console.error` into the runtime log while keeping the original output.
 * Returns a function that restores the console.
 */
export function mirrorConsole(logger: LoggerLike, target: Pick<Console, ConsoleMethod> = console): () => void {
  const saved = { warn: target.warn, error: target.error };
  const originals: Record<ConsoleMethod, (...args: unknown[]) => void> = {
    warn: saved.warn.bind(target),
    error: saved.error.bind(target),
  };
  let inside = false;
  for (const method of ['warn', 'error'] as const) {
    target[method] = (...args: unknown[]) => {
      try { originals[method](...args); } catch { /* broken stdout (EPIPE) */ }
      if (inside) return;
      inside = true;
      try {
        logger[method]('console', args.map(formatConsoleArg).join(' '));
      } catch { /* ignore */ } finally {
        inside = false;
      }
    };
  }
  return () => {
    target.warn = saved.warn;
    target.error = saved.error;
  };
}

function formatConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}${arg.stack ? `\n${arg.stack}` : ''}`;
  return safeJson(arg);
}
