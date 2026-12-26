// Item #5 unit tests: dual-lane idle-reclaimed Shiki worker client, worker latestRequests cleanup,
// and viewport-prioritized progressive multi-file diff highlighting.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-highlight-perf-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name, rewrite = (s) => s) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, rewrite(js), 'utf8');
  return pathToFileURL(file).href;
}

const clientUrl = emit('code-syntax-highlight-client');
const { createCodeHighlightClient, createCodeHighlightCache } = await import(clientUrl);
const queueMod = await import(emit('diff-highlight-queue'));

function makeFakeWorkerFactory() {
  const workersByLane = { code: [], diff: [] };
  const createWorker = (lane) => {
    const sent = [];
    const instance = {
      lane,
      sent,
      terminated: false,
      onmessage: null,
      onerror: null,
      postMessage(msg) { sent.push(msg); },
      reply(id, tokens) { this.onmessage?.({ data: { id, tokens } }); },
      crash() { this.onerror?.(new Error('boom')); },
      terminate() { this.terminated = true; },
    };
    workersByLane[lane].push(instance);
    return instance;
  };
  return { createWorker, workersByLane };
}

test('createCodeHighlightClient isolates code vs diff lanes, terminates idle workers, and keeps LRU warm', async () => {
  const { createWorker, workersByLane } = makeFakeWorkerFactory();
  const timers = new Map();
  let nextTimerId = 1;
  const client = createCodeHighlightClient({
    createWorker,
    idleTtlMs: 60_000,
    setTimeoutFn: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeoutFn: (id) => { timers.delete(id); },
  });

  // Start a slow diff request on the 'diff' lane, then immediately send a chat 'code' request.
  const diffSrc = { kind: 'diff', rows: [{ kind: 'add', text: 'const x = 1;' }] };
  const codeSrc = { kind: 'code', lines: ['const y = 2;'] };
  const diffPromise = client.request('diff:0', diffSrc, 'typescript', 'dark');
  const codePromise = client.request('chat:0', codeSrc, 'typescript', 'dark');

  assert.equal(workersByLane.diff.length, 1);
  assert.equal(workersByLane.code.length, 1);
  assert.equal(client.workerStats().diff.alive, true);
  assert.equal(client.workerStats().code.alive, true);

  // Chat 'code' lane resolves independently while 'diff' lane is still busy!
  const codeReq = workersByLane.code[0].sent[0];
  const codeTokens = [[{ text: 'const y = 2;', color: '#CBA6F7' }]];
  workersByLane.code[0].reply(codeReq.id, codeTokens);
  assert.deepEqual(await codePromise, codeTokens);
  assert.equal(client.workerStats().code.idleArmed, true, 'idle timer armed once code lane empties');
  assert.equal(client.workerStats().diff.idleArmed, false, 'busy diff lane does not arm idle timer');

  // Fire idle timer for code lane -> terminates code worker while diff worker stays alive.
  assert.equal(timers.size, 1);
  const [[codeTimerId, codeTimer]] = [...timers.entries()];
  assert.equal(codeTimer.ms, 60_000);
  timers.delete(codeTimerId);
  codeTimer.fn();
  assert.equal(workersByLane.code[0].terminated, true);
  assert.equal(client.workerStats().code.alive, false);
  assert.equal(client.workerStats().code.terminations, 1);
  assert.equal(client.workerStats().diff.alive, true);

  // Re-requesting the cached code block hits main-thread LRU without respawning the terminated worker!
  assert.deepEqual(client.peek(codeSrc, 'typescript', 'dark'), codeTokens);
  assert.deepEqual(await client.request('chat:1', codeSrc, 'typescript', 'dark'), codeTokens);
  assert.equal(client.workerStats().code.spawns, 1, 'cache hit did not respawn terminated worker');
  assert.equal(client.workerStats().code.alive, false);

  // Explicit cancel forwards to live diff lane without touching terminated code lane.
  client.cancel('diff:0', 'diff');
  assert.equal(workersByLane.diff[0].sent.at(-1).type, 'cancel');
  assert.equal(workersByLane.diff[0].sent.at(-1).consumer, 'diff:0');
  client.cancel('chat:0', 'code');
  assert.equal(client.workerStats().code.alive, false, 'cancel never spawns a dead worker');

  // Resolve diff request, then verify a second request before idle TTL cancels termination & reuses worker.
  const diffReq = workersByLane.diff[0].sent[0];
  workersByLane.diff[0].reply(diffReq.id, [[{ text: 'const x = 1;', color: '#CBA6F7' }]]);
  await diffPromise;
  assert.equal(timers.size, 1);
  const diffSrc2 = { kind: 'diff', rows: [{ kind: 'add', text: 'const z = 3;' }] };
  const diffPromise2 = client.request('diff:1', diffSrc2, 'typescript', 'dark');
  assert.equal(timers.size, 0, 'new request cancels idle timer');
  assert.equal(client.workerStats().diff.spawns, 1, 'reused live diff worker');

  // Worker error recovers cleanly: resolves pending with null and spawns fresh worker on next call.
  workersByLane.diff[0].crash();
  assert.equal(await diffPromise2, null);
  assert.equal(client.workerStats().diff.alive, false);
  const recoverPromise = client.request('diff:2', diffSrc2, 'typescript', 'dark');
  assert.equal(client.workerStats().diff.spawns, 2);
  workersByLane.diff[1].reply(workersByLane.diff[1].sent[0].id, [[{ text: 'const z = 3;' }]]);
  assert.deepEqual(await recoverPromise, [[{ text: 'const z = 3;' }]]);
  client.disposeAll();
});

test('worker message handler cleans up finished latestRequests and honors cancel messages', async () => {
  // Load worker script against mocked self + stubbed code-syntax-highlight helpers.
  const stubUrl = pathToFileURL(join(dir, 'highlight-stub.mjs')).href;
  const loadResolvers = [];
  let tokenizeCalls = 0;
  globalThis.__workerTestHooks = {
    ensureCodeLanguageLoaded: () => new Promise((r) => { loadResolvers.push(r); }),
    tokenizeCodeLinesSync: (lines) => { tokenizeCalls += 1; return lines.map((t) => [{ text: t }]); },
    tokenizeDiffRowsSync: (rows) => { tokenizeCalls += 1; return rows.map((r) => [{ text: r.text }]); },
  };
  writeFileSync(join(dir, 'highlight-stub.mjs'), `
    export const ensureCodeLanguageLoaded = (...a) => globalThis.__workerTestHooks.ensureCodeLanguageLoaded(...a);
    export const tokenizeCodeLinesSync = (...a) => globalThis.__workerTestHooks.tokenizeCodeLinesSync(...a);
    export const tokenizeDiffRowsSync = (...a) => globalThis.__workerTestHooks.tokenizeDiffRowsSync(...a);
  `);
  const replies = [];
  const prevSelf = globalThis.self;
  globalThis.self = { onmessage: null, postMessage: (msg) => replies.push(msg) };
  try {
    const workerSrc = readFileSync(new URL('../src/lib/code-syntax-highlight.worker.ts', import.meta.url), 'utf8');
    const workerJs = ts.transpileModule(workerSrc, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText
      .replace("'./code-syntax-highlight'", JSON.stringify(stubUrl))
      .replace("'./code-syntax-highlight-client'", JSON.stringify(clientUrl));
    writeFileSync(join(dir, 'worker-test.mjs'), workerJs);
    await import(pathToFileURL(join(dir, 'worker-test.mjs')).href);

    // Request #1 cancelled while language load is pending -> skips tokenization and replies null.
    const p1 = globalThis.self.onmessage({
      data: { type: 'highlight', id: 1, consumer: 'c1', lang: 'typescript', appearance: 'dark', source: { kind: 'code', lines: ['a'] } },
    });
    await globalThis.self.onmessage({ data: { type: 'cancel', consumer: 'c1' } });
    loadResolvers.shift()(true);
    await p1;
    assert.equal(tokenizeCalls, 0, 'cancelled request skips tokenization');
    assert.deepEqual(replies.shift(), { id: 1, tokens: null });

    // Request #2 completes normally -> tokenizes once and replies with tokens.
    const p2 = globalThis.self.onmessage({
      data: { type: 'highlight', id: 2, consumer: 'c2', lang: 'typescript', appearance: 'dark', source: { kind: 'code', lines: ['b'] } },
    });
    loadResolvers.shift()(true);
    await p2;
    assert.equal(tokenizeCalls, 1);
    assert.deepEqual(replies.shift(), { id: 2, tokens: [[{ text: 'b' }]] });
  } finally {
    globalThis.self = prevSelf;
    delete globalThis.__workerTestHooks;
  }
});

test('progressive diff queue hydrates cache on frame 0, prioritizes viewport, reacts to scroll, and cancels on dispose', async () => {
  // Build 12 file segments of 10 rows each (120 rows total).
  const rows = [];
  const segments = [];
  for (let f = 0; f < 12; f += 1) {
    const start = f * 10;
    segments.push({ start, end: start + 10, lang: 'typescript' });
    for (let r = 0; r < 10; r += 1) rows.push({ kind: 'add', text: `const f${f}_r${r} = ${r};` });
  }

  // Pre-seed cache with segment #0 so frame 0 hydrates synchronously.
  const cache = createCodeHighlightCache();
  const seg0Tokens = rows.slice(0, 10).map((r) => [{ text: r.text, color: '#cached' }]);
  cache.set({ kind: 'diff', rows: rows.slice(0, 10) }, 'typescript', 'dark', seg0Tokens);

  let visibleRange = { start: 80, end: 95 }; // Viewport starts at segment #8 & #9!
  const dispatched = [];
  const pending = [];
  const cancelled = [];
  const updates = [];

  const run = queueMod.startProgressiveDiffHighlight({
    consumer: 'diff-view',
    rows,
    segments,
    appearance: 'dark',
    getVisibleRange: () => visibleRange,
    peek: (source, lang, app) => cache.get(source, lang, app),
    request: (consumer, source) => {
      const segIdx = Number(consumer.split(':').at(-1));
      dispatched.push(segIdx);
      return new Promise((resolve) => {
        pending.push({ segIdx, resolve, rows: source.rows });
      });
    },
    cancel: (consumer) => cancelled.push(consumer),
    onUpdate: (tokens) => updates.push(tokens),
    concurrency: 2,
    backgroundBatchSize: 3,
  });

  // Frame 0 already has segment #0 hydrated from cache, and never re-requests segment #0!
  assert.ok(run.initialTokens);
  assert.equal(run.initialTokens[0][0].color, '#cached');
  assert.equal(run.initialTokens[80], null);

  // First 2 dispatched segments must be the visible ones (#8 and #9), NOT #1 and #2!
  assert.deepEqual(dispatched, [8, 9], 'viewport segments dispatched first');

  // Completing visible segment #8 flushes IMMEDIATELY (time-to-first-highlight = 1 segment!).
  const job8 = pending.shift();
  job8.resolve(job8.rows.map((r) => [{ text: r.text, color: '#live8' }]));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(updates.length, 1, 'visible segment flushes immediately');
  assert.equal(updates[0][80][0].color, '#live8');

  // Scroll to segment #3 while #9 and #7 are in flight; next slot picks #3 immediately!
  assert.equal(dispatched[2], 7, 'nearest offscreen segment #7 picked next before scroll');
  visibleRange = { start: 30, end: 39 };
  const job9 = pending.shift();
  job9.resolve(job9.rows.map((r) => [{ text: r.text, color: '#live9' }]));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(dispatched[3], 3, 'scroll jump re-prioritized segment #3 ahead of #10/#6');

  // Dispose mid-flight cancels currently active consumers and stops dispatching the rest.
  const updatesBeforeDispose = updates.length;
  run.dispose();
  assert.equal(cancelled.length, 2, 'in-flight segments cancelled on dispose');
  for (const job of pending) job.resolve(job.rows.map((r) => [{ text: r.text, color: '#late' }]));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(updates.length, updatesBeforeDispose, 'no updates emitted after dispose');
});
