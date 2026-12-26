// Run after build:electron with --import ./tests/register-electron-stub.mjs.
// Optional arguments: renderer source checkout and compiled dist-electron directory.
// Measures PTY IPC packet counts, V8 wire bytes, renderer xterm writes, CPU time,
// and hidden-flood catch-up fidelity on identical synthetic terminal bursts.
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { ipcMain } from 'electron';

const source = resolve(process.argv[2] ?? '.');
const dist = resolve(process.argv[3] ?? 'dist-electron');
const loadDist = (rel) => import(pathToFileURL(resolve(dist, rel)).href);

const { registerShellPtyIpc } = await loadDist('ipc/shell-pty.js');
const { getPtyHost } = await loadDist('pty-host.js');
const { AgentStatusStore } = await loadDist('agent/agent-status-store.js');

// Load real TerminalSession from `source` with a lightweight counting xterm double.
class CountingTerminal {
  constructor(opts = {}) {
    this.options = { ...opts };
    this.writes = 0;
    this.writtenBytes = 0;
    this.tail = '';
    this.parser = {
      registerOscHandler: () => ({ dispose() {} }),
      registerCsiHandler: () => ({ dispose() {} }),
    };
  }
  unicode = {};
  rows = 24;
  cols = 80;
  loadAddon() {}
  open() {}
  focus() {}
  blur() {}
  refresh() {}
  onData() { return { dispose() {} }; }
  onTitleChange() { return { dispose() {} }; }
  write(data, cb) {
    this.writes += 1;
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    this.writtenBytes += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
    this.tail = (this.tail + text).slice(-4096);
    cb?.();
  }
  dispose() {}
}

globalThis.__ptyBench = { Terminal: CountingTerminal, FitAddon: class { fit() {} }, Unicode11Addon: class {} };
globalThis.document = { createElement: () => ({ remove() {} }) };
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};

const transpile = (code) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(code, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadPureTs = async (rel, rewrites = {}) => {
  let code = await readFile(resolve(source, rel), 'utf8');
  for (const [from, to] of Object.entries(rewrites)) {
    code = code.replaceAll(JSON.stringify(from), JSON.stringify(to)).replaceAll(`'${from}'`, JSON.stringify(to));
  }
  return transpile(code);
};
const ownedUtf16Url = await loadPureTs('src/lib/shared/owned-utf16-suffix.ts');
const ownRetainedUrl = await loadPureTs('src/lib/shared/own-retained-string.ts', { './owned-utf16-suffix': ownedUtf16Url });
const osc133Url = await loadPureTs('src/lib/shared/terminal/output/terminal-osc133-command-finished.ts', { '../../own-retained-string': ownRetainedUrl });
const oscTrackerUrl = await loadPureTs('src/lib/terminal-osc-tracker.ts', {
  './shared/own-retained-string': ownRetainedUrl,
  './shared/terminal/output/terminal-osc133-command-finished': osc133Url,
});
const appearanceUrl = await loadPureTs('src/lib/terminal-appearance.ts');
const sessionSrc = await readFile(resolve(source, 'src/lib/terminal-session.ts'), 'utf8');
const { TerminalSession } = await import(transpile(
  'const { Terminal, FitAddon, Unicode11Addon } = globalThis.__ptyBench;\n'
  + `import { createTerminalOscTracker } from ${JSON.stringify(oscTrackerUrl)};\n`
  + `import { TERMINAL_FONT_FAMILY } from ${JSON.stringify(appearanceUrl)};\n`
  + sessionSrc.replace(/^import .*;\r?\n/gm, ''),
));

// Wire real registerShellPtyIpc with a deterministic synthetic PtyHost.
const handlers = new Map();
ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
const ipcListeners = { 'shell-pty:data': new Set(), 'shell-pty:restore': new Set(), 'shell-pty:exit': new Set() };

const host = getPtyHost();
const emitters = new Map();
const replays = new Map();
host.spawn = (id) => { replays.set(id, []); return 1000; };
host.onData = (id, cb) => { emitters.set(id, cb); return () => emitters.delete(id); };
host.onExit = () => () => {};
host.replayBuffer = (id) => Buffer.concat(replays.get(id) ?? []);
host.kill = (id) => { emitters.delete(id); replays.delete(id); return true; };

let stats = null;
const resetStats = () => {
  stats = {
    visiblePackets: 0, hiddenPackets: 0, binaryPackets: 0, restores: 0,
    visibleWireBytes: 0, hiddenWireBytes: 0,
  };
};
resetStats();

const ptyWatches = new Set();
const statusStore = new AgentStatusStore();
const ctrl = registerShellPtyIpc({
  ptyWatches,
  agentStatusStore: statusStore,
  getCurrentCwd: () => process.cwd(),
  liveWindow: () => ({
    isDestroyed: () => false,
    webContents: {
      id: 7,
      isDestroyed: () => false,
      once: () => {},
      send(channel, payload) {
        if (channel === 'shell-pty:data') {
          const bytes = serialize(payload).length;
          if (payload.data instanceof Uint8Array) stats.binaryPackets += 1;
          if (payload.ptyId === 'local-t0') {
            stats.visiblePackets += 1;
            stats.visibleWireBytes += bytes;
          } else {
            stats.hiddenPackets += 1;
            stats.hiddenWireBytes += bytes;
          }
        } else if (channel === 'shell-pty:restore') {
          stats.restores += 1;
        }
        const clone = structuredClone(payload);
        for (const fn of ipcListeners[channel] ?? []) fn(clone);
      },
    },
  }),
});

const call = (channel, payload) => handlers.get('shell-pty:' + channel)({ sender: { id: 7 } }, payload);
const gated = handlers.has('shell-pty:watch');
const mountHost = { appendChild() {}, isConnected: true, clientWidth: 800, clientHeight: 600 };

const ids = ['t0', 't1', 't2', 't3'];
const sessions = [];
for (const id of ids) {
  if (gated && id === 't0') await call('watch', { ptyId: 'local-' + id, visible: true });
  const session = new TerminalSession({
    expectedPtyId: 'local-' + id,
    attach: (size) => call('create', { terminalId: id, cwd: process.cwd(), ...size }),
    input: () => {},
    resize: () => {},
    dispose: (ptyId) => call('kill', { ptyId }),
    onData: (cb) => { ipcListeners['shell-pty:data'].add(cb); return () => ipcListeners['shell-pty:data'].delete(cb); },
    onRestore: (cb) => { ipcListeners['shell-pty:restore'].add(cb); return () => ipcListeners['shell-pty:restore'].delete(cb); },
    onExit: (cb) => { ipcListeners['shell-pty:exit'].add(cb); return () => ipcListeners['shell-pty:exit'].delete(cb); },
  }, 14, () => {});
  session.mount(mountHost, { focus: false });
  await session.connection;
  sessions.push(session);
}

const resetSessionCounts = () => {
  for (const s of sessions) { s.terminal.writes = 0; s.terminal.writtenBytes = 0; }
};

// Scenario A: 1 visible + 3 hidden terminals, 8 rounds x 125 chunks x 128 B each (4,000 chunks total).
resetStats();
resetSessionCounts();
let cpuMs = 0;
for (let round = 0; round < 8; round++) {
  const t0 = performance.now();
  for (let c = 0; c < 125; c++) {
    const seqTag = `${round}-${c}`;
    const line = (`[log ${seqTag}] ` + 'x'.repeat(110)).slice(0, 126) + '\r\n';
    for (const id of ids) emitters.get('local-' + id)(line);
  }
  cpuMs += performance.now() - t0;
  await delay(20);
}
await delay(40);

assert.ok(sessions[0].terminal.tail.includes('[log 7-124]'), 'visible terminal missed final line');
const burst = {
  ...stats,
  totalPackets: stats.visiblePackets + stats.hiddenPackets,
  totalWireBytes: stats.visibleWireBytes + stats.hiddenWireBytes,
  visibleWrites: sessions[0].terminal.writes,
  hiddenWrites: sessions.slice(1).reduce((n, s) => n + s.terminal.writes, 0),
  cpuMs: +cpuMs.toFixed(2),
};

// Reveal hidden t1 after moderate burst (128 KiB <= 256 KiB): should catch up via coalesced data without restore.
if (gated) {
  const beforeRestores = stats.restores;
  await call('watch', { ptyId: 'local-t1', visible: true });
  assert.ok(sessions[1].terminal.tail.includes('[log 7-124]'), 'hidden t1 missed catch-up');
  assert.equal(stats.restores, beforeRestores, 'small hidden burst should flush raw bytes without restore');
  await call('watch', { ptyId: 'local-t1', visible: false });
}

// Scenario B: heavy background flood (3 hidden terminals x 2 MiB each + 1 visible x 512 KiB).
resetStats();
resetSessionCounts();
const bigChunk = ('FLOOD-LINE-' + 'y'.repeat(4080)).slice(0, 4094) + '\r\n';
const floodStart = performance.now();
for (let i = 0; i < 512; i++) {
  if (i < 128) emitters.get('local-t0')(i === 127 ? 'VIS-DONE\r\n' : bigChunk);
  for (const id of ['t1', 't2', 't3']) {
    emitters.get('local-' + id)(i === 511 ? `HID-${id}-DONE\r\n` : bigChunk);
  }
}
const floodEmitMs = performance.now() - floodStart;
await delay(40);
assert.ok(sessions[0].terminal.tail.includes('VIS-DONE'));
assert.ok(ctrl.tracker.captureTail('local-t2', 4000, 40).includes('HID-t2-DONE'), 'tracker must keep hidden output');

const flood = {
  ...stats,
  totalPackets: stats.visiblePackets + stats.hiddenPackets,
  totalWireBytes: stats.visibleWireBytes + stats.hiddenWireBytes,
  visibleWrites: sessions[0].terminal.writes,
  hiddenWrites: sessions.slice(1).reduce((n, s) => n + s.terminal.writes, 0),
  emitMs: +floodEmitMs.toFixed(2),
};

// Reveal flooded hidden t2 and measure catch-up via authoritative screenSnapshot.
const revealStart = performance.now();
if (gated) {
  await call('watch', { ptyId: 'local-t2', visible: true });
  for (let i = 0; i < 40 && !sessions[2].terminal.tail.includes('HID-t2-DONE'); i++) await delay(10);
}
const revealMs = performance.now() - revealStart;
assert.ok(sessions[2].terminal.tail.includes('HID-t2-DONE'), 'flooded hidden t2 failed to recover final line');
flood.revealMs = +revealMs.toFixed(2);
flood.revealRestores = stats.restores;

for (const session of sessions) await session.close();
ctrl.dispose?.();

console.log(JSON.stringify({ node: process.version, gated, burst, flood }, null, 2));
