import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

test('R9 catalogs, Pi and Claude approvals, read-only members, ACP and empty project rooms', {timeout:175000}, async t => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
  const ctx = await createCtx('25-room-engines');
  const events = installRoomProviders(ctx);
  const cwd = join(ctx.root,'synthetic');
  const dir = process.env.AHA_ROOM_SHOTS;
  if (dir) mkdirSync(dir,{recursive:true});
  mkdirSync(cwd);
  await initProfile(ctx.userData);
  let app;
  try {
    app = await launchApp(ctx,{roomShell:true});
    const {page} = app;
    page.setDefaultTimeout(9500);
    const shot = async name => { if (dir) await page.screenshot({path:join(dir,name+'.png')}); };
    const button = name => page.getByRole('button',{name,exact:true});
    await page.evaluate(() => window.vibeMeet.artifacts.onRoom(({instanceId,state}) => {
      if (state.model) window.currentRoom = {instanceId,...state};
    }));
    await dialogs(app).nextOpenDialog({filePaths:[cwd]});
    await button('新建项目').click();
    await button('确认创建项目').click();
    const trigger = page.locator('#composeBar .room-config-trigger');
    const engine = id => page.locator('.room-config-menu [data-engine="'+id+'"]').click();
    const tier = async value => {
        await page.locator('.rc-permission').click();
        assert.deepEqual(await page.locator('.rc-tiers [data-tier]').allTextContents(),['请求批准','替我批准','完全访问']);
        assert.ok(await page.getByText('项目目录外的文件修改不受通用快照与版本回滚保护',{exact:true}).isVisible());
        await page.locator('[data-tier="' + value + '"]').click();
        assert.equal(await page.locator('.rc-tiers').count(),0);
        assert.equal(await page.locator('.rc-permission').getAttribute('data-current'),value);
        assert.ok(await page.locator('.rc-search').isVisible());
      };
    const refresh = async () => {
      await button('刷新模型列表').click();
      await page.locator('.room-config-menu [aria-busy=false]').waitFor();
    };
    const verifyLive = async (provider,model) => {
      const result = await page.evaluate(provider =>
        window.vibeMeet.agentSessions.providerModels({provider,refresh:true}),provider);
      assert.ok(result.ok && !result.notice,JSON.stringify(result));
      assert.ok(result.models.some(m => m.model === model || m.id === model),JSON.stringify(result.models));
      console.log('live catalog',provider,model);
    };
    const apply = async () => {
      await button('应用').click();
      await page.locator('.room-config-menu').waitFor({state:'hidden'});
    };
    const log = name => events().filter(e => e.event === name).map(e=>e.detail);
    const ask = async text => {
      await page.fill('#question',text);
      await page.press('#question','Enter');
    };
    const finished = async (...expected) => page.waitForFunction(expected => !window.currentRoom.dock.busy &&
      expected.every(w => window.currentRoom.rows.some(row => row.text.includes(w))),expected);
    const configure = (member,cliId,model,effort,permission) =>
      page.evaluate(({member,cliId,model,effort,permission}) => window.vibeMeet.artifacts.roomAction({
        instanceId:window.currentRoom.instanceId,op:'model',value:{member,modelConfig:{mode:'custom',cliId,model,effort},
          ...(permission ? {permission} : {})}
      }),{member,cliId,model,effort,permission});
    await page.waitForFunction(()=>window.currentRoom?.model.drivers.every(d=>d.installed));
    await trigger.click();
    const search = page.getByPlaceholder('搜索所有模型和智能体...');
    await search.fill('nonexistent-engine');
    await page.getByText('暂无匹配，可输入模型 ID').waitFor();
    await search.fill('');
    await button('刷新模型列表').waitFor();
    assert.deepEqual(events(),[]);
    await refresh();
    await refresh();
    assert.equal(log('model/list').length,2);
    await search.fill('fixture-codex');
    assert.equal(await page.locator('.rc-models button').count(),1);
    await search.fill('');
    for (const id of ['claude','opencode']) {
      await engine(id);
      await refresh();
      assert.match(await page.locator('.room-config-menu [role=status]').innerText(),/启动会话后自动同步/);
      if (id === 'opencode') assert.equal(await page.locator('.room-config-menu fieldset').count(),0);
    }
    await engine('pi');
    await refresh(); await refresh();
    assert.equal(log('probe').length,2);
    await page.locator('.rc-models [title="local/sample"]').click();
    await page.locator('.rc-permission').click();
    assert.match(await page.locator('.rc-tiers').innerText(),/工作区内编辑，命令仍需批准/);
    await shot('pi-auto');
    await page.keyboard.press('Escape');
    await apply();
    await ask('PI_GATE_AUTO');
    await button('拒绝').waitFor();
    assert.deepEqual(log('edit'),[{allow:true}]);
    assert.match(await page.locator('.room-approval').innerText(),/printf synthetic/);
    await page.fill('[aria-label="拒绝原因"]','本次只编辑');
    await button('拒绝').click();
    await finished('Pi 完成 PI_GATE_AUTO');
    assert.deepEqual(log('bash'),[{allow:false,reason:'本次只编辑'}]);
    await trigger.click(); await tier('ask'); await apply();
    await ask('PI_GATE_ASK');
    await button('允许').waitFor();
    assert.match(await page.locator('.room-approval').innerText(),/sample.txt/);
    await shot('pi-edit');
    await button('允许').click();
    await page.locator('.room-approval').filter({hasText:'printf synthetic'}).waitFor();
    await button('允许').click();
    await finished('Pi 完成 PI_GATE_ASK');
    await trigger.click(); await tier('full-access'); await apply();
    await ask('PI_GATE_FULL');
    await finished('Pi 完成 PI_GATE_FULL');
    for (const op of ['edit','bash']) assert.deepEqual(log(op).slice(1),[{allow:true},{allow:true}]);
    assert.ok((await configure('main','claude','local-claude',null,'ask')).ok);
    await ask('CLAUDE_GATE');
    await button('拒绝').waitFor();
    assert.match(await page.locator('.room-approval').innerText(),/note.txt/);
    await verifyLive('claude','local-claude');
    await button('拒绝').click();
    await finished('Claude 完成');
    assert.deepEqual(log('hook'),['ask']);
    assert.deepEqual(log('decision'),['deny']);
    assert.ok((await configure('main','codex','fixture-codex','high','auto')).ok);
    assert.ok((await configure('design','claude','local-claude','medium')).ok);
    assert.ok((await configure('dev','pi','local/sample','low')).ok);
    assert.equal((await configure('dev','pi','local/sample','low','full-access')).ok,false);
    await page.locator('#avatars button.design').click();
    await page.waitForFunction(()=>document.querySelector('#composeBar .room-config-trigger').dataset.provider === 'claude');
    await page.fill('#question','@');
    await page.locator('#picker button').filter({hasText:'小屿'}).click();
    await page.waitForFunction(()=>document.querySelector('#composeBar .room-config-trigger').dataset.provider === 'pi');
    await page.fill('#question','');
    await page.waitForFunction(()=>document.querySelector('#composeBar .room-config-trigger').dataset.provider === 'codex');
    await ask('@阿澈 看配色，@小屿 看性能');
    await finished('Pi 完成 看性能');
    assert.equal(events().filter(e=>e.engine==='claude' && e.event==='prompt').length,2);
    assert.match(log('prompt').find(e=>e?.request.includes('看性能')).tools,/read,grep,find,ls/);
    assert.ok(log('mode').includes('plan') || log('initialize').some(r=>r.mode==='plan'));
    await shot('members');
    const folder = join(ctx.userData,'profiles/default/artifact-rooms');
    const metas = () => readdirSync(folder).filter(f=>f.endsWith('.meta.json')).map(f=>JSON.parse(readFileSync(join(folder,f))));
    const configs = metas().find(m=>m.memberConfigs?.dev).memberConfigs;
    assert.deepEqual(['main','design','dev'].map(k=>configs[k].modelConfig.effort),['high','medium','low']);
    await button('新建讨论室').click();
    const initial = page.locator('.discussion-dialog .room-config-trigger');
    await initial.waitFor();
    assert.equal(await initial.getAttribute('data-permission'),'auto');
    await shot('empty-plus');
    await initial.click(); await engine('opencode');
    assert.ok(await page.locator('.rc-permission.rc-lock').isDisabled());
    assert.equal(await page.locator('[data-tier]').count(),0);
    await apply();
    await button('先开始讨论').click();
    await page.waitForFunction(()=>document.querySelector('#composeBar .room-config-trigger')?.dataset.provider === 'opencode');
    assert.equal((await configure('main','opencode',null,null,'full-access')).ok,false);
    await trigger.click();
    await shot('opencode-readonly');
    await button('取消').click();
    await ask('OPEN');
    await finished('OpenCode 完成');
    assert.equal(log('answer')[0]?.outcome?.optionId,'no');
    await verifyLive('opencode','local/open');
    assert.equal(metas().length,2);
    const rooms = page.locator('.roomItem');
    assert.equal(await rooms.count(),2);
    await page.locator('.roomItem:not(.on)').click();
    await page.waitForFunction(()=>window.currentRoom.memberConfigs.dev?.model.provider==='pi');
    assert.deepEqual(await page.evaluate(()=>['main','design','dev'].map(k=>window.currentRoom.memberConfigs[k].model.effort)),['high','medium','low']);
    await button('讨论室设置').click();
    await button('管理 CLI 与模型').waitFor();
    assert.equal(await page.locator('.room-model select,.room-model input').count(),0);
    await shot('drawer');
    await button('管理 CLI 与模型').click();
    await page.locator('[data-tool-id=codex]').first().waitFor();
    await shot('settings');
    await quitApp(app);
    await leakCheck(ctx);
  } catch (error) {
    console.error(await app?.page?.locator('body').innerText().catch(()=> ''));
    if (dir) await app?.page?.screenshot({path:join(dir,'failed-25.png')}).catch(()=>{});
    console.log(JSON.stringify(events()));
    await hygiene(ctx);
    throw error;
  } finally {
    console.log(JSON.stringify(events()));
    rmSync(ctx.root,{recursive:true,force:true});
  }
});
