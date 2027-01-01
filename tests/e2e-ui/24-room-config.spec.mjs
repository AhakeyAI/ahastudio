import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

import { installRoomProviders } from './support/room-config-fixture.mjs';
const long = process.env.AHA_R9_LONG === '1';
test('R9 approvals on a real room turn and driver, concurrent member editing and replay guards',
  { timeout: long ? 560000 : 150000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX executable stand-ins');
    const ctx = await createCtx('24-room-config');
    const events = installRoomProviders(ctx);
    const cwd = join(ctx.root, 'synthetic');
    mkdirSync(cwd);
    await initProfile(ctx.userData);
    const dir = process.env.AHA_ROOM_SHOTS;
    if (dir) mkdirSync(dir, { recursive: true });
    let app;
    try {
      app = await launchApp(ctx, { roomShell: true });
      const { page } = app;
      page.setDefaultTimeout(18000);
      const button = name => page.getByRole('button', { name, exact: true });
      const shot = async name => { if (dir) await page.screenshot({ path: join(dir, name + '.png') }); };
      await page.evaluate(() => window.vibeMeet.artifacts.onRoom(({ instanceId, state }) => {
        if (state.model) window.currentRoom = { instanceId, ...state };
      }));
      await dialogs(app).nextOpenDialog({ filePaths: [cwd] });
      await button('新建项目').click();
      const initial = page.locator('.rc-initial .room-config-trigger');
      await page.locator('.rc-initial .room-config-trigger[data-provider="codex"]').waitFor();
      assert.equal(await initial.getAttribute('data-provider'), 'codex');
      assert.equal(await initial.getAttribute('data-permission'), 'auto');
      await shot('create');
      await initial.click();
      const tier = async value => {
        await page.locator('.rc-permission').click();
        assert.deepEqual(await page.locator('.rc-tiers [data-tier]').allTextContents(),['请求批准','替我批准','完全访问']);
        assert.ok(await page.getByText('项目目录外的文件修改不受通用快照与版本回滚保护',{exact:true}).isVisible());
        await page.locator('[data-tier="' + value + '"]').click();
        assert.equal(await page.locator('.rc-tiers').count(),0);
        assert.equal(await page.locator('.rc-permission').getAttribute('data-current'),value);
        assert.ok(await page.locator('.rc-search').isVisible());
      };
      await tier('ask');
      await button('应用').click();
      await page.locator('.room-config-menu').waitFor({state:'hidden'});
      await button('确认创建项目').click();
      const trigger = page.locator('#composeBar .room-config-trigger');
      await trigger.waitFor();
      assert.equal(await trigger.getAttribute('data-permission'), 'ask');
      const ask = async text => {
        await page.fill('#question', text);
        await page.press('#question', 'Enter');
      };
      const finish = async text => page.waitForFunction(text => !window.currentRoom.dock.busy &&
        window.currentRoom.rows.some(row => row.text.includes('已完成 ' + text)), text);
      const ceiling = async value => {
        const actual = await page.evaluate(async () => {
          const {snapshot} = await window.vibeMeet.workstream.snapshot();
          return snapshot.workstreams.find(w=>w.id===snapshot.activeWorkstreamId).autonomy.memberCeiling;
        });
        console.log('R6a',JSON.stringify(actual));
        assert.equal(actual.permission.permissionMode,value);
        assert.equal(actual.permission.readOnly,false);
      };
      await ask('ASK_DENY');
      await button('拒绝').waitFor();
      await ceiling('ask');
      const started = Date.now();
      const pending = await page.evaluate(() => window.currentRoom.approvals.pending[0].approvalId);
      const respond = (member, requestId, instanceId) => page.evaluate(({ member, requestId, instanceId }) =>
        window.vibeMeet.artifacts.roomAction({ instanceId: instanceId ?? window.currentRoom.instanceId,
          op: 'respondApproval', value: { member, requestId, allow: true } }), { member, requestId, instanceId });
      assert.equal((await respond('dev', pending)).ok, false);
      assert.equal((await respond('main', pending, '00000000-0000-4000-a000-000000000000')).ok, false);
      await page.fill('[aria-label="拒绝原因"]', '仅核对，不运行命令');
      await shot('approval');
      assert.match(await page.locator('.room-approval').innerText(), /printf synthetic/);
      await page.fill('#question', '@阿澈 看配色，@小屿 看性能');
      assert.match(await trigger.getAttribute('aria-label'), /小屿/);
      await page.press('#question', 'Home');
      await page.locator('#question').evaluate(el => { el.setSelectionRange(3,3); el.dispatchEvent(new Event('select',{bubbles:true})); });
      await page.waitForFunction(() => document.querySelector('#composeBar .room-config-trigger').ariaLabel.includes('阿澈'));
      await page.press('#question', 'End');
      await page.locator('#question').evaluate(el => { el.setSelectionRange(el.value.length,el.value.length); el.dispatchEvent(new Event('select',{bubbles:true})); });
      await page.waitForFunction(() => document.querySelector('#composeBar .room-config-trigger').ariaLabel.includes('小屿'));
      await trigger.click();
      assert.match(await page.locator('.rc-lock').innerText(), /只读参谋/);
      await page.fill('[aria-label="模型 ID"]', 'dev-only');
      await button('应用').click();
      await page.locator('.room-config-menu').waitFor({state:'hidden'});
      await page.fill('#question', '');
      assert.equal(await page.evaluate(() => window.currentRoom.memberConfigs.dev.model.model), 'dev-only');
      console.log('pending, member changed', new Date().toISOString());
      if (long) await page.waitForTimeout(306000);
      const elapsed = Date.now() - started;
      if (long) assert.ok(elapsed > 300000);
      assert.equal(await page.evaluate(() => window.currentRoom.unknown), false);
      assert.equal(await page.evaluate(() => window.currentRoom.approvals.pending[0].approvalId), pending);
      console.log('approval wait in ms', elapsed);
      await button('拒绝').click();
      await finish('ASK_DENY');
      assert.equal((await respond('main', pending)).ok, false);
      await ask('ASK_ALLOW');
      await button('允许').click();
      await finish('ASK_ALLOW');
      assert.deepEqual(events().filter(e => e.event === 'response').map(e => e.detail.decision), ['decline', 'accept']);
      const setTier = async value => {
        await trigger.click(); await tier(value); await button('应用').click();
        await page.locator('.room-config-menu').waitFor({state:'hidden'});
        assert.equal(await trigger.getAttribute('data-permission'), value);
      };
      await setTier('auto');
      await ask('GUARDIAN');
      await button('仅放行这一次').waitFor();
      await ceiling('auto');
      const denialId = await page.evaluate(() => window.currentRoom.approvals.denial.id);
      await shot('guardian');
      await button('仅放行这一次').click();
      await finish('GUARDIAN');
      assert.equal((await page.evaluate(denialId => window.vibeMeet.artifacts.roomAction({
        instanceId: window.currentRoom.instanceId, op: 'approveAutoReviewDenial', value: { member: 'main', denialId },
      }), denialId)).ok, false);
      assert.deepEqual(events().filter(e => e.event === 'guardian').map(e => e.detail), ['denied-once']);
      await setTier('full-access');
      await trigger.click();
      await page.locator('.rc-permission').click();
      assert.match(await page.locator('.rc-tiers').innerText(), /项目目录外的文件修改不受通用快照与版本回滚保护/);
      await shot('full-access');
      await page.keyboard.press('Escape');
      await page.locator('.rc-permission:focus').waitFor();
      await button('取消').click();
      await ask('FULL');
      await finish('FULL');
      await ceiling('full-access');
      const policies = events().filter(e => e.event === 'thread/start').map(e => e.detail);
      for (const [sandbox, approvalPolicy, reviewer] of [['workspace-write','on-request','user'],
        ['workspace-write','on-request','auto_review'],['danger-full-access','never',undefined]])
        assert.ok(policies.some(p => p.sandbox === sandbox && p.approvalPolicy === approvalPolicy && p.approvalsReviewer === reviewer));
      await quitApp(app);
      await leakCheck(ctx);
    } catch (error) {
      console.error(await app?.page?.locator('body').innerText().catch(() => ''));
      if (dir) await app?.page?.screenshot({path:join(dir,'failed.png')}).catch(() => {});
      console.log(JSON.stringify(events()));
      await hygiene(ctx);
      throw error;
    } finally {
      console.log(JSON.stringify(events()));
      rmSync(ctx.root, { recursive: true, force: true });
    }
  });
