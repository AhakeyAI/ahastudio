// Golden path 3: a plain folder workspace (not a git repo), switching between a terminal and a
// file preview on the main stage plus the embedded settings overlay — the terminal keeps its live
// xterm buffer across every switch, and no pageerror / severe console.error is recorded.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addFolderViaUi,
  closeActiveTerminalTab,
  dialogs,
  expectMarkerLine,
  launchApp,
  leakCheck,
  nonce,
  openTerminalTab,
  quitApp,
  spec,
  terminalRows,
  typeInTerminal,
  waitFor,
} from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

// Severe console errors: everything not matched here fails the test. Empty on purpose — entries
// may only be added for a proven-benign, specific Chromium/Electron message.
const CONSOLE_ERROR_ALLOWLIST = [];

// Visible text of a plaintext preview lives as raw text inside pre.wrp-code-text (the
// .wrp-code-sizer spans are hidden measuring elements that also contain the text).
async function expectPreviewText(page, text) {
  await waitFor(`stage preview shows ${text}`, async () => {
    const texts = await page.locator('.wrp-stage-preview:visible .wrp-code-text').allInnerTexts();
    return texts.some((t) => t.includes(text));
  }, { timeoutMs: 20_000 });
}

function sessionRow(page, title) {
  return page.locator('.terminal-directory-session', { hasText: title }).first();
}

spec('03-tab-switch-and-keepalive', 'tab switching, settings overlay and terminal keep-alive', async (t, ctx) => {
  const previewNonce = `AHA_GOLDEN_PREVIEW_${nonce()}`;
  const keep1 = `AHA_GOLDEN_KEEPALIVE_${nonce()}`;
  const keep2 = `AHA_GOLDEN_KEEPALIVE2_${nonce()}`;
  const project = join(ctx.root, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'notes.md'), `# notes\n\n${previewNonce}\n`);

  await initProfile(ctx.userData);
  const first = await launchApp(ctx);
  const page = first.page;
  page.setDefaultTimeout(15_000);

  // Error collectors attach before any interaction.
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (CONSOLE_ERROR_ALLOWLIST.some((pattern) => pattern.test(text))) return;
    consoleErrors.push(`${text} @ ${message.location()?.url ?? ''}:${message.location()?.lineNumber ?? ''}`);
  });

  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });

  // Add the folder through the real UI.
  const dialogsApi = dialogs(first);
  await dialogsApi.nextOpenDialog({ filePaths: [project] });
  await dialogsApi.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await waitFor('project folder in sidebar', async () => {
    return (await page.locator('.terminal-directory-open').allTextContents()).some((text) => text.trim() === 'project');
  });

  // Terminal tab + first marker.
  await openTerminalTab(page);
  await typeInTerminal(page, `echo ${keep1}`);
  await expectMarkerLine(page, keep1);

  // Open notes.md through the right panel's Files tool, then onto the main stage.
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const panel = page.locator('.workspace-right-panel');
  await panel.waitFor({ state: 'visible' });
  await panel.getByRole('tab', { name: 'Files' }).click();
  const notesRow = panel.locator('.wrp-tree-row', { hasText: 'notes.md' }).first();
  await notesRow.waitFor({ state: 'visible', timeout: 20_000 });
  await notesRow.click();
  const panelPreview = panel.locator('.wrp-preview');
  await panelPreview.waitFor({ state: 'visible' });
  await panel.getByRole('button', { name: '在主舞台标签页中打开' }).click();
  const stagePreview = page.locator('.wrp-stage-preview');
  await stagePreview.waitFor({ state: 'visible' });
  await expectPreviewText(page, previewNonce);

  const selectWindow = async (title) => {
    await sessionRow(page, title).click();
  };
  const assertActive = async (title) => {
    await waitFor(`sidebar row "${title}" active`, async () => {
      const cls = await sessionRow(page, title).getAttribute('class');
      return cls?.includes('is-active');
    });
    // The window strip in this mode is a StageBackBar (back arrow + focused title), not a tablist,
    // so no aria-selected exists for folder windows; selection is proven by the sidebar active row
    // plus the pane visibility and buffer-content assertions below.
  };

  // The embedded settings overlay: open, assert, close, assert the previous tab is back.
  const settingsButton = page.getByRole('button', { name: /^设置 \(/ }).first();
  await settingsButton.click();
  await page.getByRole('region', { name: '设置' }).waitFor({ state: 'visible' });
  await page.locator('.settings-back').click();
  await page.getByRole('region', { name: '设置' }).waitFor({ state: 'hidden' });
  await assertActive('notes.md');

  // Three rounds of terminal ↔ preview ↔ settings.
  for (let round = 0; round < 3; round += 1) {
    await selectWindow('终端');
    await assertActive('终端');
    await page.locator('.xterm:visible').first().waitFor({ state: 'visible' });
    const rows = await terminalRows(page);
    assert.ok(rows.some((row) => row.trim() === keep1), `round ${round}: keep-alive line still rendered`);

    await selectWindow('notes.md');
    await assertActive('notes.md');
    await expectPreviewText(page, previewNonce);

    await settingsButton.click();
    await page.getByRole('region', { name: '设置' }).waitFor({ state: 'visible' });
    await page.locator('.settings-back').click();
    await page.getByRole('region', { name: '设置' }).waitFor({ state: 'hidden' });
    await assertActive('notes.md');
  }

  // Keep-alive proof: the same xterm buffer takes more input, nothing remounted or lost.
  await selectWindow('终端');
  await assertActive('终端');
  await typeInTerminal(page, `echo ${keep2}`);
  await expectMarkerLine(page, keep2);
  await expectMarkerLine(page, keep1);

  // No uncaught errors, no severe console errors.
  assert.deepEqual(pageErrors, [], 'no pageerror events');
  assert.deepEqual(consoleErrors, [], `no severe console.error messages:\n${consoleErrors.join('\n')}`);

  await selectWindow('终端');
  await closeActiveTerminalTab(page);
  await waitFor('terminal closed', async () => (await page.locator('.xterm').count()) === 0, { timeoutMs: 15_000 });
  await quitApp(first);
  await leakCheck(ctx);
});
