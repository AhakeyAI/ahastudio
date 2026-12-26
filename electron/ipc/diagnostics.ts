import { shell, type IpcMainInvokeEvent } from 'electron';
import { mkdir } from 'node:fs/promises';
import { RateLimiter, recordCrashBreadcrumb } from '../diagnostics/crash-breadcrumbs.js';
import type { LoggerLike } from '../diagnostics/runtime-logger.js';
import { errorMessage } from '../format-error.js';
import type { RendererErrorReport } from './ipc-schemas.js';
import { createIpcGuard, senderIdOf, type SenderPolicy } from './validators.js';

/** Why the Profile stopped accepting writes; shown as a persistent banner until restart. */
export interface PersistenceFatalState {
  at: number;
  code: string;
  message: string;
}

export const PERSISTENCE_FATAL_CHANNEL = 'diagnostics:persistence-fatal';

export interface DiagnosticsIpcDeps {
  /** Application windows (main and settings). */
  authorize: SenderPolicy;
  /** Sink for renderer error reports (`renderer-errors.log`). */
  rendererLog: LoggerLike;
  /** Writes a redacted runtime bundle and returns its folder; null when the person cancelled. */
  exportBundle(event: IpcMainInvokeEvent): Promise<{ dir: string } | null>;
  logsDir: string;
  persistenceState(): PersistenceFatalState | null;
  /** Defaults to `shell.openPath`; returns an error string, empty on success. */
  openPath?: (path: string) => Promise<string>;
  /** Reports per sender and boundary; defaults to 10 per minute. */
  reportLimiter?: RateLimiter;
}

export function registerDiagnosticsIpc(deps: DiagnosticsIpcDeps): void {
  const ipc = createIpcGuard(deps.authorize);
  const limiter = deps.reportLimiter ?? new RateLimiter({ limit: 10, windowMs: 60_000 });
  const openPath = deps.openPath ?? ((path: string) => shell.openPath(path));

  ipc.handle('diagnostics:report-renderer-error', (event, report: RendererErrorReport) => {
    const sender = senderIdOf(event);
    const gate = limiter.take(`${sender ?? 'unknown'}:${report.boundaryId}`);
    if (!gate.allowed) return { ok: true, logged: false };
    const detail = {
      sender,
      boundaryId: report.boundaryId,
      name: report.name,
      url: report.url,
      stack: report.stack,
      componentStack: report.componentStack,
      ...(gate.suppressedSinceLast ? { suppressedSinceLast: gate.suppressedSinceLast } : {}),
    };
    deps.rendererLog.error(`boundary:${report.boundaryId}`, report.message, detail);
    recordCrashBreadcrumb({
      kind: 'renderer-error',
      severity: 'error',
      message: `[${report.boundaryId}] ${report.name ? `${report.name}: ` : ''}${report.message}`.slice(0, 1_000),
      detail: { sender, boundaryId: report.boundaryId, url: report.url },
      suppressedSinceLast: gate.suppressedSinceLast,
    });
    return { ok: true, logged: true };
  });

  ipc.handle('diagnostics:export-bundle', async (event) => {
    try {
      const result = await deps.exportBundle(event);
      return result ? { ok: true, dir: result.dir } : { ok: false, cancelled: true, error: '已取消' };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });

  ipc.handle('diagnostics:open-logs-dir', async () => {
    try {
      await mkdir(deps.logsDir, { recursive: true });
      const failure = await openPath(deps.logsDir);
      return failure ? { ok: false, error: failure } : { ok: true, dir: deps.logsDir };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });

  ipc.handle('diagnostics:persistence-state', () => deps.persistenceState());
}
