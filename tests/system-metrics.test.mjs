import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { ipcMain } from 'electron';
import { cpuCounters, cpuUsage, memoryUsage, parseMemAvailable, parseNvidiaSmi, readNvidiaGpu } from '../dist-electron/system-metrics.js';
import { registerSystemMetricsIpc } from '../dist-electron/ipc/system-metrics.js';

function cpu(user, idle, count = 1) {
  return cpuCounters(Array.from({ length: count }, () => ({ times: { user, idle, nice: 5, sys: 10, irq: 2 } })));
}

test('CPU measures delta across logical processors and handles first, idle, and saturated samples', () => {
  const previous = cpu(40, 60, 2);
  assert.equal(cpuUsage(previous), 0);
  assert.equal(cpuUsage(previous, previous), 0);
  assert.equal(cpuUsage(cpu(40, 80, 2), previous), 0);
  assert.equal(cpuUsage(cpu(60, 80, 2), previous), 50);
  assert.equal(cpuUsage(cpu(60, 60, 2), previous), 100);
  assert.equal(cpuUsage(cpu(60, 60, 3), previous), 0);
  assert.equal(cpuUsage(cpu(0, 0, 2), previous), 0);
});

test('Linux memory uses MemAvailable and falls back to free memory for missing or invalid entries', () => {
  const total = 1024 * 1024;
  const free = 128 * 1024;
  const meminfo = 'MemTotal:       1024 kB\nMemFree:         128 kB\nMemAvailable:\t512 kB\nCached:  256 kB\n';
  assert.equal(parseMemAvailable(meminfo), 512 * 1024);
  assert.equal(parseMemAvailable('MemAvailable: 0 kB\n'), 0);
  assert.deepEqual(memoryUsage(total, free, meminfo), {
    memPct: 50, memUsedBytes: total / 2, memTotalBytes: total,
  });
  for (const invalid of [undefined, 'MemFree: 128 kB\n', 'MemAvailable: N/A\n', 'MemAvailable: 2048 kB\n']) {
    assert.deepEqual(memoryUsage(total, free, invalid), {
      memPct: 87.5, memUsedBytes: total - free, memTotalBytes: total,
    });
  }
});

test('NVIDIA CSV handles multiple GPUs and omits unsupported memory fields', () => {
  assert.deepEqual(parseNvidiaSmi('NVIDIA Quadro, 12, 500, 4096\r\nNVIDIA RTX, 86, 4096, 8192\r\n'), {
    name: 'NVIDIA RTX', utilPct: 86, vramUsedMb: 4096, vramTotalMb: 8192,
  });
  assert.deepEqual(parseNvidiaSmi('NVIDIA Device, 0, [N/A], [N/A]'), {
    name: 'NVIDIA Device', utilPct: 0,
  });
  assert.equal(parseNvidiaSmi('No devices were found'), undefined);
  assert.equal(parseNvidiaSmi('NVIDIA Device, [N/A], 1, 8192'), undefined);
});

test('NVIDIA queries skip missing executables and silently omit failed or timed-out measurements', async t => {
  const run = t.mock.fn(async () => {
    throw Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' });
  });
  assert.equal(await readNvidiaGpu(undefined, undefined, run), undefined);
  assert.equal(await readNvidiaGpu('nvidia-smi', AbortSignal.abort(), run), undefined);
  assert.equal(run.mock.callCount(), 0);
  assert.equal(await readNvidiaGpu('nvidia-smi', undefined, run), undefined);
  assert.equal(run.mock.callCount(), 1);
  const [file, args, options] = run.mock.calls[0].arguments;
  assert.equal(file, 'nvidia-smi');
  assert.deepEqual(args, [
    '--query-gpu=name,utilization.gpu,memory.used,memory.total',
    '--format=csv,noheader,nounits',
  ]);
  assert.equal(options.timeout, 1500);
  assert.equal(options.windowsHide, true);
  assert.equal(await readNvidiaGpu('nvidia-smi', undefined, async () => {
    throw Object.assign(new Error('fixture executable unavailable'), { code: 'ENOENT' });
  }), undefined);
});

function setupIpc(t, getPid, sampleTarget) {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  t.mock.method(ipcMain, 'removeHandler', channel => handlers.delete(channel));

  const updates = [];
  const mainFrame = {};
  const contents = Object.assign(new EventEmitter(), {
    id: 11, mainFrame, isDestroyed: () => false, send: (...args) => updates.push(args),
  });
  const window = Object.assign(new EventEmitter(), {
    visible: true, minimized: false,
    webContents: contents, isDestroyed: () => false,
    isVisible() { return this.visible; }, isMinimized() { return this.minimized; },
  });
  let selectedWindow = window;
  const samples = [];
  const snapshot = { timestamp: 123, cpuPct: 2, cpuThreads: 8, memPct: 40, memUsedBytes: 40, memTotalBytes: 100, appProcesses: [] };
  const sample = t.mock.fn(async (detail, signal) => { samples.push({ detail, signal }); return snapshot; });
  const resetCpu = t.mock.fn();
  const service = registerSystemMetricsIpc(() => selectedWindow, { sample, resetCpu }, getPid, sampleTarget);
  t.after(service.dispose);
  const mainEvent = { sender: contents, senderFrame: mainFrame };
  const call = (channel, payload, event = mainEvent) => handlers.get('system-metrics:' + channel)(event, payload);
  return { contents, window, mainEvent, call, select: value => { selectedWindow = value; }, sample, samples, snapshot, updates, resetCpu };
}

test('metrics IPC accepts only the current main window primary frame and validates boolean inputs', async t => {
  const f = setupIpc(t);
  const blocked = [
    { ...f.mainEvent, sender: { ...f.contents, id: 22 } },
    { ...f.mainEvent, senderFrame: {} },
    { ...f.mainEvent, senderFrame: null },
  ];
  for (const action of ['set-subscribed', 'set-detail-active']) {
    for (const event of blocked) {
      assert.deepEqual(await f.call(action, true, event), { ok: false, error: 'Unauthorized IPC sender' });
    }
    assert.deepEqual(await f.call(action, { enabled: 'yes' }), { ok: false, error: 'Invalid IPC payload' });
  }
  assert.equal(f.samples.length, 0);
  assert.deepEqual(await f.call('set-subscribed', true), { ok: true });
  await flush();
  assert.deepEqual(f.updates, [['system-metrics:update', { ...f.snapshot, deviceName: hostname() }]]);
  f.select(null);
  assert.deepEqual(await f.call('set-detail-active', false), { ok: false, error: 'Unauthorized IPC sender' });
});

test('sampling is tied to the subscription, visibility, navigation, and detail state', async t => {
  let interval;
  t.mock.method(globalThis, 'setInterval', (callback, period) => {
    assert.equal(period, 2000);
    interval = callback;
    return { unref() {} };
  });
  t.mock.method(globalThis, 'clearInterval', () => { interval = undefined; });
  const f = setupIpc(t);

  f.window.visible = false;
  await f.call('set-subscribed', true);
  assert.equal(interval, undefined);
  assert.equal(f.samples.length, 0);

  f.window.visible = true;
  f.window.emit('show');
  await flush();
  assert.equal(f.samples.length, 1);
  assert.equal(f.samples[0].detail, false);

  await f.call('set-detail-active', true);
  interval();
  await flush();
  assert.equal(f.samples[1].detail, true);

  f.window.minimized = true;
  f.window.emit('minimize');
  assert.equal(interval, undefined);
  assert.equal(f.resetCpu.mock.callCount(), 1);
  f.window.minimized = false;
  f.window.emit('restore');
  await flush();
  assert.equal(f.samples.length, 3);

  f.contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(typeof interval, 'function');
  f.contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(interval, undefined);

  await f.call('set-subscribed', true);
  await flush();
  assert.equal(f.samples.length, 4);
  assert.equal(f.samples[3].detail, false);
  await f.call('set-subscribed', false);
  assert.equal(interval, undefined);
  assert.deepEqual(f.updates.map(([channel]) => channel), Array(4).fill('system-metrics:update'));
});

test('process samples retain the selected target identity across local tab changes', async t => {
  let tick;
  t.mock.method(globalThis, 'setInterval', callback => { tick = callback; return { unref() {} }; });
  t.mock.method(globalThis, 'clearInterval', () => {});
  const first = Promise.withResolvers();
  const sampleTarget = t.mock.fn(async pid => pid === 1 ? first.promise : { cpuPct: 5, memoryBytes: 200 });
  const f = setupIpc(t, id => id === 'old' ? 1 : 2, sampleTarget);
  await f.call('set-subscribed', true);
  await flush();
  assert.equal(sampleTarget.mock.callCount(), 0);
  await f.call('set-detail-active', { enabled: true, targetId: 'old' });
  tick();
  await f.call('set-detail-active', { enabled: true, targetId: 'new' });
  first.resolve({ cpuPct: 1, memoryBytes: 100 });
  await flush();
  assert.equal(f.updates.at(-1)[1].task, undefined);
  tick();
  await flush();
  assert.deepEqual(f.updates.at(-1)[1].task, { taskId: 'new', cpuPct: 5, memoryBytes: 200 });
});

test('hiding aborts an in-flight sample and a quick restore publishes only the fresh sample', async t => {
  const f = setupIpc(t);
  const pending = Promise.withResolvers();
  f.sample.mock.mockImplementationOnce(() => pending.promise);
  await f.call('set-subscribed', true);
  const signal = f.sample.mock.calls[0].arguments[1];

  f.window.visible = false;
  f.window.emit('hide');
  assert.equal(signal.aborted, true);

  f.window.visible = true;
  f.window.emit('show');
  assert.equal(f.sample.mock.callCount(), 1);
  pending.resolve({ ...f.snapshot, timestamp: 100 });
  await flush();

  assert.equal(f.sample.mock.callCount(), 2);
  assert.deepEqual(f.updates, [['system-metrics:update', { ...f.snapshot, deviceName: hostname() }]]);
});
