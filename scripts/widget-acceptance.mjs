#!/usr/bin/env node
// Manual acceptance of HTML widgets with a REAL coding-agent CLI in the REAL app (consumes your CLI quota: three turns).
//
//   npm run build
//   node --import ./tests/register-electron-stub.mjs scripts/widget-acceptance.mjs --cli codex|claude [--shots dir] [--keep]
//
// The app runs hidden on a throwaway Profile and repo, with your own CLI login. It checks what the mocked UI spec
// cannot: that the model finds the tools from the standing rules, writes a widget that runs without errors, receives
// what the person sends from it, and then edits that same widget and reads it back.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { addFolderViaUi, createCtx, dialogs, git, launchApp, waitFor } from '../tests/e2e-ui/support/harness.mjs';
import { initProfile } from '../tests/e2e-ui/support/profile.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const cli = option('cli', 'codex');
const shots = option('shots', '') && resolve(option('shots', ''));
const TURN_MS = 8 * 60_000;

const ctx = await createCtx(`widget-acceptance-${cli}`);
ctx.env = { ...process.env, AHA_E2E_HIDE_WINDOW: '1' };
delete ctx.env.ELECTRON_RUN_AS_NODE;
const repo = join(ctx.root, 'repo');
mkdirSync(repo);
writeFileSync(join(repo, 'README.md'), '# demo\n');
await git(ctx, ['init', '-b', 'main'], repo);
await initProfile(ctx.userData);

const results = [];
const check = (name, ok, detail = '') => {
  results.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};
const launch = await launchApp(ctx);
const { page } = launch;
const shot = async (name) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${cli}-${name}.png`) });
};
try {
  page.setDefaultTimeout(20_000);
  const native = dialogs(launch);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();
  await page.keyboard.press('ControlOrMeta+n');
  const modal = page.locator('.ncm');
  await modal.getByRole('tab', { name: '单 Agent 对话' }).click();
  await modal.getByRole('option', { name: cli === 'claude' ? /Claude/ : /Codex/ }).first().click({ timeout: 60_000 });
  await modal.getByRole('button', { name: /^(打开|创建|开始|新建)/ }).last().click();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.waitFor({ state: 'visible', timeout: 90_000 });

  const session = async () => (await page.evaluate(() => window.vibeMeet.agentSessions.list())).sessions[0];
  const timeline = async (id) => page.evaluate((one) => window.vibeMeet.agentSessions.timeline({ id: one }), id);
  const turn = async (what, start) => {
    const before = (await session())?.id;
    await start();
    await waitFor(`${what} started`, async () => (await session())?.status === 'running', { timeoutMs: 60_000 });
    await waitFor(`${what} ended`, async () => !['running', 'starting'].includes((await session())?.status), { timeoutMs: TURN_MS, intervalMs: 500 });
    const info = await session();
    if (info.error) throw new Error(`${what} failed: ${info.error}`);
    return before ?? info.id;
  };
  const say = (text) => async () => {
    await composer.click();
    await composer.fill(text);
    await page.keyboard.press('Enter');
  };
  const widgets = async () => (await page.evaluate((id) => window.vibeMeet.widgets.list({ sessionId: id }), (await session()).id)).value;

  await turn('make', say('帮我对比三种缓存方案：内存、Redis、SQLite。延迟（毫秒）0.1 / 1.2 / 3.5，每月成本（元）0 / 300 / 0，重启后数据还在：否 / 是 / 是。我要能看图对比，并且能在界面里选一个告诉你。不要改任何文件。'));
  await shot('1-made');
  const [made] = await widgets();
  check('made a widget on its own', made, made && `${made.name}, version ${made.latest}`);
  if (!made) throw new Error('no widget');
  check('it runs without errors', made.errors.length === 0, made.errors.map((one) => one.text.slice(0, 160)).join(' | '));

  if (shots) writeFileSync(join(shots, `${cli}.html`), (await page.evaluate((id) => window.vibeMeet.widgets.source({ id }), made.id)).value);

  const card = page.locator('.aha-widget').last();
  const bar = card.getByRole('group', { name: '组件请求发送' });
  const frame = card.frameLocator('iframe');
  // The model chooses its own controls: pick the SQLite one, then try the buttons until one asks to send.
  await card.scrollIntoViewIfNeeded();
  const sqlite = frame.locator('button, label, [role=radio], [role=button], option, input').filter({ hasText: 'SQLite' });
  if (await sqlite.count()) await sqlite.first().click().catch(() => {});
  // Its button may only turn on once the choice is saved.
  await page.waitForTimeout(1_000);
  const buttons = frame.locator('button:visible');
  for (let at = await buttons.count() - 1; at >= 0 && !await bar.count(); at -= 1) {
    if (await buttons.nth(at).isEnabled()) await buttons.nth(at).click({ timeout: 3_000 }).catch((error) => console.log(`[acceptance] click failed: ${error.message.slice(0, 1500)}`));
    await page.waitForTimeout(400);
  }
  await shot('2-ask');
  check('a click in it asks to send', await bar.count() === 1);
  await turn('choice', () => bar.getByRole('button', { name: '发送' }).click());
  await shot('3-answered');

  await turn('edit', say('在刚才的组件最上面加一行字“只看单机场景”，别的都不变。改完用工具在打开的窗口里读一下页面文字，确认它显示出来了，再告诉我结果。'));
  await shot('4-edited');
  const [edited, ...others] = await widgets();
  check('edited the same widget', edited.id === made.id && edited.latest > made.latest && !others.length, `version ${edited.latest}, ${others.length} others`);
  check('the edit runs without errors', edited.errors.length === 0, edited.errors.map((one) => one.text.slice(0, 160)).join(' | '));
  check('the new line is on screen', await page.locator('.aha-widget').last().frameLocator('iframe').getByText('只看单机场景').count() > 0);
  const tools = JSON.stringify(await timeline(edited.sessionId)).match(/Widget(?:Make|Edit|Read|State|Run)/g) ?? [];
  console.log(`[acceptance] tools named in the timeline: ${[...new Set(tools)].join(', ')}`);
  check('ran code in the open window', tools.includes('WidgetRun'));
} catch (error) {
  await shot('failure').catch(() => {});
  results.push(false);
  console.error(`[acceptance] ${error instanceof Error ? error.stack : error}`);
} finally {
  const { electronApp, child } = launch;
  const gone = new Promise((done) => { child.once('exit', done); });
  await electronApp.evaluate(({ app }) => { app.quit(); }).catch(() => {});
  await Promise.race([gone, new Promise((done) => { setTimeout(done, 30_000); })]);
  if (args.includes('--keep')) console.log(`[acceptance] kept: ${ctx.root}`);
  else rmSync(ctx.root, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(results.every(Boolean) ? 0 : 1);
