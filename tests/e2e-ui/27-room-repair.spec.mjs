import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

function scenario(label, run) {
  test('R9 repair ' + label, {timeout:180000}, async t => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixtures');
    const ctx = await createCtx('27-room-' + label);
    const events = installRoomProviders(ctx);
    const cwd = join(ctx.root,'synthetic');
    mkdirSync(cwd);
    writeFileSync(join(cwd,'index.html'),'<h1>合成项目</h1>');
    await initProfile(ctx.userData);
    const dest = process.env.AHA_ROOM_SHOTS;
    if (dest) mkdirSync(dest,{recursive:true});
    let app;
    try {
      app = await launchApp(ctx,{roomShell:true});
      const p = app.page;
      p.setDefaultTimeout(16000);
      const btn = name => p.getByRole('button',{name,exact:true});
      const trigger = p.locator('#composeBar .room-config-trigger');
      const snap = async name => { if (dest) await p.screenshot({path:join(dest,label+'-'+name+'.png')}); };
      const act = (op,value) => p.evaluate(({op,value}) =>
        window.vibeMeet.artifacts.roomAction({instanceId:window.r.instanceId,op,value}),{op,value});
      const config = async (member,cliId,model,permission,effort=null) => {
        const result = await act('model',{member,modelConfig:{mode:'custom',cliId,model,effort},...(permission?{permission}:{})});
        assert.ok(result.ok,JSON.stringify(result));
        await p.waitForFunction(({member,model,permission}) => {
          const m = window.r.memberConfigs[member];
          return m.model.model === model && (!permission || m.permission === permission);
        },{member,model,permission});
      };
      const len = () => p.evaluate(()=>window.r.rows.length);
      const ask = async value => {
        const n = await len();
        await p.fill('#question',value);
        await p.press('#question','Enter');
        return n;
      };
      const done = async n => {
        await p.waitForFunction(n => !window.r.dock.busy && window.r.rows.length > n,n);
        const states = await p.evaluate(n=>window.r.rows.slice(n).flatMap(r=>r.job?[r.job.status]:[]),n);
        assert.ok(states.length && states.every(s=>s==='completed'),JSON.stringify(states));
      };
      await p.evaluate(()=>window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{
        if (state.model) window.r={instanceId,...state};
      }));
      await dialogs(app).nextOpenDialog({filePaths:[cwd]});
      await btn('新建项目').click();
      await p.locator('.rc-initial .room-config-trigger[data-provider=codex]').waitFor();
      await btn('确认创建项目').click();
      await p.waitForFunction(()=>window.r?.model.drivers.every(x=>x.installed));
      const folder = join(ctx.userData,'profiles/default/artifact-rooms');
      const path = join(folder,readdirSync(folder).find(s=>s.endsWith('.meta.json')));
      const meta = () => JSON.parse(readFileSync(path));
      await run({p,app,ctx,btn,trigger,snap,act,config,ask,len,done,meta,events});
      await quitApp(app);
      await leakCheck(ctx);
      console.log(label,'clean');
    } catch (error) {
      if (dest) await app?.page?.screenshot({path:join(dest,label+'-failed.png')}).catch(()=>{});
      console.log(JSON.stringify(events()).replaceAll(ctx.root,'<private>'));
      console.log((await app?.page?.locator('body').innerText().catch(()=>''))?.replaceAll(ctx.root,'<private>').slice(-850));
      await hygiene(ctx);
      throw error;
    } finally { rmSync(ctx.root,{recursive:true,force:true}); }
  });
}

scenario('B1',async ({p,btn,trigger,snap,act,config,len,done,meta,events})=>{
  const models = {main:'writer-test',dev:'reader-test',design:'design-test','guest-1':'guest-test'};
  await config('main','codex',models.main,'full-access','high');
  await config('dev','codex',models.dev,undefined,'low');
  await config('design','codex',models.design);
  await btn('邀请').click();
  await p.fill('#guestName','小满');
  await p.fill('#guestRole','运营');
  await btn('加入讨论室').click();
  await p.waitForFunction(()=>window.r.memberConfigs['guest-1']);
  await config('guest-1','codex',models['guest-1']);
  assert.equal((await act('model',{member:'guest-1',permission:'full-access'})).ok,false);
  const change = async model => {
    await trigger.click();
    await p.fill('[aria-label="模型 ID"]',model);
    await btn('应用').click();
    await p.locator('.room-config-menu').waitFor({state:'hidden'});
  };
  for (const [text,member,ids=[member],caret] of [
    ['小屿做得怎么样？','main'],['开发分支怎么命名？','main'],['@林夏 看这段，开发分支怎么命名？','main'],
    ['引用“@小屿 看说明，@阿澈 看图”','main'],['@小屿 看性能','dev'],['请让开发者分析性能','dev'],
    ['@小满 核对方案，@小屿 看性能','guest-1',['guest-1','dev'],2],
    ['@小满 核对方案，@小屿 看性能','dev',['guest-1','dev']],
    ['@小满 看说明，小屿做得怎么样？','guest-1'],['阿澈看配色小屿看性能','dev',['design','dev']],
    ['头像','dev'],['候选','design'],
  ]) {
    if (text==='头像' || text==='候选') {
      if (text==='头像') await p.locator('#avatars .dev').click();
      else { await p.fill('#question','@'); await p.locator('#picker .design').click(); }
      await p.locator('#question').pressSequentially('看看这里');
    } else await p.fill('#question',text);
    if (caret) {
      await p.locator('#question').evaluate((el,i)=>{
        el.setSelectionRange(i,i);
        el.dispatchEvent(new Event('select',{bubbles:true}));
      },caret);
      await p.waitForFunction(model=>document.querySelector('#composeBar .room-config-trigger').ariaLabel.includes(model),models[member]);
      await p.press('#question','End');
      await p.waitForFunction(model=>document.querySelector('#composeBar .room-config-trigger').ariaLabel.includes(model),models.dev);
      await p.press('#question','Home');
      for (let i=0;i<caret;i++) await p.press('#question','ArrowRight');
      assert.equal(await p.locator('#question').evaluate(el=>el.selectionStart),caret);
    }
    await p.waitForFunction(model=>document.querySelector('#composeBar .room-config-trigger').ariaLabel.includes(model),models[member]);
    const preview = await trigger.getAttribute('aria-label');
    assert.ok(preview.includes(member==='main'?'完全访问':'只读参谋'));
    if (text==='小屿做得怎么样？') await snap('writer');
    const before = meta().memberConfigs;
    await change(models[member]+'-probe');
    const after = meta().memberConfigs;
    const edited = Object.keys(after).filter(id=>JSON.stringify(after[id])!==JSON.stringify(before[id]));
    assert.deepEqual(edited,[member]);
    assert.equal(after[member].modelConfig.model,models[member]+'-probe');
    await config(member,'codex',models[member],before[member].permission,before[member].modelConfig.effort);
    assert.deepEqual(meta().memberConfigs,before);
    const n=await len(), start=events().length;
    await p.press('#question','Enter');
    await done(n);
    const jobs = await p.evaluate(n=>window.r.rows.slice(n).flatMap(r=>r.job?[r.job.member]:[]),n);
    const receipts = events().slice(start).filter(e=>e.event==='turn').map(e=>e.detail);
    console.log('B1',JSON.stringify({text,caret:caret??'end',preview,edited,jobs,receipts}));
    assert.deepEqual(jobs,ids);
    assert.equal(receipts.length,ids.length);
    for (const id of ids) {
      const receipt=receipts.find(r=>r.model===models[id]);
      assert.equal(receipt?.sandbox,id==='main'?'dangerFullAccess':'readOnly');
      if (id!=='main') assert.equal(receipt.network,false);
    }
  }
});

scenario('B2',async ({p,ctx,btn,trigger,snap,config,ask,len,done,meta,events})=>{
  const ceiling = ()=>p.evaluate(async()=>{
    const {snapshot:s}=await window.vibeMeet.workstream.snapshot();
    return s.workstreams.find(w=>w.id===s.activeWorkstreamId).autonomy.memberCeiling;
  });
  const state = ()=>p.evaluate(()=>{
    const c=window.r.memberConfigs.main;
    return [c.permission,c.effectivePermission.permissionMode,c.effectiveNetwork,c.readOnly,c.permissionConfirmed];
  });
  const reenter = async () => {
    const count=await len();
    await btn('新建讨论室').click();
    await p.locator('.discussion-dialog .room-config-trigger').waitFor();
    await btn('先开始讨论').click();
    await p.waitForFunction(()=>window.r.model.provider==='codex');
    await btn('项目讨论室').click();
    await p.waitForFunction(n=>window.r.model.provider==='claude' && window.r.rows.length===n,count);
  };
  await config('dev','codex','reader-test');
  await done(await ask('@小屿 看代码'));
  const dev = meta().threads.dev;
  assert.ok(dev.id);
  let prior;
  for (const [tag,tier,refused,effective,resume,edit] of [
    ['fallback','auto',['auto'],'ask',false,true],
    ['after','auto',[],'auto',false],
    ['same','auto',[],'auto',true],
    ['reverse','auto',['auto'],'ask',false],
    ['full-fallback','full-access',['bypassPermissions','auto'],'ask',false,true],
    ['full','full-access',[],'full-access',false],
    ['full-same','full-access',[],'full-access',true],
    ['personal','ask',[],'ask',false,true],
  ]) {
    for (const mode of ['auto','bypassPermissions']) {
      const path=join(ctx.root,'refuse-'+mode);
      if (refused.includes(mode)) writeFileSync(path,'1'); else rmSync(path,{force:true});
    }
    if (edit) {
      await config('main','claude','local-claude',tier);
      assert.equal(meta().threads.main,undefined);
      assert.deepEqual(meta().threads.dev,dev);
    }
    const before=events().length;
    const n=await ask('CLAUDE_GATE_'+tag);
    const expected=[tier,effective,false,false,true];
    if (effective!=='full-access') {
      await btn('拒绝').waitFor();
      assert.deepEqual(await state(),expected);
      assert.equal(await trigger.getAttribute('data-permission'),effective);
      assert.equal(await p.evaluate(()=>window.r.approvals.permission.permissionMode),effective);
      assert.equal((await ceiling()).permission.permissionMode,effective);
      if (refused.length) {
        assert.match(await trigger.getAttribute('aria-label'),/实际为请求批准/);
        await snap(tag);
      }
      await p.fill('[aria-label="拒绝原因"]','仅预览');
      await btn('拒绝').click();
    }
    await done(n);
    const disk=meta(), saved=disk.threads.main, scope=JSON.parse(saved.scope).slice(-3);
    const peer=events().slice(before).filter(e=>e.engine==='claude');
    const launches=peer.filter(e=>e.event==='initialize').map(e=>e.detail);
    const launch=launches.at(-1);
    const actual=await state(), cap=await ceiling();
    console.log('B2',JSON.stringify({tag,actual,cap,scope,id:saved.id,peer,history:await len()}));
    assert.deepEqual(actual,expected);
    assert.deepEqual(scope,expected.slice(1,4));
    assert.equal(disk.memberConfigs.main.permission,tier);
    assert.deepEqual(disk.threads.dev,dev);
    assert.equal(cap.permission.permissionMode,effective);
    assert.equal(cap.permission.readOnly,false);
    assert.equal(cap.network,false);
    assert.equal(launch.mode,({auto:'auto','full-access':'bypassPermissions',ask:'default'})[tier]);
    assert.equal(launch.resumed,resume);
    assert.equal(saved.id,launch.thread);
    assert.equal(launch.thread===prior,resume);
    assert.equal(launches.length,tag==='reverse'?2:1);
    if (tag==='reverse') {
      assert.equal(launches[0].thread,prior);
      assert.equal(launches[0].resumed,true);
      assert.equal(peer.findIndex(e=>e.event==='prompt')>peer.findLastIndex(e=>e.event==='initialize'),true);
    }
    assert.equal(peer.filter(e=>e.event==='prompt').length,1);
    if (effective!=='full-access') {
      assert.ok(peer.some(e=>e.event==='decision' && e.detail==='deny'));
      assert.ok(peer.some(e=>e.event==='reason' && e.detail==='仅预览'));
    } else assert.ok(peer.some(e=>e.event==='decision' && e.detail==='allow'));
    prior=saved.id;
    if (['fallback','after','full-fallback'].includes(tag)) {
      await reenter();
      assert.deepEqual(await state(),expected);
      console.log('B2 reentry',tag,JSON.stringify(await state()));
    }
  }
});

scenario('C1',async ({p,ctx,btn,trigger,snap,act,config,ask,len,done,meta,events})=>{
  const receipts = () => events().filter(e=>e.event==='turn').map(e=>e.detail.request);
  const settings = async disabled => {
    const prior = meta().memberConfigs;
    const instance = await p.evaluate(()=>window.r.instanceId);
    await btn('讨论室设置').click();
    await btn('管理 CLI 与模型').click();
    const toggle = p.getByRole('switch',{name:'在启动菜单中启用 Codex'});
    await toggle.click();
    await p.waitForFunction(d=>JSON.parse(localStorage.getItem('aha.launcher.prefs')).disabledClis.includes('codex')===d,disabled);
    await p.waitForFunction(d=>window.r.model.disabled===d && window.r.coordination.enabled===!d,disabled);
    await p.keyboard.press('Escape');
    await p.locator('#drawer').getByRole('button',{name:'返回',exact:true}).click();
    await trigger.waitFor();
    const live=await p.evaluate(()=>({
      instance:window.r.instanceId,
      enabled:window.r.coordination.enabled,
      models:Object.values(window.r.memberConfigs).map(c=>[c.model.provider,c.model.model,c.model.drivers.find(d=>d.id==='codex').installed])
    }));
    assert.equal(live.instance,instance);
    assert.ok(live.models.every(m=>m[0]==='codex' && m[2]===!disabled));
    assert.equal((await trigger.getAttribute('aria-label')).includes('已停用'),disabled);
    assert.deepEqual(meta().memberConfigs,prior);
    console.log('C1 settings',JSON.stringify({disabled,enabled:live.enabled,models:live.models,receipts:receipts()}));
  };
  await config('main','codex','writer-test','ask');
  await config('dev','codex','reader-test');
  let count=await ask('ASK_BEFORE');
  await btn('允许').waitFor();
  const job=await p.evaluate(()=>window.r.rows.at(-1).job.id);
  const queued=await act('queue',{member:'main',job,text:'WAITING'});
  assert.ok(queued.ok,JSON.stringify(queued));
  await settings(true);
  await snap('pending');
  await btn('允许').click();
  await done(count);
  await btn('取回林夏草稿').waitFor();
  const draft = await p.evaluate(id=>window.r.rows.find(r=>r.job?.id===id).job.followUp,job);
  assert.equal(draft.text,'WAITING');
  assert.ok(draft.draft);
  const rejected=await act('ask',{text:'BLOCKED'});
  assert.equal(rejected.ok,false);
  assert.match(JSON.stringify(rejected),/Codex 已停用/);
  await ask('BLOCKED_UI');
  await p.waitForFunction(()=>document.querySelector('#question').value==='BLOCKED_UI' && document.body.innerText.includes('已停用'));
  await snap('blocked');
  await p.fill('#question','');
  assert.deepEqual(receipts(),['ASK_BEFORE']);
  await settings(false);
  assert.deepEqual(receipts(),['ASK_BEFORE']);
  count=await len();
  await btn('取回林夏草稿').click();
  await btn('改为新消息给林夏').click();
  await p.press('#question','Enter');
  await done(count);
  assert.deepEqual(receipts(),['ASK_BEFORE','WAITING']);
  for (const [prompt,button] of [['FILE_GATE','拒绝'],['IN_FLIGHT',null],['GUARDIAN','仅放行这一次']]) {
    if (prompt==='GUARDIAN') await config('main','codex','writer-test','auto');
    count=await ask(prompt);
    if (button) await btn(button).waitFor();
    else await p.waitForFunction(()=>window.r.dock.busy);
    for (let i=0;i<150 && !receipts().includes(prompt);i++) await p.waitForTimeout(40);
    assert.equal(receipts().at(-1),prompt);
    await settings(true);
    if (button) await btn(button).click();
    else writeFileSync(join(ctx.root,'finish-in-flight'),'1');
    await done(count);
    assert.equal((await act('ask',{text:'BLOCKED_'+prompt})).ok,false);
    await settings(false);
  }
  assert.ok((await act('runMode','confirm')).ok);
  await done(await ask('PLAN_CHECK'));
  const plan = await p.evaluate(()=>window.r.coordination.plan?.id);
  assert.ok(plan);
  await settings(true);
  const planBlocked = await act('approvePlan',plan);
  assert.equal(planBlocked.ok,false);
  assert.match(JSON.stringify(planBlocked),/Codex 已停用/);
  await settings(false);
  assert.equal(await p.evaluate(()=>window.r.coordination.plan?.id),plan);
  assert.ok((await act('cancelPlan',plan)).ok);
  await done(await ask('REENABLED'));
  assert.deepEqual(receipts(),['ASK_BEFORE','WAITING','FILE_GATE','IN_FLIGHT','GUARDIAN','PLAN_CHECK','REENABLED']);
  const answers=events().filter(e=>e.event==='response').map(e=>e.detail.decision);
  assert.deepEqual(answers,['accept','decline']);
  assert.deepEqual(events().filter(e=>e.event==='guardian').map(e=>e.detail),['denied-once']);
  console.log('C1 final',JSON.stringify({receipts:receipts(),answers,draft:draft.text,rejected,planBlocked}));
});

for (const variant of ['global', 'custom', 'idle', 'open']) {
  scenario('C1-' + variant, async ({p, app, ctx, btn, trigger, act, ask, done, events}) => {
    const open = variant === 'open';
    const pending = variant === 'global' || variant === 'custom';
    const engine = open ? 'opencode' : 'claude';
    const settings = async disabled => {
      await btn('讨论室设置').click();
      await btn('管理 CLI 与模型').click();
      if (open && disabled) {
        for (const name of ['Claude Code', 'Pi'])
          await p.getByRole('switch', {name: '在启动菜单中启用 ' + name}).click();
      }
      await p.getByRole('switch', {name: '在启动菜单中启用 Codex'}).click();
      await p.waitForFunction(d => window.r.model.drivers.find(x => x.id === 'codex').installed === !d, disabled);
      await p.keyboard.press('Escape');
      await p.locator('#drawer').getByRole('button', {name: '返回', exact: true}).click();
      await trigger.waitFor();
    };
    await settings(true);
    const second = join(ctx.root, 'second');
    mkdirSync(second);
    writeFileSync(join(second, 'index.html'), '<main>Test</main>');
    await dialogs(app).nextOpenDialog({filePaths: [second]});
    await btn('新建项目').click();
    await p.locator('.rc-initial .room-config-trigger[data-provider=' + engine + ']').waitFor();
    await btn('确认创建项目').click();
    await p.waitForFunction(id => window.r.model.provider === id, engine);
    if (variant === 'custom') {
      await trigger.click();
      await p.fill('[aria-label="模型 ID"]', 'local-claude');
      await btn('应用').click();
      await p.waitForFunction(() => window.r.model.mode === 'custom');
    }
    const snapshot = () => p.evaluate(() => ({
      room: window.r.instanceId, coord: window.r.coordination.enabled,
      members: Object.values(window.r.memberConfigs).map(c => [c.model.provider, c.model.mode, c.model.model,
        c.model.disabled, c.permission, c.effectivePermission.permissionMode, c.readOnly, c.effectiveNetwork]),
      title: document.querySelector('#composeBar .room-config-trigger').ariaLabel,
    }));
    const n = await ask(pending ? 'CLAUDE_GATE_pending' : 'BEFORE');
    if (pending) await btn('允许').waitFor();
    else {
      await done(n);
      await p.fill('#question', 'AFTER');
    }
    const before = await snapshot();
    assert.equal(before.coord, !open);
    assert.deepEqual(before.members[0], [engine, variant === 'custom' ? 'custom' : 'global',
      variant === 'custom' ? 'local-claude' : null, false, 'auto', open ? 'ask' : 'auto', open, false]);
    assert.ok(before.members.length === 3 && before.members.slice(1).every(m => m[0] === engine && m[6] && !m[7]));
    assert.match(before.title, open ? /OpenCode.*只读/ : /Claude Code.*替我批准/);
    const approval = () => p.evaluate(() => window.r.approvals?.pending[0]?.approvalId);
    const id = await approval();
    await settings(false);
    assert.deepEqual(await snapshot(), before);
    if (pending) {
      assert.ok(id);
      assert.equal(await approval(), id);
      await btn('允许').click();
      await done(n);
      assert.equal((await act('respondApproval', {member: 'main', requestId: id, allow: true})).ok, false);
    } else {
      assert.equal(await p.inputValue('#question'), 'AFTER');
    }
    assert.deepEqual(await snapshot(), before);
    if (variant !== 'custom') {
      const count = await p.evaluate(() => window.r.rows.length);
      if (pending) await p.fill('#question', 'AFTER');
      await p.press('#question', 'Enter');
      await done(count);
      assert.deepEqual(await snapshot(), before);
    }
    const receipts = events().filter(x => ['prompt', 'turn', 'mode', 'decision', 'answer'].includes(x.event));
    assert.ok(receipts.every(x => x.engine === engine));
    if (open) {
      assert.deepEqual(receipts.map(x => x.event === 'answer' ? x.detail.outcome.optionId : x.detail), ['plan', 'no', 'no']);
    } else {
      assert.deepEqual(receipts.filter(x => x.event === 'decision').map(x => x.detail), pending ? ['allow'] : []);
      assert.equal(receipts.filter(x => x.event === 'prompt').length, variant === 'custom' ? 1 : 2);
      assert.ok(receipts.some(x => x.event === 'mode' && x.detail === 'auto'));
    }
    console.log('C1 restore', variant, JSON.stringify({members: before.members, coord: before.coord, title: before.title, receipts}));
    if (variant === 'global') {
      await trigger.click();
      await p.locator('.rc-permission').click();
      await p.locator('[data-tier=ask]').click();
      await btn('应用').click();
      await p.waitForFunction(() => window.r.memberConfigs.main.permission === 'ask');
      assert.equal((await snapshot()).members[0][0], 'claude');
      assert.equal((await snapshot()).members[0][1], 'global');
      await trigger.click();
      await btn('跟随全局默认').click();
      await p.waitForFunction(() => window.r.model.provider === 'codex');
      assert.deepEqual((await snapshot()).members.map(m => m[0]), ['codex', 'claude', 'claude']);
    }
  });
}
