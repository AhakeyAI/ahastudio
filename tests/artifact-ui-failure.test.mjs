import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
test('UI10 keeps the primary error and records lifecycle events even when diagnostics fail', async () => {
  const { watchLaunch, diagnoseFailure } = await import('./e2e-ui/support/launch-diagnostics.mjs');
  for (const mode of ['page', 'process', 'transport', 'late', 'signal', 'diagnostic']) {
    const child = Object.assign(new EventEmitter(), { pid: 77, exitCode: null, signalCode: null });
    let calls = 0;
    const app = Object.assign(new EventEmitter(), {
      evaluate: async () => {
        calls++;
        throw Error('secondary error');
      },
    });
    const launch = {
      child,
      electronApp: app,
      page: {
        isClosed: () => mode === 'page',
        locator: () => {
          throw Error('DOM unavailable');
        },
      },
    };
    watchLaunch(launch);
    if (mode === 'process') child.emit('exit', 7, null);
    if (mode === 'signal') child.emit('exit', null, 'SIGTERM');
    if (mode === 'transport') app.emit('close');
    if (mode === 'late') {
      app.emit('close');
      setTimeout(() => child.emit('exit', 12, null), 10);
    }
    const primary = Error('primary error');
    const log = [];
    await assert.rejects(
      diagnoseFailure(launch, primary, (v) => log.push(v)),
      (e) => e === primary,
    );
    assert.equal(calls, mode === 'diagnostic' ? 1 : 0);
    assert.match(log.join(' '), /primary error/);
    if (mode === 'signal') assert.match(log.join(' '), /SIGTERM/);
    if (mode === 'process') assert.equal(launch.lifecycle.exitCode, 7);
    if (mode === 'late') assert.equal(launch.lifecycle.exitCode, 12);
  }
});
