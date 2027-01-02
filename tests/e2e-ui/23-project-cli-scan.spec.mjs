import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const roomIds = ['codex', 'claude', 'pi', 'opencode'];
const all = [...roomIds, 'qoder', 'kimi', 'qwen', 'antigravity', 'grok', 'gemini', 'dsh', 'zcode'];

function fixture(ctx) {
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  const { root } = ctx;
  symlinkSync(process.execPath, join(root, 'node'));
  const log = join(root, 'events');
  const mark = label => appendFileSync(log, '@' + Date.now() + ' ' + label + '\n');
  const calls = () => readFileSync(log, 'utf8').trim().split('\n');
  const count = line => calls().filter(entry => entry === line).length;
  const install = (name, version, { file = join(root, name), hold, dependency, tag = name } = {}) => {
    writeFileSync(file, [
      '#!/bin/sh', 'echo "' + tag + ' $*" >> "' + log + '"',
      'case "$1" in',
      '  --version)',
      hold ? '    while [ ! -f "' + hold + '" ]; do sleep 0.05; done' : '',
      dependency ? '    [ -f "' + dependency + '" ] || exit 7' : '',
      '    echo ' + version + ';;',
      '  login) echo "Logged in using ChatGPT";;',
      '  auth) if [ "' + name + '" = claude ]; then echo \'{"loggedIn":true}\'; else echo "[]"; fi;;',
      '  *) exit 9;;',
      'esac',
    ].join('\n') + '\n', { mode: 0o755 });
    return file;
  };
  return { mark, calls, count, install };
}

// Subscribe without invoking checks, refreshing paths or opening any settings UI.
async function observe(page) {
  await page.evaluate(() => {
    const api = window.vibeMeet.localTools;
    window.seen = { tools: {}, checks: {} };
    api.onChanged(tools => {
      for (const tool of tools) window.seen.tools[tool.id] = tool;
    });
    api.onChecksChanged(({ checks }) => {
      for (const check of checks) window.seen.checks[check.id] = check;
    });
  });
}
async function result(page, id, path, version) {
  await page.waitForFunction(({ id, path, version }) => {
    const tool = window.seen.tools[id];
    const check = window.seen.checks[id];
    return tool?.path === path && check?.version.phase === 'done' &&
      check.version.version === version && tool.programId && tool.programId === check.programId;
  }, { id, path, version }, { timeout: 12000 });
  return page.evaluate(id => window.seen.checks[id].version.checkedAt, id);
}
const prefs = page => page.evaluate(async () => [
  localStorage.getItem('aha.launcher.prefs'),
  (await window.vibeMeet.orchestrationSettings.get()).agentModels?.coordinator,
]);
async function pick(app, label, path) {
  await dialogs(app).nextOpenDialog({ filePaths: path ? [path] : [], canceled: !path });
  await button(app.page, label).click();
}
async function settings(page) {
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  await page.locator('[data-tool-id=codex]').waitFor();
}
async function details(page, id, path, version) {
  const row = page.locator('[data-tool-id=' + id + ']');
  const body = row.locator('#cli-mgr-detail-' + id);
  if (!await body.isVisible()) await row.locator('button[aria-controls="cli-mgr-detail-' + id + '"]').click();
  await body.locator('.cli-mgr-path').filter({ hasText: path }).waitFor();
  assert.equal(await body.locator('.cli-mgr-path').textContent(), path);
  assert.ok((await body.innerText()).includes(version));
  return body;
}

for (const later of [false, true]) spec('23-project-' + (later ? 'later' : 'first'),
  'R3 project scan before settings: ' + (later ? 'additional project and product' : 'first project and empty room'), async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX fixtures');
    const { root } = ctx;
    const { mark, calls, count, install } = fixture(ctx);
    const initial = ['codex', 'pi', 'opencode', 'qoder', 'agy', 'grok', 'gemini'];
    for (const name of initial) install(name, '1.2.3');
    const app = await launchApp(ctx, { roomShell: true, firstRun: true });
    const { page } = app;
    page.setDefaultTimeout(15000);
    await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
    await waitFor('startup checks without settings', () => initial.every(name => count(name + ' --version')));
    await button(page, '下一步').click();
    const first = '选择或新建本地文件夹';
    const home = join(root, 'First');
    mkdirSync(home);
    if (later) {
      await pick(app, first, home);
      await button(page, '确认创建项目').click();
      await page.locator('#question').waitFor();
    }
    const paths = async () => (await page.evaluate(() => window.vibeMeet.localTools.list())).tools;
    const startup = (await paths()).filter(tool => tool.kind === 'cli');
    assert.deepEqual(startup.map(tool => tool.id).sort(), [...all].sort());
    for (const id of ['claude', 'kimi']) assert.equal(startup.find(tool => tool.id === id).path, null);
    const defaults = await prefs(page);
    await observe(page);
    const release = join(root, 'release');
    const claude = install('claude', '2.3.4');
    const kimi = install('kimi', '3.4.5', { hold: release });
    mark('installed Claude and Kimi');
    const label = later ? '新建项目' : first;
    await pick(app, label, null);
    await waitFor('cancellation', () => button(page, label).isEnabled());
    const project = later ? join(root, 'Second') : home;
    if (later) {
      const mixed = join(root, 'mixed');
      mkdirSync(mixed);
      for (const name of ['index.html', 'other.html']) writeFileSync(join(mixed, name), '<h1>test</h1>');
      await pick(app, label, mixed);
      await button(page, 'other.html').waitFor();
      await button(page, '取消').click();
      await page.locator('.room-folder-dialog').waitFor({ state: 'detached' });
      mkdirSync(project);
      writeFileSync(join(project, 'index.html'), '<h1>local</h1>');
    }
    assert.equal(count('claude --version') + count('kimi --version'), 0);
    mark('confirm project');
    await pick(app, label, project);
    await button(page, '确认创建项目').click();
    if (later) await page.locator('.room-primary').getByText('index.html', { exact: true }).waitFor();
    else await page.locator('#question').waitFor();
    await waitFor('Kimi in flight', () => count('kimi --version') === 1);
    mark(later ? 'product open' : 'room open');
    writeFileSync(release, '');
    const claudeAt = await result(page, 'claude', claude, '2.3.4');
    const kimiAt = await result(page, 'kimi', kimi, '3.4.5');
    assert.equal(await page.locator('[data-tool-id]').count(), 0);
    assert.deepEqual(await prefs(page), defaults);
    for (const name of [...initial, 'kimi', 'claude']) assert.equal(count(name + ' --version'), 1, name);
    assert.equal(count('codex login status'), 1);
    assert.equal(count('opencode auth list --format json --standalone'), 1);
    assert.ok(calls().every(line => line.startsWith('@') || line.endsWith(' --version') ||
      ['codex login status', 'opencode auth list --format json --standalone', 'claude auth status --json'].includes(line)));
    mark('observed <root>/claude 2.3.4 at ' + claudeAt + ' and <root>/kimi 3.4.5 at ' + kimiAt);
    if (later) {
      install('qwen', '4.5.6');
      await page.locator('.projectName').filter({ hasText: 'First' }).click();
      await page.locator('#question').waitFor();
      assert.equal(count('qwen --version'), 0, 'a plain room switch must not start a scan');
    }
    mark('first settings visit');
    t.diagnostic(calls().join(' → '));
    await settings(page);
    await page.locator('button[aria-controls=cli-mgr-missing][aria-expanded=false]').click();
    for (const id of all) assert.equal(await page.locator('[data-tool-id=' + id + ']').count(), 1, id);
    await details(page, 'claude', claude, '2.3.4');
    await details(page, 'kimi', kimi, '3.4.5');
    assert.equal(count('kimi --version'), 1);
    assert.equal(count('claude --version'), 1);
    assert.equal(count('agy login --status'), 0);
    await button(page, '重新打开初始化引导').click();
    await button(page, '调整引擎、路径与模型').click();
    await page.locator('[data-engine=claude] .ro-ok').waitFor();
    await page.locator('.ro-more').click();
    const rows = page.locator('.ro-engine');
    assert.deepEqual(await rows.evaluateAll(list => list.map(row => row.dataset.engine)),
      ['codex', 'antigravity', 'claude', 'opencode', 'kimi', 'qoder', ...(later ? ['qwen'] : []), 'pi', 'grok', 'gemini']);
    assert.deepEqual(await rows.filter({ has: page.getByRole('radio') }).evaluateAll(list => list.map(row => row.dataset.engine).sort()),
      [...roomIds].sort());
    assert.deepEqual(await prefs(page), defaults);
    await quitApp(app);
    await leakCheck(ctx);
  });

for (const trigger of ['project', 'reopen']) spec('23-retry-' + trigger,
  'R3 retries a failed version before settings on ' + trigger, async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX fixtures');
    const { root } = ctx;
    const { install, mark, calls, count } = fixture(ctx);
    const dependency = join(root, 'dependency');
    const first = join(root, 'first check');
    install('codex', '1.0.0');
    const kimi = install('kimi', '8.8.8', { hold: first, dependency });
    const app = await launchApp(ctx, { roomShell: true, firstRun: true });
    const { page } = app;
    await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
    await observe(page);
    const initial = await page.evaluate(async () =>
      (await window.vibeMeet.localTools.list()).tools.find(tool => tool.id === 'kimi'));
    assert.equal(initial.path, kimi);
    writeFileSync(first, '');
    await page.waitForFunction(() => window.seen.checks.kimi?.version.issue === 'failed');
    assert.equal(count('kimi --version'), 1);
    writeFileSync(dependency, '');
    mark('dependency repaired');
    if (trigger === 'project') {
      await button(page, '下一步').click();
      const dir = join(root, 'Project');
      mkdirSync(dir);
      await pick(app, '选择或新建本地文件夹', dir);
      await button(page, '确认创建项目').click();
      await page.locator('#question').waitFor();
    } else {
      await button(page, '稍后再说').click();
      assert.ok((await page.evaluate(() => window.vibeMeet.localTools.scanClis())).ok);
    }
    await page.waitForFunction(id => {
      const answer = window.seen.checks.kimi;
      return answer.programId === id && answer.version.phase === 'done' && answer.version.version === '8.8.8';
    }, initial.programId, { timeout: 12000 });
    assert.equal(count('kimi --version'), 2);
    mark('same program published 8.8.8 before settings');
    t.diagnostic(calls().join(' → '));
    await settings(page);
    await details(page, 'kimi', kimi, '8.8.8');
    assert.equal(count('kimi --version'), 2);
    await quitApp(app);
    await leakCheck(ctx);
  });

spec('23-overlap', 'R3 a second project sees the replacement of a pending Claude Code before settings', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX fixtures');
  const { root } = ctx;
  const { install, mark, calls, count } = fixture(ctx);
  install('codex', '1.0.0');
  const app = await launchApp(ctx, { roomShell: true, firstRun: true });
  const { page } = app;
  await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
  await button(page, '下一步').click();
  await observe(page);
  const one = join(root, 'One'), two = join(root, 'Two'), hold = join(root, 'release old');
  mkdirSync(one);
  mkdirSync(two);
  const file = install('claude', '1.0.0', { hold, tag: 'old' });
  await pick(app, '选择或新建本地文件夹', one);
  await button(page, '确认创建项目').click();
  await page.locator('#question').waitFor();
  await waitFor('old version pending', () => count('old --version') === 1);
  renameSync(file, file + '.old');
  install('claude', '2.0.0', { tag: 'new' });
  // This previous miss can be discovered only once the second full scan starts.
  install('qwen', '1.0.0');
  await pick(app, '新建项目', two);
  await button(page, '确认创建项目').click();
  await waitFor('second project scan', () => count('qwen --version') === 1);
  mark('Two scanned, releasing old version');
  writeFileSync(hold, '');
  await result(page, 'claude', file, '2.0.0');
  assert.equal(count('old --version'), 1);
  assert.equal(count('new --version'), 1);
  assert.equal(count('old auth status --json'), 0);
  mark('replacement published before settings');
  t.diagnostic(calls().join(' → '));
  await settings(page);
  await details(page, 'claude', file, '2.0.0');
  assert.equal(count('new --version'), 1);
  await quitApp(app);
  await leakCheck(ctx);
});

spec('23-reopen', 'R3 reopen alone finds installs, removals and replacements; a later manual choice wins', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX fixtures');
  const { root } = ctx;
  const { mark, calls, count, install } = fixture(ctx);
  for (const name of ['codex', 'qoder', 'gemini', 'grok']) install(name, '1.0.0');
  const app = await launchApp(ctx, { roomShell: true, firstRun: true });
  const { page } = app;
  page.setDefaultTimeout(12000);
  await page.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
  await button(page, '稍后再说').click();
  // Exercise the same fixed-scope reopen request before the first Tools mount.
  // The actual reopen button below also has to work independently of that mount.
  await observe(page);
  const qwen = install('qwen', '1.1.0');
  assert.equal(count('qwen --version'), 0);
  assert.ok((await page.evaluate(() => window.vibeMeet.localTools.scanClis())).ok);
  await result(page, 'qwen', qwen, '1.1.0');
  mark('reopen IPC before settings observed Qwen 1.1.0');
  await settings(page);
  await page.locator('[data-tool-id=gemini]').getByText('版本 1.0.0', { exact: true }).waitFor();
  await page.getByRole('switch', { name: '在启动菜单中启用 Grok' }).click();
  const saved = await prefs(page);
  assert.ok(JSON.parse(saved[0]).disabledClis.includes('grok'));
  await page.getByRole('tab', { name: '状态上报' }).click();
  await page.locator('[data-tool-id=codex]').waitFor({ state: 'detached' });
  renameSync(join(root, 'gemini'), join(root, 'removed'));
  renameSync(join(root, 'grok'), join(root, 'previous'));
  const grok = install('grok', '2.0.0');
  const bin = join(root, 'home/.local/bin');
  mkdirSync(bin, { recursive: true });
  const qoder = join(bin, 'qoder');
  renameSync(join(root, 'qoder'), qoder);
  const claude = install('claude', '3.0.0');
  const kimi = install('kimi', '4.0.0');
  mark('changes while tools tab closed');
  const reopen = async () => {
    await button(page, '重新打开初始化引导').click();
    await page.locator('.room-onboarding').waitFor();
  };
  await reopen();
  await Promise.all([result(page, 'grok', grok, '2.0.0'), result(page, 'qoder', qoder, '1.0.0'),
    result(page, 'claude', claude, '3.0.0'), result(page, 'kimi', kimi, '4.0.0')]);
  await page.waitForFunction(() => window.seen.tools.gemini?.problem === 'not-found' &&
    window.seen.checks.gemini?.version.version === null);
  await button(page, '调整引擎、路径与模型').click();
  await page.locator('[data-engine=claude] .ro-ok').waitFor();
  assert.equal(count('codex --version'), 1);
  assert.equal(count('grok --version'), 2);
  assert.equal(count('qoder --version'), 2);
  assert.equal(count('gemini --version'), 1);
  assert.equal(count('qwen --version'), 1);
  assert.deepEqual(await prefs(page), saved);
  t.diagnostic(calls().join(' → '));
  await button(page, '稍后再说').click();
  await settings(page);
  await details(page, 'kimi', kimi, '4.0.0');
  const gate = join(root, 'release Kimi');
  renameSync(kimi, kimi + '.old');
  install('kimi', '5.0.0', { hold: gate, tag: 'delayed' });
  await reopen();
  await waitFor('background replacement probe', () => count('delayed --version') === 1);
  await button(page, '稍后再说').click();
  await settings(page);
  const manual = install('kimi', '6.0.0', { file: join(root, 'my chosen CLI'), tag: 'manual' });
  const row = page.locator('[data-tool-id=kimi]');
  await row.locator('button[aria-controls=cli-mgr-detail-kimi]').click();
  await dialogs(app).nextOpenDialog({ filePaths: [manual] });
  await button(row.locator('.cli-mgr-footer'), '选择程序').click();
  await result(page, 'kimi', manual, '6.0.0');
  writeFileSync(gate, '');
  await reopen();
  await button(page, '稍后再说').click();
  await settings(page);
  await details(page, 'kimi', manual, '6.0.0');
  assert.equal(count('manual --version'), 1);
  renameSync(manual, manual + '.removed');
  await reopen();
  await page.waitForFunction(manual => {
    const tool = window.seen.tools.kimi;
    return tool?.problem === 'chosen-missing' && tool.chosenPath === manual && !tool.launch &&
      window.seen.checks.kimi?.version.version === null;
  }, manual);
  assert.equal(count('delayed --version'), 1, 'no silent fallback');
  assert.deepEqual(await prefs(page), saved);
  t.diagnostic('No project created. Kimi 4.0.0 → delayed 5.0.0 → selected 6.0.0 → selection retained on removal');
  await quitApp(app);
  await leakCheck(ctx);
});
