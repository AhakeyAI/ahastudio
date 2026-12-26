import { readFileSync } from 'node:fs';
import { MiB, RotatingFile, rotatedSiblings } from './rotating-file.js';
import { redactText, redactValue, safeJson, serializeError } from './redaction.js';

export type BreadcrumbSeverity = 'fatal' | 'error' | 'warn' | 'info';

export interface CrashBreadcrumbInput {
  kind: string;
  severity: BreadcrumbSeverity;
  message: string;
  detail?: unknown;
  /** Events of the same kind dropped by rate limiting since the previous recorded one. */
  suppressedSinceLast?: number;
}

export interface CrashBreadcrumb extends CrashBreadcrumbInput {
  ts: string;
  process: string;
  pid: number;
}

export interface CrashBreadcrumbsOptions {
  file: string;
  process: string;
  maxFileBytes?: number;
  maxFiles?: number;
  totalCapBytes?: number;
  now?: () => number;
}

/**
 * Append-only JSONL trail of crash-relevant events (fatal exceptions, rejected promises, gone
 * child/renderer processes, hangs, quit timeouts). Every entry is redacted before it is written.
 */
export class CrashBreadcrumbs {
  readonly file: string;
  private readonly sink: RotatingFile;
  private readonly processName: string;
  private readonly now: () => number;

  constructor(options: CrashBreadcrumbsOptions) {
    this.file = options.file;
    this.processName = options.process;
    this.now = options.now ?? Date.now;
    this.sink = new RotatingFile({
      file: options.file,
      maxFileBytes: options.maxFileBytes ?? 1 * MiB,
      maxFiles: options.maxFiles ?? 3,
      totalCapBytes: options.totalCapBytes ?? 100 * MiB,
    });
  }

  /** Records one entry; `sync` writes before returning (use on paths that exit right after). */
  record(input: CrashBreadcrumbInput, options: { sync?: boolean } = {}): void {
    let line: string;
    try {
      const entry: CrashBreadcrumb = {
        ts: new Date(this.now()).toISOString(),
        process: this.processName,
        pid: process.pid,
        kind: String(input.kind).slice(0, 80),
        severity: input.severity,
        message: redactText(String(input.message ?? '')).slice(0, 4_000),
        ...(input.detail !== undefined ? { detail: redactValue(normalizeDetail(input.detail)) } : {}),
        ...(input.suppressedSinceLast ? { suppressedSinceLast: input.suppressedSinceLast } : {}),
      };
      line = `${safeJson(entry).slice(0, 32 * 1024)}\n`;
    } catch {
      return;
    }
    if (options.sync) this.sink.appendSync(line);
    else void this.sink.append(line);
  }

  flush(): Promise<void> {
    return this.sink.flush();
  }

  /** Newest-last entries from the active and rotated files. Unparseable lines are skipped. */
  readRecent(limit = 200): CrashBreadcrumb[] {
    const out: CrashBreadcrumb[] = [];
    for (const file of rotatedSiblings(this.file)) {
      let text = '';
      try { text = readFileSync(file, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line) as CrashBreadcrumb); } catch { /* torn line */ }
      }
    }
    return out.slice(-Math.max(1, limit));
  }
}

function normalizeDetail(detail: unknown): unknown {
  if (detail instanceof Error) return serializeError(detail);
  if (detail && typeof detail === 'object') {
    try { return JSON.parse(safeJson(detail)); } catch { return '<unserializable>'; }
  }
  return detail;
}

/**
 * Sliding-window limiter for noisy events (unhandled rejections, benign stream errors). A denied
 * event is counted; the next allowed one reports how many were suppressed in between.
 */
export class RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly hits = new Map<string, number[]>();
  private readonly suppressed = new Map<string, number>();

  constructor(options: { limit?: number; windowMs?: number; now?: () => number } = {}) {
    this.limit = Math.max(1, options.limit ?? 20);
    this.windowMs = Math.max(1, options.windowMs ?? 60_000);
    this.now = options.now ?? Date.now;
  }

  take(key = 'default'): { allowed: boolean; suppressedSinceLast: number } {
    const now = this.now();
    const hits = (this.hits.get(key) ?? []).filter(at => now - at < this.windowMs);
    if (hits.length >= this.limit) {
      this.hits.set(key, hits);
      this.suppressed.set(key, (this.suppressed.get(key) ?? 0) + 1);
      return { allowed: false, suppressedSinceLast: this.suppressed.get(key)! };
    }
    hits.push(now);
    this.hits.set(key, hits);
    const suppressedSinceLast = this.suppressed.get(key) ?? 0;
    this.suppressed.delete(key);
    return { allowed: true, suppressedSinceLast };
  }
}

let defaultTrail: CrashBreadcrumbs | null = null;

export function setCrashBreadcrumbs(trail: CrashBreadcrumbs | null): void {
  defaultTrail = trail;
}

export function getCrashBreadcrumbs(): CrashBreadcrumbs | null {
  return defaultTrail;
}

/** Records into the process trail when one is installed; a no-op otherwise. Never throws. */
export function recordCrashBreadcrumb(input: CrashBreadcrumbInput, options: { sync?: boolean } = {}): void {
  try { defaultTrail?.record(input, options); } catch { /* never throws */ }
}
