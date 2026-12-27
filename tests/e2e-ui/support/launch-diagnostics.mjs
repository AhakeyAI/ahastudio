import { setTimeout as delay } from 'node:timers/promises';

export function watchLaunch(launch) {
  const { child, electronApp } = launch;
  const state = (launch.lifecycle = {
    pid: child.pid,
    exitCode: child.exitCode,
    signal: child.signalCode,
    closed: false,
  });
  child.once('exit', (exitCode, signal) => Object.assign(state, { exitCode, signal, closed: true }));
  child.once('error', (e) => {
    state.error = e.stack ?? String(e);
  });
  electronApp.once('close', () => {
    state.closed = true;
  });
}
export function connected(launch) {
  return (
    !launch.lifecycle.closed &&
    launch.child.exitCode == null &&
    launch.child.signalCode == null &&
    !launch.page?.isClosed()
  );
}
export async function diagnoseFailure(launch, primary, log) {
  const state = launch.lifecycle;
  state.firstError ??= primary?.stack ?? String(primary);
  try {
    log(state.firstError);
    if (connected(launch)) {
      const details = launch.electronApp.evaluate(({ webContents }) =>
        webContents
          .getAllWebContents()
          .map((w) => ({ id: w.id, destroyed: w.isDestroyed(), crashed: w.isCrashed() })),
      );
      log(JSON.stringify(await Promise.race([details, delay(800, 'diagnostics timeout', { ref: false })])));
    }
  } catch (e) {
    state.diagnosticError = e.stack ?? String(e);
  }
  try {
    if (!connected(launch) && state.exitCode == null && !state.signal)
      await Promise.race([delay(250), new Promise((resolve) => launch.child.once('exit', resolve))]);
    log(JSON.stringify(state));
  } finally {
    throw primary;
  }
}
