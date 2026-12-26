// Hidden Electron 45 end-to-end smoke for Item #5:
// Mounts real UnifiedDiffView with a 24-file diff (~900 rows) + concurrent chat code highlight,
// using a deterministic delayed Worker mock (15ms per segment) to measure real DOM time-to-first-
// colored-token in viewport, chat code highlight latency, and frame-0 cached remount on baseline vs current.
// Optional argument: source checkout path (e.g. ../perf-phase2).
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
const dir = mkdtempSync(join(root, '.hl-smoke-'));

try {
  await build({
    stdin: {
      resolveDir: sourceRoot,
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { UnifiedDiffView } from './src/components/diff/UnifiedDiffView';
        import { requestCodeHighlight } from './src/lib/code-syntax-highlight-client';

        const rows = [];
        for (let f = 0; f < 24; f += 1) {
          rows.push({ kind: 'file', text: 'diff --git a/src/mod_' + f + '.ts b/src/mod_' + f + '.ts' });
          rows.push({ kind: 'hunk', text: '@@ -1,15 +1,16 @@' });
          for (let l = 0; l < 18; l += 1) {
            rows.push({
              kind: l % 2 === 0 ? 'add' : 'context',
              oldLine: l + 1,
              newLine: l + 1,
              text: 'export const item_' + f + '_' + l + ' = ' + l + ';',
            });
          }
        }

        const root = createRoot(document.getElementById('root'));
        const hasColoredSpan = () => Boolean(document.querySelector('.udiff-text span[style*="color"]'));
        const countColoredRows = () => document.querySelectorAll('.udiff-row .udiff-text span[style*="color"]').length;

        window.runScenario = async () => {
          const probe = window.__hlProbe;
          probe.reset();
          const t0 = performance.now();
          flushSync(() => {
            root.render(
              <div style={{ height: 420, width: 720, display: 'flex' }}>
                <UnifiedDiffView rows={rows} layout="fill" appearance="dark" />
              </div>
            );
          });

          // Submit a chat code-block highlight while the 24-file diff is actively highlighting!
          const tChat = performance.now();
          const chatDone = requestCodeHighlight(
            'chat-block-0',
            { kind: 'code', lines: ['const greeting = "hello";'] },
            'typescript',
            'dark',
          ).then(() => performance.now() - tChat);

          // Poll every 4ms until the first viewport row renders colored syntax tokens.
          let firstColoredMs = null;
          while (firstColoredMs === null && performance.now() - t0 < 5000) {
            if (hasColoredSpan()) {
              firstColoredMs = performance.now() - t0;
              break;
            }
            await new Promise((r) => setTimeout(r, 4));
          }
          const chatLatencyMs = await chatDone;
          // Wait until all 24 segments finish.
          const deadline = performance.now() + 5000;
          while (probe.completedDiffJobs < 24 && performance.now() < deadline) {
            await new Promise((r) => setTimeout(r, 10));
          }
          await new Promise((r) => setTimeout(r, 30));
          const fullDiffMs = performance.now() - t0;
          const coloredAfterFull = countColoredRows();

          // Unmount & remount the same diff: current hydrates frame 0 from cache with 0 worker messages!
          flushSync(() => root.render(null));
          const messagesBeforeRemount = probe.workerMessages;
          flushSync(() => {
            root.render(
              <div style={{ height: 420, width: 720, display: 'flex' }}>
                <UnifiedDiffView rows={rows} layout="fill" appearance="dark" />
              </div>
            );
          });
          const frame0ColoredOnRemount = hasColoredSpan();
          const workerMessagesOnRemount = probe.workerMessages - messagesBeforeRemount;

          return {
            workerSpawns: probe.workerSpawns,
            firstColoredMs: firstColoredMs === null ? -1 : Number(firstColoredMs.toFixed(1)),
            fullDiffMs: Number(fullDiffMs.toFixed(1)),
            chatLatencyMs: Number(chatLatencyMs.toFixed(1)),
            coloredAfterFull,
            frame0ColoredOnRemount,
            workerMessagesOnRemount,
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

  // Deterministic fake Worker simulating 14ms Shiki tokenization per segment so timing reflects true scheduling.
  const bootstrap = `
    <script>
      (function () {
        const probe = {
          workerSpawns: 0,
          workerMessages: 0,
          completedDiffJobs: 0,
          reset() { this.completedDiffJobs = 0; },
        };
        window.__hlProbe = probe;
        window.Worker = class FakeShikiWorker {
          constructor() {
            probe.workerSpawns += 1;
            this.queue = [];
            this.running = false;
            this.terminated = false;
            this.onmessage = null;
            this.onerror = null;
          }
          postMessage(msg) {
            if (this.terminated || msg.type === 'cancel') return;
            probe.workerMessages += 1;
            this.queue.push(msg);
            if (!this.running) this._pump();
          }
          _pump() {
            if (this.terminated || !this.queue.length) {
              this.running = false;
              return;
            }
            this.running = true;
            const msg = this.queue.shift();
            setTimeout(() => {
              if (this.terminated) return;
              const tokens = msg.source.kind === 'code'
                ? msg.source.lines.map((t) => [{ text: t, color: '#CBA6F7' }])
                : msg.source.rows.map((r) => (r.kind === 'file' || r.kind === 'hunk' ? null : [{ text: r.text, color: '#A6E3A1' }]));
              if (msg.source.kind === 'diff') probe.completedDiffJobs += 1;
              this.onmessage?.({ data: { id: msg.id, tokens } });
              this._pump();
            }, 14);
          }
          terminate() {
            this.terminated = true;
            this.queue.length = 0;
          }
        };
      })();
    </script>
  `;

  writeFileSync(join(dir, 'index.html'), `${bootstrap}<style>.udiff{overflow:auto;height:420px;width:720px}.udiff-row{height:20px;line-height:20px}</style><div id="root"></div><script type="module" src="./ui.js"></script>`);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'aha-hl-smoke', type: 'module', main: 'main.mjs' }));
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
      console.log('HL UI OK ' + JSON.stringify(stats));
      app.exit(0);
    }).catch((err) => { console.error(err); app.exit(1); });
  `);

  const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [dir], { cwd: dir, env, timeout: 45000, encoding: 'utf8' });
  if (result.error) throw new Error(result.stdout + result.stderr, { cause: result.error });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const line = result.stdout.split(/\r?\n/).find((l) => l.startsWith('HL UI OK '));
  assert.ok(line, result.stdout + result.stderr);
  const stats = JSON.parse(line.slice('HL UI OK '.length));

  assert.ok(stats.coloredAfterFull > 0, 'diff rows must render colored tokens');
  if (isCurrent) {
    assert.equal(stats.workerSpawns, 2, 'code and diff run on separate worker lanes');
    assert.ok(stats.firstColoredMs > 0 && stats.firstColoredMs < stats.fullDiffMs * 0.35, `viewport highlights progressively (${stats.firstColoredMs}ms vs full ${stats.fullDiffMs}ms)`);
    assert.ok(stats.chatLatencyMs < stats.fullDiffMs * 0.35, `chat highlight not blocked behind 24-file diff (${stats.chatLatencyMs}ms vs full ${stats.fullDiffMs}ms)`);
    assert.equal(stats.frame0ColoredOnRemount, true, 'cached diff paints colored on frame 0');
    assert.equal(stats.workerMessagesOnRemount, 0, 'cached remount sends zero worker messages');
  }

  console.log(JSON.stringify({ sourceRoot, isCurrent, stats }, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
