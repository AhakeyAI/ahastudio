#!/usr/bin/env node
// Real two-version Windows NSIS auto-update E2E verification.
// Packages two real NSIS installers (v0.1.0 and v0.1.1) via electron-builder, stages them with
// stage-release-artifacts.mjs (--require-metadata), serves them over a local loopback HTTP feed,
// installs v0.1.0 into an isolated directory, seeds a real V3 SQLite Profile, and verifies:
//   1. Channel isolation (stable channel rejects a prerelease 0.2.0-beta.1 feed).
//   2. Integrity verification (corrupted installer bytes rejected by SHA-512 & discarded; v0.1.0 stays intact).
//   3. Busy-work protection (live terminal blocks forced restart until closed).
//   4. Real download with progress + real pre-update V3 Profile backup + real NSIS upgrade to v0.1.1.
//   5. Relaunch of v0.1.1: version updated to 0.1.1, upgraded notice shown, all V3 SQLite data preserved.
//   6. Failure recovery: failed install attempt leaves original version launchable with recovery notice,
//      and post-update V3 DB corruption recovers cleanly from the automatic pre-update backup.
// Usage: node scripts/app-updater-e2e.mjs [--skip-build]

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { stageReleaseArtifacts } from './stage-release-artifacts.mjs';

if (process.platform !== 'win32') {
  console.log('app-updater-e2e: Windows NSIS E2E only');
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');
const builderCli = join(repoRoot, 'node_modules', 'electron-builder', 'cli.js');
const skipBuild = process.argv.includes('--skip-build');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha512Base64 = (buf) => createHash('sha512').update(buf).digest('base64');

const workDir = mkdtempSync(join(tmpdir(), 'aha-updater-e2e-'));
const releaseV1 = join(workDir, 'release-v1');
const releaseV2 = join(workDir, 'release-v2');
const stagedV1 = join(workDir, 'staged-v1');
const stagedV2 = join(workDir, 'staged-v2');
const installDir = join(workDir, 'installed-app');
const userData = join(workDir, 'userData');
const profile = join(userData, 'profiles', 'default');
const homeDir = join(workDir, 'home');
let cdpPort;
const contextPath = join(workDir, 'test-context.json');
// Avoid reusing a just-closed Chromium DevTools socket on Windows.
async function nextDebugPort() {
  const probe = http.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  cdpPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const context = JSON.parse(readFileSync(contextPath, 'utf8'));
  writeFileSync(contextPath, JSON.stringify({ ...context, port: cdpPort }));
  console.log('[e2e] waiting on test renderer port', cdpPort);
}
const log = [];
const results = {};

// /D isolates files only. A unique AppId and product avoid touching a real NSIS
// uninstall key, existing installation, shortcuts, single-instance identity or updater cache.
const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
const product = 'AhaStudioE2E' + nonce;
const exePath = join(installDir, product + '.exe');
const uninstallerPath = join(installDir, 'Uninstall ' + product + '.exe');
const evidence = join(repoRoot, 'screenshot', 'updater-' + nonce);
const configPath = join(workDir, 'test-builder.json');
const fixtureDir = join(workDir, 'entry');
mkdirSync(fixtureDir);
const bootstrapPath = join(fixtureDir, 'test-entry.mjs');
const failureMarker = join(workDir, 'fail-handoff');
const statePath = join(userData, 'runtime', 'app-update-state.json');
mkdirSync(evidence, { recursive: true });
console.log('[e2e] evidence', evidence);
console.log('[e2e] sandbox', workDir);

function configureTestPackages() {
  // This entry exists only inside the two local test packages. Preserve the test
  // profile and CDP endpoint even on an NSIS --force-run launch with no CLI args.
  const config = JSON.parse(readFileSync(join(repoRoot, 'electron-builder.json'), 'utf8'));
  config.appId = 'com.ahastudio.updatertest.' + nonce;
  config.productName = product;
  config.extraMetadata = { name: product.toLowerCase(), main: 'test-entry.mjs' };
  config.files.push({ from: fixtureDir, to: '.', filter: ['test-entry.mjs'] });
  config.nsis = { ...config.nsis, createDesktopShortcut: false, createStartMenuShortcut: false,
    artifactName: 'AhaStudio-${version}-win-${arch}.${ext}' };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(bootstrapPath, `
    import { app } from 'electron';
    import { createRequire } from 'node:module';
    import { existsSync, readFileSync, unlinkSync } from 'node:fs';
    import { resolve } from 'node:path';
    if (resolve(process.execPath).toLowerCase() !== ${JSON.stringify(exePath.toLowerCase())}) app.exit(1);
    const context = JSON.parse(readFileSync(${JSON.stringify(join(workDir, 'test-context.json'))}, 'utf8'));
    Object.assign(process.env, context.env);
    app.setPath('appData', context.env.APPDATA);
    app.setPath('userData', context.profile);
    app.commandLine.appendSwitch('user-data-dir', context.profile);
    app.commandLine.appendSwitch('remote-debugging-port', String(context.port));
    // Simulate the native backend losing the downloaded file at handoff. Exercise
    // BaseUpdater.install's real error event after all Profile handles have closed.
    app.once('ready', () => {
      const { autoUpdater } = createRequire(import.meta.url)('electron-updater');
      const install = autoUpdater.quitAndInstall.bind(autoUpdater);
      autoUpdater.quitAndInstall = (...args) => {
        if (existsSync(context.marker)) {
          unlinkSync(context.marker);
          autoUpdater.downloadedUpdateHelper = null;
        }
        return install(...args);
      };
    });
    await import('./dist-electron/main.js');
  `);
}

function buildIsolatedEnv(feedUrl) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
    AHA_UPDATE_FEED_URL: feedUrl,
    PATH: [process.env.SystemRoot, join(process.env.SystemRoot, 'System32'), join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
  };
  mkdirSync(env.APPDATA, { recursive: true });
  mkdirSync(env.LOCALAPPDATA, { recursive: true });
  for (const key of Object.keys(env)) {
    if ((key.toUpperCase() === 'PATH' && key !== 'PATH') || /^(AHA_UPDATE_TEST_SKIP_RELAUNCH|ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME)$/i.test(key) || /^npm_/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

function runCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`);
  }
}

function packageVersion({ version, outDir }) {
  const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
  delete env.CSC_LINK;
  delete env.CSC_KEY_PASSWORD;
  console.log(`[e2e] Packaging NSIS installer v${version} -> ${outDir}`);
  runCommand(
    process.execPath,
    [
      builderCli, '--config', configPath,
      '--win',
      'nsis',
      '--x64',
      '--publish',
      'never',
      `-c.extraMetadata.version=${version}`,
      `-c.directories.output=${outDir}`,
    ],
    { env },
  );
}

function launchApp(label, feedUrl) {
  const env = buildIsolatedEnv(feedUrl);
  const child = spawn(exePath, [`--user-data-dir=${userData}`], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => log.push(`[${label}] ${chunk}`));
  }
  child.exited = new Promise((res) => child.once('exit', (code, signal) => res({ code, signal })));
  return child;
}

function watchDialog(label, index, timeoutSec = 90) {
  const script = `
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr SendMessageW(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $deadline = (Get-Date).AddSeconds(${timeoutSec})
    $A = [System.Windows.Automation.AutomationElement]
    [Console]::Out.WriteLine('READY'); [Console]::Out.Flush()
    while ((Get-Date) -lt $deadline) {
      $ours = @(Get-Process -Name ${JSON.stringify(basename(exePath, '.exe'))} -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exePath.replace(/'/g, "''")}' } | ForEach-Object { $_.Id })
      foreach ($w in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
        if ($ours -notcontains $w.Current.ProcessId -or $w.Current.ClassName -ne '#32770') { continue }
        $names = @($w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name })
        if (-not ($names | Where-Object { $_ -and $_.Contains(${JSON.stringify(label)}) })) { continue }
        [void][W.U]::SendMessageW([System.IntPtr]$w.Current.NativeWindowHandle, 0x466, [System.IntPtr](100 + ${index}), [System.IntPtr]::Zero)
        Write-Output (ConvertTo-Json @{ clicked = ${JSON.stringify(label)}; texts = $names } -Compress)
        exit 0
      }
      Start-Sleep -Milliseconds 100
    }
    exit 3`;
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let onReady;
  const ready = new Promise((res) => { onReady = res; });
  ps.stdout.on('data', (c) => {
    out += c;
    if (out.includes('READY')) onReady();
  });
  ps.stderr.on('data', (c) => { err += c; });
  const done = new Promise((res, rej) => ps.on('exit', (code) => (
    code === 0
      ? res(JSON.parse(out.replace('READY', '').trim()))
      : rej(new Error(`dialog "${label}" not found (${code}) ${err}`))
  )));
  return { ready, done };
}

async function cdpJson(path) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}${path}`);
  return res.json();
}

async function connectRenderer(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const page = (await cdpJson('/json/list')).find((t) => t.type === 'page' && t.url.startsWith('app://'));
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        let nextId = 0;
        const pending = new Map();
        ws.onmessage = (ev) => {
          const msg = JSON.parse(ev.data);
          pending.get(msg.id)?.resolve(msg);
          pending.delete(msg.id);
        };
        ws.onclose = () => {
          for (const entry of pending.values()) entry.reject(new Error('CDP websocket closed'));
          pending.clear();
        };
        const evaluate = async (expression) => {
          const id = ++nextId;
          const reply = await new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
          });
          if (reply.result?.exceptionDetails) {
            throw new Error(`${expression}: ${JSON.stringify(reply.result.exceptionDetails)}`);
          }
          return reply.result?.result?.value;
        };
        const until = async (expression, ms = 60_000) => {
          const end = Date.now() + ms;
          for (;;) {
            const val = await evaluate(expression).catch(() => undefined);
            if (val) return val;
            if (Date.now() > end) throw new Error(`timeout waiting for: ${expression}`);
            await sleep(250);
          }
        };
        await until('document.readyState === "complete" && !!window.vibeMeet?.appUpdate');
        const send = async (method, params = {}) => {
          const id = ++nextId;
          const reply = await new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params }));
          });
          if (reply.error) throw new Error(JSON.stringify(reply.error));
          return reply.result;
        };
        const shot = async name => {
          await sleep(250);
          const { data } = await send('Page.captureScreenshot', { format: 'png' });
          writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'));
        };
        const click = async (label, scope = '.app-update-panel') => {
          const { x, y } = await until(`(() => {
            const btn = [...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(b =>
              b.offsetWidth && !b.disabled && (b.textContent.trim() || b.getAttribute('aria-label')) === ${JSON.stringify(label)});
            if (!btn) return null;
            btn.scrollIntoView({block:'center'});
            const r = btn.getBoundingClientRect();
            const x = r.left + r.width/2, y = r.top + r.height/2;
            return btn.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
          })()`, 12_000);
          for (const type of ['mouseMoved','mousePressed','mouseReleased']) {
            await send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
          }
        };
        return { ws, evaluate, until, click, shot };
      }
    } catch {
      // Renderer still booting.
    }
    if (Date.now() > deadline) throw new Error('renderer did not come up');
    await sleep(250);
  }
}

async function closeAppViaCdp() {
  const { webSocketDebuggerUrl } = await cdpJson('/json/version');
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  await sleep(200);
  ws.close();
}

function ourProcesses() {
  const cmd = `Get-CimInstance Win32_Process -Filter "Name='${product}.exe'" | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains('${userData.replace(/'/g, "''")}') -or $_.ExecutablePath -eq '${exePath.replace(/'/g, "''")}') } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
  return out.split(/\s+/).filter(Boolean).map(Number);
}

function nsisInstallerProcesses() {
  const cmd = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--updated') -and $_.Name -ne '${product}.exe' -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${workDir.replace(/'/g, "''")}\\') } | ForEach-Object { $_.ProcessId }`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
  return out.split(/\s+/).filter(Boolean).map(Number);
}

async function waitProcessesGone(fn, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const left = fn();
    if (left.length === 0) return;
    if (Date.now() > end) throw new Error(`processes still running: ${left.join(', ')}`);
    await sleep(500);
  }
}

async function waitForInstalledVersion(expectedVersion, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  const escaped = exePath.replace(/'/g, "''");
  for (;;) {
    try {
      const ver = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item -LiteralPath '${escaped}' -ErrorAction SilentlyContinue).VersionInfo.ProductVersion`],
        { encoding: 'utf8' },
      ).trim();
      if ((ver === expectedVersion || ver === `${expectedVersion}.0`) && nsisInstallerProcesses().length === 0) {
        // Give NSIS a brief settle moment to finish writing registry/asar.
        await sleep(1500);
        return ver;
      }
    } catch {
      // Binary mid-replacement.
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for installed exe version ${expectedVersion}`);
    await sleep(800);
  }
}

let server = null;

try {
  // 0. Build renderer + Electron main once.
  if (!skipBuild) {
    console.log('[e2e] Building renderer and Electron main...');
    runCommand('cmd.exe', ['/c', 'npm run build']);
  }

  // 1. Package two real NSIS versions: 0.1.0 and 0.1.1, and stage both with --require-metadata.
  configureTestPackages();
  packageVersion({ version: '0.1.0', outDir: releaseV1 });
  packageVersion({ version: '0.1.1', outDir: releaseV2 });

  const v1Staged = stageReleaseArtifacts({ releaseDir: releaseV1, outputDir: stagedV1, isPrerelease: false, requireMetadata: true });
  const v2Staged = stageReleaseArtifacts({ releaseDir: releaseV2, outputDir: stagedV2, isPrerelease: false, requireMetadata: true });
  results.stagedV1 = v1Staged.map((f) => f.name);
  results.stagedV2 = v2Staged.map((f) => f.name);
  assert.ok(results.stagedV1.includes('latest.yml'), `missing v1 latest.yml: ${results.stagedV1}`);
  assert.ok(results.stagedV2.includes('latest.yml'), `missing v2 latest.yml: ${results.stagedV2}`);
  assert.ok(results.stagedV2.includes('beta.yml'), `missing v2 beta.yml: ${results.stagedV2}`);

  const v1Installer = join(stagedV1, 'AhaStudio-0.1.0-win-x64.exe');
  const v2InstallerName = 'AhaStudio-0.1.1-win-x64.exe';
  const v2InstallerPath = join(stagedV2, v2InstallerName);
  const v2LatestYml = readFileSync(join(stagedV2, 'latest.yml'), 'utf8')
    + "releaseNotes: |\n  - 修复严重问题\n  - 真实双版本升级验证\n";
  const v2InstallerBytes = readFileSync(v2InstallerPath);
  const fakeBetaExeBytes = Buffer.concat([Buffer.from('MZ'), Buffer.from('beta-test-payload')]);
  const betaOnlyYml = [
    'version: 0.2.0-beta.1',
    'files:',
    '  - url: AhaStudio-0.2.0-beta.1-win-x64.exe',
    `    sha512: ${sha512Base64(fakeBetaExeBytes)}`,
    `    size: ${fakeBetaExeBytes.length}`,
    'path: AhaStudio-0.2.0-beta.1-win-x64.exe',
    `sha512: ${sha512Base64(fakeBetaExeBytes)}`,
    "releaseDate: '2026-12-20T06:00:00.000Z'",
    '',
  ].join('\n');

  // 2. Start local loopback HTTP update server with switchable modes.
  let feedMode = 'beta-on-latest';
  server = http.createServer((req, res) => {
    const reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname.replace(/^\/+/, '');
    if (reqPath === 'latest.yml') {
      if (feedMode === 'beta-on-latest') {
        res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8' });
        res.end(betaOnlyYml);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8' });
      res.end(v2LatestYml);
      return;
    }
    if (reqPath === 'beta.yml') {
      res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8' });
      res.end(betaOnlyYml);
      return;
    }
    if (reqPath === v2InstallerName) {
      const payload = feedMode === 'corrupt-binary'
        ? Buffer.concat([v2InstallerBytes.subarray(0, 64), Buffer.from([v2InstallerBytes[64] ^ 0xff]), v2InstallerBytes.subarray(65)])
        : v2InstallerBytes;
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length });
      if (feedMode === 'slow') {
        res.write(payload.subarray(0, 1024 * 128));
        const timer = setTimeout(() => res.end(payload.subarray(1024 * 128)), 30_000);
        res.once('close', () => clearTimeout(timer));
      } else res.end(payload);
      return;
    }
    const candidate = join(stagedV2, basename(reqPath));
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const body = readFileSync(candidate);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const feedPort = server.address().port;
  const feedUrl = `http://127.0.0.1:${feedPort}`;
  results.feedUrl = feedUrl;
  const env = buildIsolatedEnv(feedUrl);
  mkdirSync(userData, { recursive: true });
  const keys = ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','AHA_UPDATE_FEED_URL','PATH'];
  writeFileSync(join(workDir, 'test-context.json'), JSON.stringify({
    marker: failureMarker, profile: userData, port: cdpPort, env: Object.fromEntries(keys.map(k => [k, env[k]])),
  }));

  await nextDebugPort();
  // 3. Install real v0.1.0 NSIS package silently into isolated installDir.
  console.log(`[e2e] Installing v0.1.0 into ${installDir}`);
  runCommand(v1Installer, ['/S', `/D=${installDir}`]);
  assert.ok(existsSync(exePath), `Installed exe missing at ${exePath}`);
  assert.ok(existsSync(join(installDir, 'resources', 'app-update.yml')), 'app-update.yml missing in installed resources');

  // 4. First start of v0.1.0 -> create V3 Profile + seed real data (settings + task + memory).
  let appProc = launchApp('v1-first', feedUrl);
  let page = await connectRenderer();
  await page.until("!!document.querySelector('.room-onboarding .ro-restore')");
  const v1Ver = await page.evaluate('window.vibeMeet.appVersion()');
  assert.equal(v1Ver, '0.1.0');
  assert.ok((await page.evaluate(`window.vibeMeet.voiceInput.set({ voicePolishBaseUrl: 'https://keep.example.test', voicePolishModel: 'v3-keep-model' })`)).ok);
  const wsSnap = await page.evaluate('window.vibeMeet.workstream.snapshot()');
  assert.equal(wsSnap.ok, true);
  // Store a user memory through the real bridge.
  const memAdd = await page.evaluate(`window.vibeMeet.memory.quickAdd({ target: null, scope: 'user', fact: 'Rule: 升级后必须保留此条用户记忆', dated: false })`);
  assert.equal(memAdd.ok, true, JSON.stringify(memAdd));

  // Use real Chromium mouse input through the onboarding and settings pages.
  await page.click('稍后再说', '.room-onboarding');
  await page.until("!document.querySelector('.room-onboarding')");
  await page.click('设置', '.room-shell');
  await page.click('应用更新', '.settings-nav');
  await page.until("!!document.querySelector('.app-update-panel .app-update-status-text')");
  await page.shot('01-settings');
  await page.click('检查更新');
  await page.until("document.querySelector('.app-update-panel')?.innerText.includes('拒绝测试版')");
  const isoRes = await page.evaluate('window.vibeMeet.appUpdate.getState()');
  assert.match(isoRes.snapshot.lastError.message, /稳定版渠道.*拒绝测试版/);
  results.channelIsolation = isoRes.snapshot.lastError.message;

  feedMode = 'slow';
  await page.click('检查更新');
  await page.until("document.querySelector('.app-update-panel')?.innerText.includes('真实双版本升级验证')");
  await page.click('下载更新');
  await page.until("!!document.querySelector('.app-update-progress-wrap')");
  await page.shot('02-cancel-enabled');
  await page.click('取消下载');
  await page.until("window.vibeMeet.appUpdate.getState().then(r => r.snapshot.status === 'available')");
  await page.until("Array.from(document.querySelectorAll('.app-update-panel button')).some(b => !b.disabled && b.textContent.trim() === '下载更新')");
  results.uiCanceled = true;

  feedMode = 'corrupt-binary';
  await page.click('下载更新');
  await page.until("window.vibeMeet.appUpdate.getState().then(r => r.snapshot.status === 'error')", 90_000);
  const corruptDl = await page.evaluate('window.vibeMeet.appUpdate.getState()');
  assert.ok(corruptDl.snapshot.lastError.retryable);
  assert.match(corruptDl.snapshot.lastError.message, /sha512|checksum|digest|校验|摘要/i);
  results.corruptRejected = corruptDl.snapshot.lastError.message;
  await page.shot('03-corrupt');

  feedMode = 'valid-v2';
  await page.click('重试下载');
  await page.until("window.vibeMeet.appUpdate.getState().then(r => r.snapshot.status === 'downloaded')", 90_000);
  const validDl = await page.evaluate('window.vibeMeet.appUpdate.getState()');
  assert.equal(validDl.snapshot.availableUpdate.verified, true);
  results.downloadedV2 = validDl.snapshot.availableUpdate.version;
  await page.shot('04-verified');
  console.log('[e2e] UI channel isolation, cancellation, corrupt download and retry OK');

  // 5d. Busy-work guard: spawn a live terminal pane -> install({ force: false }) MUST be blocked!
  const termCreated = await page.evaluate(`window.vibeMeet.shellPty.create({ terminalId: 'e2e-busy-term', shellId: 'default' })`);
  assert.equal(termCreated.ok, true, JSON.stringify(termCreated));
  const blockedInstall = await page.evaluate('window.vibeMeet.appUpdate.install({ force: false })');
  assert.equal(blockedInstall.ok, false);
  assert.equal(blockedInstall.blockedByBusy, true, JSON.stringify(blockedInstall));
  assert.ok(blockedInstall.busyWork.terminals >= 1);
  results.busyGuardBlocked = { terminals: blockedInstall.busyWork.terminals };

  await page.until("document.querySelector('.app-update-panel')?.innerText.includes('等待空闲后自动安装')");
  await page.shot('05-busy');
  await page.click('等待空闲后自动安装');
  await page.until("window.vibeMeet.appUpdate.getState().then(r => r.snapshot.status === 'waiting-for-idle')");
  await page.click('取消等待安装');
  await page.until("window.vibeMeet.appUpdate.getState().then(r => r.snapshot.status === 'downloaded')");
  assert.equal((await page.evaluate(`window.vibeMeet.shellPty.kill(${JSON.stringify(termCreated.ptyId)})`)).ok, true);
  await page.until("window.vibeMeet.appUpdate.getState().then(r => !r.snapshot.busyWork.busy)");

  writeFileSync(failureMarker, 'once');
  await nextDebugPort();
  await page.click('备份并重启安装');
  page.ws.close();
  const firstExit = await Promise.race([appProc.exited, new Promise(resolve => setTimeout(() => resolve(null), 60_000).unref())]);
  assert.equal(firstExit?.code, 0, 'the failed handoff must relaunch the original version');
  assert.equal(existsSync(failureMarker), false);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).status, 'failed');
  page = await connectRenderer(60_000);
  const failure = await page.evaluate('window.vibeMeet.appUpdate.getState().then(r=>r.snapshot)');
  assert.equal(failure.currentVersion, '0.1.0');
  assert.equal(failure.recoveryNotice?.kind, 'install-failed-reverted');
  assert.equal(await page.evaluate('window.vibeMeet.voiceInput.get().then(r=>r.voicePolishModel)'), 'v3-keep-model');
  await page.until("!!document.querySelector('.app-update-banner')");
  await page.shot('06-recovered-original');
  results.handoffFailureRelaunched = failure.currentVersion;
  console.log('[e2e] Native handoff failed as intended. Original version relaunched and reopened the Profile.');
  await page.evaluate('window.vibeMeet.appUpdate.dismissRecovery()');
  assert.equal((await page.evaluate('window.vibeMeet.appUpdate.check()')).snapshot.status, 'available');
  assert.equal((await page.evaluate('window.vibeMeet.appUpdate.download()')).snapshot.status, 'downloaded');

  // 5e. Real install: creates V3 pre-update backup, drains cleanly, runs NSIS silent upgrade to v0.1.1!
  await nextDebugPort();
  console.log('[e2e] Triggering real V3 backup + NSIS upgrade 0.1.0 -> 0.1.1...');
  await page.evaluate(`(window.__install = window.vibeMeet.appUpdate.install({ force: false }), true)`);
  page.ws.close();

  await waitProcessesGone(() => {
    if (!existsSync(statePath)) return [1];
    return JSON.parse(readFileSync(statePath, 'utf8')).status === 'installing' ? [] : [1];
  });

  const attemptBeforeRelaunch = JSON.parse(readFileSync(join(userData, 'runtime', 'app-update-state.json'), 'utf8'));
  assert.equal(attemptBeforeRelaunch.status, 'installing');
  assert.equal(attemptBeforeRelaunch.fromVersion, '0.1.0');
  assert.equal(attemptBeforeRelaunch.toVersion, '0.1.1');
  assert.ok(attemptBeforeRelaunch.backupId, JSON.stringify(attemptBeforeRelaunch));
  results.preUpdateBackupId = attemptBeforeRelaunch.backupId;

  // Wait for NSIS installer to finish replacing AhaStudio.exe with v0.1.1!
  const installedVersion = await waitForInstalledVersion('0.1.1');
  results.installedBinaryVersion = installedVersion;
  console.log(`[e2e] NSIS in-place upgrade complete: installed binary is now v${installedVersion}`);

  // 6. Launch upgraded v0.1.1 against the EXACT same userData -> verify version, notice & V3 data retention!
  // Deliberately do not launch the app here. NSIS must restart it by itself.
  page = await connectRenderer(90_000);
  const v2Info = await page.evaluate(`(async () => ({
    version: await window.vibeMeet.appVersion(),
    update: (await window.vibeMeet.appUpdate.getState()).snapshot,
    voice: await window.vibeMeet.voiceInput.get(),
    backups: (await window.vibeMeet.profileBackup.list()).value,
  }))()`);
  assert.equal(v2Info.version, '0.1.1');
  await page.shot('07-upgraded');
  results.nsisAutoRelaunch = true;
  assert.equal(v2Info.update.recoveryNotice?.kind, 'upgraded', JSON.stringify(v2Info.update.recoveryNotice));
  assert.equal(v2Info.update.recoveryNotice?.fromVersion, '0.1.0');
  assert.equal(v2Info.update.recoveryNotice?.toVersion, '0.1.1');
  assert.equal(v2Info.update.recoveryNotice?.backupId, results.preUpdateBackupId);
  assert.equal(v2Info.voice.voicePolishBaseUrl, 'https://keep.example.test');
  assert.equal(v2Info.voice.voicePolishModel, 'v3-keep-model');
  assert.ok(v2Info.backups.some((b) => b.id === results.preUpdateBackupId && b.complete));
  const memoryText = readFileSync(join(profile, 'memory', 'USER_MEMORY.md'), 'utf8');
  assert.ok(memoryText.includes('升级后必须保留此条用户记忆'), memoryText);
  results.afterUpgrade = {
    version: v2Info.version,
    recoveryNoticeKind: v2Info.update.recoveryNotice.kind,
    voicePolishModel: v2Info.voice.voicePolishModel,
    backupPreserved: true,
    memoryPreserved: true,
  };

  // Switch to beta channel in v0.1.1 -> confirm beta channel sees 0.2.0-beta.1!
  const betaSwitch = await page.evaluate(`window.vibeMeet.appUpdate.setSettings({ channel: 'beta' })`);
  assert.equal(betaSwitch.ok, true);
  const betaCheck = await page.evaluate('window.vibeMeet.appUpdate.check()');
  assert.equal(betaCheck.ok, true);
  assert.equal(betaCheck.snapshot.status, 'available', JSON.stringify(betaCheck.snapshot));
  assert.equal(betaCheck.snapshot.availableUpdate.version, '0.2.0-beta.1');
  assert.equal(betaCheck.snapshot.availableUpdate.isPrerelease, true);
  results.betaChannelDetected = betaCheck.snapshot.availableUpdate.version;

  page.ws.close();
  await closeAppViaCdp();
  await waitProcessesGone(ourProcesses);

  // 7. Failure recovery check A: simulate an aborted/failed update (0.1.1 -> 0.1.2) -> original v0.1.1 launches cleanly with recovery notice!
  const attemptPath = join(userData, 'runtime', 'app-update-state.json');
  writeFileSync(attemptPath, JSON.stringify({
    attemptId: 'e2e-failed-attempt',
    status: 'installing',
    fromVersion: '0.1.1',
    toVersion: '0.1.2',
    channel: 'stable',
    backupId: results.preUpdateBackupId,
    backupCreatedAt: Date.now(),
    installerSha512: 'dummy',
    startedAt: Date.now(),
    acknowledged: false,
  }, null, 2));
  await nextDebugPort();
  appProc = launchApp('v2-failed-update-relaunch', feedUrl);
  page = await connectRenderer(90_000);
  const failedState = await page.evaluate('window.vibeMeet.appUpdate.getState().then(r => r.snapshot)');
  assert.equal(failedState.currentVersion, '0.1.1');
  assert.equal(failedState.recoveryNotice?.kind, 'install-failed-reverted', JSON.stringify(failedState.recoveryNotice));
  assert.match(failedState.recoveryNotice.message, /0\.1\.2.*0\.1\.1/);
  results.failedInstallRecovery = failedState.recoveryNotice.message;
  page.ws.close();
  await closeAppViaCdp();
  await appProc.exited;
  await waitProcessesGone(ourProcesses);

  // 8. Failure recovery check B: corrupt app-state.db after update -> startup recovery shows pre-update backup & restores cleanly!
  const brokenDb = new DatabaseSync(join(profile, 'app-state.db'));
  try {
    brokenDb.prepare(`INSERT INTO state_documents VALUES ('workspace',1,?) ON CONFLICT(domain) DO UPDATE SET payload=excluded.payload`).run('{corrupt-after-update');
  } finally {
    brokenDb.close();
  }
  const failDlg = watchDialog('工作区数据加载失败', 0);
  await failDlg.ready;
  await nextDebugPort();
  appProc = launchApp('v2-db-recovery', feedUrl);
  const failText = await failDlg.done;
  assert.ok(failText.texts.some((t) => t.includes('0.1.1') && t.includes('0.1.2')), JSON.stringify(failText.texts));
  const pickBackupDlg = await watchDialog('更新前自动备份', 0).done;
  assert.ok(pickBackupDlg.texts.some((t) => t.includes('更新前自动备份')), JSON.stringify(pickBackupDlg.texts));
  await nextDebugPort();
  await watchDialog('恢复到 ', 0).done;
  assert.equal((await appProc.exited).code, 0);

  // Relaunched app after V3 pre-update backup restore opens cleanly with all original v0.1.0 data!
  page = await connectRenderer(90_000);
  const recovered = await page.evaluate(`(async () => ({
    version: await window.vibeMeet.appVersion(),
    voice: await window.vibeMeet.voiceInput.get(),
  }))()`);
  assert.equal(recovered.version, '0.1.1');
  assert.equal(recovered.voice.voicePolishBaseUrl, 'https://keep.example.test');
  assert.equal(recovered.voice.voicePolishModel, 'v3-keep-model');
  assert.ok(readdirSync(join(userData, 'profiles')).some((n) => n.startsWith('default.before-restore-')));
  results.v3BackupRestoreAfterFailure = recovered;
  page.ws.close();
  await closeAppViaCdp();
  await waitProcessesGone(ourProcesses);

  writeFileSync(join(evidence, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  console.log('[e2e] REAL TWO-VERSION AUTO-UPDATE & FAILURE RECOVERY VERIFIED OK');
} catch (error) {
  console.error(log.join(''));
  console.error(JSON.stringify(results, null, 2));
  throw error;
} finally {
  if (server) server.close();
  for (const pid of ourProcesses()) {
    try { process.kill(pid); } catch { /* exited */ }
  }
  if (existsSync(uninstallerPath)) {
    try {
      spawnSync(uninstallerPath, ['/S'], { stdio: 'ignore', timeout: 30_000 });
      await sleep(1500);
    } catch { /* best-effort uninstall */ }
  }
  await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((e) => {
    console.warn('[e2e] cleanup warning:', e.message);
  });
}
