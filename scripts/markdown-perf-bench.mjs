// Before/after benchmark for Item #3:
// 1. Streaming loose-list & multi-fence Markdown incremental parsing (react-markdown + remark-gfm)
// 2. Word-fade selectionchange listener & timer convergence across 100 concurrent streaming text nodes
// Usage: node scripts/markdown-perf-bench.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import ts from 'typescript';

async function loadTs(relPath) {
  const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

const { createIncrementalMarkdownController } = await loadTs('../src/lib/markdown-incremental.ts');
const wordFade = await loadTs('../src/lib/markdown-word-fade.ts');

const median = (arr) => {
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

function buildStreamingFrames(doc, steps) {
  const frames = [];
  for (let i = 1; i <= steps; i += 1) {
    frames.push(doc.slice(0, Math.round((doc.length * i) / steps)));
  }
  return frames;
}

function benchMarkdownStream(frames) {
  const basePlugins = [[remarkGfm, { singleTilde: false }]];
  // Warm up JIT on both paths.
  for (const frame of frames.slice(0, 6)) {
    renderToStaticMarkup(createElement(Markdown, { remarkPlugins: basePlugins, children: frame }));
  }
  const warmCtrl = createIncrementalMarkdownController();
  for (const frame of frames.slice(0, 6)) {
    renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [...basePlugins, warmCtrl.plugin], children: frame }));
  }

  const runBaseline = () => {
    const perFrame = [];
    let lastHtml = '';
    const t0 = performance.now();
    for (const frame of frames) {
      const f0 = performance.now();
      lastHtml = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: basePlugins, children: frame }));
      perFrame.push(performance.now() - f0);
    }
    return { totalMs: performance.now() - t0, tailMedianMs: median(perFrame.slice(-25)), lastHtml };
  };

  const runCurrent = () => {
    const ctrl = createIncrementalMarkdownController();
    const plugins = [...basePlugins, ctrl.plugin];
    const perFrame = [];
    let lastHtml = '';
    const t0 = performance.now();
    for (const frame of frames) {
      const f0 = performance.now();
      lastHtml = renderToStaticMarkup(createElement(Markdown, { remarkPlugins: plugins, children: frame }));
      perFrame.push(performance.now() - f0);
    }
    return {
      totalMs: performance.now() - t0,
      tailMedianMs: median(perFrame.slice(-25)),
      lastHtml,
      stats: ctrl.stats(),
    };
  };

  // Alternate baseline and current across 3 rounds, report median totals.
  const bTotals = [];
  const bTails = [];
  const cTotals = [];
  const cTails = [];
  let stats = null;
  for (let round = 0; round < 3; round += 1) {
    const first = round % 2 === 0 ? runBaseline() : runCurrent();
    const second = round % 2 === 0 ? runCurrent() : runBaseline();
    const b = round % 2 === 0 ? first : second;
    const c = round % 2 === 0 ? second : first;
    assert.equal(c.lastHtml, b.lastHtml, 'final HTML must match baseline exactly');
    bTotals.push(b.totalMs);
    bTails.push(b.tailMedianMs);
    cTotals.push(c.totalMs);
    cTails.push(c.tailMedianMs);
    stats = c.stats;
  }

  return {
    chars: frames.at(-1).length,
    frames: frames.length,
    baseline: { totalMs: Number(median(bTotals).toFixed(2)), tailMedianMs: Number(median(bTails).toFixed(3)) },
    current: { totalMs: Number(median(cTotals).toFixed(2)), tailMedianMs: Number(median(cTails).toFixed(3)), ...stats },
  };
}

// Workload 1: 40-item loose ordered list with nested TypeScript fences (kept as 1 block by splitMarkdownBlocks).
const looseListDoc = Array.from({ length: 40 }, (_, i) => [
  `${i + 1}. Update **module_${i}** (\`src/lib/mod_${i}.ts\`) to handle streaming state cleanly.`,
  '',
  '   ```ts',
  `   export function step${i}(input: string): number {`,
  `     return input.trim().length + ${i};`,
  '   }',
  '   ```',
  '',
  `   - Verified edge case ${i}.a and ${i}.b with zero allocations.`,
].join('\n')).join('\n\n');

// Workload 2: Single-block document containing 15 closed fenced code blocks (simulates non-split or multi-fence stream).
const multiFenceDoc = Array.from({ length: 15 }, (_, i) => [
  `### Section ${i + 1}: Parser rule ${i + 1}`,
  '',
  '```ts',
  `interface Block${i} { id: string; count: number; items: string[]; }`,
  `export const build${i} = (id: string): Block${i} => ({ id, count: ${i}, items: ['a', 'b', 'c'] });`,
  '```',
  '',
  `Summary for block ${i + 1} with \`code_${i}\` and *emphasis*.`,
].join('\n')).join('\n\n');

// Workload 3: 100 concurrent streaming word-fade groups + 50 selectionchange drag ticks.
function benchWordFade() {
  const prevDoc = globalThis.document;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const N = 100;
  const DRAGS = 50;

  // Baseline pattern: each text node attaches its own selectionchange listener and setTimeout.
  const runBaselinePattern = () => {
    const listeners = new Set();
    let getSelectionCalls = 0;
    let listenerAdds = 0;
    let timerAdds = 0;
    const sel = { isCollapsed: true, anchorNode: null, focusNode: null, containsNode: () => false };
    const doc = {
      getSelection: () => { getSelectionCalls += 1; return sel; },
      addEventListener: (_t, cb) => { listenerAdds += 1; listeners.add(cb); },
      removeEventListener: (_t, cb) => { listeners.delete(cb); },
    };
    const fakeTimers = new Map();
    let tid = 0;
    const setT = (fn) => { timerAdds += 1; const id = ++tid; fakeTimers.set(id, fn); return id; };
    const clrT = (id) => { fakeTimers.delete(id); };

    const t0 = performance.now();
    const cleanups = [];
    for (let i = 0; i < N; i += 1) {
      let timer = setT(() => {});
      const onSel = () => {
        clrT(timer);
        doc.getSelection();
        timer = setT(() => {});
      };
      doc.addEventListener('selectionchange', onSel);
      cleanups.push(() => { clrT(timer); doc.removeEventListener('selectionchange', onSel); });
    }
    for (let d = 0; d < DRAGS; d += 1) {
      for (const cb of [...listeners]) cb();
    }
    const ms = performance.now() - t0;
    for (const c of cleanups) c();
    return { ms: Number(ms.toFixed(3)), peakListeners: N, listenerAdds, timerAdds, getSelectionCalls };
  };

  // Current shared coordinator
  const runCurrentPattern = () => {
    const listeners = new Set();
    let getSelectionCalls = 0;
    let listenerAdds = 0;
    let timerAdds = 0;
    const sel = { isCollapsed: true, anchorNode: null, focusNode: null, containsNode: () => false };
    globalThis.document = {
      getSelection: () => { getSelectionCalls += 1; return sel; },
      addEventListener: (_t, cb) => { listenerAdds += 1; listeners.add(cb); },
      removeEventListener: (_t, cb) => { listeners.delete(cb); },
    };
    const fakeTimers = new Map();
    let tid = 0;
    globalThis.setTimeout = (fn) => { timerAdds += 1; const id = ++tid; fakeTimers.set(id, fn); return id; };
    globalThis.clearTimeout = (id) => { fakeTimers.delete(id); };

    wordFade.resetWordFadeCoordinator();
    const now = performance.now();
    const entries = Array.from({ length: N }, (_, i) => ({
      getElement: () => ({ contains: () => false }),
      arrivals: [{ end: i + 1, at: now + i * 0.01 }],
      onSettle: () => {},
    }));
    const t0 = performance.now();
    for (const entry of entries) wordFade.registerWordFadeEntry(entry);
    const peakListeners = listeners.size;
    for (let d = 0; d < DRAGS; d += 1) {
      for (const cb of [...listeners]) cb();
    }
    const ms = performance.now() - t0;
    for (const entry of entries) wordFade.unregisterWordFadeEntry(entry);
    wordFade.resetWordFadeCoordinator();
    return { ms: Number(ms.toFixed(3)), peakListeners, listenerAdds, timerAdds, getSelectionCalls };
  };

  try {
    return { baseline: runBaselinePattern(), current: runCurrentPattern() };
  } finally {
    globalThis.document = prevDoc;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
}

const result = {
  looseListStream: benchMarkdownStream(buildStreamingFrames(looseListDoc, 100)),
  multiFenceStream: benchMarkdownStream(buildStreamingFrames(multiFenceDoc, 80)),
  wordFade100Nodes50Drags: benchWordFade(),
};

console.log(JSON.stringify(result, null, 2));
