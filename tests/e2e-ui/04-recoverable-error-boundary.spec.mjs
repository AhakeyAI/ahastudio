// Golden path 4: a render-time storage fault inside the right panel's Files tool is contained by
// the workspace-right-panel RecoverableErrorBoundary — the rest of the window keeps working, the
// error lands in the on-disk diagnostics, and 「重试」 recovers the panel.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addFolderViaUi,
  closeActiveTerminalTab,
  dialogs,
  expectMarkerLine,
  git,
  launchApp,
  leakCheck,
  nonce,
  openTerminalTab,
  quitApp,
  spec,
  typeInTerminal,
  waitFor,
} from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec('04-recoverable-error-boundary', 'right-panel boundary contains a render fault and recovers', async (t, ctx) => {
  const boundaryNonce = `AHA_E2E_BOUNDARY_${nonce()}`;
  const isolated = `AHA_GOLDEN_ISOLATED_${nonce()}`;
  const project = join(ctx.root, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'hello.txt'), 'hello\n');
  // A git repo: for plain folders the panel auto-switches changes to files once the git
  // status resolves, which would mount the Files panel before the armed fault is in place.
  await git(ctx, ['init', '-b', 'main'], project);
  await git(ctx, ['add', '-A'], project);
  await git(ctx, ['-c', 'user.name=Aha E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-m', 'chore: initial'], project);

  await initProfile(ctx.userData);
  const first = await launchApp(ctx);
  const page = first.page;
  page.setDefaultTimeout(15_000);
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });

  const dialogsApi = dialogs(first);
  await dialogsApi.nextOpenDialog({ filePaths: [project] });
  await dialogsApi.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await waitFor('project folder in sidebar', async () => {
    return (await page.locator('.terminal-directory-open').allTextContents()).some((text) => text.trim() === 'project');
  });

  // The right panel's tool strip needs an open stage window, so the terminal comes first.
  await openTerminalTab(page);

  // Open the right panel on a tool other than Files: the Files panel must not be mounted yet.
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const panel = page.locator('.workspace-right-panel');
  await panel.waitFor({ state: 'visible' });
  assert.equal(await panel.locator('.wrp-files').count(), 0, 'Files panel not mounted yet');

  // Arm the storage fault: only the Files panel's render-time read throws.
  await page.evaluate((marker) => {
    const original = Storage.prototype.getItem;
    globalThis.__ahaE2eArm = { armed: true, original };
    Storage.prototype.getItem = function patchedGetItem(key) {
      if (globalThis.__ahaE2eArm.armed && key === 'aha.files.showHidden') throw new Error(marker);
      return original.call(this, key);
    };
  }, `AHA_E2E_BOUNDARY_TEST ${boundaryNonce}`);

  // Prove the patch is live in the app's realm before relying on it.
  const armedProbe = await page.evaluate(() => {
    try {
      localStorage.getItem('aha.files.showHidden');
      return 'not-armed';
    } catch {
      return 'armed';
    }
  });
  assert.equal(armedProbe, 'armed', 'storage fault is armed in the app realm');

  // Switching to the Files tool mounts the panel, which throws during render. The boundary then
  // unmounts the whole aside — including the clicked tab — so playwright's click retry loop may
  // never settle; the fallback wait below is the real synchronization.
  await panel.getByRole('tab', { name: 'Files' }).click({ timeout: 10_000 }).catch(() => {});
  // The boundary wraps the whole right-panel aside, so the fallback replaces it rather than
  // rendering inside it.
  const fallback = page.locator('[role="alert"][data-boundary="workspace-right-panel"]');
  await fallback.waitFor({ state: 'visible' });
  assert.ok((await fallback.locator('.recoverable-error-title').textContent()).includes('右侧面板出现了问题'));
  assert.ok((await fallback.locator('.recoverable-error-message').textContent()).includes(boundaryNonce), 'fallback message has the nonce');
  for (const label of ['重试', '导出诊断包']) {
    const button = fallback.getByRole('button', { name: label });
    await button.waitFor({ state: 'visible' });
    assert.ok(await button.isEnabled(), `${label} enabled`);
  }
  assert.equal(await page.locator('.app-error-screen').count(), 0, 'whole-app fallback not shown');

  // The rest of the window still works: sidebar toggles closed and open with its folder row.
  const folderRow = page.locator('.terminal-directory-open').first();
  await page.getByRole('button', { name: /收起侧栏/ }).click();
  await folderRow.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /展开侧栏/ }).click();
  await folderRow.waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-boundary="workspace-sidebar"]').count(), 0, 'sidebar boundary unaffected');

  // The main stage still works: the terminal runs a command.
  await typeInTerminal(page, `echo ${isolated}`);
  await expectMarkerLine(page, isolated);

  // On-disk diagnostics: the logger batches writes, so poll with a deadline.
  const logsDir = join(ctx.userData, 'runtime', 'logs');
  await waitFor('renderer-errors.log records the boundary error', async () => {
    try {
      const text = readFileSync(join(logsDir, 'renderer-errors.log'), 'utf8');
      return text.includes('boundary:workspace-right-panel') && text.includes(boundaryNonce);
    } catch {
      return false;
    }
  }, { timeoutMs: 20_000 });
  await waitFor('crash-breadcrumbs.jsonl records the renderer-error', async () => {
    try {
      const lines = readFileSync(join(logsDir, 'crash-breadcrumbs.jsonl'), 'utf8').split('\n').filter(Boolean);
      return lines.some((line) => {
        try {
          const entry = JSON.parse(line);
          return entry.kind === 'renderer-error' && entry.detail?.boundaryId === 'workspace-right-panel';
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  }, { timeoutMs: 20_000 });

  // Recovery: disarm, click 重试, the Files panel lists hello.txt.
  await page.evaluate(() => {
    globalThis.__ahaE2eArm.armed = false;
  });
  await fallback.getByRole('button', { name: '重试' }).click();
  await fallback.waitFor({ state: 'hidden' });
  await waitFor('Files panel lists hello.txt', async () => {
    return (await panel.locator('.wrp-files .wrp-tree-row').allTextContents()).some((text) => text.includes('hello.txt'));
  }, { timeoutMs: 15_000 });

  await closeActiveTerminalTab(page);
  await waitFor('terminal closed', async () => (await page.locator('.xterm').count()) === 0, { timeoutMs: 15_000 });
  await quitApp(first);
  await leakCheck(ctx);
});
