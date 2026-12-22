// Phase 3 keep-alive & render performance (transpiled from src/lib directly): the retained-stage LRU
// and visibility rules, the timeline snapshot cache behind useWorkerTimeline, git status dedupe for
// silent polls, the 80 ms PTY resize debounce and its cleanup, the virtual-list helpers, and the
// offscreen spinner pause.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { mock } from 'node:test';
import ts from 'typescript';

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadTs = async (relPath, rewrites = {}) => {
  let src = await readFile(new URL(relPath, import.meta.url), 'utf8');
  for (const [from, toUrl] of Object.entries(rewrites)) {
    src = src.replaceAll(`'${from}'`, JSON.stringify(toUrl));
  }
  return moduleUrl(src);
};

const pool = await import(await loadTs('../src/lib/keep-alive-pool.ts'));
const snapshotCacheUrl = await loadTs('../src/lib/snapshot-cache.ts');
const { createSnapshotCache } = await import(snapshotCacheUrl);
const timelineModelUrl = await loadTs('../src/lib/worker-timeline-model.ts');
const { createTimelineSnapshotStore } = await import(await loadTs('../src/lib/timeline-snapshot-store.ts', {
  './snapshot-cache': snapshotCacheUrl,
  './worker-timeline-model': timelineModelUrl,
}));
const { isGitStatusEqual } = await import(await loadTs('../src/lib/git-status-equality.ts'));
const virtual = await import(await loadTs('../src/lib/virtual-list.ts'));

const { applyWorkerTimelinePatch: mergePatch, pendingApprovals, activePlan } = await import(timelineModelUrl);
const { createReplyIndex } = await import(await loadTs('../src/lib/session-turn-model.ts'));
const { createTimelinePatchRouter } = await import(await loadTs('../src/lib/timeline-patch-router.ts'));

// ---- keep-alive pool ----

test('keep-alive: active tab moves to the front, closed tabs drop out, inactive tabs beyond the limit are evicted', () => {
  assert.equal(pool.RETAINED_STAGE_LIMIT >= 12 && pool.RETAINED_STAGE_LIMIT <= 16, true);
  let order = [];
  const open = new Set(['a', 'b', 'c', 'd']);
  for (const id of ['a', 'b', 'c']) order = pool.nextRetainedOrder(order, id, open, 2);
  assert.deepEqual(order, ['c', 'b', 'a']);
  order = pool.nextRetainedOrder(order, 'd', open, 2);
  assert.deepEqual(order, ['d', 'c', 'b'], 'least recently used inactive tab (a) is evicted past the limit');
  order = pool.nextRetainedOrder(order, 'b', open, 2);
  assert.deepEqual(order, ['b', 'd', 'c']);
  open.delete('d');
  assert.deepEqual(pool.nextRetainedOrder(order, 'b', open, 2), ['b', 'c'], 'a closed tab leaves the pool');
  assert.deepEqual(pool.nextRetainedOrder(['x', 'b'], null, new Set(['b']), 2), ['b'], 'no active tab: keep open ones only');

  let big = [];
  const ids = Array.from({ length: 30 }, (_, i) => `t${i}`);
  for (const id of ids) big = pool.nextRetainedOrder(big, id, ids);
  assert.equal(big.length, pool.RETAINED_STAGE_LIMIT + 1, 'active + RETAINED_STAGE_LIMIT inactive tabs stay mounted');
  assert.equal(big[0], 't29');
});

test('keep-alive: unchanged order keeps the same array; visibility hides inactive tabs and overlays block input', () => {
  const prev = ['a', 'b'];
  assert.equal(pool.retainedOrderOrSame(prev, ['a', 'b']), prev);
  const changed = ['b', 'a'];
  assert.equal(pool.retainedOrderOrSame(prev, changed), changed);

  assert.deepEqual(pool.stageVisibility('a', 'a', false), { hidden: false, interactive: true });
  assert.deepEqual(pool.stageVisibility('a', 'a', true), { hidden: false, interactive: false }, 'settings overlay: shown but not a voice/shortcut target');
  assert.deepEqual(pool.stageVisibility('b', 'a', false), { hidden: true, interactive: false });
  assert.deepEqual(pool.stageVisibility('b', null, false), { hidden: true, interactive: false });
});

// ---- snapshot cache ----

test('snapshot cache: LRU eviction skips pinned entries; peek does not touch order', () => {
  const pinned = new Set();
  const cache = createSnapshotCache(2, (key) => pinned.has(key));
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.peek('a'), 1);
  cache.set('c', 3);
  assert.deepEqual(cache.keys(), ['b', 'c'], 'peek kept a least recently used');
  assert.equal(cache.get('b'), 2);
  pinned.add('c');
  cache.set('d', 4);
  assert.deepEqual(cache.keys(), ['c', 'd'], 'b evicted, pinned c kept even though older');
  pinned.add('d');
  cache.set('e', 5);
  assert.deepEqual(cache.keys(), ['c', 'd', 'e'], 'all others pinned: may exceed the limit');
  cache.delete('c');
  assert.equal(cache.size, 2);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('snapshot cache: update replaces in place without an LRU bump; onEvict reports limit evictions only', () => {
  const evicted = [];
  const cache = createSnapshotCache(2, () => false, (key) => evicted.push(key));
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.update('a', 10), true);
  assert.equal(cache.peek('a'), 10);
  assert.deepEqual(cache.keys(), ['a', 'b'], 'a stays least recently used');
  assert.equal(cache.update('zz', 1), false, 'update never inserts');
  assert.equal(cache.size, 2);
  cache.set('c', 3);
  assert.deepEqual(evicted, ['a']);
  cache.delete('b');
  cache.clear();
  assert.deepEqual(evicted, ['a'], 'delete / clear are not evictions');
});

// ---- timeline snapshot store ----

function snapshot(handle, seq, turns = []) {
  return { workerHandle: handle, providerSessionId: null, cliId: 'codex', model: null, readOnly: false, alive: true, seq, turns };
}
function turn(key, text) {
  return { key, generation: Number(key.replace(/\D/g, '')) || 1, startedAt: 1, status: 'running', prompt: 'p', items: [{ id: 'm', kind: 'message', role: 'assistant', text, status: 'running' }] };
}
function fakeTimelineApi() {
  const calls = [];
  const pending = [];
  let patchListener = null;
  return {
    calls,
    pending,
    emitPatch: (patch) => patchListener?.(patch),
    api: {
      timeline: (req) => {
        calls.push(req.id);
        return new Promise((resolve) => pending.push({ id: req.id, resolve }));
      },
      onTimelinePatch: (cb) => { patchListener = cb; return () => { patchListener = null; }; },
    },
    async resolveAll(make) {
      while (pending.length) {
        const next = pending.shift();
        next.resolve(make(next.id));
      }
      await new Promise((r) => setImmediate(r));
    },
  };
}

test('timeline store: first open loads, a reopened session paints from cache (loading:false) and refetches in the background', async () => {
  const fake = fakeTimelineApi();
  const store = createTimelineSnapshotStore(() => fake.api, 4);
  let notified = 0;
  const off = store.subscribe('s1', () => { notified++; });
  const release = store.open('s1');
  assert.deepEqual(store.getState('s1'), { timeline: null, loading: true, error: null });
  await fake.resolveAll((id) => ({ ok: true, timeline: snapshot(id, 1, [turn('t1', 'hi')]) }));
  const loaded = store.getState('s1');
  assert.equal(loaded.loading, false);
  assert.equal(loaded.timeline.seq, 1);
  assert.equal(store.getState('s1'), loaded, 'repeated reads return the same state object');
  release();

  // Live patch while not mounted keeps the cached snapshot current.
  fake.emitPatch({ workerHandle: 's1', seq: 2, header: { ...snapshot('s1', 2) }, turns: [turn('t1', 'hi there')] });
  assert.equal(store.getState('s1').timeline.seq, 2);

  const release2 = store.open('s1');
  const instant = store.getState('s1');
  assert.equal(instant.loading, false, 'cache hit paints without a loading state');
  assert.equal(instant.timeline.turns[0].items[0].text, 'hi there');
  assert.deepEqual(fake.calls, ['s1', 's1'], 'reopen still refetches in the background');
  // An older read does not roll back a snapshot the patches already advanced.
  await fake.resolveAll((id) => ({ ok: true, timeline: snapshot(id, 1, [turn('t1', 'hi')]) }));
  assert.equal(store.getState('s1').timeline.seq, 2);

  // Equal-seq background refetches keep active open-viewer liveOutput tokens intact.
  const openCmd = (liveOutput) => ({
    key: 't2', dispatchId: 'd2', generation: 2, startedAt: 2, completedAt: null, status: 'running', prompt: '',
    items: [{
      id: 'cmd1', kind: 'command', status: 'running', command: 'build', cwd: null, output: 'full output',
      outputTruncated: false, exitCode: null, durationMs: null, startedAt: 2, completedAt: null,
      ...(liveOutput ? { liveOutput } : {}),
    }],
  });
  fake.emitPatch({
    workerHandle: 's1', seq: 3, header: { ...snapshot('s1', 3) },
    turns: [openCmd({ token: '00000000-0000-4000-8000-000000000001', preview: false })],
  });
  const release3 = store.open('s1');
  await fake.resolveAll((id) => ({ ok: true, timeline: snapshot(id, 3, [turn('t1', 'hi there'), openCmd()]) }));
  assert.deepEqual(
    store.getState('s1').timeline.turns[1].items[0].liveOutput,
    { token: '00000000-0000-4000-8000-000000000001', preview: false },
  );
  release3();
  release2();
  assert.ok(notified >= 2);
  off();
});

test('timeline store: patches during a fetch are replayed; forget clears closed/deleted sessions; LRU skips mounted ones', async () => {
  const fake = fakeTimelineApi();
  const store = createTimelineSnapshotStore(() => fake.api, 2);
  const release = store.open('s1');
  fake.emitPatch({ workerHandle: 's1', seq: 5, header: { ...snapshot('s1', 5) }, turns: [turn('t2', 'live')] });
  await fake.resolveAll((id) => ({ ok: true, timeline: snapshot(id, 3, [turn('t1', 'old')]) }));
  assert.deepEqual(store.getState('s1').timeline.turns.map((t) => t.key), ['t1', 't2'], 'buffered patch replayed onto the fetch');

  for (const id of ['s2', 's3']) {
    const r = store.open(id);
    await fake.resolveAll((sid) => ({ ok: true, timeline: snapshot(sid, 1) }));
    r();
  }
  assert.ok(store.cachedIds().includes('s1'), 'mounted session survives eviction');
  assert.equal(store.cachedIds().length, 2);
  release();

  store.forget('s1');
  assert.ok(!store.cachedIds().includes('s1'));
  assert.deepEqual(store.getState('s1'), { timeline: null, loading: true, error: null }, 'nothing cached after forget');

  const failing = createTimelineSnapshotStore(() => ({ timeline: async () => ({ ok: false, error: 'boom' }) }));
  failing.open('x');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(failing.getState('x'), { timeline: null, loading: false, error: 'boom' });
  assert.deepEqual(createTimelineSnapshotStore(() => undefined).getState(undefined), { timeline: null, loading: false, error: null });
});

test("timeline store: concurrent fetches never take another session's patches, even when a read returns no snapshot", async () => {
  const fake = fakeTimelineApi();
  const store = createTimelineSnapshotStore(() => fake.api, 4);
  const releaseA = store.open('A');
  const releaseB = store.open('B');
  // B streams while both reads are in flight.
  fake.emitPatch({ workerHandle: 'B', seq: 7, header: { ...snapshot('B', 7) }, turns: [turn('t9', 'B stream')] });
  await fake.resolveAll((id) => (id === 'A'
    ? { ok: true, timeline: null }
    : { ok: true, timeline: snapshot('B', 6, [turn('t8', 'B old')]) }));
  assert.equal(store.getState('A').timeline, null, "A's read returned nothing: B's buffered patch is not merged into A");
  assert.ok(!store.cachedIds().includes('A'));
  assert.deepEqual(store.getState('B').timeline.turns.map((t) => t.key), ['t8', 't9']);

  // Live patches after load stay with their own session too.
  fake.emitPatch({ workerHandle: 'B', seq: 8, header: { ...snapshot('B', 8) }, turns: [turn('t9', 'B more')] });
  assert.equal(store.getState('A').timeline, null);
  assert.equal(store.getState('B').timeline.seq, 8);
  releaseA();
  releaseB();
});

test('timeline store: patches keep LRU order; an evicted session drops its view state and reopens as loading', async () => {
  const fake = fakeTimelineApi();
  const store = createTimelineSnapshotStore(() => fake.api, 2);
  for (const id of ['s1', 's2']) {
    const r = store.open(id);
    await fake.resolveAll((sid) => ({ ok: true, timeline: snapshot(sid, 1, [turn('t1', sid)]) }));
    r();
  }
  assert.equal(store.getState('s1').loading, false);
  fake.emitPatch({ workerHandle: 's1', seq: 2, header: { ...snapshot('s1', 2) }, turns: [turn('t1', 's1 live')] });
  assert.equal(store.getState('s1').timeline.seq, 2);
  assert.deepEqual(store.cachedIds(), ['s1', 's2'], 'a background patch does not promote s1');

  const r3 = store.open('s3');
  await fake.resolveAll((sid) => ({ ok: true, timeline: snapshot(sid, 1) }));
  r3();
  assert.deepEqual(store.cachedIds(), ['s2', 's3'], 's1 (least recently opened) evicted');
  assert.deepEqual(store.getState('s1'), { timeline: null, loading: true, error: null }, 'no stale snapshot kept for the evicted session');
  const r1 = store.open('s1');
  assert.deepEqual(store.getState('s1'), { timeline: null, loading: true, error: null }, 'reopen: loading, no stale-then-loading flash');
  await fake.resolveAll((sid) => ({ ok: true, timeline: snapshot(sid, 3) }));
  assert.equal(store.getState('s1').timeline.seq, 3);
  r1();
});

// ---- git status dedupe ----

test('isGitStatusEqual: equal reads (new objects) compare equal; any branch or entry field change does not', () => {
  const entry = { path: 'a.ts', origPath: undefined, indexStatus: 'M', worktreeStatus: ' ', staged: true, unstaged: false, untracked: false, conflicted: false };
  const read = (over = {}, entryOver = {}) => ({
    ok: true, isGitRepo: true, rootPath: 'C:/r', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, detached: false, head: 'abc',
    entries: [{ ...entry, ...entryOver }], ...over,
  });
  assert.equal(isGitStatusEqual(read(), read()), true);
  assert.equal(isGitStatusEqual(read(), read({ branch: 'dev' })), false);
  assert.equal(isGitStatusEqual(read(), read({ ahead: 1 })), false);
  assert.equal(isGitStatusEqual(read(), read({}, { worktreeStatus: 'M' })), false);
  assert.equal(isGitStatusEqual(read(), read({}, { path: 'b.ts' })), false);
  assert.equal(isGitStatusEqual(read(), { ...read(), entries: [] }), false);
  assert.equal(isGitStatusEqual({ ok: false, error: 'x' }, { ok: false, error: 'x' }), true);
  assert.equal(isGitStatusEqual({ ok: false, error: 'x' }, read()), false);
  assert.equal(isGitStatusEqual(null, read()), false);
  assert.equal(isGitStatusEqual(null, null), true);
});

// ---- PTY resize debounce ----

class TestTerminal {
  constructor(opts = {}) { this.options = { ...opts }; this.parser = { registerOscHandler: () => ({ dispose() {} }), registerCsiHandler: () => ({ dispose() {} }) }; }
  unicode = {};
  rows = 24;
  cols = 80;
  loadAddon() {}
  open() {}
  focus() {}
  blur() {}
  refresh() {}
  onData(cb) { this.send = cb; return { dispose() {} }; }
  onTitleChange() { return { dispose() {} }; }
  write(_data, cb) { cb?.(); }
  dispose() {}
}
let observedResize = null;
globalThis.__terminalTest = { Terminal: TestTerminal, FitAddon: class { fit() {} }, Unicode11Addon: class {} };
globalThis.document ??= { createElement: () => ({ remove() {} }) };
globalThis.ResizeObserver = class { constructor(cb) { observedResize = cb; } observe() {} disconnect() {} };
globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
globalThis.cancelAnimationFrame = () => {};
globalThis.localStorage ??= { getItem: () => null, setItem() {} };

// Keep async fixture setup inside a test. With --test-force-exit an await between
// registrations can let the runner exit before the remaining tests are registered.
async function loadTerminalFixture() {
  const ownedUtf16Url = await loadTs('../src/lib/shared/owned-utf16-suffix.ts');
  const ownRetainedUrl = await loadTs('../src/lib/shared/own-retained-string.ts', { './owned-utf16-suffix': ownedUtf16Url });
  const osc133Url = await loadTs('../src/lib/shared/terminal/output/terminal-osc133-command-finished.ts', { '../../own-retained-string': ownRetainedUrl });
  const oscTrackerUrl = await loadTs('../src/lib/terminal-osc-tracker.ts', {
    './shared/own-retained-string': ownRetainedUrl,
    './shared/terminal/output/terminal-osc133-command-finished': osc133Url,
  });
  const appearanceUrl = await loadTs('../src/lib/terminal-appearance.ts');
  const sessionSource = await readFile(new URL('../src/lib/terminal-session.ts', import.meta.url), 'utf8');
  return import(moduleUrl('const {Terminal, FitAddon, Unicode11Addon} = globalThis.__terminalTest;\n'
    + `import { createTerminalOscTracker } from ${JSON.stringify(oscTrackerUrl)};\n`
    + `import { TERMINAL_FONT_FAMILY } from ${JSON.stringify(appearanceUrl)};\n`
    + sessionSource.replace(/^import .*;\r?\n/gm, '')));
}

async function runningSession(TerminalSession) {
  const resizes = [];
  const transport = {
    expectedPtyId: 'local-a',
    attach: async () => ({ ok: true, ptyId: 'local-a', replay: '' }),
    input() {},
    resize: (_id, rows, cols) => { resizes.push(`${cols}x${rows}`); },
    dispose: async () => {},
    onData: () => () => {},
    onExit: () => () => {},
  };
  const session = new TerminalSession(transport, 14, () => {});
  const host = { appendChild() {}, isConnected: true, clientWidth: 800, clientHeight: 600 };
  session.mount(host, { focus: false });
  await session.connection;
  resizes.length = 0;
  return { session, host, resizes, terminal: session.terminal };
}

test('PTY resize: a burst of layout changes sends one resize 80 ms after the last; unmount and close cancel it', async () => {
  const { TerminalSession, PTY_RESIZE_DEBOUNCE_MS } = await loadTerminalFixture();
  assert.equal(PTY_RESIZE_DEBOUNCE_MS, 80);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { session, host, resizes, terminal } = await runningSession(TerminalSession);
    for (const cols of [90, 100, 110]) {
      terminal.cols = cols;
      observedResize();
      mock.timers.tick(30);
    }
    assert.deepEqual(resizes, [], 'nothing sent while the drag continues');
    mock.timers.tick(PTY_RESIZE_DEBOUNCE_MS - 30 - 1);
    assert.deepEqual(resizes, []);
    mock.timers.tick(1);
    assert.deepEqual(resizes, ['110x24'], 'only the final size reaches the PTY');

    terminal.cols = 120;
    observedResize();
    observedResize();
    mock.timers.tick(PTY_RESIZE_DEBOUNCE_MS);
    assert.deepEqual(resizes, ['110x24', '120x24']);
    observedResize();
    mock.timers.tick(PTY_RESIZE_DEBOUNCE_MS);
    assert.deepEqual(resizes, ['110x24', '120x24'], 'an unchanged size is not resent');

    // Hidden retained host (display:none) measures 0×0: never fit or shrink the PTY.
    host.clientWidth = 0;
    terminal.cols = 10;
    observedResize();
    mock.timers.tick(PTY_RESIZE_DEBOUNCE_MS * 2);
    assert.deepEqual(resizes, ['110x24', '120x24']);
    host.clientWidth = 800;
    terminal.cols = 130;
    session.reveal();
    assert.deepEqual(resizes, ['110x24', '120x24', '130x24'], 'reveal syncs the PTY at once');

    terminal.cols = 140;
    observedResize();
    session.unmount(host);
    mock.timers.tick(PTY_RESIZE_DEBOUNCE_MS * 2);
    assert.deepEqual(resizes, ['110x24', '120x24', '130x24'], 'unmount clears the pending timer');

    session.mount(host, { focus: false });
    assert.deepEqual(resizes.at(-1), '140x24', 'remount fits immediately');
    terminal.cols = 150;
    observedResize();
    void session.close();
    mock.timers.tick(PTY_RESIZE_DEBOUNCE_MS * 2);
    assert.equal(resizes.includes('150x24'), false, 'close clears the pending timer');
  } finally {
    mock.timers.reset();
  }
});

// ---- virtual list helpers ----

test('virtual list: short lists render everything, long ones only the window plus overscan', () => {
  assert.deepEqual(virtual.windowedIndexes({ startIndex: 3, endIndex: 5, overscan: 2, count: 10 }, 30), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(virtual.windowedIndexes({ startIndex: 40, endIndex: 45, overscan: 2, count: 100 }, 30), [38, 39, 40, 41, 42, 43, 44, 45, 46, 47]);
  assert.deepEqual(virtual.windowedIndexes({ startIndex: 0, endIndex: 3, overscan: 5, count: 100 }, 30), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(virtual.windowedIndexes({ startIndex: 95, endIndex: 99, overscan: 5, count: 100 }, 30).at(-1), 99);
  assert.deepEqual(virtual.windowedIndexes({ startIndex: 0, endIndex: 0, overscan: 5, count: 0 }, 30), []);
  // 4500 diff rows in a 600 px viewport (18 px rows): ~33 visible + 2×40 overscan.
  const diffWindow = virtual.windowedIndexes({ startIndex: 2000, endIndex: 2033, overscan: 40, count: 4500 }, 400);
  assert.ok(diffWindow.length <= 120, `diff window renders ${diffWindow.length} rows`);
});

test('virtual list: spacer padding, hidden-size guard, retained window, gutter hit test, selection bounds, widest line, near-end, seq lookup', () => {
  assert.deepEqual(virtual.spacerPadding([], 500), { top: 0, bottom: 0 });
  assert.deepEqual(virtual.spacerPadding([{ start: 112, end: 212 }, { start: 240, end: 300 }], 1000, 12), { top: 100, bottom: 712 });
  assert.deepEqual(virtual.spacerPadding([{ start: 12, end: 112 }], 100, 12), { top: 0, bottom: 0 });

  assert.equal(virtual.keepMeasuredSize(140, 90, 80), 140);
  assert.equal(virtual.keepMeasuredSize(0, 90, 80), 90, 'display:none reports 0: keep the last real size');
  assert.equal(virtual.keepMeasuredSize(0, undefined, 80), 80);

  assert.equal(virtual.lineIndexAt(0, 18, 10), 0);
  assert.equal(virtual.lineIndexAt(17.9, 18, 10), 0);
  assert.equal(virtual.lineIndexAt(18, 18, 10), 1);
  assert.equal(virtual.lineIndexAt(18 * 5999 + 3, 18, 6000), 5999, 'last of MAX_FILE_LINES');
  assert.equal(virtual.lineIndexAt(18 * 10, 18, 10), -1);
  assert.equal(virtual.lineIndexAt(-1, 18, 10), -1);

  assert.deepEqual(virtual.selectionBounds(null, 10), { lo: -1, hi: -1 });
  assert.deepEqual(virtual.selectionBounds({ anchor: 7, focus: 2 }, 10), { lo: 2, hi: 7 }, 'shift-click upwards');
  assert.deepEqual(virtual.selectionBounds({ anchor: 4, focus: 40 }, 10), { lo: 4, hi: 9 });
  assert.deepEqual(virtual.selectionBounds({ anchor: 4, focus: 4 }, 0), { lo: -1, hi: -1 });

  assert.deepEqual(virtual.widestLine(['ab', '\tx', '中文字']), { index: 2, cells: 6 });
  assert.deepEqual(virtual.widestLine(['ab', 'a\tb']), { index: 1, cells: 5 });
  assert.deepEqual(virtual.widestLine([]), { index: -1, cells: 0 });

  assert.equal(virtual.isNearEnd({ scrollTop: 953, scrollHeight: 1500, clientHeight: 500 }), true);
  assert.equal(virtual.isNearEnd({ scrollTop: 900, scrollHeight: 1500, clientHeight: 500 }), false);

  const shown = [{ index: 4 }, { index: 5 }, { index: 6 }];
  assert.equal(virtual.retainWindow([], shown, 10), shown, 'a visible window replaces the last one');
  assert.equal(virtual.retainWindow(shown, [], 10), shown, 'hidden stage (no rows) keeps the last window');
  assert.deepEqual(virtual.retainWindow(shown, [], 6), [{ index: 4 }, { index: 5 }], 'rows past a shrunk list drop out');
  assert.deepEqual(virtual.retainWindow(shown, [], 0), [], 'an emptied list renders nothing');

  const posts = Array.from({ length: 200 }, (_, i) => ({ seq: i + 1 }));
  assert.equal(virtual.indexWhere(posts, (p) => p.seq === 150), 149);
  assert.equal(virtual.indexWhere(posts, (p) => p.seq === 999), -1);
});

// ---- offscreen spinner pause ----

test('offscreen animation pause: one shared observer marks offscreen spinners and disconnects when the last leaves', async () => {
  const observers = [];
  globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; this.targets = new Set(); this.disconnected = false; observers.push(this); }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.disconnected = true; }
  };
  const element = () => {
    const attrs = new Set();
    return { attrs, toggleAttribute: (name, on) => { if (on) attrs.add(name); else attrs.delete(name); }, removeAttribute: (name) => attrs.delete(name) };
  };
  const mod = await import(await loadTs('../src/lib/offscreen-animation-pause.ts'));
  const a = element();
  const b = element();
  const stopA = mod.observeOffscreenAnimation(a);
  const stopB = mod.observeOffscreenAnimation(b);
  assert.equal(observers.length, 1, 'shared observer');
  assert.equal(mod.observedOffscreenAnimationCount(), 2);
  observers[0].cb([{ target: a, isIntersecting: false }, { target: b, isIntersecting: true }]);
  assert.equal(a.attrs.has(mod.OFFSCREEN_ANIMATION_ATTRIBUTE), true);
  assert.equal(b.attrs.has(mod.OFFSCREEN_ANIMATION_ATTRIBUTE), false);
  stopA();
  assert.equal(a.attrs.size, 0, 'unobserve clears the mark');
  observers[0].cb([{ target: a, isIntersecting: false }]);
  assert.equal(a.attrs.size, 0, 'late entries for unregistered targets are ignored');
  stopB();
  assert.equal(observers[0].disconnected, true);
  assert.equal(mod.observedOffscreenAnimationCount(), 0);
  assert.equal(typeof mod.observeOffscreenAnimation(null), 'function');
  delete globalThis.IntersectionObserver;
});

test('spinner CSS: stepped rotation, offscreen pause and reduced-motion fallback are wired', async () => {
  const css = await readFile(new URL('../src/components/ui/ui.css', import.meta.url), 'utf8');
  // assert.ok keeps a failure message short (the stylesheet is large).
  assert.ok(/@keyframes agent-spinner-rotate/.test(css));
  assert.ok(/agent-spinner-rotate 1s steps\(12,\s*end\) infinite/.test(css));
  assert.ok(/\.aha-spinner-frame\[data-animation-offscreen\][^{]*\{\s*animation: none;/.test(css), 'offscreen spinners stop animating');
  assert.ok(/prefers-reduced-motion:\s*reduce\)\s*\{\s*\.aha-spinner-frame\.is-rotating,\s*\.aha-working-spinner \{ animation: none; \}/.test(css), 'reduced motion: no rotation');
  const clock = await readFile(new URL('../src/components/ui/shared-animation-clock.ts', import.meta.url), 'utf8');
  assert.match(clock, /startTime = 0/);
});

function batch(workerHandle, seq, turns) {
  const { turns: _, ...header } = snapshot(workerHandle, seq);
  return { workerHandle, seq, header, turns };
}

test('streaming: batch indexes preserve order, per-turn IDs, replacement and input immutability', () => {
  const t1 = turn('t1', 'one');
  const t3 = turn('t3', 'three');
  const before = snapshot('A', 1, [t1, t3]);
  const items = Array.from({ length: 500 }, (_, i) => ({ id: String(i), text: String(i) }));
  const patch = batch('A', 2, [
    { ...t3, items: [...items, { id: '1', text: 'last' }, { id: 'm', text: 'new' }] },
    turn('t4', 'four'), turn('t2', 'two'),
  ]);
  const result = mergePatch(before, patch);
  assert.deepEqual(result.turns.map(t => t.key), ['t1', 't2', 't3', 't4']);
  assert.equal(result.turns[0], t1);
  assert.equal(result.turns[2].items.length, 501);
  assert.equal(result.turns[2].items[0].text, 'new');
  assert.equal(result.turns[2].items[2].text, 'last');
  assert.equal(before.turns[1].items[0].text, 'three');
  const reordered = mergePatch(result, batch('A', 3, [{ ...t3, generation: 0, items: [] }]));
  assert.equal(reordered.turns[0].items, result.turns[2].items);
  assert.equal(reordered.turns[0].key, 't3');
  assert.equal(mergePatch(result, { ...batch('A', 3, []), liveBytes: 2 ** 21 }).turns, result.turns);
  const small = mergePatch(result, { ...batch('A', 3, []), liveBytes: 1024 });
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 1024);
  const trimmed = mergePatch(result, { ...batch('A', 3, []), firstGeneration: 3 });
  assert.deepEqual(trimmed.turns.map(t => t.key), ['t3', 't4']);
});

test('streaming: deltas reuse reveal keys and skip unchanged history, approvals follow replacements', () => {
  const select = createReplyIndex();
  const history = turn('t1', 'answer');
  history.status = history.items[0].status = 'completed';
  const approval = { id: 'ask', kind: 'approval', status: 'pending' };
  history.items.push(approval);
  let reads = 0;
  const message = history.items[0];
  Object.defineProperty(message, 'text', { get() { reads++; return 'answer'; } });
  const live = turn('t2', 'partial');
  const initial = select([history, live]);
  assert.equal(initial.latestResponseKey, 't1:m');
  const baseline = reads;
  const next = select([history, turn('t2', 'more')]);
  assert.equal(reads, baseline);
  assert.equal(next.rowKeys, initial.rowKeys);
  assert.equal(next.loadedIds, initial.loadedIds);
  assert.deepEqual(pendingApprovals(snapshot('A', 1, [history, live])), [approval]);
  const updated = { ...history, items: [message, { ...approval, status: 'approved' }] };
  const final = { ...live, status: 'completed', items: [{ ...live.items[0], status: 'completed' }] };
  assert.deepEqual(pendingApprovals(snapshot('A', 2, [updated, final])), []);
  assert.equal(select([updated, final]).latestResponseKey, 't2:m');
  assert.deepEqual(select([final]).rowKeys, ['t2:m']);
  assert.equal(select([]).latestResponseKey, null);
});

test("plan dock: only the newest turn's step plan, while it runs or has unfinished steps", () => {
  const plan = (id, statuses) => ({ id, kind: 'plan', status: 'completed', explanation: null, text: '', steps: statuses.map((status, i) => ({ step: `s${i}`, status })) });
  const t = (key, status, items) => ({ key, status, items });
  const older = plan('p0', ['completed', 'pending']);
  const latest = plan('p2', ['completed', 'in_progress']);
  assert.equal(activePlan(snapshot('A', 1, [t('t1', 'running', [plan('p1', ['pending']), latest])])), latest, 'latest plan of the turn');
  assert.equal(activePlan(snapshot('A', 1, [t('t1', 'completed', [older])])), older, 'unfinished after the turn');
  assert.equal(activePlan(snapshot('A', 1, [t('t1', 'completed', [plan('p3', ['completed'])])])), null, 'finished and settled');
  assert.equal(activePlan(snapshot('A', 1, [t('t1', 'running', [plan('p4', ['completed'])])])).id, 'p4', 'finished while running');
  assert.equal(activePlan(snapshot('A', 1, [t('t1', 'completed', [older]), t('t2', 'running', [])])), null, 'older turn never lingers');
  assert.equal(activePlan(snapshot('A', 1, [t('t1', 'running', [{ ...plan('p5', []), text: 'prose' }])])), null, 'prose-only plan stays in the log');
  assert.equal(activePlan(null), null);
});

test('streaming: alternate handles catch up and stay isolated through refetch and eviction', async () => {
  const fake = fakeTimelineApi();
  const store = createTimelineSnapshotStore(() => fake.api, 1);
  const close = store.open('alias');
  fake.emitPatch(batch('actual', 2, [turn('t2', 'early')]));
  await fake.resolveAll(() => ({ ok: true, timeline: snapshot('actual', 1) }));
  assert.equal(fake.pending.length, 1);
  fake.emitPatch(batch('actual', 3, [turn('t3', 'later')]));
  await fake.resolveAll(() => ({ ok: true, timeline: snapshot('actual', 2, [turn('t2', 'early')]) }));
  assert.deepEqual(store.getState('alias').timeline.turns.map(t => t.key), ['t2', 't3']);
  close();
  store.open('other');
  await fake.resolveAll(id => ({ ok: true, timeline: snapshot(id, 1) }));
  fake.emitPatch(batch('actual', 4, [turn('t4', 'unrelated')]));
  assert.deepEqual(store.cachedIds(), ['other']);
  assert.equal(store.getState('other').timeline.seq, 1);
  store.reset();
});

test('streaming: member views share one subscription per transport and release it on last close', () => {
  const subscribe = createTimelinePatchRouter((source, cb) => {
    assert.equal(source.listener, undefined);
    source.listener = cb;
    return () => { delete source.listener; };
  });
  const a = {}, b = {}, received = [];
  const off1 = subscribe(a, 'x', () => received.push('x1'));
  const off2 = subscribe(a, 'x', () => received.push('x2'));
  const off3 = subscribe(a, 'y', () => received.push('y'));
  const off4 = subscribe(b, 'x', () => received.push('other'));
  a.listener(batch('x', 1, []));
  off1();
  off1();
  a.listener(batch('x', 2, []));
  off2();
  a.listener(batch('x', 3, []));
  a.listener(batch('y', 4, []));
  off3();
  assert.equal(a.listener, undefined);
  b.listener(batch('x', 5, []));
  off4();
  assert.deepEqual(received, ['x1', 'x2', 'x2', 'y', 'other']);
});

test('streaming: a transport can replay a patch during subscription', () => {
  const subscribe = createTimelinePatchRouter((_, emit) => {
    emit(batch('w', 3, []));
    return () => {};
  });
  const seen = [];
  const off = subscribe({}, 'w', patch => seen.push(patch.seq));
  off();
  assert.deepEqual(seen, [3]);
});
