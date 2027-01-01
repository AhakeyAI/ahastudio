import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProfileBackup } from '../../dist-electron/persistence/profile-backup.js';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { deflateSync } from 'node:zlib';
import { dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';

function fixture(ctx, { codex = false, ready = false, extra = [] } = {}) {
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  const executable = (file, script) => writeFileSync(file, '#!/bin/sh\n' + script + '\n', { mode: 0o755 });
  const root = ctx.root;
  const protocol = join(root, 'fixture.mjs');
  const program = join(root, codex ? '' : 'custom cli', 'codex');
  const login = join(root, 'logged-in');
  if (ready) writeFileSync(login, '');
  mkdirSync(join(root, 'custom cli'));
  writeFileSync(protocol, readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
    .replace("if (process.argv.includes('login'))", "if(process.argv.includes('login')&&!existsSync(join(root,'logged-in'))){console.log('Not logged in');process.exit(1)} if (process.argv.includes('login'))")
    .replace('log(method);', "log(method);if(method.startsWith('thread/'))log('MODEL '+JSON.stringify([params.model,params.sandbox]));")
    .replace("if (prompt.includes('P0C_DISPATCH')", [
      "if(prompt.split('当前用户请求：').at(-1).includes('R3_EXPIRED')){",
      "  await delay(100);",
      "  const message='Error: HTTP 401 Unauthorized token=sk-r3-synthetic-secret\\n    at fixture (internal.js:1:2)';",
      "  send({method:'turn/completed',params:{threadId,turn:{...turn,status:'failed',error:{message},items:[]}}});",
      "  continue;",
      "}",
      "send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'R3 local reply'}}});",
      "if (prompt.includes('P0C_DISPATCH')",
    ].join('\n')));
  executable(program, 'exec "' + process.execPath + '" "' + protocol + '" "$@"');
  // The clean-terminal IPC must produce the actual login script, but must never
  // open a system window or run a real login. Capture only its contents here.
  for (const name of ['open', 'x-terminal-emulator'])
    executable(join(root, name), 'for script in "$@"; do :; done\ncat "$script" > "' + join(root, 'terminal.log') + '"');
  for (const id of extra) {
    const output = id === 'opencode' ? '[{"name":"local","connections":[{"method":"api"}]}]'
      : id === 'claude' ? '{"loggedIn":true,"authMethod":"claude.ai"}' : 'unknown';
    executable(join(root, id), 'if [ "$1" = "--version" ]; then echo "1.2.3"; else echo \'' + output + '\'; fi');
  }
  return { program, login };
}

const restoreLabel = '已有旧数据？从外部备份恢复…';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const setup = (page) => page.locator('.room-onboarding');
const status = (page, value) => waitFor('profile status ' + value, () =>
  page.evaluate(async (value) => {
    const snapshot = await window.vibeMeet.onboarding.get();
    return !snapshot.autoShow && snapshot.status === value;
  }, value));
async function resize(app, width, height) {
  await app.cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false, screenWidth: 1920, screenHeight: 1080,
  });
  await app.page.evaluate(() => window.dispatchEvent(new Event('resize')));
}
async function shot(page, name) {
  const dir = process.env.AHA_ROOM_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, 'r3-' + name + '.png'), animations: 'disabled', scale: 'css' });
}
async function launch(ctx, firstRun = true) {
  const app = await launchApp(ctx, { roomShell: true, firstRun });
  app.page.setDefaultTimeout(9000);
  if (firstRun) {
    await status(app.page, 'pending');
    await app.page.getByLabel('第 1 步，共 2 步').waitFor();
    for (const file of ['profile.json', 'app-state.db', 'runtime.db']) assert.ok(existsSync(join(ctx.userData, 'profiles/default', file)));
    assert.deepEqual(await dialogs(app).calls(), []);
  }
  return app;
}
async function pick(app, cwd, label = '选择或新建本地文件夹') {
  const native = dialogs(app);
  await native.nextOpenDialog({ filePaths: cwd ? [cwd] : [], canceled: !cwd });
  await button(app.page, label).click();
}
async function workbench(page) {
  await button(page, '开发工作台').click();
  await page.locator('.wl,.local-terminal-workspace').first().waitFor();
  assert.equal(await page.locator('.workspace-overlay.is-quick-start,.room-onboarding').count(), 0);
}
async function reopen(page) {
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  await button(page, '重新打开初始化引导').click();
  await setup(page).waitFor();
}
async function send(page, request) {
  await page.fill('#question', '@阿澈 ' + request);
  await page.press('#question', 'Enter');
}
async function direct(page, code, provider) {
  const error = page.locator('#chat #error');
  await error.locator('button[data-issue="' + code + '"]').waitFor();
  assert.match(await error.innerText(), code === 'engine-auth' ? /重新登录/ : /未安装.*路径/);
  assert.doesNotMatch(await page.locator('#chat').innerText(), /操作未完成|Error:|internal\.js|sk-r3-synthetic-secret/);
  await shot(page, provider + '-' + code);
  await button(page, '去配置 / 登录引擎').click();
  await page.locator('#cli-mgr-detail-' + provider + ' .cli-mgr-detail-body').waitFor();
  await page.locator('.settings-back').click();
  await page.locator('#question').waitFor();
}
const next = (page) => button(page, '下一步').click();
const demo = (page) => button(page, '先体验内置只读演示房');
const skip = (page) => button(page, '稍后再说').click();

spec('16-room-setup', 'R3 fresh Profile, local login, live model, empty folder, error links and completed restart', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const { program, login } = fixture(ctx);
  const app = await launch(ctx);
  const { page } = app;
  const native = dialogs(app);
  const empty = join(ctx.root, 'empty');
  mkdirSync(empty);
  await setup(page).getByText(/未检测到引擎/).waitFor();
  assert.deepEqual(await page.locator('.ro-repair b').allTextContents(), ['Codex', 'Claude Code', 'Pi', 'OpenCode']);
  assert.equal(await button(page, '下一步').isEnabled(), false);
  await shot(page, 'unavailable');
  await resize(app, 540, 520);
  assert.ok(await setup(page).evaluate((el) => el.scrollWidth <= el.clientWidth && el.offsetHeight <= innerHeight));
  for (const name of [restoreLabel, '下一步']) {
    assert.ok(await button(page, name).evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.x >= 0 && r.right <= innerWidth && r.y >= 0 && r.bottom <= innerHeight;
    }));
  }
  await shot(page, 'narrow');
  await resize(app, 1440, 960);
  await button(page, 'Codex 安装与设置').click();
  await page.locator('#cli-mgr-detail-codex').waitFor();
  await page.locator('.settings-back').click();
  await native.nextOpenDialog({ filePaths: [program] });
  await button(page, 'Codex 选择程序路径').click();
  const codex = page.locator('[data-engine=codex]');
  await codex.getByText('未登录', { exact: true }).waitFor();
  assert.equal(await codex.locator('small').getAttribute('title'), program);
  assert.ok(await button(page, '下一步').isDisabled());
  await button(page, 'Codex 终端登录').click();
  await waitFor('the selected CLI login script', () =>
    readFileSync(join(ctx.root, 'terminal.log'), 'utf8').includes("'" + program + "' login"));
  writeFileSync(login, '');
  await button(page, 'Codex 复检').click();
  await codex.getByText('已登录', { exact: true }).waitFor();
  await page.locator('.ro-model input').fill('r3-local');
  await native.nextOpenDialog({ filePaths: [], canceled: true });
  await button(page, restoreLabel).click();
  await waitFor('cancel keeps engine and model', () => button(page, restoreLabel).isEnabled());
  assert.equal(await page.locator('.ro-model input').inputValue(), 'r3-local');
  await shot(page, 'configured');
  await next(page);
  await demo(page).waitFor();
  assert.ok(await demo(page).isEnabled());
  assert.deepEqual(await page.evaluate(async () => [
    JSON.parse(localStorage.getItem('aha.launcher.prefs')).defaultOrchestratorCli,
    (await window.vibeMeet.orchestrationSettings.get()).agentModels.coordinator,
  ]), ['codex', { cliId: 'codex', model: 'r3-local', effort: null, mode: 'fixed' }]);
  const beforeCancel = await snapshot(page);
  await pick(app, null);
  await waitFor('cancel leaves step two ready', () => button(page, '选择或新建本地文件夹').isEnabled());
  await status(page, 'pending');
  const afterCancel = await snapshot(page);
  assert.equal(afterCancel.activeWorkstreamId, beforeCancel.activeWorkstreamId);
  assert.deepEqual(afterCancel.workstreams, beforeCancel.workstreams);
  assert.deepEqual(readdirSync(empty), []);
  await native.assertClean();
  await pick(app, join(ctx.root, 'missing'));
  await setup(page).getByRole('alert').waitFor();
  await status(page, 'pending');
  const callsBeforePick = (await native.calls()).length;
  await pick(app, empty);
  await button(page, '确认创建项目').click();
  const chat = page.locator('.room-center #chat');
  await chat.waitFor();
  await status(page, 'completed');
  const bound = await snapshot(page);
  assert.equal(bound.workstreams.find((w) => w.id === bound.activeWorkstreamId).repos[0].rootPath, empty);
  assert.deepEqual((await native.calls()).slice(callsBeforePick).map((call) => call.kind), ['openDialog']);
  assert.deepEqual(readdirSync(empty), []);
  await resize(app, 1440, 960);
  await page.waitForFunction(() => innerHeight === 960);
  assert.deepEqual(await chat.evaluate((el) => [el.offsetWidth, el.offsetHeight]), [760, 780]);
  assert.ok((await native.calls()).some((x) => x.properties?.includes('createDirectory')));
  assert.doesNotMatch(await chat.innerText(), /每轮断网|只读回合/);
  await shot(page, 'empty');
  await page.click('#options');
  await page.locator('.room-model').getByText(/跟随全局默认.*codex.*r3-local/).waitFor();
  await page.keyboard.press('Escape');
  await send(page, 'R3_MODEL');
  await chat.locator('.answer').filter({ hasText: 'R3 local reply' }).waitFor();
  await chat.locator('#avatars .working').waitFor({ state: 'detached' });
  assert.match(readFileSync(join(ctx.root, 'events'), 'utf8'), /MODEL \["r3-local","read-only"\]/);
  await send(page, 'R3_EXPIRED');
  await direct(page, 'engine-auth', 'codex');
  const history = join(ctx.userData, 'profiles/default/artifact-rooms');
  const records = readdirSync(history).filter((name) => name.endsWith('.json') && !name.endsWith('.meta.json'));
  assert.equal(records.length, 1);
  const saved = readFileSync(join(history, records[0]), 'utf8');
  assert.match(saved, /engine-auth/);
  assert.doesNotMatch(saved, /Error:|internal\.js|sk-r3-synthetic-secret/);
  renameSync(program, program + '.removed');
  await page.evaluate(() => window.vibeMeet.localTools.refresh(['codex']));
  await send(page, 'R3_MISSING');
  await direct(page, 'engine-missing', 'codex');
  await workbench(page);
  await quitApp(app);
  const reboot = await launch(ctx, false);
  await status(reboot.page, 'completed');
  await reboot.page.locator('.room-center #chat').waitFor();
  await quitApp(reboot);
  await leakCheck(ctx);
});

const snapshot = (page) => page.evaluate(async () => (await window.vibeMeet.workstream.snapshot()).snapshot);
const webVisible = (app) => app.electronApp.evaluate(({ BrowserWindow }) =>
  BrowserWindow.getAllWindows()[0].contentView.children
    .find((v) => v.webContents.getURL().startsWith('http://127.0.0.1:'))?.getVisible());

spec('16-room-ready', 'R3 ready shortcut, expired demo, skip and manual reentry, OpenCode isolation and web restore', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const { login } = fixture(ctx, { codex: true, ready: true, extra: ['claude', 'pi', 'opencode'] });
  const web = join(ctx.root, 'existing');
  mkdirSync(web);
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>R3</title>local page');
  const first = await launch(ctx);
  const start = first.page;
  await start.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
  await start.locator('.ro-body .ro-status').waitFor({ state: 'detached' });
  assert.deepEqual(await start.locator('.ro-engine b').allTextContents(), ['Codex', 'Claude Code', 'OpenCode', 'Pi']);
  await shot(start, 'ready');
  await next(start);
  await demo(start).waitFor();
  assert.ok(await demo(start).isEnabled());
  await shot(start, 'folder');
  // A previously verified login can disappear between rendering and the actual click.
  renameSync(login, login + '.expired');
  await demo(start).click();
  await setup(start).getByRole('alert').filter({ hasText: /登录 Codex/ }).waitFor();
  await waitFor('logout disables the demo', () => demo(start).isDisabled());
  assert.ok(!existsSync(join(ctx.userData, 'runtime/room-demos')));
  await skip(start);
  await status(start, 'skipped');
  await workbench(start);
  await quitApp(first);

  const app = await launch(ctx, false);
  const { page } = app;
  await status(page, 'skipped');
  await reopen(page);
  await page.locator('.ro-summary').getByText(/已就绪：Claude Code/).waitFor();
  await button(page, '调整引擎、路径与模型').click();
  await page.locator('[data-engine=pi]').getByText(/登录待终端确认/).waitFor();
  await page.getByRole('radio', { name: 'Pi', exact: true }).check();
  assert.match(await page.locator('.ro-summary').innerText(), /已选择：Pi.*登录待终端确认/);
  assert.doesNotMatch(await page.locator('.ro-summary').innerText(), /已就绪|已登录/);
  await page.locator('.ro-model input').fill('invalid');
  assert.ok(await button(page, '下一步').isDisabled());
  await page.locator('.ro-model input').fill('local/pi');
  assert.ok(await button(page, '下一步').isEnabled());
  await page.getByRole('radio', { name: 'OpenCode', exact: true }).check();
  await page.locator('.ro-model input').fill('local/reviewer');
  await next(page);
  await demo(page).waitFor();
  assert.ok(await demo(page).isDisabled());
  await setup(page).getByText(/需先登录 Codex/).waitFor();
  const refused = await page.evaluate(() => window.vibeMeet.artifacts.roomDemo({}));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /登录 Codex/);
  await pick(app, web);
  await button(page, '确认创建项目').click();
  await page.locator('aside #chat #empty').waitFor();
  await waitFor('live web product', () => webVisible(app));
  await page.click('#options');
  await page.locator('.room-model').getByText(/跟随全局默认.*opencode.*local\/reviewer/).waitFor();
  await page.locator('.room-model').getByText(/OpenCode.*受限只读/).waitFor();
  await page.keyboard.press('Escape');
  const state = await snapshot(page);
  const project = state.workstreams.find((w) => w.id === state.activeWorkstreamId);
  const coordinator = state.agents.find((a) => a.id === project.orchestratorAgentId);
  assert.ok(coordinator);
  assert.notEqual(coordinator.cliId, 'opencode');
  assert.notEqual(coordinator.model, 'local/reviewer');
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  await page.getByRole('tab', { name: '协作与调度' }).click();
  await page.locator('.ams-row-note', { hasText: '仅作用于项目讨论室默认引擎（受限只读），工作台协调者自动选用其他已安装 CLI' }).waitFor();
  await page.locator('.settings-back').click();
  renameSync(join(ctx.root, 'opencode'), join(ctx.root, 'opencode.removed'));
  await page.evaluate(() => window.vibeMeet.localTools.refresh(['opencode']));
  await send(page, 'R3_OPENCODE_MISSING');
  await direct(page, 'engine-missing', 'opencode');
  await page.click('#infoToggle');
  await page.locator('#info .wrp-tree').waitFor();
  await reopen(page);
  await waitFor('guide hides native view', async () => (await webVisible(app)) === false);
  await page.keyboard.press('Escape');
  await setup(page).waitFor({ state: 'detached' });
  await waitFor('closing restores web product', () => webVisible(app));
  await page.locator('#info .wrp-tree').waitFor();
  assert.equal(await page.locator('#chat').isVisible(), false);
  await status(page, 'skipped');
  renameSync(login + '.expired', login);
  await reopen(page);
  await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
  await next(page);
  await demo(page).click();
  await page.getByText('只读演示房 · 潮汐音乐节 · 选票', { exact: true }).waitFor();
  await page.click('#options');
  await page.locator('.room-model').getByText('演示房 · Codex 离线只读').waitFor();
  await page.keyboard.press('Escape');
  await quitApp(app);
  await leakCheck(ctx);
});

// A local HEAD fixture without staging anything, invoking hooks or reading Git identity.
async function repository(ctx, name, ready) {
  const dir = join(ctx.root, name);
  mkdirSync(dir);
  await git(ctx, ['init', '--initial-branch=fixture'], dir);
  if (ready) {
    const object = (type, body) => {
      const bytes = Buffer.from(type + ' ' + body.length + '\0' + body);
      const id = createHash('sha1').update(bytes).digest('hex');
      const prefix = join(dir, '.git/objects', id.slice(0, 2));
      mkdirSync(prefix, { recursive: true });
      writeFileSync(join(prefix, id.slice(2)), deflateSync(bytes));
      return id;
    };
    const who = 'Fixture <fixture@example.invalid> 1700000000 +0000\n';
    const head = object('commit', 'tree ' + object('tree', '') + '\nauthor ' + who + 'committer ' + who + '\nR3\n');
    writeFileSync(join(dir, '.git/refs/heads/fixture'), head + '\n');
  }
  return dir;
}

async function multiEntryFolders(ctx) {
  const parent = join(ctx.root, 'projects');
  mkdirSync(parent);
  const repo = await repository(ctx, join('projects', 'multi'), true);
  const bad = join(ctx.root, 'invalid');
  mkdirSync(bad);
  writeFileSync(join(bad, '.git'), 'invalid gitfile');
  mkdirSync(join(repo, 'nested'));
  for (const name of ['index.html', 'other.html']) writeFileSync(join(repo, name), '<!doctype html>' + name);
  const mixed = join(ctx.root, 'mixed');
  mkdirSync(join(mixed, 'dist'), { recursive: true });
  writeFileSync(join(mixed, 'index.html'), '<h1>source</h1>');
  writeFileSync(join(mixed, 'dist/index.html'), '<h1>output</h1>');
  symlinkSync(join(mixed, 'dist'), join(mixed, 'build'), 'junction');
  return { parent, repo, bad, mixed };
}

spec('16-room-projects', 'R3 no Codex, real Git checks, multi-entry selection and reuse of existing projects', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  fixture(ctx, { extra: ['claude'] });
  const { parent, repo, bad, mixed } = await multiEntryFolders(ctx);
  const unborn = await repository(ctx, 'unborn', false);
  const app = await launch(ctx);
  const { page } = app;
  await page.locator('.ro-summary').getByText(/已就绪：Claude Code/).waitFor();
  await next(page);
  await demo(page).waitFor();
  assert.ok(await demo(page).isDisabled());
  await setup(page).getByText(/需先安装 Codex/).waitFor();
  await shot(page, 'no-codex');
  const refused = await page.evaluate(() => window.vibeMeet.artifacts.roomDemo({}));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /安装 Codex/);
  await pick(app, bad);
  await setup(page).getByText(/Git 仓库状态异常/).waitFor();
  await pick(app, join(repo, 'nested'));
  await setup(page).getByText(/请直接选择仓库根目录/).waitFor();
  await pick(app, mixed);
  await button(page, 'dist/index.html').waitFor();
  await dialogs(app).nextOpenDialog({ filePaths: [bad] });
  await button(page, restoreLabel).click();
  await setup(page).getByRole('alert').filter({ hasText: /manifest.json/ }).waitFor();
  await status(page, 'pending');
  assert.equal(await setup(page).locator('.ro-products button').count(), 2);
  await button(page, '重新选择').click();
  assert.equal((await snapshot(page)).workstreams.filter((w) => !w.isDefault).length, 0);
  await pick(app, repo);
  await setup(page).getByText(/Git 仓库 ·/).waitFor();
  assert.equal((await snapshot(page)).workstreams.filter((w) => !w.isDefault).length, 0);
  await shot(page, 'entries');
  await button(page, 'other.html').click();
  await waitFor('chosen product', async () => (await page.locator('.room-primary').innerText()) === 'other.html');
  await status(page, 'completed');
  const initial = await snapshot(page);
  const project = initial.workstreams.find((w) => w.id === initial.activeWorkstreamId);
  assert.equal(project.repos[0].gitState, 'ready');
  await reopen(page);
  await next(page);
  await pick(app, parent);
  await setup(page).getByText(/父子嵌套/).waitFor();
  await button(page, '重新选择').click();
  await pick(app, repo);
  await setup(page).getByText(/已绑定项目/).waitFor();
  await button(page, '打开已有项目').click();
  await waitFor('same fixed product', async () => (await page.locator('.room-primary').innerText()) === 'other.html');
  const same = await snapshot(page);
  assert.equal(same.workstreams.filter((w) => !w.isDefault).length, 1);
  assert.equal(same.activeWorkstreamId, project.id);
  await reopen(page);
  await next(page);
  await pick(app, unborn);
  await button(page, '确认创建项目').click();
  await page.locator('.room-center #chat').waitFor();
  assert.deepEqual(readdirSync(unborn), ['.git']);
  const last = await snapshot(page);
  assert.equal(last.workstreams.find((w) => w.id === last.activeWorkstreamId).repos[0].gitState, 'unborn');
  await reopen(page);
  await next(page);
  await pick(app, unborn);
  await setup(page).getByText(/空 Git 仓 ·/).waitFor();
  await button(page, '打开已有项目').click();
  await setup(page).waitFor({ state: 'detached' });
  assert.equal((await snapshot(page)).workstreams.filter((w) => !w.isDefault).length, 2);
  await reopen(page);
  await skip(page);
  await status(page, 'completed');
  await quitApp(app);
  await leakCheck(ctx);
});

spec('16-room-daily', 'R4 empty state and project sidebar use the R3 directory checks without reopening setup', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  fixture(ctx, { extra: ['claude'] });
  const { parent, repo, bad, mixed } = await multiEntryFolders(ctx);
  const app = await launch(ctx);
  const { page } = app;
  await skip(page);
  const daily = async (label, path) => {
    await pick(app, path, label);
    assert.equal(await setup(page).count(), 0);
  };
  const empty = '选择或新建文件夹';
  const sidebar = '新建项目';
  const folder = page.locator('.room-folder-dialog');
  const projects = async () => {
    const state = await snapshot(page);
    return [state.activeWorkstreamId, state.workstreams.map((w) => w.id)];
  };
  const cancelMixed = async (label) => {
    const before = await projects();
    await daily(label, mixed);
    await button(page, 'dist/index.html').waitFor();
    assert.deepEqual(await folder.locator('.ro-products button').allInnerTexts(), ['index.html', 'dist/index.html']);
    assert.deepEqual(await projects(), before);
    const { normal, open } = await page.evaluate(async (cwd) => {
      const api = window.vibeMeet.artifacts;
      return { normal: await api.detect({ cwd }), open: await api.open({ cwd, kind: 'web-static', entry: 'dist/index.html' }) };
    }, mixed);
    assert.equal(normal.ok, true);
    assert.ok(!normal.artifacts.some((d) => d.entry === 'dist/index.html'));
    assert.equal(open.ok, false);
    await button(page, '取消').click();
    await folder.waitFor({ state: 'detached' });
    assert.deepEqual(await projects(), before);
  };
  assert.equal((await page.evaluate((cwd) => window.vibeMeet.artifacts.detect({ cwd, folderChoice: true }), mixed)).ok, false);
  await cancelMixed(empty);
  assert.equal(await page.locator('.art-stage').count(), 0);
  const unchanged = await projects();
  await daily(empty, mixed);
  await button(page, 'dist/index.html').waitFor();
  renameSync(mixed, mixed + '-old');
  mkdirSync(mixed);
  writeFileSync(join(mixed, 'index.html'), '<h1>replacement</h1>');
  await button(page, 'index.html').click();
  await page.locator('.room-shell [role=alert]').filter({ hasText: '所选目录已变化' }).waitFor();
  assert.deepEqual(await projects(), unchanged);
  renameSync(mixed, mixed + '-replacement');
  renameSync(mixed + '-old', mixed);
  await daily(empty, bad);
  await page.locator('.room-shell [role=alert]').filter({ hasText: 'Git 仓库状态异常' }).waitFor();
  await daily(empty, repo);
  await folder.getByText('other.html').waitFor();
  await button(page, '取消').click();
  assert.equal((await snapshot(page)).workstreams.filter((w) => !w.isDefault).length, 0);
  await daily(empty, repo);
  await button(page, 'other.html').click();
  await waitFor('chosen product', async () => (await page.locator('.room-primary').innerText()) === 'other.html');
  await status(page, 'skipped');
  const initial = await snapshot(page);
  const project = initial.workstreams.find((w) => w.id === initial.activeWorkstreamId);
  assert.equal(project.repos[0].gitState, 'ready');
  await cancelMixed(sidebar);
  assert.equal(await page.locator('.room-primary').innerText(), 'other.html');
  await daily(sidebar, bad);
  await page.locator('.room-shell [role=alert]').filter({ hasText: 'Git 仓库状态异常' }).waitFor();
  await daily(sidebar, parent);
  await folder.getByText(/父子嵌套/).waitFor();
  await button(page, '取消').click();
  await daily(sidebar, repo + '/');
  await folder.getByText(/已绑定项目/).waitFor();
  await button(page, '打开已有项目').click();
  await folder.waitFor({state: 'hidden'});
  await waitFor('sidebar reuses binding', async () => (await page.locator('.room-primary').innerText()) === 'other.html');
  assert.equal((await snapshot(page)).workstreams.filter((w) => !w.isDefault).length, 1);
  assert.equal((await snapshot(page)).activeWorkstreamId, project.id);
  await status(page, 'skipped');
  await daily(sidebar, mixed);
  await button(page, 'dist/index.html').click();
  await waitFor('authorized build selection', async () => (await page.locator('.room-primary').innerText()) === 'dist/index.html');
  await page.locator('.art-stage [role=status]').filter({ hasText: '当前构建预览（未纳入快照版本冻结）' }).waitFor();
  assert.equal((await snapshot(page)).workstreams.filter((w) => !w.isDefault).length, 2);
  await quitApp(app);
  await leakCheck(ctx);
});


spec('16-room-blocked', 'R5: a residual Profile blocks before any main window and stays intact', async (t, ctx) => {
  const dir = join(ctx.userData, 'profiles/default');
  mkdirSync(join(dir, 'memory'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'memory/keep'), 'existing');
  const app = await launchApp(ctx, { roomShell: true, expectBlocked: true });
  assert.equal(app.blocker.method, 'showMessageBox');
  const { type, buttons, message } = app.blocker.options;
  assert.equal(type, 'error');
  assert.match(message, /无法识别工作区/);
  assert.ok(buttons.includes('从备份恢复…') && buttons.includes('导出诊断与数据库副本…') && buttons.includes('退出'));
  assert.deepEqual(readdirSync(dir), ['memory']);
  await quitApp(app, () => app.electronApp.evaluate((_electron, response) => globalThis.__ahaResolveStartup({ response }), buttons.indexOf('退出')));
  assert.deepEqual(readdirSync(dir), ['memory']);
  assert.equal(readFileSync(join(dir, 'memory/keep'), 'utf8'), 'existing');
  await leakCheck(ctx);
});

for (const storage of [false, true]) {
  const source = storage ? 'storage' : 'guide';
  spec('16-room-restore-' + source, `R5: ${source} external restore, cancellation, drained quit, automatic relaunch and rollback`, async (t, ctx) => {
    ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
    ctx.env.AHA_E2E_RESTORE = '1';
    const origin = join(ctx.root, 'external-source');
    const external = await openProfile(origin);
    const identity = external.profileId;
    const title = 'R5 external ' + source;
    let gen;
    try {
      await external.orchestration.createTask({ workstreamId: 'ws_default', title, at: 1 });
      gen = await createProfileBackup(external, { profileRoot: origin, backupsRoot: join(ctx.root, 'exports') });
    } finally { await external.close(); }
    assert.ok(gen.manifest.complete);
    if (storage) {
      gen.manifest.complete = false;
      gen.manifest.checks.references = 'incomplete';
      gen.manifest.missing = [{ kind: 'attachment', path: 'attachments/missing.png', reason: 'missing on disk' }];
      writeFileSync(join(gen.dir, 'manifest.json'), JSON.stringify(gen.manifest));
    }
    const app = await launch(ctx);
    const { page } = app;
    const native = dialogs(app);
    const json = name => JSON.parse(readFileSync(join(ctx.root, name), 'utf8'));
    const profiles = join(ctx.userData, 'profiles');
    const live = join(profiles, 'default');
    const original = json('userData/profiles/default/profile.json').profileId;
    assert.notEqual(original, identity);
    if (storage) {
      await skip(page);
      await status(page, 'skipped');
      await button(page, '全局搜索').click();
      await button(page, '存储').click();
      await page.getByText('还没有备份。', { exact: true }).waitFor();
    }
    const restore = button(page, restoreLabel);
    await restore.waitFor();
    await shot(page, 'restore-' + source);
    const choose = async accept => {
      await native.nextOpenDialog({ filePaths: [gen.dir] });
      await native.nextMessageBox({ match: '恢复到', button: storage || accept ? '恢复并重启' : '取消' });
      if (storage) await native.nextMessageBox({ match: 'attachments/missing.png', button: accept ? '仍然恢复' : '取消' });
      await restore.click();
    };
    await choose(false);
    await waitFor('decline stays on the same page', async () =>
      (await native.calls()).length === (storage ? 3 : 2) && await restore.isEnabled());
    await native.assertClean();
    await status(page, storage ? 'skipped' : 'pending');
    assert.equal(existsSync(join(profiles, 'restore-pending.json')), false);
    assert.deepEqual(readdirSync(profiles), ['default']);
    await quitApp(app, () => choose(true));
    const scheduled = json('scheduled.json');
    assert.equal(scheduled.live, original);
    assert.equal(scheduled.pending.generation, gen.id);
    assert.deepEqual(scheduled.queue, []);
    assert.ok(scheduled.calls.every(call => !call.unexpected));
    assert.ok(scheduled.calls.filter(c => c.kind === 'messageBox').every(c => c.defaultId === c.cancelId && c.buttons[c.cancelId] === '取消'));
    assert.equal(scheduled.calls.at(-1).buttons[0], storage ? '仍然恢复' : '恢复并重启');
    const result = await waitFor('actual Electron relaunch, main window and quit', () => json('restarted.json'));
    assert.deepEqual(result, { initial: { ok: true, autoShow: false, status: null }, guide: false, dialogs: [] });
    await leakCheck(ctx);
    assert.equal(existsSync(join(profiles, 'restore-pending.json')), false);
    const copies = () => readdirSync(profiles).filter(name => name.startsWith('default.before-restore-'));
    assert.equal(copies().length, 1);
    const old = await openProfile(join(profiles, copies()[0]), undefined, { allowCreate: false });
    try {
      assert.equal(old.profileId, original);
      assert.equal((await old.appState.readSettings()).document.onboarding.status, storage ? 'skipped' : 'pending');
    } finally { await old.close(); }
    const current = await openProfile(live, undefined, { allowCreate: false });
    try {
      assert.equal(current.profileId, identity);
      assert.deepEqual((await current.orchestration.listTasks({ workstreamId: 'ws_default' })).tasks.map(task => task.title), [title]);
    } finally { await current.close(); }
    const again = await launch(ctx, false);
    await status(again.page, null);
    await quitApp(again);
    assert.equal(copies().length, 1);
    await leakCheck(ctx);
  });
}
