import type { CrashBreadcrumbInput } from './crash-breadcrumbs.js';
import { HangTracker, RecoveryBreaker } from './process-guards.js';
import type { LoggerLike } from './runtime-logger.js';

/**
 * Decides how a window recovers from a gone renderer, a hang or a failed main-frame load. Pure:
 * the caller binds it to a BrowserWindow's events and supplies reload / prompt / quit.
 */

export type RecoveryChoice = 'reload' | 'export' | 'quit';

export interface WindowRecoveryDeps {
  /** Log scope, e.g. `main-window`. */
  name: string;
  logger: LoggerLike;
  breadcrumb: (input: CrashBreadcrumbInput, options?: { sync?: boolean }) => void;
  reload: () => void;
  /** Asks the person; resolves with their choice. Only one prompt is shown at a time. */
  ask: (reason: string) => Promise<RecoveryChoice>;
  exportDiagnostics: () => Promise<void>;
  quit: () => void;
  /** True while the app shuts down or the window is closing: nothing is recovered then. */
  isQuitting: () => boolean;
  breaker?: RecoveryBreaker;
  hang?: HangTracker;
  /** Delay before reloading after a failed load, so a broken server is not hammered. */
  failedLoadDelayMs?: number;
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface RenderGoneDetails {
  reason: string;
  exitCode?: number;
}

export interface WindowRecovery {
  renderProcessGone(details: RenderGoneDetails): void;
  unresponsive(): void;
  responsive(): void;
  didFailLoad(code: number, description: string, url: string, isMainFrame: boolean): void;
  /** Settles when no prompt or scheduled reload is pending (tests). */
  idle(): Promise<void>;
  dispose(): void;
}

/** ERR_ABORTED: a newer navigation replaced the load; never a failure. */
const ERR_ABORTED = -3;

export function createWindowRecovery(deps: WindowRecoveryDeps): WindowRecovery {
  const breaker = deps.breaker ?? new RecoveryBreaker({ maxAttempts: 2, windowMs: 60_000 });
  const hang = deps.hang ?? new HangTracker();
  const schedule = deps.schedule ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  const scope = deps.name;
  let disposed = false;
  let prompting: Promise<void> | null = null;
  let cancelScheduled: (() => void) | null = null;
  let scheduledDone: Promise<void> = Promise.resolve();

  const active = () => !disposed && !deps.isQuitting();

  const prompt = (reason: string) => {
    if (prompting) return;
    prompting = (async () => {
      try {
        for (;;) {
          if (!active()) return;
          const choice = await deps.ask(reason);
          deps.logger.info(scope, 'recovery choice', { reason, choice });
          if (!active()) return;
          if (choice === 'export') {
            try { await deps.exportDiagnostics(); } catch (error) {
              deps.logger.warn(scope, 'diagnostics export from recovery prompt failed', error);
            }
            continue;
          }
          if (choice === 'quit') {
            deps.quit();
            return;
          }
          breaker.reset();
          deps.reload();
          return;
        }
      } catch (error) {
        deps.logger.error(scope, 'recovery prompt failed', error);
      } finally {
        prompting = null;
      }
    })();
  };

  const recover = (reason: string, delayMs = 0) => {
    if (!active()) return;
    if (breaker.next() === 'ask') {
      deps.logger.warn(scope, 'automatic recovery budget spent; asking the person', { reason });
      prompt(reason);
      return;
    }
    deps.logger.info(scope, 'reloading automatically', { reason, delayMs });
    if (delayMs <= 0) {
      deps.reload();
      return;
    }
    cancelScheduled?.();
    scheduledDone = new Promise<void>((resolve) => {
      const cancel = schedule(() => {
        cancelScheduled = null;
        resolve();
        if (active()) deps.reload();
      }, delayMs);
      cancelScheduled = () => { cancel(); cancelScheduled = null; resolve(); };
    });
  };

  return {
    renderProcessGone(details) {
      const quitting = !active();
      const clean = details.reason === 'clean-exit';
      deps.logger.error(scope, 'renderer process gone', { ...details, quitting });
      deps.breadcrumb({
        kind: 'render-process-gone',
        severity: clean ? 'info' : 'error',
        message: `${scope}: ${details.reason}`,
        detail: { ...details, quitting },
      }, { sync: true });
      hang.end();
      if (quitting || clean) return;
      recover(`render-process-gone:${details.reason}`);
    },
    unresponsive() {
      if (!hang.begin()) return;
      deps.logger.warn(scope, 'window unresponsive');
      deps.breadcrumb({ kind: 'window-unresponsive', severity: 'warn', message: `${scope} stopped responding` });
    },
    responsive() {
      const durationMs = hang.end();
      if (durationMs === null) return;
      deps.logger.warn(scope, 'window responsive again', { durationMs });
      deps.breadcrumb({ kind: 'window-responsive', severity: 'info', message: `${scope} responsive after ${durationMs}ms`, detail: { durationMs } });
    },
    didFailLoad(code, description, url, isMainFrame) {
      if (code === ERR_ABORTED) return;
      if (!isMainFrame) {
        deps.logger.debug(scope, 'subframe load failed', { code, description, url });
        return;
      }
      deps.logger.error(scope, 'main frame load failed', { code, description, url });
      deps.breadcrumb({ kind: 'did-fail-load', severity: 'error', message: `${scope}: ${code} ${description}`, detail: { code, description, url } });
      recover(`did-fail-load:${code}`, deps.failedLoadDelayMs ?? 1_000);
    },
    async idle() {
      await scheduledDone;
      while (prompting) await prompting;
    },
    dispose() {
      disposed = true;
      cancelScheduled?.();
      hang.end();
    },
  };
}
