// Item #3 tests: incremental streaming Markdown parser AST parity, shared word-fade coordinator,
// and offscreen + document-visibility animation pause.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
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
const animPause = await loadTs('../src/lib/offscreen-animation-pause.ts');

function fullParse(source) {
  return unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).parse(source);
}

function incrementalParse(controller, source) {
  return unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).use(controller.plugin).parse(source);
}

test('incremental parser: streaming loose lists (ordered, unordered, indented, intro) match full parse bit-for-bit', () => {
  const scenarios = [
    // Ordered loose list with nested code fences, blockquotes, and multi-paragraph items
    Array.from({ length: 12 }, (_, i) =>
      `${i + 1}. Step **${i + 1}** with \`inline_${i}\`\n\n   \`\`\`ts\n   const v${i} = ${i};\n   \`\`\`\n\n   > detail line ${i}`,
    ).join('\n\n'),
    // Unordered loose list with '-' bullets
    Array.from({ length: 8 }, (_, i) => `- Bullet ${i}\n\n  Follow-up paragraph ${i}`).join('\n\n'),
    // Ordered ')' delimiter list
    Array.from({ length: 6 }, (_, i) => `${i + 1}) Option ${i}\n\n   Note ${i}`).join('\n\n'),
    // Indented loose list with leading intro paragraph
    '引导语：\n- item 1\n\n  continuation 1\n\n- item 2\n\n  continuation 2\n\n- item 3\n\n  continuation 3',
    // Leading 2-space indented ordered list
    '  1. Indented one\n\n  2. Indented two\n\n  3. Indented three\n\n  4. Indented four',
  ];

  for (const doc of scenarios) {
    const ctrl = createIncrementalMarkdownController();
    // Simulate realistic streaming in ~24-char chunks plus final full doc.
    for (let len = 12; len <= doc.length; len = Math.min(doc.length, len + 24)) {
      const slice = doc.slice(0, len);
      const inc = incrementalParse(ctrl, slice);
      const ref = fullParse(slice);
      assert.deepEqual(inc, ref, `AST mismatch at len=${len} for ${doc.slice(0, 32)}`);
      if (len === doc.length) break;
    }
    const stats = ctrl.stats();
    assert.ok(stats.incrementalParses > 0, `expected incremental parses > 0, got ${JSON.stringify(stats)}`);
    ctrl.clear();
    assert.equal(ctrl.stats().cachedOffset, 0);
  }
});

test('incremental parser: top-level closed fences, late definitions, footnotes, CRLF/BOM, and marker switches stay exact', () => {
  // Multi-fence top-level streaming
  const multiFence = [
    'Intro paragraph',
    '',
    '```ts',
    'export const a = 1;',
    '```',
    '',
    'Middle note',
    '',
    '~~~python',
    'def f():',
    '    return 2',
    '~~~',
    '',
    'Tail paragraph with **bold** and `code`.',
  ].join('\n');
  const ctrlFence = createIncrementalMarkdownController();
  for (let len = 10; len <= multiFence.length; len = Math.min(multiFence.length, len + 15)) {
    const slice = multiFence.slice(0, len);
    assert.deepEqual(incrementalParse(ctrlFence, slice), fullParse(slice));
    if (len === multiFence.length) break;
  }
  assert.ok(ctrlFence.stats().incrementalParses > 0);

  // Late reference definition invalidates cache cleanly so earlier [doc][ref] resolves
  const withLateRef = 'See [doc][ref]\n\n```js\n1 + 1\n```\n\n1. Item one\n\n2. Item two\n\n[ref]: https://example.com';
  const ctrlRef = createIncrementalMarkdownController();
  for (const cut of [30, 50, withLateRef.length - 20, withLateRef.length]) {
    const slice = withLateRef.slice(0, cut);
    assert.deepEqual(incrementalParse(ctrlRef, slice), fullParse(slice));
  }
  assert.equal(ctrlRef.stats().cachedOffset, 0, 'definitions clear cache');

  // GFM footnote definition falls back cleanly
  const withFootnote = '1. First[^1]\n\n2. Second\n\n[^1]: Footnote body';
  const ctrlFn = createIncrementalMarkdownController();
  for (const cut of [23, withFootnote.length]) {
    const slice = withFootnote.slice(0, cut);
    assert.deepEqual(incrementalParse(ctrlFn, slice), fullParse(slice));
  }

  // Tight list transitioning to loose list
  const tightToLoose = '1. A\n2. B\n\n3. C\n\n4. D';
  const ctrlTight = createIncrementalMarkdownController();
  for (const cut of [9, 15, tightToLoose.length]) {
    const slice = tightToLoose.slice(0, cut);
    assert.deepEqual(incrementalParse(ctrlTight, slice), fullParse(slice));
  }

  // CRLF and BOM fallback
  const crlf = '1. A\r\n\r\n2. B\r\n\r\n3. C';
  const bom = '\uFEFF1. A\n\n2. B\n\n3. C';
  const ctrlSpecial = createIncrementalMarkdownController();
  assert.deepEqual(incrementalParse(ctrlSpecial, crlf), fullParse(crlf));
  assert.deepEqual(incrementalParse(ctrlSpecial, bom), fullParse(bom));

  // Non-prefix edit and list marker switch fallback
  const ctrlEdit = createIncrementalMarkdownController();
  const base = '1. Alpha\n\n2. Beta\n\n3. Gamma';
  assert.deepEqual(incrementalParse(ctrlEdit, base), fullParse(base));
  const edited = '1. Alpha\n\n2. Beta\n\n- Switched to bullet';
  assert.deepEqual(incrementalParse(ctrlEdit, edited), fullParse(edited));

  // End-to-end react-markdown HTML parity
  const ctrlHtml = createIncrementalMarkdownController();
  const streamDoc = Array.from({ length: 6 }, (_, i) => `${i + 1}. Step ${i + 1}\n\n   \`\`\`js\n   log(${i});\n   \`\`\``).join('\n\n');
  let lastHtml = '';
  for (let len = 25; len <= streamDoc.length; len = Math.min(streamDoc.length, len + 30)) {
    const slice = streamDoc.slice(0, len);
    lastHtml = renderToStaticMarkup(createElement(Markdown, {
      remarkPlugins: [[remarkGfm, { singleTilde: false }], ctrlHtml.plugin],
      children: slice,
    }));
    if (len === streamDoc.length) break;
  }
  const directHtml = renderToStaticMarkup(createElement(Markdown, {
    remarkPlugins: [[remarkGfm, { singleTilde: false }]],
    children: streamDoc,
  }));
  assert.equal(lastHtml, directHtml);
  assert.ok(ctrlHtml.stats().incrementalParses > 0);
});

test('word-fade coordinator uses 1 selectionchange listener and 1 shared timer across 100 entries', async () => {
  const prevDoc = globalThis.document;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const listeners = new Map();
  let selection = { isCollapsed: true, anchorNode: null, focusNode: null, containsNode: () => false };
  let addCount = 0;
  let removeCount = 0;
  let timerAdds = 0;
  let timerId = 0;
  const timers = new Map();

  globalThis.document = {
    getSelection: () => selection,
    addEventListener: (type, cb) => {
      addCount += 1;
      const set = listeners.get(type) ?? new Set();
      set.add(cb);
      listeners.set(type, set);
    },
    removeEventListener: (type, cb) => {
      removeCount += 1;
      listeners.get(type)?.delete(cb);
    },
  };
  globalThis.setTimeout = (fn, delay) => {
    timerAdds += 1;
    const id = ++timerId;
    timers.set(id, { fn, delay });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  try {
    wordFade.resetWordFadeCoordinator();
    const baseAt = performance.now() - wordFade.WORD_FADE_SETTLE_MS - 10;
    const settled = new Array(100).fill(0);
    const fakeNodes = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      contains: (node) => node === i,
    }));
    const entries = fakeNodes.map((el, i) => ({
      getElement: () => el,
      arrivals: [{ end: i + 1, at: baseAt + i * 0.01 }],
      onSettle: (end) => { settled[i] = end; },
    }));

    for (const entry of entries) wordFade.registerWordFadeEntry(entry);

    assert.equal(wordFade.activeWordFadeCount(), 100);
    assert.equal(addCount, 1, 'exactly 1 document selectionchange listener for 100 groups');
    assert.equal(timerAdds, 1, 'exactly 1 shared setTimeout armed for 100 concurrent groups');
    assert.equal(wordFade.hasWordFadeSelectionListener(), true);

    // Select group #3: flushing settles all 99 unselected groups and defers group #3.
    selection = {
      isCollapsed: false,
      anchorNode: 3,
      focusNode: 3,
      containsNode: (node) => node === fakeNodes[3],
    };
    const [firstTimer] = [...timers.values()];
    timers.clear();
    firstTimer.fn();

    assert.equal(settled[3], 0, 'selected group #3 must not settle while selected');
    assert.equal(settled[0], 1);
    assert.equal(settled[99], 100);
    assert.equal(wordFade.activeWordFadeCount(), 1);
    assert.equal(wordFade.hasWordFadeSelectionListener(), true, 'listener remains attached for deferred group');
    assert.equal(wordFade.hasWordFadeTimer(), false, 'no timer spins while only selected group remains');

    // Collapse selection and fire selectionchange -> re-arms single timer and settles group #3.
    selection = { isCollapsed: true, anchorNode: null, focusNode: null, containsNode: () => false };
    for (const cb of listeners.get('selectionchange') ?? []) cb();
    assert.equal(timers.size, 1);
    const [resumeTimer] = [...timers.values()];
    timers.clear();
    resumeTimer.fn();

    assert.equal(settled[3], 4);
    assert.equal(wordFade.activeWordFadeCount(), 0);
    assert.equal(wordFade.hasWordFadeSelectionListener(), false, 'listener detached when idle');
    assert.equal(removeCount, 1);
  } finally {
    wordFade.resetWordFadeCoordinator();
    globalThis.document = prevDoc;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

test('offscreen-animation-pause reacts to document.visibilityState and bindDocumentVisibilityPause toggles root attr', async () => {
  const prevIO = globalThis.IntersectionObserver;
  const prevDoc = globalThis.document;
  const observers = [];
  const docListeners = new Set();
  const rootAttrs = new Set();
  let visState = 'visible';

  globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; observers.push(this); }
    observe() {}
    unobserve() {}
    disconnect() { this.disconnected = true; }
  };
  globalThis.document = {
    get visibilityState() { return visState; },
    documentElement: {
      toggleAttribute: (name, on) => { if (on) rootAttrs.add(name); else rootAttrs.delete(name); },
      removeAttribute: (name) => rootAttrs.delete(name),
    },
    addEventListener: (type, cb) => { if (type === 'visibilitychange') docListeners.add(cb); },
    removeEventListener: (type, cb) => { if (type === 'visibilitychange') docListeners.delete(cb); },
  };
  const makeEl = () => {
    const attrs = new Set();
    return {
      attrs,
      toggleAttribute: (name, on) => { if (on) attrs.add(name); else attrs.delete(name); },
      removeAttribute: (name) => attrs.delete(name),
    };
  };

  try {
    const stopRoot = animPause.bindDocumentVisibilityPause();
    const visibleEl = makeEl();
    const offscreenEl = makeEl();
    const stopA = animPause.observeOffscreenAnimation(visibleEl);
    const stopB = animPause.observeOffscreenAnimation(offscreenEl);

    observers[0].cb([
      { target: visibleEl, isIntersecting: true },
      { target: offscreenEl, isIntersecting: false },
    ]);
    assert.equal(visibleEl.attrs.has(animPause.OFFSCREEN_ANIMATION_ATTRIBUTE), false);
    assert.equal(offscreenEl.attrs.has(animPause.OFFSCREEN_ANIMATION_ATTRIBUTE), true);
    assert.equal(rootAttrs.has(animPause.WINDOW_HIDDEN_ATTRIBUTE), false);

    // Hide window: BOTH root and visible element pause immediately.
    visState = 'hidden';
    for (const cb of [...docListeners]) cb();
    assert.equal(rootAttrs.has(animPause.WINDOW_HIDDEN_ATTRIBUTE), true);
    assert.equal(visibleEl.attrs.has(animPause.OFFSCREEN_ANIMATION_ATTRIBUTE), true);
    assert.equal(offscreenEl.attrs.has(animPause.OFFSCREEN_ANIMATION_ATTRIBUTE), true);

    // Reveal window: visible resumes, offscreen stays paused.
    visState = 'visible';
    for (const cb of [...docListeners]) cb();
    assert.equal(rootAttrs.has(animPause.WINDOW_HIDDEN_ATTRIBUTE), false);
    assert.equal(visibleEl.attrs.has(animPause.OFFSCREEN_ANIMATION_ATTRIBUTE), false);
    assert.equal(offscreenEl.attrs.has(animPause.OFFSCREEN_ANIMATION_ATTRIBUTE), true);

    // Idempotent cleanup disconnects observer and removes visibilitychange listener.
    stopA();
    stopA();
    stopB();
    assert.equal(animPause.observedOffscreenAnimationCount(), 0);
    assert.equal(observers[0].disconnected, true);
    assert.equal(docListeners.size, 1, 'only root visibility listener remains');
    stopRoot();
    assert.equal(docListeners.size, 0, 'all visibilitychange listeners cleaned up');
  } finally {
    globalThis.IntersectionObserver = prevIO;
    globalThis.document = prevDoc;
  }

  // Verify CSS pause selectors are wired across stylesheets.
  const [uiCss, wsCss, ltwCss, actCss, swarmCss] = await Promise.all([
    readFile(new URL('../src/components/ui/ui.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/workstream/workstream.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/local-terminal-workspace.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/activity/activity-center.css', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/swarm/swarm-panel.css', import.meta.url), 'utf8'),
  ]);
  assert.match(uiCss, /:root\[data-window-hidden\] \*[\s\S]*animation-play-state:\s*paused !important/);
  assert.match(wsCss, /\.ws-row-glyph\.is-live\[data-animation-offscreen\]::after\s*\{\s*animation:\s*none;\s*\}/);
  assert.match(ltwCss, /\.agent-badge\.is-waiting\.is-icon\[data-animation-offscreen\]\s*\{\s*animation:\s*none;\s*\}/);
  assert.match(actCss, /\.activity-entry-running\[data-animation-offscreen\] svg\s*\{\s*animation:\s*none;\s*\}/);
  assert.match(swarmCss, /\.ws-agent-dot\.is-working\[data-animation-offscreen\]\s*\{\s*animation:\s*none;\s*\}/);
});
