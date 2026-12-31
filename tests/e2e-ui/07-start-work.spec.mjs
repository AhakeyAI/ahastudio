// Golden path 7: starting work. 「新建对话」 opens the default agent at once and returns to a conversation still empty;
// 「新建 Workstream」 picks a template, then its name, models and autonomy, which the Orchestrator starts with together with the playbook.
// The pilots also ask what the work is for and look for the skill they go well with.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

spec('07-start-work', 'one click starts a conversation; a template starts a Workstream', async (t, ctx) => {
  const trace = installMockCodex(ctx);
  const threads = () => trace().filter((one) => one.method === 'thread/start');
  const prompts = () => trace().filter((one) => one.method === 'turn/start').map((one) => JSON.stringify(one.params.input));
  const repo = join(ctx.root, 'demo-app');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  await git(ctx, ['init', '-b', 'main'], repo);
  await git(ctx, ['add', '.'], repo);
  await git(ctx, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-m', 'init'], repo);
  await initProfile(ctx.userData);

  const app = await launchApp(ctx);
  const page = app.page;
  page.setDefaultTimeout(20_000);
  const shot = async (name) => {
    if (!process.env.AHA_E2E_SHOTS) return;
    mkdirSync(process.env.AHA_E2E_SHOTS, { recursive: true });
    await page.waitForTimeout(400);
    await page.screenshot({ path: join(process.env.AHA_E2E_SHOTS, `${name}.png`) });
  };
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
  const native = dialogs(app);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'demo-app' }).waitFor();
  await shot('01-landing');

  // Its styles must not wait for the lazily loaded activity center.
  assert.equal(await page.locator('.activity-entry').evaluate((node) => getComputedStyle(node).display), 'flex');

  // One click, no dialog, keyboard already in the composer.
  const sidebar = page.locator('.terminal-workspace-sidebar');
  const newChat = sidebar.getByRole('button', { name: /^新建对话/ });
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await newChat.click();
  await composer.waitFor({ state: 'visible', timeout: 30_000 });
  assert.equal(await page.getByRole('dialog').count(), 0);
  await waitFor('composer focused', () => composer.evaluate((node) => node.contains(document.activeElement)));
  const rows = sidebar.locator('.terminal-directory-session.is-two-line');
  await waitFor('first conversation thread started', () => threads().length > 0);
  await page.waitForTimeout(1_000);
  assert.equal(await rows.count(), 0, 'nothing is listed before the first message');
  await shot('02-new-chat');
  const opened = threads().length;
  await newChat.click();
  await page.waitForTimeout(1_000);
  assert.equal(threads().length, opened, 'an empty conversation is reused');
  await composer.click();
  await composer.fill('整理登录流程');
  await newChat.click();
  await page.waitForTimeout(1_000);
  assert.equal(await composer.inputValue(), '整理登录流程', 'its draft is still there');
  assert.equal(threads().length, opened);
  const other = join(ctx.root, 'another-folder');
  mkdirSync(other);
  await native.nextOpenDialog({ filePaths: [other] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await page.getByRole('button', { name: /选择工作文件夹.*demo-app/ }).click();
  await page.getByRole('menuitem', { name: /选择其他文件夹/ }).click();
  const changed = page.getByRole('button', { name: /选择工作文件夹.*another-folder/ });
  await changed.waitFor();
  assert.equal(await composer.inputValue(), '整理登录流程');
  await waitFor('switched folder thread started', () => threads().at(-1)?.params?.cwd === other);
  await changed.click();
  await page.getByRole('menuitem', { name: /demo-app/ }).click();
  await page.getByRole('button', { name: /选择工作文件夹.*demo-app/ }).waitFor();
  assert.equal(await composer.inputValue(), '整理登录流程');
  await waitFor('switched back folder thread started', () => threads().at(-1)?.params?.cwd === repo);
  await composer.click();
  await page.keyboard.press('Enter');
  await page.getByText(/模拟输出 1/).first().waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('.esas-row:visible').count(), 0);
  await rows.filter({ hasText: '整理登录流程' }).waitFor();
  await rows.filter({ hasText: 'main' }).first().waitFor();
  const used = threads().length;
  await newChat.click();
  await waitFor('a second conversation once the first was used', () => threads().length === used + 1);
  await waitFor('its composer', async () => (await composer.inputValue()) === '');
  assert.equal(await rows.count(), 1, 'only the conversation with a message is listed');
  await rows.first().click();
  await page.getByText(/模拟输出 1/).first().waitFor();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('option', { name: /新建对话/ }).waitFor();
  assert.equal(await page.getByRole('option', { name: /Codex 会话/ }).count(), 1, 'the palette leaves the blank one out too');
  await page.keyboard.press('Escape');
  await newChat.click();
  await waitFor('back in the blank one', async () => await page.getByText(/模拟输出 1/).filter({ visible: true }).count() === 0);
  assert.equal(threads().length, used + 1);

  // Starting one in another folder ends the blank one left behind, never the used one.
  const alive = () => page.evaluate(async () => (await window.vibeMeet.agentSessions.list()).sessions
    .filter((one) => one.status !== 'closed').map((one) => [one.title, one.cwd.split(/[\\\\/]/).at(-1)]).sort());
  for (const [index, folder] of ['another-folder', 'demo-app'].entries()) {
    await sidebar.locator('.terminal-directory-row', { hasText: folder }).hover();
    await sidebar.getByRole('button', { name: `在 ${folder} 新建对话` }).click();
    await waitFor(`a conversation in ${folder}`, () => threads().length === used + 2 + index);
    await waitFor('the blank one left behind ended', async () => JSON.stringify(await alive()) === JSON.stringify([['', folder], ['整理登录流程', 'demo-app']]));
  }
  assert.equal(await rows.count(), 1);

  // Template step: the role changes the cards, arrows move the pick.
  await sidebar.getByRole('button', { name: '新建 Workstream' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: /日常开发/ }).waitFor();
  assert.equal(await dialog.getByRole('radio').count(), 5);
  await shot('03-template-engineering');
  for (const [label, first] of [['通用', /通用工作/], ['数据', /日常数据/], ['产品', /日常产品/], ['设计', /日常设计/], ['安全', /日常安全/]]) {
    await dialog.getByRole('button', { name: /^角色：/ }).click();
    await page.getByRole('menuitemradio', { name: label }).click();
    await dialog.getByRole('radio', { name: first }).waitFor();
    await shot(`04-template-${label}`);
  }
  await dialog.getByRole('radio', { name: /日常安全/ }).focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await dialog.getByRole('radio', { name: /漏洞发现与修复/ }).getAttribute('aria-checked'), 'true');
  await dialog.getByRole('button', { name: '继续' }).click();
  const name = dialog.getByRole('textbox', { name: '名称' });
  assert.equal(await name.inputValue(), '漏洞发现与修复');
  assert.equal(await name.evaluate((node) => document.activeElement === node && node.selectionEnd - node.selectionStart), 7, 'the name is ready to be replaced');
  await shot('05-setup');
  await dialog.getByRole('button', { name: '返回' }).click();
  assert.equal(await dialog.getByRole('radio', { name: /漏洞发现与修复/ }).getAttribute('aria-checked'), 'true');
  await dialog.getByRole('button', { name: '继续' }).click();
  await name.fill('上传接口安全检查');
  assert.match(await dialog.getByRole('button', { name: /^仓库/ }).innerText(), /demo-app/);

  // The coordinator's model carries over to the agents until they get their own.
  const agentModel = dialog.getByRole('button', { name: /^子 Agent 模型/ });
  await dialog.getByRole('button', { name: /^协调者模型/ }).click();
  const models = page.getByRole('dialog', { name: '协调者模型' });
  await models.getByRole('button', { name: '模型', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Mock Large' }).click();
  await shot('06-model');
  // Escape goes to the model menu while it is still closing, and would leave the popover open.
  await page.getByRole('menu').waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await models.waitFor({ state: 'hidden' });
  assert.ok(await agentModel.isDisabled());
  assert.match(await agentModel.innerText(), /Mock Large/);
  await dialog.getByRole('checkbox', { name: /相同的模型/ }).uncheck();
  assert.match(await agentModel.innerText(), /由协调者决定/);
  await dialog.getByRole('checkbox', { name: /相同的模型/ }).check();
  const autonomy = dialog.getByRole('button', { name: /^自主程度/ });
  assert.match(await autonomy.innerText(), /标准/);
  await autonomy.click();
  await page.getByRole('menuitemradio', { name: /^高自治/ }).waitFor();
  await shot('07-autonomy-menu');
  await page.getByRole('menuitemradio', { name: /^高自治/ }).click();
  await shot('07-autonomy-high');
  await autonomy.click();
  await page.getByRole('menuitemradio', { name: /^标准/ }).click();
  await shot('07-setup-done');

  const before = threads().length;
  await dialog.getByRole('button', { name: '启动 Workstream' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  const started = await waitFor('the Orchestrator started', () => threads()[before]);
  assert.match(JSON.stringify(started), /漏洞发现与修复：工作方式/);
  assert.match(JSON.stringify(started), /不对线上系统或第三方服务发起攻击/);
  await sidebar.getByRole('region', { name: 'Workstreams' }).getByText('上传接口安全检查').waitFor();
  await waitFor('composer focused', () => composer.evaluate((node) => node.contains(document.activeElement)));
  const saved = await waitFor('Orchestrator autonomy ceiling synced', async () => {
    const state = await page.evaluate(async () => {
      const { snapshot } = await window.vibeMeet.workstream.snapshot({});
      const id = snapshot.activeWorkstreamId;
      const { autonomy, gitDeliveryConfig, gitDeliveryGoal } = snapshot.workstreams.find((one) => one.id === id);
      return {
        ceiling: autonomy.memberCeiling.permission.permissionMode, network: autonomy.memberCeiling.network,
        git: [gitDeliveryGoal, gitDeliveryConfig.allowedRemotes, gitDeliveryConfig.pushApproval],
        models: (await window.vibeMeet.workstream.agentModels({ workstreamId: id })).agentModels.override,
      };
    });
    return state.ceiling === 'auto' ? state : null;
  });
  assert.equal(saved.ceiling, 'auto');
  assert.equal(saved.network, true);
  assert.deepEqual(saved.git, ['push-branch', ['origin'], 'always']);
  assert.equal(saved.models.coordinator.model, saved.models.task.model);
  assert.equal(started.params.model, saved.models.coordinator.model, 'the Orchestrator was started on the picked model');
  await composer.click();
  await composer.fill('检查上传接口有没有漏洞');
  await page.keyboard.press('Enter');
  await waitFor('the first message reached the Orchestrator', () => prompts().some((text) => text.includes('检查上传接口有没有漏洞')));
  await shot('08-workstream');

  const docs = await page.evaluate(async () => {
    const { snapshot } = await window.vibeMeet.workstream.snapshot({});
    const res = await window.vibeMeet.workstream.readDoc({ workstreamId: snapshot.activeWorkstreamId, path: 'setup-notes/playbook.md' });
    return res.text;
  });
  assert.match(docs, /怎样算完成/);

  // A template with questions: the answers and the skill reach the Orchestrator, blank ones become its first question.
  const skillFile = join(ctx.root, 'home', '.codex', 'skills', 'autoresearch', 'SKILL.md');
  const openTemplate = async (role, title) => {
    await sidebar.getByRole('button', { name: '新建 Workstream' }).first().click();
    await dialog.getByRole('button', { name: /^角色：/ }).click();
    await page.getByRole('menuitemradio', { name: role }).click();
    await dialog.getByRole('radio', { name: title }).click();
    await dialog.getByRole('button', { name: '继续' }).click();
  };
  await openTemplate('工程', /自动化实验/);
  await dialog.getByText('没有找到 autoresearch skill，会按模板自带的步骤进行。').waitFor();
  assert.equal(await dialog.getByRole('checkbox', { name: /autoresearch/ }).count(), 0);
  await shot('09-experiments-no-skill');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  mkdirSync(join(skillFile, '..'), { recursive: true });
  writeFileSync(skillFile, '---\nname: autoresearch\ndescription: test\n---\n');
  await openTemplate('工程', /自动化实验/);
  const metric = dialog.getByRole('textbox', { name: /想优化什么指标/ });
  await metric.fill('长'.repeat(401));
  await dialog.getByRole('alert').filter({ hasText: '写得太长了' }).waitFor();
  assert.ok(await dialog.getByRole('button', { name: '启动 Workstream' }).isDisabled());
  await metric.fill('构建时间降到 4 分钟以内');
  await dialog.getByRole('textbox', { name: /哪些不能变差/ }).fill('测试全部通过');
  // Looking at another template loses nothing.
  await dialog.getByRole('button', { name: '返回' }).click();
  await dialog.getByRole('radio', { name: /日常开发/ }).click();
  await dialog.getByRole('button', { name: '继续' }).click();
  assert.equal(await dialog.getByRole('textbox').count(), 1, 'other templates ask nothing');
  await dialog.getByRole('button', { name: '返回' }).click();
  await dialog.getByRole('radio', { name: /自动化实验/ }).click();
  await dialog.getByRole('button', { name: '继续' }).click();
  assert.equal(await metric.inputValue(), '构建时间降到 4 分钟以内');
  assert.ok(await dialog.getByRole('checkbox', { name: '使用 autoresearch skill' }).isChecked());
  await shot('10-experiments');
  const known = threads().length;
  await dialog.getByRole('button', { name: '启动 Workstream' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  const experiments = JSON.stringify(await waitFor('the second Orchestrator started', () => threads()[known]));
  assert.match(experiments, /想优化什么指标，目标是多少？构建时间降到 4 分钟以内/);
  assert.match(experiments, /协调者开工前先问我：用什么命令或方法测量？/);
  assert.match(experiments, /先加载 autoresearch skill/);
  assert.match(experiments, /不能变差的地方也测过/, 'the playbook arrives whole');
  const goal = await page.evaluate(async () => {
    const { snapshot } = await window.vibeMeet.workstream.snapshot({});
    const { objective } = await window.vibeMeet.workstream.objective({ workstreamId: snapshot.activeWorkstreamId });
    return [snapshot.workstreams.find((one) => one.id === snapshot.activeWorkstreamId).goal, objective.objective];
  });
  assert.deepEqual(goal, ['构建时间降到 4 分钟以内', null], 'the goal is set and nothing pushes it on');

  await openTemplate('通用', /^研究/);
  await dialog.getByRole('textbox', { name: /想回答什么问题/ }).waitFor();
  assert.equal(await dialog.getByText(/skill/).count(), 0);
  await shot('11-research');
  const beforeResearch = threads().length;
  await dialog.getByRole('button', { name: '启动 Workstream' }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  const research = JSON.stringify(await waitFor('the research Orchestrator started', () => threads()[beforeResearch]));
  assert.match(research, /协调者开工前先问我：想回答什么问题？结论用来做什么决定？/);

  // The other way in stays reachable with every tab open.
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('option', { name: /打开终端/ }).waitFor();
  await page.keyboard.press('Escape');
  await quitApp(app);
  await leakCheck(ctx);
});
