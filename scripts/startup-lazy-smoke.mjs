// Hidden Electron 45 end-to-end smoke for Item #6 (renderer lazy code-splitting):
// Serves the real Vite production `dist/` over loopback HTTP so Chromium executes real ES module
// loading and records exact `performance.getEntriesByType('resource')` chunk loads for:
//   1. Main window (`/`) — verifies App mounts cleanly and non-first-screen chunks stay unloaded.
//   2. Settings window (`/?view=settings`) — verifies SettingsWindow mounts without loading App.
// Optional argument: dist directory root (defaults to current checkout; pass ../perf-phase2 for baseline).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

const root = fileURLToPath(new URL('../', import.meta.url));
const targetRoot = resolve(process.argv[2] ?? root);
const distDir = join(targetRoot, 'dist');
const isCurrent = targetRoot === resolve(root);

assert.ok(existsSync(join(distDir, 'index.html')), `missing built dist/index.html in ${targetRoot}`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0];
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = resolve(distDir, rel);
  if (!full.startsWith(distDir) || !existsSync(full)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  const data = readFileSync(full);
  res.writeHead(200, { 'Content-Type': MIME[extname(full)] ?? 'application/octet-stream' });
  res.end(data);
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const dir = mkdtempSync(join(tmpdir(), 'aha-lazy-smoke-'));

try {
  // Minimal preload exposing a non-crashing window.vibeMeet stub so App and SettingsWindow mount cleanly.
  writeFileSync(join(dir, 'preload.cjs'), `
    const { contextBridge } = require('electron');
    const noop = () => () => {};
    const vibeMeet = {
      platform: process.platform,
      windowControls: {
        platform: process.platform,
        minimize: async () => {},
        toggleMaximize: async () => {},
        close: async () => {},
        isMaximized: async () => false,
        onMaximizedChange: noop,
        setCanvasColors: async () => {},
      },
      getVoiceConfig: async () => ({ enabled: false, hasVoicePrint: false }),
      setVoiceLockEnabled: async () => {},
      setVoicePrint: async () => {},
      onVoiceConfigChanged: noop,
      voiceLockEnrollStart: async () => {},
      voiceLockEnrollCancel: async () => {},
      onVoiceLockEnrollCmd: noop,
      sendVoiceLockEnrollState: () => {},
      onVoiceLockEnrollState: noop,
      voiceInput: {
        get: async () => ({ language: 'zh', polishEnabled: false, pushToTalkKey: 'Space' }),
        set: async () => {},
        onChanged: noop,
      },
      uiPreferences: {
        get: async () => ({}),
        set: async () => {},
        onChanged: noop,
      },
      cliInventory: { list: async () => [] },
      cliEnv: { get: async () => ({}), set: async () => {}, onChanged: noop },
      asrAvailable: async () => false,
      startAsrStream: async () => ({ ok: false }),
      sendAsrStreamFrame: () => {},
      finishAsrStream: async () => ({ ok: false }),
      cancelAsrStream: async () => {},
      polishAsrText: async (t) => ({ ok: true, text: t }),
      appVersion: async () => '0.1.0',
      appInfo: async () => ({ productName: 'AhaStudio', version: '0.1.0', platform: process.platform }),
      setThemeSource: async () => {},
      onDisplayChanged: noop,
      settingsWindow: {
        open: async () => {},
        close: async () => {},
        onFocusSection: noop,
      },
      diagnostics: {
        reportRendererError: async () => {},
        exportBundle: async () => ({ ok: false }),
        openLogsDir: async () => {},
        persistenceState: async () => ({ ok: true, readOnly: false }),
        onPersistenceFatal: noop,
      },
      appUpdate: {
        getState: async () => ({ status: 'idle', settings: { autoCheck: true, channel: 'stable' } }),
        check: async () => {},
        download: async () => {},
        cancelDownload: async () => {},
        install: async () => {},
        scheduleInstallWhenIdle: async () => {},
        cancelDeferredInstall: async () => {},
        dismissRecovery: async () => {},
        setSettings: async () => {},
        onChanged: noop,
      },
      shellPty: {
        onCompanionPaneSpawned: noop,
        listClis: async () => [],
        listShells: async () => [],
        create: async () => ({ ok: false, error: 'stub' }),
        input: async () => {},
        resize: async () => {},
        kill: async () => {},
        watch: noop,
        openLink: async () => {},
        checkPaths: async () => [],
        onData: noop,
        onRestore: noop,
        onExit: noop,
      },
      agentSessions: {
        list: async () => ({ ok: true, sessions: [], revision: 1 }),
        onChanged: noop,
        onTimelinePatch: noop,
        getTimeline: async () => ({ ok: false, error: 'stub' }),
        watchTimeline: noop,
        listModels: async () => ({ ok: true, models: [] }),
        getUsageLimits: async () => ({ ok: true, limits: null }),
        onUsageLimits: noop,
        history: async () => ({ ok: true, threads: [] }),
      },
      agentStatus: {
        list: async () => [],
        onChanged: noop,
      },
      agentPermissions: {
        get: async () => ({ choice: 'workspace-write', network: false }),
        set: async () => {},
        onChanged: noop,
      },
      workstream: {
        snapshot: async () => ({ ok: true, snapshot: { workstreams: [], activeWorkstreamId: null, readOnly: false } }),
        onChanged: noop,
        onTimelinePatch: noop,
      },
      swarm: {
        list: async () => ({ ok: true, swarms: [] }),
        onChanged: noop,
        onMemberTimelinePatch: noop,
      },
      git: {
        onChanged: noop,
        status: async () => ({ ok: false, error: 'stub' }),
      },
      gitDelivery: {
        list: async () => ({ ok: true, records: [] }),
        onChanged: noop,
      },
      localTools: {
        list: async () => [],
        refresh: async () => [],
        choose: async () => ({ ok: false }),
        reset: async () => ({ ok: false }),
        onChanged: noop,
        meta: async () => ({}),
        checks: async () => ({}),
        environment: async () => ({}),
        updates: async () => ({}),
        checkUpdates: async () => ({}),
        onChecksChanged: noop,
        onTerminal: noop,
      },
      onboarding: {
        get: async () => ({ status: 'done', autoShow: false }),
        report: async () => {},
        onChanged: noop,
      },
      orchestrationSettings: {
        get: async () => ({}),
        set: async () => {},
        taskKindUsage: async () => ({ count: 0 }),
        onChanged: noop,
      },
    };
    contextBridge.exposeInMainWorld('vibeMeet', vibeMeet);
  `);

  writeFileSync(join(dir, 'main.cjs'), `
    const { app, BrowserWindow } = require('electron');
    const path = require('node:path');
    const baseUrl = process.env.SMOKE_URL;
    app.on('window-all-closed', (e) => e.preventDefault());

    async function probeView(urlPath, readySelector) {
      const win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 800,
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      const errors = [];
      win.webContents.on('console-message', (event) => {
        if (event.level === 'error' || event.level >= 3) errors.push(event.message);
      });
      win.webContents.on('did-fail-load', (_e, code, desc) => {
        errors.push('did-fail-load: ' + code + ' ' + desc);
      });
      win.webContents.on('render-process-gone', (_e, details) => {
        errors.push('render-process-gone: ' + details.reason);
      });
      await win.loadURL(baseUrl + urlPath);
      const metrics = await win.webContents.executeJavaScript(\`
        new Promise((resolve) => {
          const deadline = performance.now() + 4000;
          const check = () => {
            const el = document.querySelector(\${JSON.stringify(readySelector)});
            if (el || performance.now() >= deadline) {
              setTimeout(() => {
                const resources = performance.getEntriesByType('resource')
                  .map((r) => ({
                    name: r.name.split('/').pop(),
                    initiatorType: r.initiatorType,
                    decodedBodySize: r.decodedBodySize,
                    duration: Math.round(r.duration * 10) / 10,
                  }))
                  .filter((r) => r.name.endsWith('.js') || r.name.endsWith('.css'));
                const jsBytes = resources.filter((r) => r.name.endsWith('.js')).reduce((a, b) => a + b.decodedBodySize, 0);
                const cssBytes = resources.filter((r) => r.name.endsWith('.css')).reduce((a, b) => a + b.decodedBodySize, 0);
                resolve({
                  mounted: Boolean(el),
                  rootSnippet: document.getElementById('root')?.innerHTML?.slice(0, 240) ?? '',
                  readyMs: Math.round(performance.now() * 10) / 10,
                  jsKB: Math.round((jsBytes / 1024) * 10) / 10,
                  cssKB: Math.round((cssBytes / 1024) * 10) / 10,
                  files: resources.map((r) => r.name),
                });
              }, 120);
              return;
            }
            setTimeout(check, 20);
          };
          check();
        })
      \`);
      win.destroy();
      return { ...metrics, errors };
    }

    app.whenReady().then(async () => {
      try {
        const mainView = await probeView('/', '.local-terminal-workspace');
        const settingsView = await probeView('/?view=settings', '.settings-window');
        console.log('SMOKE_JSON:' + JSON.stringify({ mainView, settingsView }));
        app.exit(0);
      } catch (err) {
        console.error(err);
        app.exit(1);
      }
    });
  `);

  const env = { ...process.env, SMOKE_URL: baseUrl };
  delete env.ELECTRON_RUN_AS_NODE;

  const res = await new Promise((resolveDone) => {
    const child = spawn(electron, [join(dir, 'main.cjs')], {
      cwd: dir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      resolveDone({ status: null, signal: 'TIMEOUT', stdout, stderr });
    }, 25_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolveDone({ status: code, signal, stdout, stderr });
    });
  });

  if (res.status !== 0) {
    console.error('exit:', res.status, 'signal:', res.signal);
    console.error('stdout:', res.stdout);
    console.error('stderr:', res.stderr);
    process.exit(res.status ?? 1);
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('SMOKE_JSON:'));
  assert.ok(line, `missing SMOKE_JSON in output:\n${res.stdout}\n${res.stderr}`);
  const data = JSON.parse(line.slice('SMOKE_JSON:'.length));
  if (!data.mainView.mounted || !data.settingsView.mounted || data.mainView.errors.length || data.settingsView.errors.length) {
    console.error('SMOKE_DIAG:', JSON.stringify(data, null, 2));
  }
  assert.equal(data.mainView.mounted, true, 'main window failed to mount .local-terminal-workspace');
  assert.equal(data.settingsView.mounted, true, 'settings window failed to mount .settings-window');
  assert.deepEqual(data.mainView.errors, [], `mainView console errors: ${data.mainView.errors.join('; ')}`);
  assert.deepEqual(data.settingsView.errors, [], `settingsView console errors: ${data.settingsView.errors.join('; ')}`);

  if (isCurrent) {
    const mainFiles = data.mainView.files.join(' ');
    for (const forbidden of [
      'SettingsWindow-',
      'EmbeddedSettingsView-',
      'WorkspaceRightPanel-',
      'ActivityCenter-',
      'QuickStartView-',
      'QuickJumpPalette-',
      'NewConversationModal-',
      'ProfileSearchDialog-',
      'SessionHistoryPanel-',
      'StageAgentView-',
      'StagePreviewTab-',
      'WidgetDialog-',
    ]) {
      assert.ok(!mainFiles.includes(forbidden), `main window eagerly loaded deferred chunk ${forbidden}: ${mainFiles}`);
    }
    const settingsFiles = data.settingsView.files.join(' ');
    assert.ok(settingsFiles.includes('SettingsWindow-'), `settings window missing SettingsWindow chunk: ${settingsFiles}`);
    assert.ok(!settingsFiles.includes('App-'), `settings window eagerly loaded App chunk: ${settingsFiles}`);
  }

  console.log(JSON.stringify({ target: isCurrent ? 'current' : 'baseline', ...data }, null, 2));
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
