// Hidden Electron 45 end-to-end smoke for Item #3:
// 1. Streams a 30-item loose Markdown list with rich inline formatting into real SessionMarkdown
//    and measures actual document selectionchange listeners, setTimeout timers, streaming wall time,
//    and HTML parity against a fresh non-streaming render.
// 2. Verifies real Chromium computed animation styles pause under data-window-hidden and data-animation-offscreen.
// Optional argument: source checkout path (e.g. ../perf-phase2 for baseline comparison).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceRoot = resolve(process.argv[2] ?? root);
const isCurrent = sourceRoot === resolve(root);
const dir = mkdtempSync(join(root, '.md-smoke-'));

try {
  await build({
    stdin: {
      resolveDir: sourceRoot,
      loader: 'tsx',
      contents: `
        import './src/styles/tokens.css';
        import './src/components/ui/ui.css';
        import './src/components/workstream/workstream.css';
        import './src/components/local-terminal-workspace.css';
        import './src/components/activity/activity-center.css';
        import './src/components/swarm/swarm-panel.css';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { SessionMarkdown } from './src/components/agent-session/SessionMarkdown';

        // Instrument selectionchange listeners and setTimeout registrations before mounting.
        let activeSelectionListeners = 0;
        let peakSelectionListeners = 0;
        let selectionListenerAdds = 0;
        let timeoutAdds = 0;
        let wordFadeTimeoutAdds = 0;
        const origAdd = document.addEventListener.bind(document);
        const origRemove = document.removeEventListener.bind(document);
        document.addEventListener = (type, fn, opts) => {
          if (type === 'selectionchange') {
            selectionListenerAdds += 1;
            activeSelectionListeners += 1;
            if (activeSelectionListeners > peakSelectionListeners) peakSelectionListeners = activeSelectionListeners;
          }
          return origAdd(type, fn, opts);
        };
        document.removeEventListener = (type, fn, opts) => {
          if (type === 'selectionchange') {
            activeSelectionListeners = Math.max(0, activeSelectionListeners - 1);
          }
          return origRemove(type, fn, opts);
        };
        const origSetTimeout = window.setTimeout.bind(window);
        window.setTimeout = (fn, delay, ...rest) => {
          if (delay !== 1111) {
            timeoutAdds += 1;
            if (typeof delay === 'number' && delay >= 250 && delay <= 310) wordFadeTimeoutAdds += 1;
          }
          return origSetTimeout(fn, delay, ...rest);
        };

        const looseList = Array.from({ length: 28 }, (_, i) => [
          (i + 1) + '. Step **' + (i + 1) + '** updates *module_' + i + '* and \`token_' + i + '\` safely.',
          '',
          '   \`\`\`ts',
          '   export const value' + i + ' = ' + i + ';',
          '   \`\`\`',
        ].join('\\n')).join('\\n\\n');

        const streamRoot = createRoot(document.getElementById('stream-root'));
        const refRoot = createRoot(document.getElementById('ref-root'));

        // Warm up React's own root-level selectionchange delegation before measuring SessionMarkdown.
        flushSync(() => {
          streamRoot.render(null);
          refRoot.render(null);
        });

        window.runScenario = async () => {
          const steps = 45;
          activeSelectionListeners = 0;
          selectionListenerAdds = 0;
          peakSelectionListeners = 0;
          timeoutAdds = 0;
          wordFadeTimeoutAdds = 0;

          const t0 = performance.now();
          for (let i = 1; i <= steps; i += 1) {
            const slice = looseList.slice(0, Math.round((looseList.length * i) / steps));
            flushSync(() => {
              streamRoot.render(<SessionMarkdown text={slice} streaming fadeWords />);
            });
          }
          const streamMs = performance.now() - t0;

          // Finish streaming and let word-fade settle.
          flushSync(() => {
            streamRoot.render(<SessionMarkdown text={looseList} streaming={false} fadeWords={false} />);
            refRoot.render(<SessionMarkdown text={looseList} streaming={false} fadeWords={false} />);
          });
          await new Promise((r) => origSetTimeout(r, 50));

          const streamText = document.getElementById('stream-root').innerText.trim();
          const refText = document.getElementById('ref-root').innerText.trim();
          const streamBlocks = document.querySelectorAll('#stream-root ol > li').length;
          const refBlocks = document.querySelectorAll('#ref-root ol > li').length;

          // Verify CSS animation pause under data-window-hidden and data-animation-offscreen.
          const animBox = document.getElementById('anim-box');
          animBox.innerHTML = [
            '<span id="sp1" class="aha-working-spinner"></span>',
            '<span id="sp2" class="ws-row-glyph is-live"></span>',
            '<span id="sp3" class="ws-agent-dot is-working"></span>',
            '<span id="sp4" class="agent-badge is-waiting is-icon"></span>',
            '<span id="sp5" class="activity-entry-running"><svg></svg></span>',
          ].join('');
          const sp1 = document.getElementById('sp1');
          const sp2 = document.getElementById('sp2');
          const sp3 = document.getElementById('sp3');
          const sp4 = document.getElementById('sp4');
          const sp5svg = document.querySelector('#sp5 svg');

          const beforeHidden = getComputedStyle(sp1).animationPlayState;
          document.documentElement.toggleAttribute('data-window-hidden', true);
          const whileHidden = {
            spinner: getComputedStyle(sp1).animationPlayState,
            wsGlyphAfter: getComputedStyle(sp2, '::after').animationPlayState,
            agentDot: getComputedStyle(sp3).animationPlayState,
            badge: getComputedStyle(sp4).animationPlayState,
            activitySvg: getComputedStyle(sp5svg).animationPlayState,
          };
          document.documentElement.removeAttribute('data-window-hidden');

          sp2.setAttribute('data-animation-offscreen', '');
          sp3.setAttribute('data-animation-offscreen', '');
          sp4.setAttribute('data-animation-offscreen', '');
          document.getElementById('sp5').setAttribute('data-animation-offscreen', '');
          const whileOffscreen = {
            wsGlyphAfter: getComputedStyle(sp2, '::after').animationName,
            agentDot: getComputedStyle(sp3).animationName,
            badge: getComputedStyle(sp4).animationName,
            activitySvg: getComputedStyle(sp5svg).animationName,
          };

          return {
            streamMs: Number(streamMs.toFixed(2)),
            peakSelectionListeners,
            selectionListenerAdds,
            activeSelectionListenersAfterSettle: activeSelectionListeners,
            timeoutAdds,
            wordFadeTimeoutAdds,
            textMatches: streamText === refText,
            listItemCountsMatch: streamBlocks === 28 && refBlocks === 28,
            beforeHidden,
            whileHidden,
            whileOffscreen,
          };
        };
      `,
    },
    bundle: true,
    jsx: 'automatic',
    format: 'esm',
    outfile: join(dir, 'ui.js'),
    loader: { '.svg': 'dataurl', '.woff2': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  writeFileSync(
    join(dir, 'index.html'),
    '<link rel="stylesheet" href="ui.css"><div id="stream-root"></div><div id="ref-root"></div><div id="anim-box"></div><script type="module" src="./ui.js"></script>',
  );
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-md-smoke', type: 'module', main: 'main.mjs' }));
  writeFileSync(join(dir, 'main.mjs'), `
    import { app, BrowserWindow } from 'electron';
    app.setPath('userData', process.cwd());
    app.disableHardwareAcceleration();
    void app.whenReady().then(async () => {
      const win = new BrowserWindow({
        show: false,
        webPreferences: { contextIsolation: false, nodeIntegration: false, backgroundThrottling: false },
      });
      win.webContents.on('console-message', (ev) => {
        if (ev.level === 'error') console.error('[console]', ev.message.slice(0, 400));
      });
      await win.loadFile('index.html');
      const stats = await win.webContents.executeJavaScript('window.runScenario()');
      console.log('MD UI OK ' + JSON.stringify(stats));
      app.exit(0);
    }).catch((err) => { console.error(err); app.exit(1); });
  `);

  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 45000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith('MD UI OK '));
  assert.ok(line, result.stdout + result.stderr);
  const stats = JSON.parse(line.slice('MD UI OK '.length));

  assert.equal(stats.textMatches, true, 'streamed markdown text must match non-streaming render');
  assert.equal(stats.listItemCountsMatch, true, 'all 28 loose-list items must render');

  if (isCurrent) {
    assert.equal(stats.peakSelectionListeners, 1, 'at most 1 document selectionchange listener across all word groups');
    assert.equal(stats.selectionListenerAdds, 1, 'exactly 1 selectionchange registration during stream');
    assert.equal(stats.activeSelectionListenersAfterSettle, 0, 'selectionchange listener removed after settle');
    assert.equal(stats.wordFadeTimeoutAdds, 1, 'shared word-fade timer armed once: ' + stats.wordFadeTimeoutAdds);
    for (const [k, v] of Object.entries(stats.whileHidden)) {
      assert.equal(v, 'paused', `data-window-hidden must pause ${k}, got ${v}`);
    }
    for (const [k, v] of Object.entries(stats.whileOffscreen)) {
      assert.equal(v, 'none', `data-animation-offscreen must stop ${k}, got ${v}`);
    }
  }

  console.log(JSON.stringify({ sourceRoot, isCurrent, stats }, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
