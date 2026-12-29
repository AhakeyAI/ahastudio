// Golden path 5: the diagnostics export writes a redacted bundle — a planted secret never reaches
// the logs or the export, the report itself does, and no database files are included.

import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addFolderViaUi,
  dialogs,
  git,
  launchApp,
  leakCheck,
  nonce,
  quitApp,
  spec,
  waitFor,
} from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

const SECRET = 'sk-ant-test-secret-0123456789abcdef';

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

spec('05-diagnostics-export-redacted', 'diagnostics export is redacted and database-free', async (t, ctx) => {
  const probe = `AHA_E2E_SECRET_PROBE_${nonce()}`;
  const project = join(ctx.root, 'project');
  const exportDir = join(ctx.root, 'export');
  mkdirSync(project, { recursive: true });
  mkdirSync(exportDir, { recursive: true });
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

  // Plant the secret through a real reported error: the same storage fault as path 4.
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const panel = page.locator('.workspace-right-panel');
  await panel.waitFor({ state: 'visible' });
  await page.evaluate((message) => {
    const original = Storage.prototype.getItem;
    globalThis.__ahaE2eArm = { armed: true, original };
    Storage.prototype.getItem = function patchedGetItem(key) {
      if (globalThis.__ahaE2eArm.armed && key === 'aha.files.showHidden') throw new Error(message);
      return original.call(this, key);
    };
  }, `${probe} leaked key ${SECRET}`);
  // Same self-destroying click as path 4: the boundary unmounts the clicked tab's aside.
  await panel.getByRole('tab', { name: '文件' }).click({ timeout: 10_000 }).catch(() => {});
  await page.locator('[role="alert"][data-boundary="workspace-right-panel"]').waitFor({ state: 'visible' });
  await page.evaluate(() => {
    globalThis.__ahaE2eArm.armed = false;
  });

  // The report reaches the log; the secret never does (redaction at write time).
  const logsDir = join(ctx.userData, 'runtime', 'logs');
  await waitFor('renderer-errors.log records the probe', async () => {
    try {
      return readFileSync(join(logsDir, 'renderer-errors.log'), 'utf8').includes(probe);
    } catch {
      return false;
    }
  }, { timeoutMs: 20_000 });
  for (const file of walk(logsDir)) {
    const bytes = readFileSync(file);
    assert.ok(!bytes.includes(SECRET), `no secret in ${file} (utf8)`);
    assert.ok(!bytes.includes(Buffer.from(SECRET, 'utf16le')), `no secret in ${file} (utf16le)`);
  }

  // Export through the real settings UI with the scripted destination folder.
  await dialogsApi.nextOpenDialog({ filePaths: [exportDir] });
  await page.getByRole('button', { name: /^设置 \(/ }).first().click();
  const settings = page.getByRole('region', { name: '设置' });
  await settings.waitFor({ state: 'visible' });
  await settings.getByRole('button', { name: '关于与诊断' }).click();
  await settings.getByRole('button', { name: '导出诊断包' }).click();
  await waitFor('export success toast', async () => {
    return (await page.getByText('诊断包已导出：已自动脱敏，不含 API Key 与数据库内容').count()) > 0;
  }, { timeoutMs: 30_000 });

  // The main-side calls: the export folder picker and the summary reveal (stubbed, no Explorer).
  const calls = await dialogsApi.calls();
  const picker = calls.filter((call) => call.kind === 'openDialog' && call.title === '选择诊断包导出位置');
  assert.equal(picker.length, 1, `exactly one export picker call: ${JSON.stringify(calls)}`);
  const reveal = calls.filter((call) => call.kind === 'showItemInFolder');
  assert.equal(reveal.length, 1, 'one showItemInFolder call');
  assert.ok(reveal[0].path.startsWith(exportDir), `revealed path inside the export dir: ${reveal[0].path}`);
  assert.ok(reveal[0].path.endsWith('summary.json'), `revealed path is summary.json: ${reveal[0].path}`);

  // The bundle layout and contents.
  const bundles = readdirSync(exportDir).filter((entry) => entry.startsWith('ahastudio-diagnostics-'));
  assert.equal(bundles.length, 1, `exactly one bundle in the export dir: ${bundles}`);
  const bundleDir = join(exportDir, bundles[0]);
  const summary = JSON.parse(readFileSync(join(bundleDir, 'summary.json'), 'utf8'));
  assert.ok(summary.app && summary.versions, 'summary.json has app and versions');
  JSON.parse(readFileSync(join(bundleDir, 'crash-dumps.json'), 'utf8'));
  const bundleLogs = join(bundleDir, 'logs');
  assert.ok(statSync(bundleLogs).isDirectory(), 'bundle has a logs directory');
  for (const required of ['renderer-errors.log', 'crash-breadcrumbs.jsonl']) {
    assert.ok(readdirSync(bundleLogs).includes(required), `bundle logs include ${required}`);
  }
  for (const file of walk(bundleDir)) {
    assert.ok(!/\.(db|sqlite|sqlite3)(-wal|-shm|-journal)?$/i.test(file), `no database file: ${file}`);
    const bytes = readFileSync(file);
    assert.ok(!bytes.includes(SECRET), `no secret in ${file} (utf8)`);
    assert.ok(!bytes.includes(Buffer.from(SECRET, 'utf16le')), `no secret in ${file} (utf16le)`);
  }
  // Positive control: the report itself is in the exported log, key stripped.
  assert.ok(
    readFileSync(join(bundleLogs, 'renderer-errors.log'), 'utf8').includes(probe),
    'exported renderer-errors.log keeps the probe record',
  );

  await quitApp(first);
  await leakCheck(ctx);
});
