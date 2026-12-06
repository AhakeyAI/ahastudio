import { app, ipcMain, type BrowserWindow, type WebContents } from 'electron';
import { z } from 'zod';
import { SystemMetricsSampler } from '../system-metrics.js';
import { handleSecure, mainWindowSenderPolicy, type SenderPolicy } from './validators.js';

const SAMPLE_MS = 2000;

interface Subscription {
  window: BrowserWindow;
  contents: WebContents;
  detailActive: boolean;
}

export function registerSystemMetricsIpc(
  getMainWindow: () => BrowserWindow | null,
  sampler: Pick<SystemMetricsSampler, 'sample' | 'resetCpu'> = new SystemMetricsSampler(() => app.getAppMetrics()),
): { dispose(): void } {
  let subscription: Subscription | undefined;
  let stopWatching: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let sampling: AbortController | undefined;

  const authorizeWindow = mainWindowSenderPolicy(() => getMainWindow()?.webContents.id ?? null);
  const authorize: SenderPolicy = event => authorizeWindow(event) === true &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame;

  function isVisible(view: Subscription): boolean {
    return view.window === getMainWindow() && !view.window.isDestroyed() && !view.contents.isDestroyed() &&
      view.window.isVisible() && !view.window.isMinimized();
  }

  async function poll() {
    const view = subscription;
    if (sampling || !view || !isVisible(view)) return;
    const controller = sampling = new AbortController();
    try {
      const snapshot = await sampler.sample(view.detailActive, controller.signal);
      if (!controller.signal.aborted && subscription === view && isVisible(view)) {
        view.contents.send('system-metrics:update', snapshot);
      }
    } catch { /* A closing window can lose its renderer during collection. */ }
    finally {
      sampling = undefined;
      if (controller.signal.aborted && timer) void poll();
    }
  }

  function updateVisibility() {
    if (subscription && isVisible(subscription)) {
      if (timer) return;
      timer = setInterval(() => void poll(), SAMPLE_MS);
      timer.unref();
      void poll();
      return;
    }
    if (timer) {
      clearInterval(timer);
      timer = undefined;
      sampling?.abort();
      sampler.resetCpu();
    }
  }

  function watch(window: BrowserWindow) {
    if (subscription?.window === window) return;
    stopWatching?.();
    const contents = window.webContents;
    subscription = { window, contents, detailActive: false };
    const navigation = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument) stop();
    };
    const stop = () => {
      window.off('show', updateVisibility).off('hide', updateVisibility)
        .off('minimize', updateVisibility).off('restore', updateVisibility);
      window.off('closed', stop);
      contents.off('did-start-navigation', navigation);
      contents.off('render-process-gone', stop);
      contents.off('destroyed', stop);
      stopWatching = undefined;
      subscription = undefined;
      updateVisibility();
    };
    stopWatching = stop;
    window.on('show', updateVisibility).on('hide', updateVisibility)
      .on('minimize', updateVisibility).on('restore', updateVisibility);
    window.once('closed', stop);
    contents.on('did-start-navigation', navigation);
    contents.once('render-process-gone', stop);
    contents.once('destroyed', stop);
    updateVisibility();
  }

  handleSecure('system-metrics:set-subscribed', {
    authorize,
    schema: z.boolean(),
    handler: enabled => {
      const window = getMainWindow();
      if (enabled && window) watch(window);
      else stopWatching?.();
      return { ok: true };
    },
  });
  handleSecure('system-metrics:set-detail-active', {
    authorize,
    schema: z.boolean(),
    handler: enabled => {
      if (subscription) subscription.detailActive = enabled;
      return { ok: true };
    },
  });

  return {
    dispose() {
      stopWatching?.();
      ipcMain.removeHandler('system-metrics:set-subscribed');
      ipcMain.removeHandler('system-metrics:set-detail-active');
    },
  };
}
