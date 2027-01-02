import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';

const four = ['codex', 'antigravity', 'kimi', 'qoder'];
const six = ['codex', 'antigravity', 'claude', 'opencode', 'kimi', 'qoder'];
const ten = [...six, 'qwen', 'pi', 'grok', 'gemini'];
const catalog = ['codex', 'claude', 'opencode', 'qoder', 'kimi', 'qwen', 'pi', 'antigravity', 'grok', 'gemini'];
const button = (page, name) => page.getByRole('button', { name, exact: true });
const prefs = page => page.evaluate(async () => [
  localStorage.getItem('aha.launcher.prefs'),
  (await window.vibeMeet.orchestrationSettings.get()).agentModels?.coordinator,
]);

async function start(ctx, ids, signedOut = false, slow = false) {
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  const log = join(ctx.root, 'cli.log');
  const gate = join(ctx.root, 'go');
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const file = id => join(ctx.root, id === 'antigravity' ? 'agy' : id);
  const install = id => writeFileSync(file(id), [
    '#!/bin/sh', 'echo "' + id + ' $*" >> "' + log + '"',
    'case "$*" in',
    '--version)',
    slow && id === 'codex' ? 'while [ ! -f "' + gate + '" ]; do sleep 0.05; done' : '',
    slow === 'fail' && id === 'codex' ? 'exit 7;;' : 'echo 1.2.3;;',
    '\"login status\") ' + (signedOut ? 'echo "Not logged in"; exit 1' : 'echo "Logged in using ChatGPT"') + ';;',
    '\"auth status --json\") echo \'{"loggedIn":true}\';;',
    '\"auth list --format json --standalone\") echo "[]";;',
    '*) exit 9;;', 'esac',
  ].join('\n') + '\n', { mode: 0o755 });
  [...ids].reverse().forEach(install);
  const app = await launchApp(ctx, { roomShell: true, firstRun: true });
  const { page } = app;
  page.setDefaultTimeout(10000);
  const guide = page.locator('.room-onboarding');
  await guide.waitFor();
  assert.equal(await page.locator('[data-tool-id]').count(), 0);
  const rows = guide.locator('.ro-engine');
  const see = async expected => {
    await page.waitForFunction(expected => {
      const ids = [...document.querySelectorAll('.ro-engine')].map(row => row.dataset.engine);
      return ids.join() === expected.join() && !document.querySelector('.ro-body .ro-status');
    }, expected);
    assert.deepEqual(await rows.evaluateAll(rows => rows.map(row => row.dataset.engine)), expected);
    assert.equal(await rows.locator('.ro-other input').count(), 0);
    assert.equal(await rows.getByText('已启用', { exact: true }).count(), expected.length);
    assert.equal(await rows.locator('.ro-scope').count(), expected.length);
    assert.equal(await rows.locator('.ro-detected').filter({hasText:'已检出本机路径'}).count(), expected.length);
  };
  const shot = async name => {
    const dir = process.env.AHA_173_IMAGES;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    await guide.screenshot({ path: join(dir, name + '.png'), animations: 'disabled', scale: 'css' });
  };
  const finish = async () => {
    assert.ok(calls().every(line => line.endsWith(' --version') ||
      ['codex login status', 'claude auth status --json', 'opencode auth list --format json --standalone'].includes(line)), calls().join(','));
    await quitApp(app);
    await leakCheck(ctx);
  };
  return { app, page, guide, see, calls, shot, install, file, finish, release: () => writeFileSync(gate, '') };
}

spec('28-twelve', 'V2.29 twelve CLI rows, paths and terminal-only manual choices', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
  const ids = [...ten, 'dsh', 'zcode'];
  const { app, page, guide, see, file, calls, finish } = await start(ctx, ids);
  await see(ids.slice(0,4));
  await button(page, '展开其余 8 款').click();
  await see(ids);
  for (const id of ids) {
    const row = guide.locator('[data-engine=' + id + ']');
    assert.equal(await row.locator('bdi').count(), 0);
    assert.match(await row.innerText(), /登录|已认证/);
  }
  await button(page, '调整引擎、路径与模型').click();
  for (const [id, label] of [['dsh','DeepSeek Harness'],['zcode','ZCode']]) {
    const row = guide.locator('[data-engine=' + id + ']');
    assert.equal(await row.locator('bdi').textContent(), file(id));
    assert.match(await row.innerText(), /仅支持终端/);
    assert.equal(await row.getByRole('radio').count(), 0);
    const selected = join(ctx.root, 'chosen-' + id);
    writeFileSync(selected,readFileSync(file(id)),{mode:0o755});
    await dialogs(app).nextOpenDialog({filePaths:[selected]});
    await button(page, label + ' 选择程序路径').click();
    await row.locator('bdi').filter({hasText:selected}).waitFor();
    await row.getByText(/已检出本机路径 · 手选/).waitFor();
    await button(page, label + ' 恢复自动查找').click();
    await row.locator('bdi').filter({hasText:file(id)}).waitFor();
  }
  await button(page, '稍后再说').click();
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  await page.locator('[data-group=ready] [data-tool-id=zcode]').waitFor();
  assert.deepEqual(await page.locator('[data-group=ready] [data-tool-id]').evaluateAll(list=>list.map(r=>r.dataset.toolId)),
    [...catalog, 'dsh', 'zcode']);
  assert.ok(calls().includes('dsh --version') && calls().includes('zcode --version'));
  await finish();
});

for (const n of [4, 6]) spec('28-list-' + n, 'R3 installed engines on first run and reopen: ' + n, async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
  const { page, guide, see, install, file, calls, shot, finish } = await start(ctx, n === 4 ? four : six);
  const initial = await prefs(page);
  const check = async (ids, phase) => {
    await see(ids.slice(0, 4));
    await guide.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
    assert.equal(await guide.locator('.ro-more').count(), Number(ids.length > 4));
    await waitFor('background probes for this set', () => ids.every(id => calls().includes(id + ' --version')));
    for (const id of ids) assert.equal(calls().filter(line => line === id + ' --version').length, 1);
    const before = calls();
    await shot(phase + '-' + ids.length);
    if (ids.length > 4) {
      await button(page, '展开其余 2 款').click();
      await see(ids);
      await shot(phase + '-expanded');
      await button(page, '收起').click();
      await see(ids.slice(0, 4));
      await button(page, '展开其余 2 款').click();
    }
    assert.deepEqual(calls(), before);
    assert.deepEqual(await prefs(page), initial);
    t.diagnostic(phase + ' ' + ids.join(',') + ' | ' + calls().join(','));
    await button(page, '稍后再说').click();
  };
  await check(n === 4 ? four : six, 'first');
  const settings = async ids => {
    await button(page, '设置').click();
    await button(page, 'CLI 与 Agent').click();
    const installed = page.locator('[data-group=ready] [data-tool-id]');
    await installed.last().waitFor();
    assert.deepEqual(await installed.evaluateAll(list => list.map(row => row.dataset.toolId)), catalog.filter(id => ids.includes(id)));
  };
  await settings(n === 4 ? four : six);
  if (n === 6) {
    await button(page, '重新打开初始化引导').click();
    await check(six, 'reset');
    await settings(six);
  }
  // Change installations after leaving Tools. No Settings refresh can discover the new set.
  await page.getByRole('tab', { name: '状态上报' }).click();
  await page.locator('[data-tool-id]').waitFor({ state: 'detached' });
  if (n === 4) {
    ['claude', 'opencode'].forEach(install);
    assert.ok(!calls().includes('claude --version'));
  } else {
    for (const id of ['claude', 'opencode']) renameSync(file(id), file(id) + '.old');
  }
  await button(page, '重新打开初始化引导').click();
  const changed = n === 4 ? six : four;
  await check(changed, 'reopened');
  await settings(changed);
  await finish();
});

spec('28-selection', 'R3 hidden Pi survives delayed additions, collapse, recheck and R9 project confirmation', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
  const { page, app, guide, see, install, calls, finish } = await start(ctx, ten.filter(id => id !== 'antigravity'));
  await see(['codex', 'claude', 'opencode', 'kimi']);
  const initial = await prefs(page);
  await button(page, '展开其余 5 款').click();
  await see(ten.filter(id => id !== 'antigravity'));
  await page.getByRole('radio', { name: 'Pi', exact: true }).check();
  const input = guide.locator('.ro-model input');
  await input.fill('local/selected');
  await button(page, '收起').click();
  await guide.locator('.ro-summary').getByText(/已选择：Pi.*登录待终端确认/).waitFor();
  assert.equal(await guide.locator('[data-engine=pi]').count(), 0);
  install('antigravity');
  assert.ok((await page.evaluate(() => window.vibeMeet.localTools.scanClis())).ok);
  await see(ten.slice(0, 4));
  await button(page, '展开其余 6 款').click();
  await see(ten);
  assert.match(await guide.locator('[data-engine=grok]').innerText(), /工作台.*只读保障/);
  assert.match(await guide.locator('[data-engine=qwen]').innerText(), /仅支持终端/);
  assert.deepEqual(await guide.getByRole('radio').evaluateAll(rs => rs.map(r => r.getAttribute('aria-label'))),
    ['Codex', 'Claude Code', 'OpenCode', 'Pi']);
  await button(page, 'Pi 复检').click();
  await guide.locator('[data-engine=pi] input:checked:enabled').waitFor();
  assert.equal(await input.inputValue(), 'local/selected');
  assert.deepEqual(await prefs(page), initial);
  await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 540, height: 540, deviceScaleFactor: 1, mobile: false });
  await guide.locator('[data-engine=gemini]').scrollIntoViewIfNeeded();
  assert.ok(await guide.evaluate(el => {
    const body = el.querySelector('.ro-body');
    const last = el.querySelector('[data-engine=gemini]').getBoundingClientRect();
    const next = el.querySelector('.ro-footer button:last-child').getBoundingClientRect();
    return body.scrollHeight > body.clientHeight && body.scrollWidth <= body.clientWidth &&
      last.y >= body.getBoundingClientRect().y && last.bottom <= body.getBoundingClientRect().bottom + 1 &&
      next.top > 0 && next.bottom <= innerHeight && next.right <= innerWidth;
  }));
  await button(page, '收起').click();
  await button(page, '下一步').click();
  const saved = await prefs(page);
  assert.equal(JSON.parse(saved[0]).defaultOrchestratorCli, 'pi');
  assert.deepEqual(saved[1], { cliId: 'pi', model: 'local/selected', effort: null, mode: 'fixed' });
  await app.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const dir = join(ctx.root, 'blank');
  mkdirSync(dir);
  await dialogs(app).nextOpenDialog({ filePaths: [dir] });
  await button(page, '选择或新建本地文件夹').click();
  await guide.locator('.rc-initial .room-config-trigger[data-provider=pi][data-permission=auto]').filter({ hasText: /local\/selected.*替我批准/ }).waitFor();
  await button(page, '确认创建项目').click();
  await page.locator('#composeBar .room-config-trigger[data-provider=pi][data-permission=auto]').filter({ hasText: 'local/selected' }).waitFor();
  assert.deepEqual(await prefs(page), saved);
  t.diagnostic('Pi → local/selected | ' + calls().join(','));
  await finish();
});

spec('28-restore', 'R3 missing priority, manual path repair and disabled installation', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
  const ids = six.filter(id => id !== 'antigravity');
  const { page, app, guide, see, file, finish } = await start(ctx, ids);
  const first = ['codex', 'claude', 'opencode', 'kimi'];
  await see(first);
  const original = await prefs(page);
  await button(page, '展开其余 1 款').click();
  await see([...first, 'qoder']);
  await button(page, '收起').click();
  await button(page, '调整引擎、路径与模型').click();
  const manual = join(ctx.root, 'manual choice');
  writeFileSync(manual, readFileSync(file('codex')), { mode: 0o755 });
  await dialogs(app).nextOpenDialog({ filePaths: [manual] });
  await button(page, 'Codex 选择程序路径').click();
  await guide.locator('[data-engine=codex] small').filter({ hasText: manual }).waitFor();
  await guide.locator('[data-engine=codex] .ro-ok').waitFor();
  renameSync(manual, manual + '.old');
  await button(page, 'Codex 复检').click();
  await see(['claude', 'opencode', 'kimi', 'qoder']);
  assert.equal(await guide.locator('.ro-more').count(), 0);
  await guide.locator('[data-repair=codex]').getByText('程序异常').waitFor();
  assert.ok(await button(page, 'Codex 重新选择').isEnabled());
  await button(page, 'Codex 恢复自动查找').click();
  await see(first);
  assert.equal(await guide.locator('[data-engine=codex] small').textContent(), file('codex'));
  assert.deepEqual(await prefs(page), original);
  await button(page, '稍后再说').click();
  await button(page, '设置').click();
  await button(page, 'CLI 与 Agent').click();
  await page.getByRole('switch', { name: '在启动菜单中启用 Codex' }).click();
  const disabled = await prefs(page);
  assert.ok(JSON.parse(disabled[0]).disabledClis.includes('codex'));
  await button(page, '重新打开初始化引导').click();
  const codex = guide.locator('[data-engine=codex]');
  await codex.getByText('已停用', { exact: true }).waitFor();
  await codex.getByText(/已登录/).waitFor();
  assert.ok(await codex.getByRole('radio').isDisabled());
  assert.deepEqual(await guide.locator('.ro-engine').evaluateAll(rows => rows.map(row => row.dataset.engine)), first);
  assert.deepEqual(await prefs(page), disabled);
  await finish();
});

for (const scenario of ['empty', 'only-other', 'signed-out', 'slow']) spec('28-' + scenario,
  'R3 installed list, fallback and unavailable states: ' + scenario, async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
    const ids = { empty: [], 'only-other': ['antigravity', 'kimi', 'qoder', 'grok'], 'signed-out': four, slow: ['codex'] }[scenario];
    const { page, see, guide, finish, release, calls } = await start(ctx, ids, scenario === 'signed-out', scenario === 'slow');
    if (scenario === 'slow') {
      await waitFor('held Codex', () => calls().includes('codex --version'));
      await guide.locator('.ro-status').waitFor();
      assert.doesNotMatch(await guide.innerText(), /未检测到引擎|暂无可选/);
      release();
    }
    await see(ids);
    assert.equal(await guide.locator('.ro-more').count(), 0);
    assert.equal(await button(page, '下一步').isEnabled(), scenario === 'slow');
    if (scenario === 'empty') {
      await guide.getByText(/未检测到引擎/).waitFor();
      for (const name of ['Codex 安装与设置', 'Codex 选择程序路径', 'Codex 复检']) assert.ok(await button(page, name).isEnabled());
    } else if (scenario !== 'slow') {
      await guide.getByText(/暂无可选的讨论室引擎/).waitFor();
      assert.equal(await guide.locator('input[type=radio]:enabled').count(), 0);
      if (scenario === 'signed-out') await guide.locator('[data-engine=codex]').getByText('未登录', { exact: true }).waitFor();
    }
    await button(page, '稍后再说').click();
    await finish();
  });

for (const [entry, ids, fail] of [
  ['reopen', [], false], ['reopen', ['kimi'], true],
  ['recheck', [], true], ['recheck', ['kimi'], false],
]) {
  const scenario = entry + (ids.length ? '-kimi' : '-empty');
  spec('28-pending-' + scenario, 'R3 a previous miss is not a completed probe: ' + scenario, async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
    const { page, guide, see, calls, install, release, finish } = await start(ctx, ids, false, fail ? 'fail' : true);
    const unavailable = guide.getByText(ids.length ? /暂无可选的讨论室引擎/ : /未检测到引擎/);
    await see(ids);
    await unavailable.waitFor();
    if (entry === 'reopen') {
      await button(page, '稍后再说').click();
      await button(page, '设置').click();
      await button(page, 'CLI 与 Agent').click();
      await page.getByRole('tab', { name: '状态上报' }).click();
      await page.locator('[data-tool-id]').waitFor({ state: 'detached' });
    } else if (ids.length) await guide.locator('.ro-repairs summary').click();
    install('codex');
    assert.ok(!calls().includes('codex --version'));
    await button(page, entry === 'reopen' ? '重新打开初始化引导' : 'Codex 复检').click();
    try {
      await waitFor('Codex received --version', () => calls().includes('codex --version'));
      await guide.locator('.ro-status').filter({ hasText: /正在检测/ }).waitFor();
      // Keep the executable blocked across renders. Include collapsed repair rows.
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
        assert.doesNotMatch(await guide.textContent(), /未检测到|暂无可选/);
        assert.deepEqual(await guide.locator('.ro-engine').evaluateAll(rs => rs.map(r => r.dataset.engine)), ids);
        assert.ok(await button(page, '下一步').isDisabled());
        assert.ok(await button(page, '稍后再说').isEnabled());
      }
      assert.equal(calls().includes('codex login status'), false);
    } finally {
      release();
    }
    if (fail) {
      await unavailable.waitFor();
      await guide.locator('[data-repair=codex]').getByText('程序异常').waitFor();
      await see(ids);
    } else {
      await guide.locator('.ro-summary').getByText(/已就绪：Codex/).waitFor();
      await see(['codex', ...ids]);
    }
    assert.equal(await button(page, '下一步').isEnabled(), !fail);
    assert.equal(calls().filter(line => line === 'codex --version').length, 1);
    assert.equal(calls().filter(line => line === 'codex login status').length, fail ? 0 : 1);
    await finish();
  });
}
