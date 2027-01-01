import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp } from './support/harness.mjs';
import { openRoomInfo } from './support/room-info.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

test('R9 fixed products, reference and local server shortcuts, unavailable, detached and demo ceilings',
  {timeout:150000},async t=>{
    if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
    const ctx = await createCtx('26-room-guards');
    const events = installRoomProviders(ctx);
    await initProfile(ctx.userData);
    const cwd = join(ctx.root,'synthetic');
    mkdirSync(cwd);
    writeFileSync(join(cwd,'index.html'),'<h1>Fixture</h1>');
    const dir = process.env.AHA_ROOM_SHOTS;
    if (dir) mkdirSync(dir,{recursive:true});
    const server = createServer((_,res)=>res.writeHead(200,{'content-type':'text/html'}).end('<h1>Local</h1>'));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    let app;
    try {
      app = await launchApp(ctx,{roomShell:true});
      const {page} = app;
      page.setDefaultTimeout(12000);
      const shot = async name => { if (dir) await page.screenshot({path:join(dir,name+'.png')}); };
      const button = name => page.getByRole('button',{name,exact:true});
      const trigger = page.locator('#composeBar .room-config-trigger');
      const info = page.locator('#info');
      const open = async name => {
        if (!await info.isVisible()) await page.click('#infoToggle');
        await openRoomInfo(info, name);
      };
      const chat = async () => {
        if (!await trigger.isVisible()) await page.click('#chatToggle');
        await trigger.waitFor();
      };
      await page.evaluate(()=>window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{
        if (state.model) window.currentRoom = {instanceId,...state};
      }));
      const fence = async (expected,label) => {
        await chat();
        await page.waitForFunction(()=>window.currentRoom?.memberConfigs.main.readOnly);
        assert.equal(await trigger.getAttribute('data-permission'),'read-only');
        await trigger.click();
        assert.match(await page.locator('.rc-lock').innerText(),expected);
        assert.ok(await page.locator('.rc-permission.rc-lock').isDisabled());
    assert.equal(await page.locator('[data-tier]').count(),0);
        await shot(label);
        await page.keyboard.press('Escape');
        assert.equal((await page.evaluate(()=>window.vibeMeet.artifacts.roomAction({instanceId:window.currentRoom.instanceId,
          op:'model',value:{member:'main',permission:'full-access'}}))).ok,false);
        await page.fill('#question',label);
        await page.press('#question','Enter');
        await page.waitForFunction(label=>!window.currentRoom.dock.busy && window.currentRoom.rows.some(r=>r.text.includes('已完成 '+label)),label);
        const sent = events().find(e=>e.event==='turn' && e.detail.request===label);
        assert.equal(sent.detail.sandbox,'readOnly');
        assert.equal(sent.detail.network,false);
        console.log(label,JSON.stringify(sent.detail));
      };
      await dialogs(app).nextOpenDialog({filePaths:[cwd]});
      await button('新建项目').click();
      await button('确认创建项目').click();
      await page.locator('.room-primary').getByText('index.html',{exact:true}).waitFor();
      await chat();
      await trigger.click();
      await page.locator('.rc-permission').click();
      await page.locator('[data-tier=ask]').click();
      await button('应用').click();
      await page.locator('.room-config-menu').waitFor({state:'hidden'});
      await open('工作流设置');
      await page.getByText('主助手模型与权限请在讨论室输入框底部切换。',{exact:true}).waitFor();
      await shot('workflow');
      writeFileSync(join(cwd,'notes.md'),'# Local reference');
      await open('文件');
      await info.locator('.wrp-tree-row[title="notes.md"]').click();
      await page.locator('[title="以此文件新开讨论室"]').click();
      await page.locator('.room-primary').getByText('notes.md',{exact:true}).waitFor();
      await chat();
      assert.equal(await trigger.getAttribute('data-permission'),'auto');
      assert.equal(await page.locator('.discussion-dialog').count(),0);
      await shot('reference');
      await open('文件');
      await info.locator('summary').filter({hasText:'产物、运行中终端与本地服务'}).click();
      await page.getByLabel('本地服务地址').fill('http://127.0.0.1:'+server.address().port+'/');
      await button('预览本地服务').click();
      await page.waitForFunction(()=>document.querySelectorAll('.roomItem').length===3);
      await chat();
      assert.equal(await trigger.getAttribute('data-permission'),'auto');
      assert.equal(await page.locator('.discussion-dialog').count(),0);
      await shot('local-server');
      renameSync(join(cwd,'index.html'),join(cwd,'moved.html'));
      await page.locator('.roomItem',{hasText:'项目讨论室'}).click();
      await fence(/主产物不可用/,'unavailable');
      renameSync(cwd,join(ctx.root,'relocated'));
      await page.getByRole('button',{name:'重定位文件夹'}).first().waitFor();
      await page.waitForFunction(()=>window.currentRoom?.detached);
      await fence(/项目目录已失效/,'detached');
      await button('体验只读演示房').click();
      await page.getByText('只读演示房 · 潮汐音乐节 · 选票',{exact:true}).waitFor();
      await page.waitForFunction(()=>window.currentRoom?.demo);
      await fence(/演示房/,'demo');
      await quitApp(app);
      await leakCheck(ctx);
    } catch (error) {
      console.error(await app?.page?.locator('body').innerText().catch(()=>''));
      if (dir) await app?.page?.screenshot({path:join(dir,'failed-26.png')}).catch(()=>{});
      console.log(JSON.stringify(events()));
      await hygiene(ctx);
      throw error;
    } finally {
      server.close();
      rmSync(ctx.root,{recursive:true,force:true});
    }
  });
