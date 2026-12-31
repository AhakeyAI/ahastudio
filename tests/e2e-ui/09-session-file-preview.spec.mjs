// Golden path 9: a file named in a conversation opens in the right panel at the line that was read.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

spec('09-session-file-preview', 'clicking a file in a conversation previews it at its line', async (t, ctx) => {
  installMockCodex(ctx);
  const shot = async (page, name) => {
    if (!process.env.AHA_E2E_SHOTS) return;
    mkdirSync(process.env.AHA_E2E_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.AHA_E2E_SHOTS, `${name}.png`) });
  };
  const repo = join(ctx.root, 'repo');
  const other = join(ctx.root, 'perf-auditor');
  for (const dir of [join(repo, 'src'), other]) mkdirSync(dir, { recursive: true });
  const lines = (name, count) => Array.from({ length: count }, (_, i) => `export const ${name}${i + 1} = ${i + 1};`).join('\n') + '\n';
  writeFileSync(join(repo, 'src', 'long.ts'), lines('long', 1200));
  // Past the default 256 KiB read: the asked line must still be shown.
  writeFileSync(join(repo, 'src', 'huge.ts'), Array.from({ length: 5000 }, (_, i) => `export const huge${i + 1} = '${'x'.repeat(80)}';`).join('\n'));
  writeFileSync(join(repo, 'src', 'short.ts'), lines('short', 40));
  writeFileSync(join(repo, 'logo.bin'), Buffer.from([0, 1, 2, 0]));
  writeFileSync(join(other, 'agent.ts'), lines('agent', 300));
  await git(ctx, ['init', '-b', 'main'], repo);
  await initProfile(ctx.userData);

  const launch = await launchApp(ctx, { label: 'first' });
  const { page } = launch;
  page.setDefaultTimeout(15_000);
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
  const native = dialogs(launch);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();
  await launch.electronApp.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openPath = async (path) => { globalThis.__opened.push(path); return ''; };
    shell.showItemInFolder = (path) => { globalThis.__opened.push(path); };
  });
  const external = () => launch.electronApp.evaluate(() => globalThis.__opened);

  await page.keyboard.press('ControlOrMeta+n');
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  const outside = join(other, 'agent.ts').replace(/\\/g, '/');
  writeFileSync(join(repo, 'plan.json'), JSON.stringify({
    commands: ["sed -n '600,640p' src/long.ts", 'cat src/short.ts', "sed -n '4000,4100p' src/huge.ts", `sed -n '150,200p' ${outside}`, 'cat logo.bin'],
    text: '看 [long.ts](src/long.ts:900) 就清楚了。',
  }));
  await composer.click();
  await composer.fill('READ_FILES:plan.json');
  await page.keyboard.press('Enter');
  const link = page.locator('.asv-md-link', { hasText: 'long.ts' });
  await link.waitFor({ timeout: 30_000 });
  const log = page.getByText(/^Explored/).first();
  if (!await page.locator('.asv-explore-target').first().isVisible()) await log.click();
  const row = (name) => page.locator('.asv-explore-target', { hasText: name });
  await row('long.ts').waitFor();
  await shot(page, '01-log');

  const panel = page.locator('.workspace-right-panel');
  const preview = panel.locator('.wrp-preview');
  // The marked line is on screen and is really that line of the file.
  const at = (file, line) => waitFor(`${file} at line ${line}`, () => preview.evaluate((root, asked) => {
    const mark = root.querySelector('.wrp-code-pick.is-focus');
    const scroller = root.querySelector('.wrp-preview-scroll');
    if (!mark || !scroller || root.querySelector('.wrp-preview-title strong')?.textContent !== asked.file) return false;
    const [m, s] = [mark.getBoundingClientRect(), scroller.getBoundingClientRect()];
    const text = root.querySelector('.wrp-code-text');
    const top = text.getBoundingClientRect().top;
    const pad = Number.parseFloat(getComputedStyle(text).paddingTop) || 0;
    const index = Math.round((m.top - top - pad) / m.height);
    const body = [...text.childNodes].filter((node) => !(node instanceof Element && node.classList.contains('wrp-code-sizer'))).map((node) => node.textContent).join('');
    return m.top >= s.top && m.bottom <= s.bottom && body.split('\n')[index]?.includes(`${asked.name}${asked.line} `);
  }, { file, line, name: file.replace('.ts', '') }));

  // First click: the panel is closed and has to mount before it can show anything.
  assert.equal(await panel.count(), 0);
  await row('long.ts').click();
  await at('long.ts', 600);
  await page.waitForTimeout(800);
  await at('long.ts', 600);
  assert.equal(await preview.locator('.wrp-preview-origin').count(), 0, 'a file of the shown folder needs no origin');
  await shot(page, '02-long');

  await row('short.ts').click();
  await preview.locator('.wrp-preview-title strong', { hasText: 'short.ts' }).waitFor();
  assert.equal(await preview.locator('.wrp-code-pick.is-focus').count(), 0);
  await link.click();
  await at('long.ts', 900);
  await row('long.ts').click();
  await at('long.ts', 600);
  await row('huge.ts').click();
  await at('huge.ts', 4000);
  await row('agent.ts').click();
  await at('agent.ts', 150);
  assert.equal(await preview.locator('.wrp-preview-origin').textContent(), 'perf-auditor');
  await shot(page, '03-agent');

  // Another tool of the panel hides it; the next click brings the files tool back.
  await panel.getByRole('tab', { name: '记忆' }).click();
  await preview.waitFor({ state: 'hidden' });
  await row('short.ts').click();
  await preview.locator('.wrp-preview-title strong', { hasText: 'short.ts' }).waitFor();
  await panel.locator('.wrp-tree-row, [role="treeitem"]', { hasText: 'logo.bin' }).first().click();
  await preview.locator('.wrp-preview-title strong', { hasText: 'logo.bin' }).waitFor();
  await row('short.ts').click();
  await preview.locator('.wrp-preview-title strong', { hasText: 'short.ts' }).waitFor();
  await preview.getByRole('button', { name: '关闭预览' }).click();
  await preview.waitFor({ state: 'hidden' });

  // The preview fills the height with the list to its right; the list can be hidden, per tab.
  const width = () => panel.evaluate((one) => Math.round(one.getBoundingClientRect().width));
  await waitFor('the panel went back to its width', async () => (await width()) === 360);
  await row('long.ts').click();
  await at('long.ts', 600);
  const boxes = () => panel.evaluate((one) => {
    const box = (selector) => { const r = one.querySelector(selector).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
    return { body: box('.wrp-body'), list: box('.wrp-main'), code: box('.wrp-preview-host') };
  });
  await waitFor('the panel grew for two columns', async () => (await width()) > 600);
  const beside = await boxes();
  assert.ok(beside.list.left >= beside.code.right - 3 && beside.list.width >= 200, JSON.stringify(beside));
  for (const edge of ['top', 'bottom']) assert.ok(Math.abs(beside.code[edge] - beside.body[edge]) <= 1, `code fills the ${edge}`);
  const handle = await panel.locator('.wrp-split-handle').boundingBox();
  await page.mouse.move(handle.x + 2, handle.y + 200);
  await page.mouse.down();
  await page.mouse.move(handle.x - 58, handle.y + 200, { steps: 4 });
  await page.mouse.up();
  await waitFor('dragging left widened the list', async () => Math.abs((await boxes()).list.width - beside.list.width - 60) <= 3);
  await preview.getByRole('button', { name: '隐藏文件列表' }).click();
  assert.equal(await panel.locator('.wrp-main').isVisible(), false);
  const alone = await boxes();
  assert.ok(Math.abs(alone.code.width - alone.body.width) <= 1, 'code takes the whole panel');
  await shot(page, '04-hidden');
  await row('short.ts').click();
  await preview.locator('.wrp-preview-title strong', { hasText: 'short.ts' }).waitFor();
  assert.equal(await panel.locator('.wrp-main').isVisible(), false, 'the choice stays for the next file');
  await panel.getByRole('tab', { name: '变更' }).click();
  await panel.locator('.wrp-changes').waitFor();
  await panel.locator('.wrp-file-main').first().click();
  await waitFor('a change sits left of its list', async () => { const b = await boxes(); return b.list.left >= b.code.right - 3 && b.list.width > 200; });
  await shot(page, '05-changes');
  await row('short.ts').click();
  await preview.getByRole('button', { name: '显示文件列表' }).click();
  await panel.locator('.wrp-tree').waitFor();
  await preview.getByRole('button', { name: '关闭预览' }).click();
  await preview.waitFor({ state: 'hidden' });

  assert.deepEqual(await external(), []);
  // Control+click opens a context menu on macOS instead of firing click, so use Meta there.
  await row('long.ts').click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] });
  await waitFor('Cmd/Ctrl + click went to the system', async () => (await external()).length === 1);
  await row('logo.bin').click();
  await waitFor('a binary file went to the system', async () => (await external()).length === 2);
  assert.equal(await preview.count(), 0);

  await quitApp(launch);
  await leakCheck(ctx);
});
