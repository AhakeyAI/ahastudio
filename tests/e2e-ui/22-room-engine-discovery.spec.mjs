import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const detail = '#cli-mgr-detail-codex';
const write = (file, body) => writeFileSync(file, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
const prefs = page => page.evaluate(async () => [
  JSON.parse(localStorage.getItem('aha.launcher.prefs') || '{}').defaultOrchestratorCli,
  (await window.vibeMeet.orchestrationSettings.get()).agentModels?.coordinator,
]);

spec('22-room-discovery', 'R3 discovery: cold start, changes of installation and actual read-only room turns', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX app-server fixture');
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  const root = ctx.root;
  const homeBin = join(root, 'home/.local/bin');
  const custom = join(root, 'other installations');
  const project = join(root, 'empty room');
  for (const dir of [homeBin, custom, project]) mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(root, 'node'));
  const protocol = join(root, 'local-server.mjs');
  // Identify the program that handles turn/start, including when the room reuses a warm process.
  writeFileSync(protocol, readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
    .replace('log(method);', "log(process.argv[2] + ' ' + method);")
    .replace('const prompt =', "send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'Local reply '+process.argv[2]}}});\n    const prompt ="));
  const files = { A: join(root, 'codex'), B: join(homeBin, 'codex'), C: join(custom, 'C CLI'), D: join(custom, 'D CLI') };
  for (const [tag, file] of Object.entries(files))
    write(file, 'exec "' + process.execPath + '" "' + protocol + '" ' + tag + ' "$@"');
  const config = () => JSON.parse(readFileSync(join(ctx.userData, 'runtime/local-tools.json'), 'utf8'));
  const turns = () => [...readFileSync(join(root, 'events'), 'utf8').matchAll(/^\d+ ([A-D]) turn\/start$/gm)].map(m => m[1]);
  let app = await launchApp(ctx, { roomShell: true, firstRun: true });
  let page = app.page;
  const expected = [];
  const verify = async tag => {
    const tool = await page.evaluate(async () => (await window.vibeMeet.localTools.list()).tools.find(t => t.id === 'codex'));
    assert.equal(tool.path, files[tag]);
    assert.deepEqual(tool.launch, { file: files[tag], args: [] });
    assert.equal(tool.source, 'CD'.includes(tag) ? 'chosen' : 'auto');
    assert.equal(tool.source === 'chosen' ? config().chosen.codex : config().automatic.codex.path, files[tag]);
  };
  const send = async tag => {
    await verify(tag);
    const answers = page.locator('#chat .answer').filter({ hasText: 'Local reply ' + tag });
    const index = await answers.count();
    await page.fill('#question', '@阿澈 local check ' + tag);
    await page.press('#question', 'Enter');
    await answers.nth(index).waitFor({ timeout: 12000 });
    await page.locator('#chat #avatars .working').waitFor({ state: 'detached' });
    expected.push(tag);
    assert.deepEqual(turns(), expected);
    t.diagnostic('Program ' + files[tag].replace(root, '<isolated>') + ' handled turn/start: ' + turns().join(','));
  };
  const settings = async () => {
    await button(page, '设置').click();
    await button(page, 'CLI 与 Agent').click();
    await page.locator('button[aria-controls="cli-mgr-detail-codex"]').click();
    await page.locator(detail).waitFor();
  };
  const recheck = () => button(page.locator(detail + ' .cli-mgr-footer'), '重新检测').click();
  const back = () => page.locator('.settings-back').click();
  const expectSettings = async tag => {
    await page.locator(detail + ' .cli-mgr-path').filter({ hasText: files[tag] }).waitFor({ timeout: 10000 });
    await page.locator('[data-tool-id=codex] .cli-mgr-row-title').getByText('已就绪', { exact: true }).waitFor();
    await verify(tag);
    assert.deepEqual(await prefs(page), saved);
  };
  const pick = async tag => {
    await dialogs(app).nextOpenDialog({ filePaths: [files[tag]] });
    await button(page.locator(detail + ' .cli-mgr-footer'), '选择程序').click();
    await expectSettings(tag);
  };
  await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
  await button(page, '调整引擎、路径与模型').click();
  const path = page.locator('[data-engine=codex] small');
  assert.equal(await path.textContent(), files.A);
  assert.equal(await path.evaluate(el => el.getAttribute('title') ?? el.dataset.tip), files.A);
  await verify('A');
  await page.locator('.ro-model input').fill('room-fixture');
  await button(page, '下一步').click();
  await dialogs(app).nextOpenDialog({ filePaths: [project] });
  await button(page, '选择或新建本地文件夹').click();
  await button(page, '确认创建项目').click();
  await page.locator('#question').waitFor();
  const saved = await prefs(page);
  assert.deepEqual(saved, ['codex', { cliId: 'codex', model: 'room-fixture', effort: null, mode: 'fixed' }]);
  await send('A');
  await settings();
  await expectSettings('A');
  await pick('C');
  await back();
  await send('C');
  await quitApp(app);
  app = await launchApp(ctx, { roomShell: true });
  page = app.page;
  await send('C');
  await settings();
  await expectSettings('C');
  renameSync(files.C, files.C + '.removed');
  await recheck();
  await page.locator('[data-tool-id=codex]').getByText('程序异常', { exact: true }).waitFor();
  const broken = await page.evaluate(async () => (await window.vibeMeet.localTools.list()).tools.find(t => t.id === 'codex'));
  assert.deepEqual([broken.path, broken.launch, broken.chosenPath, config().chosen.codex], [null, null, files.C, files.C]);
  await back();
  await page.fill('#question', '@阿澈 missing choice');
  await page.press('#question', 'Enter');
  await page.locator('#chat #error button[data-issue="engine-missing"]').waitFor();
  assert.deepEqual(turns(), expected);
  await button(page, '去配置 / 登录引擎').click();
  await dialogs(app).nextOpenDialog({ filePaths: [files.D] });
  await button(page.locator('[data-tool-id=codex]'), '重新选择').click();
  await expectSettings('D');
  await back();
  await send('D');
  await settings();
  renameSync(files.D, files.D + '.removed');
  await recheck();
  await page.locator('[data-tool-id=codex]').getByText('程序异常', { exact: true }).waitFor();
  await button(page.locator(detail), '恢复自动查找').click();
  await expectSettings('A');
  assert.equal(config().chosen.codex, undefined);
  await back();
  await send('A');
  await settings();
  renameSync(files.A, files.A + '.removed');
  await recheck();
  await expectSettings('B');
  await back();
  await send('B');
  assert.deepEqual(turns(), ['A', 'C', 'C', 'D', 'A', 'B']);
  await quitApp(app);
  await leakCheck(ctx);
});

spec('22-room-status', 'R3 discovery: five statuses, disabled preference, manual confirmation and demo guard', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX fixtures');
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  const codex = join(ctx.root, 'codex');
  const status = join(ctx.root, 'status');
  writeFileSync(status, 'token expired');
  write(codex, 'case "$1" in --version) echo codex-cli 1.2.3;; login) cat "' + status + '"; exit 1;; *) exit 2;; esac');
  write(join(ctx.root, 'pi'), 'if [ "$1" = --version ]; then echo 1.2.3; else exit 2; fi');
  write(join(ctx.root, 'claude'), 'if [ "$1" = --version ]; then exit 1; else echo \'{"loggedIn":true}\'; fi');
  const app = await launchApp(ctx, { roomShell: true, firstRun: true });
  const { page } = app;
  page.setDefaultTimeout(10000);
  const row = id => page.locator('[data-engine=' + id + '], [data-repair=' + id + ']');
  await row('codex').getByText('未登录（登录已过期）', { exact: true }).waitFor();
  await row('claude').getByText('程序异常', { exact: true }).waitFor();
  await row('opencode').getByText('未检测到', { exact: true }).waitFor();
  await row('pi').getByText(/登录状态未知/).waitFor();
  assert.equal(await page.locator('.ro-summary').count(), 0);
  for (const id of ['claude', 'opencode']) {
    assert.equal(await row(id).getByRole('radio').count(), 0);
    assert.ok(await button(row(id), (id === 'claude' ? 'Claude Code' : 'OpenCode') + ' 安装与设置').isEnabled());
  }
  assert.ok(await row('codex').getByRole('radio').isDisabled());
  assert.ok(await row('pi').getByRole('radio').isEnabled());
  const initial = await prefs(page);
  writeFileSync(status, 'Not logged in');
  await button(page, 'Codex 复检').click();
  await row('codex').getByText('未登录', { exact: true }).waitFor();
  writeFileSync(status, 'cannot determine');
  await button(page, 'Codex 复检').click();
  await row('codex').getByText(/登录状态未知/).waitFor();
  assert.ok(await row('codex').getByRole('radio').isEnabled());
  assert.equal(await page.locator('.ro-summary').count(), 0);
  assert.equal((await page.evaluate(() => window.vibeMeet.artifacts.roomDemo({}))).ok, false);
  assert.deepEqual(await prefs(page), initial);
  await row('pi').getByRole('radio').check();
  await page.locator('.ro-model input').fill('fixture/model');
  await button(page, '下一步').click();
  assert.ok(await button(page, '先体验内置只读演示房').isDisabled());
  await button(page, '稍后再说').click();
  const chosen = await prefs(page);
  assert.deepEqual(chosen, ['pi', { cliId: 'pi', model: 'fixture/model', effort: null, mode: 'fixed' }]);
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  const toggle = page.getByRole('switch', { name: '在启动菜单中启用 Codex' });
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  write(codex, 'if [ "$1" = --version ]; then echo 1.2.3; else echo "Logged in using ChatGPT"; fi');
  write(join(ctx.root, 'opencode'), 'if [ "$1" = --version ]; then echo 1.2.3; else echo \'[{"name":"local","connections":[{"method":"api"}]}]\'; fi');
  await page.evaluate(() => window.vibeMeet.localTools.refresh(['codex', 'opencode']));
  await button(page, '重新打开初始化引导').click();
  await page.locator('.ro-summary').getByText(/已就绪：OpenCode/).waitFor();
  await button(page, '调整引擎、路径与模型').click();
  await row('codex').getByText('已停用', { exact: true }).waitFor();
  assert.ok(await row('codex').getByRole('radio').isDisabled());
  assert.deepEqual(await prefs(page), chosen);
  await button(page, '下一步').click();
  assert.ok(await button(page, '先体验内置只读演示房').isDisabled());
  t.diagnostic('Expired, signed-out, failed version, missing, unknown, other-auth, disabled signed-in and demo rejection verified.');
  await quitApp(app);
  await leakCheck(ctx);
});

const codexToggle = page => page.getByRole('switch', { name: '在启动菜单中启用 Codex' });
const demo = page => page.evaluate(() => window.vibeMeet.artifacts.roomDemo({}));
async function codexSettings(page) {
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  if (!await page.locator(detail).isVisible()) await page.locator('button[aria-controls="cli-mgr-detail-codex"]').click();
  await page.locator(detail).waitFor();
}

spec('22-demo-eligibility', 'R3 demo: main process rechecks enablement, program and login before creating files', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX fixtures');
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  const { root } = ctx;
  symlinkSync(process.execPath, join(root, 'node'));
  const demos = join(ctx.userData, 'runtime/room-demos');
  const state = join(root, 'local-state');
  const probing = join(root, 'checking-login');
  writeFileSync(state, 'ready');
  write(join(root, 'codex'), [
    'status=$(cat "' + state + '")',
    'case "$1" in',
    '  --version) [ "$status" = broken ] && exit 9; echo 2.3.4;;',
    '  login) case "$status" in',
    '    expired) echo "token expired"; exit 1;;',
    '    unknown) echo "cannot determine"; exit 1;;',
    '    logout) echo "Not logged in"; exit 1;;',
    '    slow) touch "' + probing + '"; sleep 2;;',
    '  esac; echo "Logged in using ChatGPT";;',
    '  *) exit 2;;',
    'esac',
  ].join('\n'));
  write(join(root, 'opencode'), 'if [ "$1" = --version ]; then echo 1.2.3; else echo \'[{"name":"local","connections":[{"method":"api"}]}]\'; fi');
  let app = await launchApp(ctx, { roomShell: true, firstRun: true });
  let { page } = app;
  const refused = async (label, result = demo(page)) => {
    const reply = await result;
    assert.equal(reply.ok, false, label);
    assert.equal(existsSync(demos), false, label);
    t.diagnostic(label + ': refused, no demo directory');
    return reply.error;
  };
  await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
  await button(page, '稍后再说').click();
  await codexSettings(page);
  await codexToggle(page).click();
  await button(page, '重新打开初始化引导').click();
  await page.locator('.ro-summary').getByText(/已就绪：OpenCode/).waitFor();
  await button(page, '下一步').click();
  assert.ok(await button(page, '先体验内置只读演示房').isDisabled());
  assert.match(await refused('disabled signed-in Codex'), /启用 Codex/);
  await button(page, '稍后再说').click();
  await button(page, '体验只读演示房').click();
  await page.getByRole('alert').filter({ hasText: '启用 Codex' }).waitFor();
  assert.equal(existsSync(demos), false);
  await quitApp(app);
  app = await launchApp(ctx, { roomShell: true });
  page = app.page;
  await codexSettings(page);
  assert.equal(await codexToggle(page).getAttribute('aria-checked'), 'false');
  assert.match(await refused('disabled after restart'), /启用 Codex/);
  await codexToggle(page).click();
  const title = page.locator('[data-tool-id=codex] .cli-mgr-row-title');
  await title.getByText('已就绪', { exact: true }).waitFor();
  for (const status of ['unknown', 'expired', 'logout']) {
    writeFileSync(state, status);
    assert.match(await refused(status + ' with authenticated OpenCode'), /登录 Codex/);
  }
  writeFileSync(state, 'slow');
  const pending = demo(page);
  await waitFor('current demo login probe', () => existsSync(probing));
  await codexToggle(page).click();
  assert.match(await refused('disabled during authentication', pending), /启用 Codex/);
  await codexToggle(page).click();
  writeFileSync(state, 'broken');
  await refused('same executable, failed version');
  writeFileSync(state, 'ready');
  await button(page.locator(detail + ' .cli-mgr-footer'), '重新检测').click();
  await title.getByText('已就绪', { exact: true }).waitFor();
  // Keep the automatic copy authenticated. Only the selected copy may grant access.
  const manual = join(root, 'manual Codex');
  const ready = join(root, 'manual-ready');
  const used = join(root, 'manual-login');
  write(manual, 'case "$1" in --version) echo 1.2.3;; login) ' +
    'if [ -f "' + ready + '" ]; then touch "' + used + '"; echo "Logged in using ChatGPT"; ' +
    'else echo "Not logged in"; exit 1; fi;; *) exit 2;; esac');
  await dialogs(app).nextOpenDialog({ filePaths: [manual] });
  await button(page.locator(detail + ' .cli-mgr-footer'), '选择程序').click();
  await title.getByText('未登录', { exact: true }).waitFor();
  assert.match(await refused('signed-out selection with signed-in automatic copy'), /登录 Codex/);
  writeFileSync(ready, '');
  assert.equal((await demo(page)).ok, true);
  assert.ok(existsSync(used));
  const entries = readdirSync(demos);
  assert.equal(entries.length, 1);
  assert.ok(existsSync(join(demos, entries[0], 'tickets.html')));
  t.diagnostic('enabled, verified and authenticated Codex: exactly one demo created');
  await quitApp(app);
  await leakCheck(ctx);
});

for (const disabled of [true, false]) spec('22-selection-' + disabled,
  'R3 settings: failed and missing manual selections across restarts, disabled=' + disabled, async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX fixtures');
    ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
    symlinkSync(process.execPath, join(ctx.root, 'node'));
    const automatic = join(ctx.root, 'codex');
    const manual = join(ctx.root, 'chosen CLI');
    const other = join(ctx.root, 'replacement CLI');
    const ok = 'case "$1" in --version) echo 2.3.4;; login) echo "Logged in using ChatGPT";; *) exit 2;; esac';
    for (const program of [automatic, manual, other]) write(program, ok);
    let app = await launchApp(ctx, { roomShell: true, firstRun: true });
    let { page } = app;
    await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
    await button(page, '调整引擎、路径与模型').click();
    await page.locator('.ro-model input').fill('retained-model');
    await button(page, '下一步').click();
    await button(page, '稍后再说').click();
    const saved = await prefs(page);
    assert.equal(saved[1].model, 'retained-model');
    await codexSettings(page);
    const row = () => page.locator('[data-tool-id=codex]');
    const footer = () => page.locator(detail + ' .cli-mgr-footer');
    const pinned = () => JSON.parse(readFileSync(join(ctx.userData, 'runtime/local-tools.json'), 'utf8')).chosen.codex;
    const pick = async (file, action) => {
      await dialogs(app).nextOpenDialog({ filePaths: [file] });
      await action.click();
      await page.locator(detail + ' .cli-mgr-path').filter({ hasText: file }).waitFor();
      assert.equal(pinned(), file);
    };
    await pick(manual, button(footer(), '选择程序'));
    if (disabled) await codexToggle(page).click();
    const broken = async (file, reason) => {
      const title = row().locator('.cli-mgr-row-title');
      await title.getByText('程序异常', { exact: true }).waitFor({ timeout: 9000 });
      assert.equal(await title.getByText('已停用', { exact: true }).count(), Number(disabled));
      assert.equal(await title.getByText('未检测到', { exact: true }).count(), 0);
      assert.match(await page.locator(detail + ' [data-section=problem]').innerText(), reason);
      assert.equal(await page.locator(detail + ' .cli-mgr-path').textContent(), file);
      if (file === manual) assert.doesNotMatch(await page.locator(detail).innerText(), /文件已不存在/);
      assert.ok(await button(row(), '重新选择').isEnabled());
      assert.ok(await button(footer(), '恢复自动查找').isEnabled());
      assert.equal(pinned(), file);
      assert.deepEqual(await prefs(page), saved);
      assert.equal((await demo(page)).ok, false);
      assert.equal(existsSync(join(ctx.userData, 'runtime/room-demos')), false);
    };
    for (const [file, reason] of [[manual, /退出码 9/], [other, /已不存在/]]) {
      if (file === manual) write(manual, 'exit 9');
      else renameSync(other, other + '.removed');
      await button(footer(), '重新检测').click();
      await broken(file, reason);
      await quitApp(app);
      app = await launchApp(ctx, { roomShell: true });
      page = app.page;
      await codexSettings(page);
      await broken(file, reason);
      if (file === manual) await pick(other, button(row(), '重新选择'));
    }
    await button(footer(), '恢复自动查找').click();
    await page.locator(detail + ' .cli-mgr-path').filter({ hasText: automatic }).waitFor();
    assert.equal(pinned(), undefined);
    assert.equal(await codexToggle(page).getAttribute('aria-checked'), String(!disabled));
    assert.deepEqual(await prefs(page), saved);
    t.diagnostic('exit 9 → restart → reselect → missing → restart → restore automatic, preference and model retained');
    await quitApp(app);
    await leakCheck(ctx);
  });
