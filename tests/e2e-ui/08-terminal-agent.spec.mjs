// A terminal-only CLI on the isolated PATH reports its working folder and waits for input.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, closeActiveTerminalTab, dialogs, expectMarkerLine, launchApp, leakCheck, quitApp, spec } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

spec('08-terminal-agent', 'a terminal-only agent opens in the chosen folder without consuming the chat draft', async (t, ctx) => {
  installMockCodex(ctx);
  const folder = join(ctx.root, 'tui-project');
  mkdirSync(folder);
  writeFileSync(join(folder, 'marker.txt'), 'TUI_FOLDER_OK\n');
  if (process.platform === 'win32') {
    writeFileSync(join(ctx.root, 'bin', 'gemini.cmd'), '@echo off\r\nif not exist marker.txt goto version\r\ntype marker.txt\r\nset /p reply=Ready\r\nexit /b\r\n:version\r\necho 1.0.0\r\n');
  } else {
    writeFileSync(join(ctx.root, 'bin', 'gemini'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit; fi\ncat marker.txt\nread reply\n', { mode: 0o755 });
  }
  await initProfile(ctx.userData);
  const app = await launchApp(ctx);
  const page = app.page;
  page.setDefaultTimeout(20_000);
  const native = dialogs(app);
  await native.nextOpenDialog({ filePaths: [folder] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'tui-project' }).waitFor();
  const newChat = page.locator('.terminal-workspace-sidebar').getByRole('button', { name: /^新建对话/ });
  await newChat.click();
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.fill('留在桌面会话里');
  await page.getByRole('button', { name: /当前 Agent/ }).click();
  const row = page.locator('[data-agent-id="gemini"]');
  await row.getByText('仅终端').waitFor();
  await row.getByRole('button', { name: /设为默认/ }).click();
  await row.locator('.alp-row-main').click();
  await expectMarkerLine(page, 'TUI_FOLDER_OK');
  await closeActiveTerminalTab(page);
  assert.equal(await composer.inputValue(), '留在桌面会话里');
  await newChat.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /选择工作文件夹.*tui-project/ }).waitFor();
  await dialog.getByRole('button', { name: '打开终端', exact: true }).click();
  await expectMarkerLine(page, 'TUI_FOLDER_OK');
  await closeActiveTerminalTab(page);
  await quitApp(app);
  await leakCheck(ctx);
});
