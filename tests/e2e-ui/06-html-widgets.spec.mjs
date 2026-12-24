// Golden path 6: HTML widgets in a real conversation (a stand-in Codex answers): pasted in, shown sandboxed, state
// kept across a relaunch, sending only after the person's own click, network off, errors, enlarge, source, mention, delete.

import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, REPO_ROOT, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

const HTML = `<!doctype html><meta charset="utf-8">
<style>button{font:inherit;padding:4px 10px}</style>
<p id="count">?</p><input id="note" aria-label="note">
<button id="add">加一</button> <form id="pick" style="display:inline"><button>用这个方案</button></form> <button id="fill">写进输入框</button> <button id="break">出错</button>
<form action="https://example.invalid/"><button>原样提交</button></form> <a href="https://example.invalid/">外链</a>
<script>
aha.state.watch((s) => { document.querySelector('#count').textContent = '次数 ' + (s.count ?? 0); });
document.querySelector('#add').onclick = () => aha.state.change((d) => { d.count = (d.count ?? 0) + 1; });
document.querySelector('#pick').onsubmit = (e) => { e.preventDefault(); aha.send({ choice: 'B', count: aha.state.value.count }).catch(() => {}); };
document.querySelector('#fill').onclick = () => aha.fill('请解释方案 B');
document.querySelector('#break').onclick = () => { throw new Error('widget broke'); };
</script>`;

/** A `codex` on the isolated PATH that speaks the app-server protocol from the shared mock. */
function installMockCodex(ctx) {
  const bin = join(ctx.root, 'bin');
  const entry = join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const trace = join(ctx.root, 'codex-trace.jsonl');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(join(bin, 'node_modules', '@openai', 'codex', 'package.json'), '{"name":"@openai/codex","version":"0.150.0","type":"module"}');
  writeFileSync(trace, '');
  const mock = pathToFileURL(join(REPO_ROOT, 'tests', 'fixtures', 'mock-codex-app-server.mjs')).href;
  writeFileSync(entry, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('codex-cli 0.150.0');
else if (args.includes('app-server')) { process.argv.splice(2, Infinity, 'normal', ${JSON.stringify(trace)}); await import(${JSON.stringify(mock)}); }
`);
  if (process.platform === 'win32') writeFileSync(join(bin, 'codex.cmd'), '@"node" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  else {
    writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
    chmodSync(join(bin, 'codex'), 0o755);
  }
  const key = process.platform === 'win32' ? 'Path' : 'PATH';
  ctx.env[key] = [bin, dirname(process.execPath), ctx.env[key]].join(delimiter);
  return () => readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

spec('06-html-widgets', 'widgets run sandboxed in a conversation and only the person sends', async (t, ctx) => {
  const turns = installMockCodex(ctx);
  const prompts = () => turns().filter((one) => one.method === 'turn/start').map((one) => JSON.stringify(one.params.input));
  const shot = async (page, name) => {
    if (!process.env.AHA_E2E_SHOTS) return;
    mkdirSync(process.env.AHA_E2E_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.AHA_E2E_SHOTS, `${name}.png`) });
  };
  const repo = join(ctx.root, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  await git(ctx, ['init', '-b', 'main'], repo);
  await initProfile(ctx.userData);

  const first = await launchApp(ctx, { label: 'first' });
  const page = first.page;
  page.setDefaultTimeout(15_000);
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
  const native = dialogs(first);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();

  await page.keyboard.press('ControlOrMeta+n');
  const modal = page.locator('.ncm');
  await modal.getByRole('tab', { name: '单 Agent 对话' }).click();
  await modal.getByRole('option', { name: /Codex/ }).first().click();
  await shot(page, '00-new');
  await modal.getByRole('button', { name: /^(打开|创建|开始|新建)/ }).last().click();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  const say = async (text) => {
    await composer.click();
    await composer.fill(text);
    await page.keyboard.press('Enter');
  };
  await say('hello');
  await page.getByText(/模拟输出 1/).first().waitFor({ timeout: 30_000 });

  await say('/widget');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('还没有组件', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: '粘贴 HTML 新建' }).click();
  await dialog.getByLabel('名称').fill('方案对比');
  await dialog.locator('textarea').fill(HTML);
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await dialog.locator('iframe').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  const card = page.locator('.aha-widget');
  const frame = card.frameLocator('iframe');
  const realm = async () => (await card.locator('iframe').elementHandle()).contentFrame();
  // A frame that just loaded can be on screen before the browser routes the mouse to it, and a click sent then is lost.
  const reachable = (button) => waitFor('the mouse reaches the widget', async () => {
    await page.mouse.move(0, 0);
    await button.hover();
    return button.evaluate((one) => one.matches(':hover'));
  });
  await frame.getByText('次数 0').waitFor();
  await shot(page, '01-card');
  assert.deepEqual(await (await realm()).evaluate(() => ({
    bridge: typeof window.vibeMeet, rtc: typeof window.RTCPeerConnection, node: typeof window.require, origin: self.origin,
  })), { bridge: 'undefined', rtc: 'undefined', node: 'undefined', origin: 'null' });
  assert.equal(await (await realm()).evaluate(() => fetch('https://example.invalid/').then(() => 'open', () => 'refused')), 'refused');

  // The blocked request shows as an error the person can open; allowing the network is their own second click.
  await card.getByRole('button', { name: /个错误/ }).click();
  await card.getByRole('group', { name: '允许联网' }).getByRole('button', { name: '允许', exact: true }).click();
  await card.getByText('可联网').waitFor();
  await frame.getByText('次数 0').waitFor();
  assert.equal(await card.getByRole('button', { name: /个错误/ }).count(), 0);
  const online = await card.locator('iframe').getAttribute('src');
  await card.getByRole('button', { name: '组件操作' }).click();
  await page.getByRole('menuitem', { name: '不再允许联网' }).click();
  await card.getByText('可联网').waitFor({ state: 'hidden' });
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  await waitFor('the widget loaded again', async () => (await card.locator('iframe').getAttribute('src')) !== online);
  await frame.getByText('次数 0').waitFor();
  await reachable(frame.getByRole('button', { name: '加一' }));

  await frame.getByRole('button', { name: '加一' }).click();
  await frame.getByText('次数 1').waitFor();
  await frame.getByRole('button', { name: '加一' }).click();
  await frame.getByText('次数 2').waitFor();

  // A page script alone cannot ask; a click in the widget only opens the bar, and 不发 sends nothing.
  const before = prompts().length;
  const bar = card.getByRole('group', { name: '组件请求发送' });
  await composer.click();
  await (await realm()).evaluate(() => { void window.aha.send('unasked').catch(() => {}); });
  await page.waitForTimeout(300);
  assert.equal(await bar.count(), 0, 'no bar without the person in the widget');
  await frame.getByRole('button', { name: '用这个方案' }).click();
  await bar.getByText('choice', { exact: true }).waitFor();
  assert.deepEqual(await bar.locator('dd').allTextContents(), ['B', '2']);
  await shot(page, '02-ask');
  await bar.getByRole('button', { name: '不发' }).click();
  await bar.waitFor({ state: 'hidden' });
  assert.equal(prompts().length, before);
  await frame.getByRole('button', { name: '用这个方案' }).click();
  await bar.getByRole('button', { name: '发送' }).click();
  await waitFor('the value reached Codex as a turn', () => prompts().length === before + 1);
  assert.match(prompts().at(-1), /\[组件「方案对比」第 1 版发来\]/);
  assert.match(prompts().at(-1), /choice/);
  await page.getByText(/模拟输出 2/).first().waitFor({ timeout: 30_000 });
  assert.deepEqual(await page.locator('.asv-bubble dd').allTextContents(), ['B', '2'], 'the sent message reads as fields');

  await frame.getByRole('button', { name: '写进输入框' }).click();
  await waitFor('aha.fill reached the composer', async () => /请解释方案 B/.test(await composer.evaluate((one) => one.value ?? one.textContent)));
  assert.equal(prompts().length, before + 1, 'filling sends nothing');
  await composer.fill('');

  // A form or link that would leave the page leaves the widget standing.
  await frame.getByRole('button', { name: '原样提交' }).click();
  await frame.getByRole('link', { name: '外链' }).click();
  await page.waitForTimeout(300);
  await frame.getByText('次数 2').waitFor();
  await card.getByRole('button', { name: '1 个错误' }).waitFor();
  await frame.getByRole('button', { name: '出错' }).click();
  await card.getByRole('button', { name: '2 个错误' }).click();
  await card.getByText('widget broke', { exact: false }).waitFor();
  await shot(page, '03-error');

  // Enlarged: a second window with the same state; its source is one tab away.
  await card.getByRole('button', { name: '放大' }).click();
  const large = dialog.frameLocator('iframe');
  await large.getByText('次数 2').waitFor();
  await reachable(large.getByRole('button', { name: '加一' }));
  await large.getByRole('button', { name: '加一' }).click();
  await large.getByText('次数 3').waitFor();
  await shot(page, '04-enlarged');
  await dialog.getByText('源码', { exact: true }).click();
  await dialog.getByText("document.querySelector('#add').onclick", { exact: false }).waitFor();
  await dialog.getByRole('button', { name: '复制代码' }).focus();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await frame.getByText('次数 3').waitFor();

  await composer.click();
  await page.keyboard.type('@方案');
  await page.getByRole('option', { name: /方案对比/ }).waitFor();
  await shot(page, '05-mention');
  await page.keyboard.press('Enter');
  await page.keyboard.type(' 怎么样');
  await page.keyboard.press('Enter');
  await waitFor('the mention names the widget', () => /widget:w[0-9a-f]{12}.*怎么样/.test(prompts().at(-1)));
  await page.getByText(/模拟输出 3/).first().waitFor({ timeout: 30_000 });
  await quitApp(first);

  const second = await launchApp(ctx, { label: 'second' });
  const again = second.page;
  again.setDefaultTimeout(15_000);
  const restored = again.locator('.aha-widget');
  await restored.frameLocator('iframe').getByText('次数 3').waitFor({ timeout: 45_000 });
  await again.emulateMedia({ colorScheme: 'dark' });
  await waitFor('the widget follows the theme', () => restored.frameLocator('iframe').locator('html[data-theme=dark]').count());
  await again.waitForTimeout(300);
  await shot(again, '06-dark');
  await restored.getByRole('button', { name: '组件操作' }).click();
  await again.getByRole('menuitem', { name: '删除组件' }).click();
  await restored.getByRole('group', { name: '删除组件' }).getByRole('button', { name: '删除', exact: true }).click();
  await again.getByText('组件「方案对比」已删除').waitFor();
  await quitApp(second);
  await leakCheck(ctx);
});
