// Golden path 6: HTML widgets in a real conversation (a stand-in Codex answers): pasted in, shown sandboxed, state
// kept across a relaunch, sending only after the person's own click, network off, errors, enlarge, source, mention, delete.
// Then the panels of a Workstream: from a template, pasted and pinned from the conversation, reading the Workstream, relaunched.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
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

// A widget scrolled off screen draws no frames, so Playwright would wait forever for its buttons to settle; the person
// has to scroll to it first too. And a frame that just loaded can be on screen before the browser routes the mouse to it.
const reachable = (page, card, target) => waitFor('the mouse reaches the widget', async () => {
  await card.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  return target.hover({ timeout: 2_000 }).then(() => target.evaluate((one) => one.matches(':hover')), () => false);
});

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
  await reachable(page, card, frame.getByRole('button', { name: '加一' }));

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

  // The answer moved the conversation on, past the widget.
  await reachable(page, card, frame.getByRole('button', { name: '写进输入框' }));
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
  await reachable(page, dialog, large.getByRole('button', { name: '加一' }));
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
  // Late frames, as on a busy machine: text typed right after picking still lands behind the mention.
  await page.evaluate(() => {
    const frame = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => window.setTimeout(() => frame.call(window, callback), 60);
    window.restoreFrames = () => { window.requestAnimationFrame = frame; };
  });
  await page.keyboard.press('Enter');
  await page.keyboard.type(' 怎么样', { delay: 25 });
  await page.evaluate(() => window.restoreFrames());
  assert.match(await composer.inputValue(), /\)  怎么样$/, 'typed in order behind the mention');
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

const DOCS = `<!doctype html><meta charset="utf-8">
<p id="docs">没有读取权限</p><p id="body"></p><p id="escape"></p>
<script>
aha.workspace?.watch(({ docs }) => { document.querySelector('#docs').textContent = '文档：' + docs.map((doc) => doc.path).join('、'); });
aha.workspace?.readDoc('../../app-state.db').then(() => 'open', (error) => error.message).then((text) => { document.querySelector('#escape').textContent = '越界：' + text; });
window.read = (path) => aha.workspace.readDoc(path).then((doc) => { document.querySelector('#body').textContent = '正文：' + doc.content; });
</script>`;

spec('06-workstream-panel', 'a Workstream keeps its panels: template, pasted, pinned, read-only access and a relaunch', async (t, ctx) => {
  const turns = installMockCodex(ctx);
  const prompts = () => turns().filter((one) => one.method === 'turn/start').map((one) => JSON.stringify(one.params.input));
  const repo = join(ctx.root, 'demo-app');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  await git(ctx, ['init', '-b', 'main'], repo);
  await git(ctx, ['add', '.'], repo);
  await git(ctx, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init'], repo);
  await initProfile(ctx.userData);
  const shot = async (page, name) => {
    if (!process.env.AHA_E2E_SHOTS) return;
    mkdirSync(process.env.AHA_E2E_SHOTS, { recursive: true });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(process.env.AHA_E2E_SHOTS, `${name}.png`) });
  };

  const first = await launchApp(ctx, { label: 'first' });
  const page = first.page;
  page.setDefaultTimeout(20_000);
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
  const native = dialogs(first);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'demo-app' }).waitFor();

  await page.locator('.terminal-workspace-sidebar').getByRole('button', { name: '新建 Workstream' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^角色：/ }).click();
  await page.getByRole('menuitemradio', { name: '产品' }).click();
  await dialog.getByRole('radio', { name: /功能发布/ }).click();
  await dialog.getByRole('button', { name: '继续' }).click();
  await dialog.getByRole('button', { name: '启动 Workstream' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.waitFor({ state: 'visible', timeout: 30_000 });

  // The template's panel is there, and its tab with it.
  const right = page.locator('.workspace-right-panel');
  // Ctrl on macOS too: this shortcut has no Cmd variant.
  if (!await right.isVisible()) await page.keyboard.press('Control+Shift+g');
  await right.getByRole('tab', { name: '面板' }).click();
  const panel = (name, root = right) => root.locator('.aha-widget.is-panel').filter({ hasText: name });
  const checklist = panel('发布检查');
  const list = checklist.frameLocator('iframe');
  await list.getByText('没有未完成的任务').waitFor();
  assert.deepEqual(await (await (await checklist.locator('iframe').elementHandle()).contentFrame()).evaluate(() => ({
    bridge: typeof window.vibeMeet, rtc: typeof window.RTCPeerConnection, origin: self.origin, workspace: Object.keys(window.aha.workspace).sort(),
  })), { bridge: 'undefined', rtc: 'undefined', origin: 'null', workspace: ['get', 'readDoc', 'watch'] });
  await reachable(page, checklist, list.locator('label').first());
  await list.getByText('验收标准逐条有证据').click();
  await list.getByText('1 / 5').waitFor();

  // Sending from the panel asks outside the frame and reaches the Orchestrator.
  const bar = checklist.getByRole('group', { name: '组件请求发送' });
  await list.getByRole('button', { name: '把未完成项发给协调者' }).click();
  await bar.getByText('以你的消息发给协调者？').waitFor();
  assert.equal(prompts().length, 0, 'nothing goes out before the person agrees');
  await shot(page, '10-panel-send');
  await bar.getByRole('button', { name: '发送' }).click();
  await waitFor('the Orchestrator got the value', () => prompts().some((text) => /\[组件「发布检查」第 1 版发来\]/.test(text) && text.includes('写清回退方法')));
  await page.getByText(/模拟输出 1/).first().waitFor({ timeout: 30_000 });

  // Pasted by the person: reads nothing until they let it.
  await right.getByRole('button', { name: '新建' }).click();
  await dialog.getByLabel('名称').fill('文档清单');
  await dialog.locator('textarea').fill(DOCS);
  assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const docs = panel('文档清单');
  const docsFrame = docs.frameLocator('iframe');
  await docsFrame.getByText('没有读取权限').waitFor();
  await docs.getByRole('button', { name: '组件操作' }).click();
  await page.getByRole('menuitem', { name: '允许读取工作区' }).click();
  await docsFrame.getByText('setup-notes/playbook.md').waitFor();
  await docsFrame.getByText('越界：aha.workspace.readDoc: only a relative path inside the Shared Space can be read').waitFor();
  await page.evaluate(async () => {
    const { snapshot } = await window.vibeMeet.workstream.snapshot({});
    await window.vibeMeet.workstream.writeDoc({ workstreamId: snapshot.activeWorkstreamId, path: 'plan.md', text: '先灰度' });
  });
  await docsFrame.getByText('plan.md').waitFor();
  await (await (await docs.locator('iframe').elementHandle()).contentFrame()).evaluate(() => window.read('plan.md'));
  await docsFrame.getByText('正文：先灰度').waitFor();

  // One of the conversation's own widgets becomes a panel, with the state it has; both windows then share it.
  await composer.click();
  await composer.fill('/widget');
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: '粘贴 HTML 新建' }).click();
  await dialog.getByLabel('名称').fill('计数');
  await dialog.locator('textarea').fill(HTML);
  await dialog.getByRole('button', { name: '创建', exact: true }).click();
  await dialog.locator('iframe').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  const card = page.locator('.asv-scroll .aha-widget').filter({ hasText: '计数' });
  const inline = card.frameLocator('iframe');
  const add = async (root, frame) => {
    const button = frame.getByRole('button', { name: '加一' });
    await reachable(page, root, button);
    await button.click();
  };
  await inline.getByText('次数 0').waitFor();
  await add(card, inline);
  await inline.getByText('次数 1').waitFor();
  await card.getByRole('button', { name: '固定到 Workstream' }).click();
  const counter = panel('计数');
  const pinned = counter.frameLocator('iframe');
  await pinned.getByText('次数 1').waitFor();
  await add(counter, pinned);
  await pinned.getByText('次数 2').waitFor();
  await inline.getByText('次数 2').waitFor();
  assert.deepEqual(await page.evaluate(async () => {
    const { snapshot } = await window.vibeMeet.workstream.snapshot({});
    const { value } = await window.vibeMeet.widgets.list({ workstreamId: snapshot.activeWorkstreamId });
    return value.map((one) => [one.name, one.pinned, one.workspaceRead, one.network]);
  }), [['发布检查', true, true, false], ['文档清单', true, true, false], ['计数', true, false, false]]);
  await shot(page, '11-panel');
  await quitApp(first);

  const second = await launchApp(ctx, { label: 'second' });
  const again = second.page;
  again.setDefaultTimeout(20_000);
  const restored = again.locator('.workspace-right-panel');
  await restored.getByRole('tab', { name: '面板' }).click({ timeout: 45_000 });
  await panel('发布检查', restored).frameLocator('iframe').getByText('1 / 5').waitFor();
  await panel('文档清单', restored).frameLocator('iframe').getByText('plan.md').waitFor();
  await panel('计数', restored).frameLocator('iframe').getByText('次数 2').waitFor();
  await again.emulateMedia({ colorScheme: 'dark' });
  await waitFor('the panel follows the theme', () => panel('发布检查', restored).frameLocator('iframe').locator('html[data-theme=dark]').count());
  await shot(again, '12-panel-dark');

  // Folding unloads it; unpinning only takes it out of the open ones; deleting is the person's second click.
  await restored.getByRole('button', { name: '收起「发布检查」' }).click();
  await panel('发布检查', restored).locator('iframe').waitFor({ state: 'detached' });
  await panel('计数', restored).getByRole('button', { name: '取消固定' }).click();
  await panel('计数', restored).waitFor({ state: 'detached' });
  await restored.getByRole('button', { name: '未固定 1 个' }).click();
  await panel('计数', restored).getByRole('button', { name: '固定到 Workstream' }).click();
  await panel('计数', restored).frameLocator('iframe').getByText('次数 2').waitFor();
  await panel('文档清单', restored).getByRole('button', { name: '组件操作' }).click();
  await again.getByRole('menuitem', { name: '不再允许读取工作区' }).click();
  await panel('文档清单', restored).frameLocator('iframe').getByText('没有读取权限').waitFor();
  await panel('文档清单', restored).getByRole('button', { name: '组件操作' }).click();
  await again.getByRole('menuitem', { name: '删除组件' }).click();
  await panel('文档清单', restored).getByRole('group', { name: '删除组件' }).getByRole('button', { name: '删除', exact: true }).click();
  await panel('文档清单', restored).waitFor({ state: 'detached' });

  // With the last one gone, an idea goes into the Orchestrator's message box and nothing is sent.
  for (const name of ['发布检查', '计数']) {
    await panel(name, restored).getByRole('button', { name: '组件操作' }).click();
    await again.getByRole('menuitem', { name: '删除组件' }).click();
    await panel(name, restored).getByRole('group', { name: '删除组件' }).getByRole('button', { name: '删除', exact: true }).click();
    await panel(name, restored).waitFor({ state: 'detached' });
  }
  const sent = prompts().length;
  await restored.getByRole('button', { name: /^验收清单/ }).click();
  await again.getByRole('textbox', { name: '消息', exact: true }).filter({ hasText: '可以勾选的清单' }).waitFor();
  assert.equal(prompts().length, sent, 'the person still sends it');
  await quitApp(second);
  await leakCheck(ctx);
});
