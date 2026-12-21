// Golden path 1: first start, a real terminal through the UI, graceful quit, and the second launch
// reconnecting to the same live session kept alive by the terminal daemon.

import assert from 'node:assert/strict';
import {
  closeActiveTerminalTab,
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
import { listRootProcesses } from './support/processes.mjs';

spec('01-first-start-and-terminal', 'first start, terminal echo, daemon persistence and reconnect', async (t, ctx) => {
  const marker1 = `AHA_GOLDEN_TERMINAL_OK_${nonce()}`;
  const marker2 = `AHA_GOLDEN_RECONNECT_OK_${nonce()}`;

  await initProfile(ctx.userData);

  // Launch 1: create a terminal through the real UI and prove the shell round-trips.
  const first = await launchApp(ctx, { label: 'first' });
  const page1 = first.page;
  await page1.locator('.stage-tab-bar, .wl, .local-terminal-workspace').first().waitFor({ state: 'visible', timeout: 30_000 });
  await openTerminalTab(page1);
  await typeInTerminal(page1, `echo ${marker1}`);
  await expectMarkerLine(page1, marker1);
  await quitApp(first);

  // The terminal daemon keeps the session alive after the app exits — real persistence proof.
  await waitFor('terminal daemon still running after app quit', async () => {
    const rows = await listRootProcesses(ctx.root);
    return rows.some((row) => (row.cmdline ?? '').includes('terminal-daemon'));
  }, { timeoutMs: 15_000 });

  // Launch 2 on the same userData: the terminal tab returns by itself with the first marker.
  const second = await launchApp(ctx, { label: 'second' });
  const page2 = second.page;
  await waitFor('restored terminal tab after relaunch', async () => {
    const rows = await terminalRows(page2);
    return rows.some((row) => row.trim() === marker1);
  }, { timeoutMs: 45_000 });

  // Live reconnect proof: a second echo lands in the same buffer, next to the first marker.
  await typeInTerminal(page2, `echo ${marker2}`);
  await expectMarkerLine(page2, marker2);
  const rows = await terminalRows(page2);
  assert.ok(rows.some((row) => row.trim() === marker1), 'first marker still rendered after reconnect');

  // Close the terminal through the UI so the daemon goes idle and exits by itself.
  await closeActiveTerminalTab(page2);
  await waitFor('xterm gone after the terminal close', async () => {
    return (await page2.locator('.xterm').count()) === 0;
  }, { timeoutMs: 15_000 });
  await quitApp(second);
  await leakCheck(ctx);
});
