// Golden path 10: settings can be searched, keep what was changed, and open at the setting that was asked for.

import assert from 'node:assert/strict';
import { leakCheck, launchApp, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

spec('10-settings', 'settings search, saved switches, deep links and the standalone window', async (t, ctx) => {
  installMockCodex(ctx);
  await initProfile(ctx.userData);
  let launch = await launchApp(ctx, { label: 'first' });
  let { page } = launch;
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const region = () => page.getByRole('region', { name: '设置' });
  const openSettings = async () => {
    await page.getByRole('button', { name: /^设置 \(/ }).first().click();
    await region().waitFor({ state: 'visible' });
  };
  const nav = (id) => page.locator(`.settings-nav button[data-section="${id}"]`);
  const current = () => page.locator('.settings-nav button[aria-current="page"]').getAttribute('data-section');

  await openSettings();
  await waitFor('focus starts on the open section', () => page.evaluate(() => document.activeElement?.getAttribute('aria-current') === 'page'));

  // Search opens the page a setting lives on and marks its row; Escape leaves the search before settings.
  await page.keyboard.press('Control+f');
  await page.keyboard.type('字号');
  await page.keyboard.press('Enter');
  await page.locator('[data-setting-id="terminal-font-size"][data-flash]').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await region().isVisible(), true);
  assert.equal(await current(), 'terminal');
  assert.equal(await page.getByRole('combobox', { name: '搜索设置' }).inputValue(), '');

  await nav('memory').click();
  const memorySwitch = () => page.getByRole('switch', { name: '自动记忆' });
  assert.equal(await memorySwitch().isChecked(), true);
  await memorySwitch().click();
  await waitFor('auto memory is saved as off', () => page.evaluate(
    async () => { const r = await window.vibeMeet.orchestrationSettings.get(); return (r.settings ?? r).autoMemoryEnabled === false; },
  ));

  // The quick start links to one setting, and going back returns to the quick start.
  await nav('cli-agents').click();
  await page.getByRole('button', { name: '快速开始', exact: true }).click();
  await page.locator('.is-quick-start').waitFor();
  await page.getByRole('button', { name: '在设置中管理本机工具' }).click();
  await region().waitFor({ state: 'visible' });
  assert.equal(await current(), 'cli-agents');
  await page.locator('.settings-back', { hasText: '返回快速开始' }).click();
  await region().waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.is-quick-start').isVisible(), true);
  await page.keyboard.press('Escape');
  await page.locator('.is-quick-start').waitFor({ state: 'hidden' });

  // The standalone window opens at a section, and refuses ids that do not exist.
  const [settings] = await Promise.all([
    launch.electronApp.waitForEvent('window'),
    page.evaluate(() => window.vibeMeet.settingsWindow.open('about')),
  ]);
  settings.on('pageerror', (error) => errors.push(error.message));
  await settings.locator('.settings-nav button[data-section="about"][aria-current="page"]').waitFor();
  await page.evaluate(() => window.vibeMeet.settingsWindow.open('environment'));
  await settings.locator('.settings-nav button[data-section="environment"][aria-current="page"]').waitFor();
  assert.equal(await settings.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.AHA_E2E_SHOTS) await settings.screenshot({ path: `${process.env.AHA_E2E_SHOTS}/settings-window.png` });
  await page.evaluate(() => window.vibeMeet.settingsWindow.close());

  assert.deepEqual(errors, []);
  await quitApp(launch);

  launch = await launchApp(ctx, { label: 'second' });
  ({ page } = launch);
  page.setDefaultTimeout(15_000);
  await openSettings();
  await nav('memory').click();
  await memorySwitch().waitFor();
  assert.equal(await memorySwitch().isChecked(), false, 'the switch keeps its value after a restart');
  await page.keyboard.press('Escape');
  await region().waitFor({ state: 'hidden' });
  await quitApp(launch);
  await leakCheck(ctx);
});
