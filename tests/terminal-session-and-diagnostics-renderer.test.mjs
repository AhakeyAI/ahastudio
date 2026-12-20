import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

class TestTerminal {
  constructor(opts = {}) {
    this.options = { ...opts };
    this._oscHandlers = new Map();
    this._csiHandlers = [];
    this.parser = {
      registerOscHandler: (ident, cb) => {
        const list = this._oscHandlers.get(ident) ?? [];
        list.push(cb);
        this._oscHandlers.set(ident, list);
        return { dispose: () => { const cur = this._oscHandlers.get(ident); if (cur) this._oscHandlers.set(ident, cur.filter((x) => x !== cb)); } };
      },
      registerCsiHandler: (id, cb) => {
        const entry = { id, cb };
        this._csiHandlers.push(entry);
        return { dispose: () => { this._csiHandlers = this._csiHandlers.filter((x) => x !== entry); } };
      },
    };
  }
  unicode = {};
  rows = 24;
  cols = 80;
  writes = [];
  disposed = false;
  loadAddon() {}
  open() {}
  focus() {}
  blur() {}
  refresh() {}
  onData(cb) { this.send = cb; return { dispose() {} }; }
  onTitleChange() { return { dispose() {} }; }
  write(data, cb) {
    const value = typeof data === 'string' ? data : new TextDecoder().decode(data);
    this.writes.push(value);
    if (value.includes('\x1b[5n')) this.send('\x1b[0n');
    for (const match of value.matchAll(/\x1b\](\d+);([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) {
      for (const handler of this._oscHandlers.get(Number(match[1])) ?? []) handler(match[2]);
    }
    for (const match of value.matchAll(/\x1b\[(\??)([0-9;]*)([a-zA-Z])/g)) {
      const params = match[2] ? match[2].split(';').map((n) => Number(n)) : [];
      for (const { id, cb: handler } of this._csiHandlers) {
        if ((id.prefix || undefined) === (match[1] || undefined) && id.final === match[3]) handler(params);
      }
    }
    cb?.();
  }
  dispose() { this.disposed = true; }
}

globalThis.__terminalTest = { Terminal: TestTerminal, FitAddon: class { fit() {} }, Unicode11Addon: class {} };
globalThis.document = { createElement: () => ({ remove() {} }) };
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
globalThis.localStorage = { getItem: () => null, setItem() {} };

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadPureTs = async (relPath, rewrites = {}) => {
  let source = await readFile(new URL(relPath, import.meta.url), 'utf8');
  for (const [from, toUrl] of Object.entries(rewrites)) {
    source = source.replaceAll(JSON.stringify(from), JSON.stringify(toUrl)).replaceAll(`'${from}'`, JSON.stringify(toUrl));
  }
  return moduleUrl(source);
};
const ownedUtf16Url = await loadPureTs('../src/lib/shared/owned-utf16-suffix.ts');
const ownRetainedUrl = await loadPureTs('../src/lib/shared/own-retained-string.ts', {
  './owned-utf16-suffix': ownedUtf16Url,
});
const osc133Url = await loadPureTs('../src/lib/shared/terminal/output/terminal-osc133-command-finished.ts', {
  '../../own-retained-string': ownRetainedUrl,
});
const oscTrackerUrl = await loadPureTs('../src/lib/terminal-osc-tracker.ts', {
  './shared/own-retained-string': ownRetainedUrl,
  './shared/terminal/output/terminal-osc133-command-finished': osc133Url,
});
const appearanceUrl = moduleUrl(await readFile(new URL('../src/lib/terminal-appearance.ts', import.meta.url), 'utf8'));
const sessionSource = await readFile(new URL('../src/lib/terminal-session.ts', import.meta.url), 'utf8');
const sessionUrl = moduleUrl('const {Terminal, FitAddon, Unicode11Addon} = globalThis.__terminalTest;\n'
  + `import { createTerminalOscTracker } from ${JSON.stringify(oscTrackerUrl)};\n`
  + `import { TERMINAL_FONT_FAMILY } from ${JSON.stringify(appearanceUrl)};\n`
  + sessionSource.replace(/^import .*;\r?\n/gm, ''));
const { TerminalSession } = await import(sessionUrl);

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { resolve, promise }; };
const encoded = (value) => Buffer.from(value).toString('base64');
const host = { appendChild() {}, isConnected: true, clientWidth: 800, clientHeight: 600 };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fixture() {
  const create = deferred();
  const data = new Set();
  const exit = new Set();
  const restore = new Set();
  const calls = { attach: 0, input: [], resize: [], kill: 0 };
  const transport = {
    expectedPtyId: 'local-a',
    attach: () => { calls.attach++; return create.promise; },
    input: (_id, value) => { calls.input.push(value); },
    resize: (id, rows, cols) => { calls.resize.push([id, rows, cols]); },
    dispose: async () => { calls.kill++; },
    onData: (cb) => { data.add(cb); return () => data.delete(cb); },
    onRestore: (cb) => { restore.add(cb); return () => restore.delete(cb); },
    onExit: (cb) => { exit.add(cb); return () => exit.delete(cb); },
  };
  const session = new TerminalSession(transport, 14, () => {});
  const emitRaw = (raw, sequence, ptyId = 'local-a') => { for (const cb of data) cb({ ptyId, data: raw, sequence }); };
  const emit = (value, sequence, ptyId = 'local-a') => emitRaw(encoded(value), sequence, ptyId);
  const emitExit = (exitCode, ptyId = 'local-a') => { for (const cb of exit) cb({ ptyId, exitCode }); };
  const emitRestore = (snapshot) => { for (const cb of restore) cb({ ptyId: 'local-a', ...snapshot }); };
  const ready = async (extra = {}) => { create.resolve({ ok: true, ptyId: 'local-a', replay: '', ...extra }); await session.connection; };
  return { session, create, data, exit, restore, calls, transport, emit, emitRaw, emitExit, emitRestore, ready };
}

test('pending byte bound is exact and overflow permanently fences the session stream', async () => {
  const exact = fixture();
  exact.session.mount(host);
  exact.emitRaw('a'.repeat(1_048_576), 1);
  assert.equal(exact.session.getSnapshot().phase, 'starting');
  assert.equal(exact.session.pendingSize, 1_048_576);
  await exact.ready();
  assert.equal(exact.session.getSnapshot().phase, 'running');
  assert.equal(exact.session.terminal.writes.length, 1);
  await exact.session.close();

  const overflow = fixture();
  overflow.session.mount(host);
  overflow.emitRaw('a'.repeat(1_048_577), 1);
  assert.equal(overflow.session.getSnapshot().phase, 'error');
  overflow.emit('later', 2);
  overflow.emitExit(9);
  overflow.emitRestore({ sequence: 10, replay: encoded('restore') });
  await overflow.ready({ replay: encoded('\x1b[5n') });
  assert.equal(overflow.session.getSnapshot().phase, 'error');
  assert.deepEqual(overflow.session.terminal.writes, []);
  assert.deepEqual(overflow.calls.input, []);
  assert.equal(overflow.data.size + overflow.exit.size + overflow.restore.size, 0);
  await overflow.session.close();
  assert.equal(overflow.calls.kill, 1);
});

test('pending event count bound is exact and all 4096 events flush in order', async () => {
  const exact = fixture();
  exact.session.mount(host);
  for (let i = 0; i < 4096; i++) exact.emit(`e${i}`, i + 1);
  assert.equal(exact.session.pending.length, 4096);
  assert.equal(exact.session.getSnapshot().phase, 'starting');
  await exact.ready();
  assert.equal(exact.session.getSnapshot().phase, 'running');
  assert.equal(exact.session.terminal.writes.length, 4096);
  assert.equal(exact.session.terminal.writes[0], 'e0');
  assert.equal(exact.session.terminal.writes.at(-1), 'e4095');
  await exact.session.close();

  const overflow = fixture();
  overflow.session.mount(host);
  for (let i = 0; i < 4096; i++) overflow.emit('x', i + 1);
  assert.equal(overflow.session.pending.length, 4096);
  overflow.emit('overflow', 4097);
  assert.equal(overflow.session.getSnapshot().phase, 'error');
  assert.equal(overflow.session.pending.length, 0);
  await overflow.ready();
  assert.equal(overflow.session.getSnapshot().phase, 'error');
  assert.deepEqual(overflow.session.terminal.writes, []);
  await overflow.session.close();
});

test('events for another pty id are ignored both before and after connect', async () => {
  const f = fixture();
  f.session.mount(host);
  f.emit('wrong-before', 1, 'other-pty');
  assert.equal(f.session.pending.length, 0);
  await f.ready({ sequence: 1 });
  f.emit('wrong-after', 2, 'other-pty');
  f.emit('right', 2, 'local-a');
  assert.deepEqual(f.session.terminal.writes, ['right']);
  await f.session.close();
});

test('live sequence filtering drops duplicates and stale events but keeps unsequenced data in arrival order', async () => {
  const f = fixture();
  f.session.mount(host);
  await f.ready({ sequence: 4 });
  f.emit('five', 5);
  f.emit('five-duplicate', 5);
  f.emit('three-stale', 3);
  f.emit('six', 6);
  f.emit('unsequenced', undefined);
  assert.deepEqual(f.session.terminal.writes, ['five', 'six', 'unsequenced']);
  await f.session.close();
});

test('pending and live exits set terminal state while exits during close remain fenced', async () => {
  const pending = fixture();
  pending.session.mount(host);
  pending.emit('before-exit', 1);
  pending.emitExit(17);
  await pending.ready();
  assert.equal(pending.session.getSnapshot().phase, 'exited');
  assert.equal(pending.session.getSnapshot().exitCode, 17);
  assert.deepEqual(pending.session.terminal.writes, ['before-exit']);
  await pending.session.close();

  const live = fixture();
  live.session.mount(host);
  await live.ready();
  live.emitExit(23);
  assert.equal(live.session.getSnapshot().phase, 'exited');
  assert.equal(live.session.getSnapshot().exitCode, 23);
  await live.session.close();

  const closing = fixture();
  closing.session.mount(host);
  const dispose = deferred();
  closing.transport.dispose = async () => { closing.calls.kill++; await dispose.promise; };
  await closing.ready();
  const closePromise = closing.session.close();
  closing.emitExit(31);
  assert.equal(closing.session.getSnapshot().phase, 'closing');
  dispose.resolve();
  await closePromise;
});

test('a newer pending restore replaces the attach result while an older one loses to it', async () => {
  const newer = fixture();
  newer.session.mount(host);
  newer.emitRestore({ sequence: 8, replay: encoded('RESTORED') });
  await newer.ready({ sequence: 5, replay: encoded('ATTACH') });
  assert.deepEqual(newer.session.terminal.writes, ['RESTORED']);
  assert.equal(newer.session.sequence, 8);
  await newer.session.close();

  const older = fixture();
  older.session.mount(host);
  older.emitRestore({ sequence: 4, replay: encoded('RESTORED') });
  await older.ready({ sequence: 5, replay: encoded('ATTACH') });
  assert.deepEqual(older.session.terminal.writes, ['ATTACH']);
  assert.equal(older.session.sequence, 5);
  await older.session.close();
});

test('a live newer restore replaces the screen, fences covered output and resets command state', async () => {
  const f = fixture();
  f.session.mount(host);
  await f.ready({ sequence: 5 });
  f.emit('\x1b]133;C\x07', 6);
  assert.equal(f.session.getSnapshot().commandRunning, true);
  f.session.terminal.writes.length = 0;

  f.emitRestore({ sequence: 8, replay: encoded('RESTORED') });
  assert.equal(f.session.terminal.writes.length, 2);
  assert.ok(f.session.terminal.writes[0].startsWith('\x18\x1b[?1049l\x1b[3J\x1b[2J\x1b[H'));
  assert.equal(f.session.terminal.writes[1], 'RESTORED');
  assert.equal(f.session.getSnapshot().commandRunning, false);

  f.emit('covered-eight', 8);
  f.emit('covered-seven', 7);
  f.emit('live-nine', 9);
  assert.deepEqual(f.session.terminal.writes.slice(2), ['live-nine']);

  const beforeLower = f.session.terminal.writes.length;
  f.emitRestore({ sequence: 6, replay: encoded('OLDER') });
  assert.equal(f.session.terminal.writes.length, beforeLower);
  assert.equal(f.session.sequence, 9);
  await f.session.close();
});

test('a restore marked exited sets exited state after replacement', async () => {
  const f = fixture();
  f.session.mount(host);
  await f.ready({ sequence: 2 });
  f.emitRestore({ sequence: 3, replay: encoded('FINAL'), exited: true, exitCode: 44 });
  assert.equal(f.session.getSnapshot().phase, 'exited');
  assert.equal(f.session.getSnapshot().exitCode, 44);
  assert.equal(f.session.getSnapshot().commandRunning, false);
  assert.equal(f.session.terminal.writes[1], 'FINAL');
  await f.session.close();
});

test('closing mid-connect with a rejected or unsuccessful attach resolves without dispose and keeps closing state', async () => {
  for (const outcome of ['reject', 'okfalse']) {
    const f = fixture();
    f.session.mount(host);
    const closePromise = f.session.close();
    if (outcome === 'reject') f.create.resolve(Promise.reject(new Error('attach unavailable')));
    else f.create.resolve({ ok: false, error: 'attach refused' });
    await closePromise;
    assert.equal(f.calls.kill, 0, outcome);
    assert.equal(f.session.getSnapshot().phase, 'closing', outcome);
    assert.equal(f.data.size + f.exit.size + f.restore.size, 0, outcome);
  }
});

test('after close input and resize stay fenced, and a failed dispose can be retried', async () => {
  const f = fixture();
  f.session.mount(host);
  await f.ready({ replay: encoded('\x1b[5n') });
  await tick();
  assert.deepEqual(f.calls.input, ['\x1b[0n']);
  f.calls.input.length = 0;
  f.calls.resize.length = 0;

  let failDispose = true;
  f.transport.dispose = async () => {
    f.calls.kill++;
    if (failDispose) throw new Error('pty busy');
  };
  await assert.rejects(f.session.close(), /pty busy/);
  assert.equal(f.session.getSnapshot().phase, 'error');
  assert.match(f.session.getSnapshot().error, /关闭失败/);
  f.session.terminal.send('blocked input');
  f.session.flushResize();
  assert.deepEqual(f.calls.input, []);
  assert.deepEqual(f.calls.resize, []);

  failDispose = false;
  await f.session.close();
  assert.equal(f.calls.kill, 2);
  assert.equal(f.session.terminal.disposed, true);
  f.session.terminal.send('still blocked');
  f.session.flushResize();
  assert.deepEqual(f.calls.input, []);
  assert.deepEqual(f.calls.resize, []);
});

const DIAGNOSTICS_SOURCE = new URL('../src/lib/renderer-diagnostics.ts', import.meta.url);
const diagnosticsOnBranch = existsSync(DIAGNOSTICS_SOURCE);
const diagnosticsSkip = { skip: !diagnosticsOnBranch && 'renderer-diagnostics is not on this branch yet' };

let diagnosticsModulePromise;
const loadDiagnostics = () => {
  diagnosticsModulePromise ??= (async () => {
    const toastUrl = moduleUrl(`export const toast = {
      error(message) { globalThis.__diagToasts.push(['error', String(message)]); },
      success(message) { globalThis.__diagToasts.push(['success', String(message)]); },
    };`);
    const source = (await readFile(DIAGNOSTICS_SOURCE, 'utf8')).replaceAll("'./toast'", JSON.stringify(toastUrl));
    return import(moduleUrl(source));
  })();
  return diagnosticsModulePromise;
};

const diagnosticsEnv = (t, win) => {
  const hadWindow = 'window' in globalThis;
  const oldWindow = globalThis.window;
  const oldConsoleError = console.error;
  globalThis.window = win;
  console.error = () => {};
  globalThis.__diagToasts = [];
  const rejections = { count: 0 };
  const onRejection = () => { rejections.count++; };
  process.on('unhandledRejection', onRejection);
  t.after(() => {
    if (hadWindow) globalThis.window = oldWindow;
    else delete globalThis.window;
    console.error = oldConsoleError;
    process.removeListener('unhandledRejection', onRejection);
    delete globalThis.__diagToasts;
  });
  return rejections;
};

test('renderer-diagnostics reportRendererError never throws and never leaks rejections', diagnosticsSkip, async (t) => {
  const { reportRendererError } = await loadDiagnostics();
  const rejections = diagnosticsEnv(t, undefined);
  delete globalThis.window;
  assert.doesNotThrow(() => reportRendererError('b', new Error('no window')));

  globalThis.window = {};
  assert.doesNotThrow(() => reportRendererError('b', new Error('no bridge')));

  globalThis.window = { vibeMeet: {} };
  assert.doesNotThrow(() => reportRendererError('b', new Error('no diagnostics')));

  globalThis.window = { vibeMeet: { diagnostics: { reportRendererError: () => Promise.reject(new Error('ipc down')) } } };
  assert.doesNotThrow(() => reportRendererError('b', new Error('rejected ipc')));

  globalThis.window = { vibeMeet: { diagnostics: { reportRendererError: () => { throw new Error('sync boom'); } } } };
  assert.doesNotThrow(() => reportRendererError('b', new Error('sync throw')));

  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rejections.count, 0);
});

test('renderer-diagnostics clips reports to the IPC caps and handles non-Error input', diagnosticsSkip, async (t) => {
  const { reportRendererError } = await loadDiagnostics();
  const reports = [];
  diagnosticsEnv(t, {
    location: { href: 'u'.repeat(3000) },
    vibeMeet: { diagnostics: { reportRendererError: (report) => { reports.push(report); return Promise.resolve(); } } },
  });

  const error = new Error('m'.repeat(5000));
  error.stack = 's'.repeat(20000);
  reportRendererError('x'.repeat(200), error, 'c'.repeat(20000));
  assert.equal(reports.length, 1);
  const report = reports[0];
  assert.equal(report.boundaryId.length, 120);
  assert.equal(report.boundaryId, 'x'.repeat(120));
  assert.equal(report.message.length, 4000);
  assert.equal(report.stack.length, 16000);
  assert.equal(report.componentStack.length, 16000);
  assert.equal(report.url.length, 2048);
  assert.equal(report.url, 'u'.repeat(2048));

  reportRendererError('b', 'plain string');
  assert.equal(reports.at(-1).message, 'plain string');
  reportRendererError('b', { a: 1 });
  assert.equal(reports.at(-1).message, '{"a":1}');
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => reportRendererError('b', circular));
  reportRendererError('', new Error('x'));
  assert.equal(reports.at(-1).boundaryId, 'unknown');
});

test('renderer-diagnostics exportDiagnosticsBundle toast and result contract', diagnosticsSkip, async (t) => {
  const { exportDiagnosticsBundle } = await loadDiagnostics();

  diagnosticsEnv(t, { vibeMeet: {} });
  assert.equal(await exportDiagnosticsBundle(), false);
  assert.equal(globalThis.__diagToasts.length, 1);
  assert.equal(globalThis.__diagToasts[0][0], 'error');

  globalThis.window = { vibeMeet: { diagnostics: { exportBundle: () => Promise.reject(new Error('ipc down')) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await exportDiagnosticsBundle(), false);
  assert.equal(globalThis.__diagToasts.length, 1);
  assert.equal(globalThis.__diagToasts[0][0], 'error');
  assert.match(globalThis.__diagToasts[0][1], /ipc down/);

  globalThis.window = { vibeMeet: { diagnostics: { exportBundle: async () => ({ ok: false, cancelled: true }) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await exportDiagnosticsBundle(), false);
  assert.equal(globalThis.__diagToasts.length, 0);

  globalThis.window = { vibeMeet: { diagnostics: { exportBundle: async () => ({ ok: false, error: 'denied' }) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await exportDiagnosticsBundle(), false);
  assert.equal(globalThis.__diagToasts.length, 1);
  assert.equal(globalThis.__diagToasts[0][0], 'error');
  assert.match(globalThis.__diagToasts[0][1], /denied/);

  globalThis.window = { vibeMeet: { diagnostics: { exportBundle: async () => ({ ok: true }) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await exportDiagnosticsBundle(), true);
  assert.deepEqual(globalThis.__diagToasts.map(([kind]) => kind), ['success']);
});

test('renderer-diagnostics openLogsDirectory toast and result contract', diagnosticsSkip, async (t) => {
  const { openLogsDirectory } = await loadDiagnostics();

  diagnosticsEnv(t, { vibeMeet: {} });
  assert.equal(await openLogsDirectory(), false);
  assert.equal(globalThis.__diagToasts.length, 1);
  assert.equal(globalThis.__diagToasts[0][0], 'error');

  globalThis.window = { vibeMeet: { diagnostics: { openLogsDir: () => Promise.reject(new Error('ipc down')) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await openLogsDirectory(), false);
  assert.equal(globalThis.__diagToasts.length, 1);
  assert.equal(globalThis.__diagToasts[0][0], 'error');

  globalThis.window = { vibeMeet: { diagnostics: { openLogsDir: async () => ({ ok: false, error: 'no dir' }) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await openLogsDirectory(), false);
  assert.equal(globalThis.__diagToasts.length, 1);

  globalThis.window = { vibeMeet: { diagnostics: { openLogsDir: async () => ({ ok: true }) } } };
  globalThis.__diagToasts.length = 0;
  assert.equal(await openLogsDirectory(), true);
  assert.equal(globalThis.__diagToasts.length, 0);
});
