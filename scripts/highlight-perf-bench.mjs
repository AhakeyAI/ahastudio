// Before/after benchmark for Item #5:
// Uses real Shiki tokenization (tokenizeDiffRowsSync / tokenizeCodeLinesSync) over a 36-file diff
// and concurrent chat TypeScript code block to compare:
// 1. Time to first viewport syntax highlight (baseline Promise.all vs current viewport-first progressive)
// 2. Chat code-block latency under active 36-file diff load (single-worker FIFO vs dual-lane isolation)
// 3. Idle worker reclamation & cached reopen cost (permanent worker vs 60s idle TTL + frame-0 LRU)
// Usage: node scripts/highlight-perf-bench.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  ensureCodeLanguageLoaded,
  tokenizeCodeLinesSync,
  tokenizeDiffRowsSync,
} from '../src/lib/code-syntax-highlight.ts';

const dir = mkdtempSync(join(tmpdir(), 'aha-hl-bench-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

function emit(relPath, outName) {
  const src = readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, outName);
  writeFileSync(file, js, 'utf8');
  return pathToFileURL(file).href;
}

const { createCodeHighlightClient } = await import(emit('../src/lib/code-syntax-highlight-client.ts', 'client.mjs'));
const { startProgressiveDiffHighlight } = await import(emit('../src/lib/diff-highlight-queue.ts', 'queue.mjs'));

// Pre-load languages once so timing measures pure tokenization & scheduling rather than cold module import.
await Promise.all([
  ensureCodeLanguageLoaded('typescript'),
  ensureCodeLanguageLoaded('json'),
  ensureCodeLanguageLoaded('css'),
]);

// Build a realistic 36-file multi-language diff (~1,440 lines).
const FILE_COUNT = 36;
const rows = [];
const segments = [];
const langs = ['typescript', 'json', 'css'];
for (let f = 0; f < FILE_COUNT; f += 1) {
  const lang = langs[f % langs.length];
  const start = rows.length;
  rows.push({ kind: 'file', text: `diff --git a/src/file_${f}.${lang === 'typescript' ? 'ts' : lang} b/src/file_${f}.${lang === 'typescript' ? 'ts' : lang}` });
  rows.push({ kind: 'hunk', text: '@@ -1,20 +1,22 @@' });
  for (let l = 0; l < 36; l += 1) {
    if (lang === 'typescript') {
      rows.push({ kind: l % 3 === 0 ? 'add' : l % 5 === 0 ? 'del' : 'context', text: `export function compute_${f}_${l}(items: readonly string[]): number { return items.filter((s) => s.startsWith('k${l}')).length + ${f}; }` });
    } else if (lang === 'json') {
      rows.push({ kind: l % 2 === 0 ? 'add' : 'context', text: `  "feature_${f}_${l}": { "enabled": true, "budgetMs": ${100 + l}, "label": "segment-${f}" },` });
    } else {
      rows.push({ kind: l % 2 === 0 ? 'add' : 'context', text: `.panel-${f}-${l} { display: flex; gap: ${4 + (l % 8)}px; color: var(--ink-primary); background: color-mix(in srgb, var(--accent) 12%, transparent); }` });
    }
  }
  segments.push({ start, end: rows.length, lang });
}

const chatSource = {
  kind: 'code',
  lines: Array.from({ length: 30 }, (_, i) => `const result${i} = await processStream({ id: 'msg_${i}', tokens: ${i * 10} });`),
};

// Serialized async worker mock executing real Shiki tokenization on macrotask turns (reflecting real single-thread Worker FIFO).
function createRealShikiLaneWorker() {
  const queue = [];
  let pumping = false;
  let terminated = false;
  const worker = {
    onmessage: null,
    onerror: null,
    postMessage(msg) {
      if (terminated || msg.type === 'cancel') return;
      queue.push(msg);
      if (!pumping) pump();
    },
    terminate() {
      terminated = true;
      queue.length = 0;
    },
  };
  const pump = () => {
    if (terminated || !queue.length) {
      pumping = false;
      return;
    }
    pumping = true;
    const msg = queue.shift();
    setImmediate(() => {
      if (terminated) return;
      const tokens = msg.source.kind === 'code'
        ? tokenizeCodeLinesSync(msg.source.lines, msg.lang, msg.appearance)
        : tokenizeDiffRowsSync(msg.source.rows, msg.lang, msg.appearance);
      worker.onmessage?.({ data: { id: msg.id, tokens } });
      pump();
    });
  };
  return worker;
}

// Baseline: single permanent Worker shared by diff + chat, Promise.all waits for all 36 files.
async function runBaseline() {
  const singleWorker = createRealShikiLaneWorker();
  let nextId = 1;
  const pending = new Map();
  singleWorker.onmessage = (ev) => {
    const resolve = pending.get(ev.data.id);
    if (!resolve) return;
    pending.delete(ev.data.id);
    resolve(ev.data.tokens);
  };
  const req = (consumer, source, lang, appearance) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    singleWorker.postMessage({ type: 'highlight', id, consumer, source, lang, appearance });
  });

  const t0 = performance.now();
  const diffPromise = Promise.all(
    segments.map((seg, i) => req(`b:${i}`, { kind: 'diff', rows: rows.slice(seg.start, seg.end) }, seg.lang, 'dark')),
  ).then((parts) => {
    const tokens = new Array(rows.length).fill(null);
    parts.forEach((part, i) => part?.forEach((line, j) => { tokens[segments[i].start + j] = line; }));
    return { tokens, ms: performance.now() - t0 };
  });
  // Concurrent chat code block submitted right after opening the 36-file diff.
  const tChat = performance.now();
  const chatPromise = req('chat:0', chatSource, 'typescript', 'dark').then(() => performance.now() - tChat);

  const [diffRes, chatLatencyMs] = await Promise.all([diffPromise, chatPromise]);
  singleWorker.terminate();
  return {
    firstViewportHighlightMs: Number(diffRes.ms.toFixed(2)),
    fullDiffMs: Number(diffRes.ms.toFixed(2)),
    chatLatencyDuringDiffMs: Number(chatLatencyMs.toFixed(2)),
    workerReclaimedWhenIdle: false,
    tokens: diffRes.tokens,
  };
}

// Current: dual-lane Worker client (code vs diff) with 60s idle TTL + viewport-first progressive queue.
async function runCurrent() {
  const idleTimers = [];
  const client = createCodeHighlightClient({
    createWorker: () => createRealShikiLaneWorker(),
    idleTtlMs: 60_000,
    setTimeoutFn: (fn, ms) => { const entry = { fn, ms, cleared: false }; idleTimers.push(entry); return entry; },
    clearTimeoutFn: (entry) => { if (entry) entry.cleared = true; },
  });

  const t0 = performance.now();
  let firstViewportMs = null;
  let finalTokens = null;
  let updates = 0;

  const diffDone = new Promise((resolve) => {
    startProgressiveDiffHighlight({
      consumer: 'c',
      rows,
      segments,
      appearance: 'dark',
      getVisibleRange: () => ({ start: 0, end: 45 }),
      peek: (source, lang, app) => client.peek(source, lang, app),
      request: (consumer, source, lang, app) => client.request(consumer, source, lang, app, 'diff'),
      onUpdate: (tokens) => {
        updates += 1;
        if (firstViewportMs === null && tokens[2]) {
          firstViewportMs = performance.now() - t0;
        }
        finalTokens = tokens;
        // Done once the last segment's body row has tokens.
        if (tokens[segments.at(-1).start + 2]) resolve(performance.now() - t0);
      },
      concurrency: 2,
      backgroundBatchSize: 4,
    });
  });

  const tChat = performance.now();
  const chatLatencyMs = await client.request('chat:0', chatSource, 'typescript', 'dark', 'code').then(() => performance.now() - tChat);
  const fullDiffMs = await diffDone;

  // Trigger idle timers -> both workers terminate cleanly while LRU cache stays warm!
  for (const t of idleTimers) if (!t.cleared) t.fn();
  const statsAfterIdle = client.workerStats();

  // Reopen the 36-file diff after idle worker termination -> frame-0 synchronous hydration, 0 worker spawns!
  const tReopen = performance.now();
  const reopenRun = startProgressiveDiffHighlight({
    consumer: 'reopen',
    rows,
    segments,
    appearance: 'dark',
    getVisibleRange: () => ({ start: 0, end: 45 }),
    peek: (source, lang, app) => client.peek(source, lang, app),
    request: (consumer, source, lang, app) => client.request(consumer, source, lang, app, 'diff'),
    onUpdate: () => {},
  });
  const reopenFrame0Ms = performance.now() - tReopen;
  const statsAfterReopen = client.workerStats();
  reopenRun.dispose();
  client.disposeAll();

  return {
    firstViewportHighlightMs: Number(firstViewportMs.toFixed(2)),
    fullDiffMs: Number(fullDiffMs.toFixed(2)),
    chatLatencyDuringDiffMs: Number(chatLatencyMs.toFixed(2)),
    progressiveUpdates: updates,
    workerReclaimedWhenIdle: !statsAfterIdle.code.alive && !statsAfterIdle.diff.alive,
    reopenFrame0Ms: Number(reopenFrame0Ms.toFixed(2)),
    reopenRespawnedWorkers: statsAfterReopen.diff.spawns - statsAfterIdle.diff.spawns,
    tokens: finalTokens,
  };
}

const baseline = await runBaseline();
const current = await runCurrent();
assert.deepEqual(current.tokens, baseline.tokens, 'progressive diff tokens must match baseline exactly');

const { tokens: _b, ...bSummary } = baseline;
const { tokens: _c, ...cSummary } = current;
console.log(JSON.stringify({ fileCount: FILE_COUNT, totalRows: rows.length, baseline: bSummary, current: cSummary }, null, 2));
