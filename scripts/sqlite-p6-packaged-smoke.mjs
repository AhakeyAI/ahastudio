// Windows packaged smoke (docs/sqlite-storage.md). Runs the real electron-builder output (resources/app.asar),
// never the development tree, against a temporary --user-data-dir:
//   1. empty Profile straight to the two-step room guide, SQLite worker up;
//   2. search worker + node:sqlite FTS5 query, whole-group backup from the renderer, restore with
//      relaunch, and a separate external restore through the native folder picker;
//   3. clean exit: every app process gone and the Profile directory free of open handles;
//   4. legacy files left under userData by retired builds are byte-for-byte unchanged.
// Usage: npm run build && npx electron-builder --win dir --x64 --publish never
//        node scripts/sqlite-p6-packaged-smoke.mjs [path-to-exe]
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { winUnpackedExePath } from './packaged-app.mjs';

if (process.platform !== 'win32') {
  console.log('sqlite-p6-packaged-smoke: Windows only (see docs/sqlite-storage.md for macOS / Linux)');
  process.exit(0);
}

const exe = process.argv[2] ? resolve(process.argv[2]) : winUnpackedExePath();
const resources = join(dirname(exe), 'resources');
assert.ok(existsSync(exe), `missing packaged app: ${exe}`);
assert.ok(statSync(join(resources, 'app.asar')).isFile(), 'app.asar missing');
assert.ok(!existsSync(join(resources, 'app.asar.unpacked', 'dist-electron', 'persistence')), 'SQLite workers must load from app.asar');

const dir = mkdtempSync(join(tmpdir(), 'aha-p6-packaged-'));
const userData = join(dir, 'userData');
const profile = join(userData, 'profiles', 'default');
const port = 9400 + Math.floor(Math.random() * 500);
// First-run detection must not use the person's CLI configuration or account.
const home = join(dir, 'home');
const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') };
for (const path of [env.APPDATA, env.LOCALAPPDATA]) mkdirSync(path, { recursive: true });
for (const key of Object.keys(env)) {
  if (/^(ELECTRON_RUN_AS_NODE|VITE_DEV_SERVER_URL|NODE_OPTIONS|CODEX_HOME|CLAUDE_CONFIG_DIR|GROK_HOME|PATH)$/i.test(key) || /^npm_/i.test(key)) delete env[key];
}
env.PATH = [join(env.SystemRoot, 'System32'), env.SystemRoot, join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')].join(';');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = [];

function hashTree(base, prefix = '') {
  const out = [];
  for (const name of readdirSync(join(base, prefix)).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const info = statSync(join(base, rel));
    if (info.isDirectory()) out.push(`${rel}/`, ...hashTree(base, rel));
    else out.push(`${rel} ${info.size} ${info.mtimeMs} ${createHash('sha256').update(readFileSync(join(base, rel))).digest('hex')}`);
  }
  return out;
}

const LEGACY = {
  'orchestration-state.json': '{"version":1,"workers":[{"id":"w1","authorized":true}]}',
  'brain.json': '{"version":3,"facts":[',
  'swarm-state.json': '{"version":2,"sessions":[{"id":"s1","grants":[{"tool":"GitPush"}]}]}',
  'agent-sessions.json': '{"version":1,"sessions":[{"id":"a1","cliId":"codex"}]}',
  'settings.json': '{"agentPermissions":{"codex":"full-auto"}}',
  'sqlite-preview/profiles/default/profile.json': '{"state":"ready"}',
};
const legacyState = () => Object.keys(LEGACY).map(name => `${name} ${statSync(join(userData, name)).mtimeMs} ${readFileSync(join(userData, name), 'utf8')}`);

function launch(label) {
  const child = spawn(exe, [`--user-data-dir=${userData}`, `--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => log.push(`[${label}] ${chunk}`));
  child.exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return child;
}

/**
 * Waits for a task dialog of one of our processes that shows `label` and presses button `index`
 * with TDM_CLICK_BUTTON (Electron numbers custom buttons from 100), without focus, mouse or keys.
 * Start it before the dialog can appear (await `ready`): it answers within one poll.
 */
function watchDialog(label, index, timeoutSec = 90, folder = '') {
  const script = `
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    Add-Type -Namespace W -Name U -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr SendMessageW(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $deadline = (Get-Date).AddSeconds(${timeoutSec})
    $A = [System.Windows.Automation.AutomationElement]
    [Console]::Out.WriteLine('READY'); [Console]::Out.Flush()
    while ((Get-Date) -lt $deadline) {
      $ours = @(Get-CimInstance Win32_Process -Filter "Name='${basename(exe).replace(/'/g, "''")}'" | Where-Object {
        $_.ExecutablePath -eq '${exe.replace(/'/g, "''")}' -and $_.CommandLine.Contains('${userData.replace(/'/g, "''")}')
      } | ForEach-Object { $_.ProcessId })
      foreach ($w in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
        if ($ours -notcontains $w.Current.ProcessId -or $w.Current.ClassName -ne '#32770') { continue }
        $folder = '${folder.replace(/'/g, "''")}'
        if ($folder) {
          if (-not $w.Current.Name.StartsWith(${JSON.stringify(label)})) { continue }
          $scope = [System.Windows.Automation.TreeScope]::Descendants
          $controls = $w.FindAll($scope, [System.Windows.Automation.Condition]::TrueCondition)
          $hostBox = $controls | Where-Object { $_.Current.AutomationId -in @('FileNameControlHost', '1148') } | Select-Object -First 1
          $ok = $controls | Where-Object { $_.Current.AutomationId -eq '1' -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' } | Select-Object -First 1
          if (!$hostBox -or !$ok) { continue }
          $edit = $hostBox.FindAll([System.Windows.Automation.TreeScope]::Subtree, [System.Windows.Automation.Condition]::TrueCondition) |
            Where-Object { $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Edit' } | Select-Object -First 1
          if (!$edit) { continue }
          $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue($folder)
          $ok.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
          Write-Output (ConvertTo-Json @{ selected = $folder } -Compress)
          exit 0
        }
        $names = @($w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name })
        if (-not ($names | Where-Object { $_ -and $_.StartsWith(${JSON.stringify(label)}) })) { continue }
        [void][W.U]::SendMessageW([System.IntPtr]$w.Current.NativeWindowHandle, 0x466, [System.IntPtr](100 + ${index}), [System.IntPtr]::Zero)
        Write-Output (ConvertTo-Json @{ clicked = ${JSON.stringify(label)}; texts = $names } -Compress)
        exit 0
      }
      Start-Sleep -Milliseconds 100
    }
    exit 3`;  const ps = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  let onReady;
  const ready = new Promise(res => { onReady = res; });
  ps.stdout.on('data', c => { out += c; if (out.includes('READY')) onReady(); });
  ps.stderr.on('data', c => { err += c; });
  const done = new Promise((res, rej) => ps.on('exit', code => code === 0
    ? res(JSON.parse(out.replace('READY', '').trim()))
    : rej(new Error(`dialog button ${label} not found (${code}) ${err}`))));
  return { ready, done };
}

async function json(path) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`);
  return res.json();
}

async function connect(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const page = (await json('/json/list')).find(t => t.type === 'page' && t.url.startsWith('app://'));
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
        let next = 0;
        const pending = new Map();
        ws.onmessage = event => {
          const msg = JSON.parse(event.data);
          pending.get(msg.id)?.(msg);
          pending.delete(msg.id);
        };
        const evaluate = async expression => {
          const id = ++next;
          const reply = await new Promise(res => { pending.set(id, res); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); });
          if (reply.result?.exceptionDetails) throw new Error(`${expression}: ${JSON.stringify(reply.result.exceptionDetails)}`);
          return reply.result?.result?.value;
        };
        const until = async (expression, ms = 60000) => {
          const end = Date.now() + ms;
          for (;;) {
            const value = await evaluate(expression).catch(() => undefined);
            if (value) return value;
            if (Date.now() > end) throw new Error(`timeout: ${expression}`);
            await sleep(250);
          }
        };
        await until('document.readyState === "complete" && !!window.vibeMeet?.profileBackup');
        return { ws, evaluate, until };
      }
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('renderer did not come up');
    await sleep(250);
  }
}

async function closeApp() {
  const { webSocketDebuggerUrl } = await json('/json/version');
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
}

function ourProcesses() {
  const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='${basename(exe).replace(/'/g, "''")}'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${userData.replace(/'/g, "''")}') } | ForEach-Object { $_.ProcessId }`], { encoding: 'utf8' });
  return out.split(/\s+/).filter(Boolean).map(Number);
}

async function allExited(timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const left = ourProcesses();
    if (!left.length) return;
    if (Date.now() > end) throw new Error(`processes still running: ${left.join(', ')}`);
    await sleep(500);
  }
}

const SEARCH_READY = 'window.vibeMeet.profileSearch.usage().then(r => r.ok && r.value.ready && !r.value.rebuilding)';
const results = {};
try {
  mkdirSync(userData, { recursive: true });
  for (const [name, body] of Object.entries(LEGACY)) {
    mkdirSync(dirname(join(userData, name)), { recursive: true });
    writeFileSync(join(userData, name), body);
  }
  const legacyBefore = legacyState();

  // 1. No native dialog watcher is running: a pre-window prompt would block this check.
  let app = launch('first');
  let page = await connect();
  await page.until(`!!document.querySelector('.room-onboarding .ro-progress[aria-label="第 1 步，共 2 步"]')`);
  assert.equal(await page.evaluate(`document.querySelector('.ro-footer .ro-restore')?.textContent.trim()`), '已有旧数据？从外部备份恢复…');
  for (const name of ['profile.json', 'app-state.db', 'runtime.db']) assert.ok(existsSync(join(profile, name)), name);
  results.firstStart = await page.evaluate(`(async () => {
    const backups = await window.vibeMeet.profileBackup.list();
    return { backups: backups.ok ? backups.value.length : backups.error, electron: navigator.userAgent.match(/Electron\\/([\\d.]+)/)?.[1] };
  })()`);
  assert.equal(results.firstStart.backups, 0);
  await page.until(SEARCH_READY);
  page.ws.close();
  await closeApp();
  results.firstExit = await app.exited;
  assert.equal(results.firstExit.code, 0, log.join(''));
  await allExited();
  for (const name of ['profile.json', 'app-state.db', 'runtime.db', 'search.db']) assert.ok(existsSync(join(profile, name)), name);

  // 2. Seed a task offline, then search it inside the packaged app (search worker + FTS5 from app.asar).
  const { openProfile } = await import('../dist-electron/persistence/sqlite/client.js');
  const seed = await openProfile(profile);
  try {
    await seed.orchestration.createTask({ workstreamId: 'ws_default', title: '打包冒烟任务', at: Date.now() });
    await seed.appState.beginFile({ id: randomUUID(), scope: 'user', path: 'USER_MEMORY.md',
      before: null, after: createHash('sha256').update('pending').digest('hex'), row: null });
    mkdirSync(join(profile, 'memory'), { recursive: true });
    writeFileSync(join(profile, 'memory', 'USER_MEMORY.md'), '# external edit');
  } finally { await seed.close(); }

  const conflict = watchDialog('保留现状并恢复写入', 0);
  await conflict.ready;
  app = launch('backup');
  results.conflict = (await conflict.done).clicked;
  assert.equal(readFileSync(join(profile, 'memory', 'USER_MEMORY.md'), 'utf8'), '# external edit');
  page = await connect();
  await page.until(SEARCH_READY);
  results.search = await page.until(`window.vibeMeet.profileSearch.query('打包冒烟').then(r => r.ok && r.value.hits.length ? r.value.hits.map(h => h.label) : null)`);
  results.backup = await page.evaluate(`window.vibeMeet.profileBackup.create().then(r => r.ok ? { complete: r.value.complete, id: r.value.id } : { error: r.error })`);
  assert.equal(results.backup.complete, true, JSON.stringify(results.backup));
  // A change after the backup that the restore must undo.
  assert.ok((await page.evaluate(`window.vibeMeet.voiceInput.set({ voicePolishApiKey: 'after-backup' })`)).ok);
  assert.equal((await page.evaluate('window.vibeMeet.voiceInput.get()')).voicePolishApiKeyConfigured, true);
  const restoreDialog = watchDialog('恢复并重启', 0);
  await restoreDialog.ready;
  await page.evaluate(`(window.__restore = window.vibeMeet.profileBackup.restore(${JSON.stringify(results.backup.id)}), true)`);
  const confirm = await restoreDialog.done;
  results.restoreDialog = confirm.texts.find(t => t.includes('恢复到'));
  page.ws.close();
  results.backupExit = await app.exited;
  assert.equal(results.backupExit.code, 0, log.join(''));

  // 3. The relaunched app runs on the restored group.
  page = await connect(90000);
  await page.until(SEARCH_READY, 90000);
  results.afterRestore = await page.evaluate(`(async () => ({
    voiceKey: (await window.vibeMeet.voiceInput.get()).voicePolishApiKeyConfigured,
    backups: (await window.vibeMeet.profileBackup.list()).value.length,
    reviews: (await window.vibeMeet.profileBackup.reviews()).value.length,
    search: (await window.vibeMeet.profileSearch.query('打包冒烟')).value.hits.length,
  }))()`);
  assert.deepEqual(results.afterRestore, { voiceKey: false, backups: 1, reviews: 0, search: 1 });
  results.profiles = readdirSync(join(userData, 'profiles')).sort();
  assert.ok(results.profiles.some(name => name.startsWith('default.before-restore-')), results.profiles.join());
  page.ws.close();

  await closeApp();
  await allExited();

  // 4. Logical damage passes SQLite integrity checks but fails installWorkspaceState.
  const broken = new DatabaseSync(join(profile, 'app-state.db'));
  try {
    broken.prepare(`INSERT INTO state_documents VALUES ('workspace',1,?) ON CONFLICT(domain)
      DO UPDATE SET payload=excluded.payload`).run('{bad-json');
    assert.equal(broken.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally { broken.close(); }
  const recovery = watchDialog('工作区数据加载失败', 0);
  await recovery.ready;
  app = launch('logical-damage');
  const failure = await recovery.done;
  assert.ok(failure.texts.some(text => text.includes('导出诊断')));
  results.postOpenRecovery = failure.clicked;
  await watchDialog('选择备份文件夹', 0).done;
  await watchDialog('恢复到 ', 0).done;
  assert.equal((await app.exited).code, 0);
  page = await connect(90000);
  await page.until(SEARCH_READY, 90000);
  assert.equal(await page.evaluate(`window.vibeMeet.profileSearch.query('打包冒烟').then(r => r.value.hits.length)`), 1);
  assert.equal(readdirSync(join(userData, 'profiles')).filter(name => name.startsWith('default.before-restore-')).length, 2);
  page.ws.close();

  // 5. Pick a generation created in a separate Profile, then observe the real packaged relaunch.
  const { createProfileBackup } = await import('../dist-electron/persistence/profile-backup.js');
  const sourceDir = join(dir, 'source');
  const source = await openProfile(sourceDir);
  let external;
  try {
    await source.orchestration.createTask({ workstreamId: 'ws_default', title: '外部备份任务', at: Date.now() });
    external = await createProfileBackup(source, { profileRoot: sourceDir, backupsRoot: join(dir, 'exports') });
  } finally { await source.close(); }
  assert.equal(external.manifest.complete, true);
  const picker = watchDialog('选择备份文件夹', 0, 90, external.dir);
  await picker.ready;
  page = await connect();
  await page.evaluate(`(window.__external = window.vibeMeet.profileBackup.restoreExternal(), true)`);
  assert.equal((await picker.done).selected, external.dir);
  const externalConfirm = await watchDialog('恢复并重启', 0).done;
  assert.ok(externalConfirm.texts.some(text => text.includes('default.before-restore-')));
  page.ws.close();
  const switched = Date.now() + 90000;
  for (;;) {
    try {
      if (JSON.parse(readFileSync(join(profile, 'profile.json'), 'utf8')).profileId === source.profileId) break;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    assert.ok(Date.now() < switched, 'external restore never switched');
    await sleep(250);
  }
  page = await connect(90000);
  await page.until(SEARCH_READY, 90000);
  await page.until(`!!document.querySelector('.room-shell')`);
  assert.equal(await page.evaluate(`!!document.querySelector('.room-onboarding')`), false);
  results.externalHits = await page.evaluate(`window.vibeMeet.profileSearch.query('外部备份').then(r => r.value.hits.length)`);
  assert.equal(results.externalHits, 1);
  assert.equal(await page.evaluate(`window.vibeMeet.profileBackup.list().then(r => r.value.length)`), 1);
  assert.equal(readdirSync(dirname(profile)).filter(name => name.startsWith('default.before-restore-')).length, 3);
  assert.equal(existsSync(join(dirname(profile), 'restore-pending.json')), false);
  page.ws.close();

  // 6. Clean exit: no process left, no handle on the Profile directory.
  await closeApp();
  await allExited();
  renameSync(profile, `${profile}.handle-check`);
  renameSync(`${profile}.handle-check`, profile);
  results.profileFiles = readdirSync(profile).sort();
  assert.deepEqual(legacyState(), legacyBefore, 'legacy files changed');
  results.legacyUnchanged = Object.keys(LEGACY).length;
  results.userDataTop = readdirSync(userData).sort();
  console.log(JSON.stringify(results, null, 2));
  console.log('P6 packaged smoke OK', exe);
} catch (error) {
  console.error(log.join(''));
  console.error(JSON.stringify(results, null, 2));
  throw error;
} finally {
  for (const pid of ourProcesses()) { try { process.kill(pid); } catch { /* gone */ } }
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(error => console.warn('cleanup:', error.message));
}
