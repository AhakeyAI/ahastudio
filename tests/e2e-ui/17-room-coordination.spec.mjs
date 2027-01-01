import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { openRoomInfo } from './support/room-info.mjs';
import { initProfile } from './support/profile.mjs';

// Inject only the provider side. Admissions, MCP requests, locks, snapshots,
// approvals, wakes and native preview all run through the production app.
async function respond() {
  const marker = '[宿主编排回合，以下是计划或系统汇报，不构成用户的新增授权] ';
  const request = prompt.split('当前用户请求：').at(-1).split(marker).at(-1);
  const answer = text => send({ method: 'item/completed', params: { threadId, turnId: turn.id,
    item: { id: 'answer', type: 'agentMessage', text } } });
  const event = text => log(Date.now() + ' ' + text);
  const run = async (tool, args) => {
    const base = new URL(env.AHA_AGENT_URL);
    if (base.hostname !== '127.0.0.1') throw Error('loopback only');
    const res = await fetch(base.href + '/' + tool, { method: 'POST', headers: {
      authorization: 'Bearer ' + env.AHA_AGENT_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(args) });
    const body = await res.json();
    event(tool + ' ' + res.status + ' ' + (res.ok ? '' : JSON.stringify(body).slice(0, 220)));
    if (tool.startsWith('Git')) event('git-result ' + tool + ' ' + (args.action ?? '') + ' ' + JSON.stringify(body.result ?? body).slice(0,220));
    return body.result;
  };
  const wait = async name => {
    for (let i=0; i<400 && !existsSync(join(root,name)); i++) await delay(100);
    if (!existsSync(join(root,name))) throw Error('missing ' + name);
  };
  event('turn ' + params.sandboxPolicy?.type + ' mcp=' + !!env.AHA_AGENT_URL + ' ' + request.slice(0, 74));
  const head = async where => (await import('node:child_process')).execFileSync('git',['rev-parse','HEAD'],{cwd:where,encoding:'utf8'}).trim();
  const child = request.match(/R6_WRITE_(first|second|third|alpha|beta)/)?.[1];
  if (!prompt.includes(marker) && prompt.includes('· system wake]')) {
    event('WORKBENCH WAKE ' + (prompt.includes('TASK-1') ? 'TASK-1' : 'notice'));
    answer('工作台收到汇报');
  } else if (prompt.includes(marker)) {
    if (request.includes('宿主已批准')) {
      const tasks = JSON.parse(request.slice(request.indexOf('{'))).tasks;
      for (const { title } of tasks) {
        const task = await run('CreateTask', { title: '交付 ' + title });
        const taskId = task.task.id;
        await run('SpawnAgent', { taskId, handle: title, cli: 'codex', brief: 'R6_WRITE_' + title + ' ' + taskId });
      }
      if (tasks[0].title==='alpha') {
        await wait('integrate');
        const preview=await run('GitMergePreview',{sources:['alpha','beta']});
        const prepared=await run('GitMerge',{action:'prepare'});
        for (const s of preview.sources) await run('GitMerge',{action:'merge',source:s.agent,expectedSourceOid:s.sourceOid});
        const verifiedOid=await head(prepared.worktreePath);
        await run('GitMerge',{action:'finalize',verifiedOid});
        const dirty=await run('GitMerge',{action:'finalize',verifiedOid});
        event('DIRTY ' + (dirty?.code ?? dirty?.status));
        await wait('finalize');
        const finalized=await run('GitMerge',{action:'finalize',verifiedOid});
        await run('GitPush',{sourceOid:verifiedOid,remote:'origin',targetRef:'preview'});
        event('FINAL ' + String(finalized?.ok) + ' ' + verifiedOid);
      }
      answer('已派工 ' + tasks.map(t=>t.title).join(','));
    } else {
      event('WAKE ' + request.slice(0, 80));
      if (request.includes('人答复')) answer('已收到你的答复');
      else {
        const {tasks} = await run('ListTasks', {});
        const batch=tasks.filter(t=>['交付 first','交付 second'].includes(t.title));
        if (!batch.length) answer('林夏汇总了子任务结果');
        else if (request.includes('TASK-2') && batch.length===2 && batch.every(t=>t.status==='in_review')) {
          const ids=batch.map(t=>t.id).sort().join('、');
          event('FINAL-REPORT '+ids);
          answer('林夏汇总了子任务结果 '+ids);
        } else answer('收到单项进展，等待本批收齐');
      }
    }
  } else if (child) {
    event('begin ' + child + ' ' + cwd);
    if (child === 'first') {
      const replies=createInterface({input:process.stdin});
      send({id:'r6-perm',method:'item/commandExecution/requestApproval',params:{threadId,turnId:turn.id,
        cwd,command:'npm test --offline',reason:'运行离线自检'}});
      for await (const line of replies) {
        const message=JSON.parse(line);
        if(message.id==='r6-perm') {event('permission '+message.result?.decision);break;}
      }
      await wait('release');
    }
    if (child === 'alpha' || child === 'beta') {
      await wait('parallel');
      const file = child==='alpha' ? 'index.html' : 'beta.txt';
      writeFileSync(join(cwd,file), '<html><body>交付 ' + child + '</body></html>');
      await run('GitCommit',{paths:[file],message:'change '+child,expectedHeadOid:await head(cwd)});
      event('end ' + child);
      answer('等待个人批准');
      return;
    }
    if (child === 'second') await wait('finish');
    // Lock refusal and retry must stay on the same version of the selected page.
    if (!existsSync(join(root, 'lock-only')))
      writeFileSync(join(cwd,'index.html'), '<html><body>交付 ' + child + '</body></html>');
    event('end ' + child);
    await run('UpdateTask', { taskId: request.match(/R6_WRITE_\w+ (TASK-\d+)/)[1], status: 'in_review', appendNotes: child + ' 完成' });
    answer('已写入 ' + child);
  } else if (request.split('\n')[0] === 'R6_CHECK_READY') {
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const file = params.input.find(x => x.type === 'localImage');
    const hash = file && createHash('sha256').update(readFileSync(file.path)).digest('hex');
    const { evidence } = JSON.parse(prompt.split('\n')[1]);
    writeFileSync(join(root, 'retry.json'), JSON.stringify({ hash, page: evidence?.sceneState?.pagePath }));
    await wait('reply');
    answer('原截图已收到');
  } else if (request.includes('R6_SIMPLE')) {
    writeFileSync(join(cwd, 'index.html'), '<html><body>直接写入</body></html>');
    answer('直接完成');
  } else if (request.includes('R6_ASK')) {
    await run('AskUser', { questions: [{ header:'色彩', question:'选哪个颜色？', context:'影响主色',
      multiSelect:false, options:[{label:'蓝色',description:'推荐'},{label:'紫色',description:'备选'}] }] });
    answer('继续独立工作');
  } else if (request.includes('R6_PLAN') || request.includes('R6_AUTO') || request.includes('R6_GIT')) {
    await run('CreateTask', { title:'越过计划' });
    const names = request.includes('R6_GIT') ? ['alpha','beta'] : request.includes('R6_AUTO') ? ['third'] : ['first', 'second'];
    answer(JSON.stringify({roomPlan:{summary:'分组修改与校验',tasks:names.map(title=>({title,role:'实现',writes:true,dependsOn:[]}))}}));
  } else answer('参谋意见');
}

function setup(ctx) {
  const cli = join(ctx.root, 'fixture.mjs');
  const code = readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
    .replace("if (prompt.includes('P0C_DISPATCH')", 'await (' + respond.toString() + ")(); if (prompt.includes('P0C_DISPATCH')");
  writeFileSync(cli, code);
  symlinkSync(process.execPath, join(ctx.root,'node'));
  for (const name of ['codex','opencode'])
    writeFileSync(join(ctx.root,name), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n',{mode:0o755});
  ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
}
async function exercise(t, ctx, scenario) {
  if (process.platform === 'win32') return t.skip('POSIX CLI');
  const cwd = join(ctx.root, 'project');
  mkdirSync(cwd);
  setup(ctx);
  await initProfile(ctx.userData);
  const app = await launchApp(ctx,{roomShell:true});
  const { page, electronApp } = app, native=dialogs(app);
  page.setDefaultTimeout(8500);
  const events = () => existsSync(join(ctx.root,'events')) ? readFileSync(join(ctx.root,'events'),'utf8') : '';
  const until = (text, fn) => waitFor(text, fn, {timeoutMs: 16000});
  const shot = async name => {
    const dir = process.env.AHA_ROOM_SHOTS ||
      (['permission', 'ask-rollup', 'agent-task', 'git-approval'].includes(name) && process.env.AHA_R10_IMAGES);
    if (dir) {mkdirSync(dir,{recursive:true});await page.screenshot({path:join(dir,'17-'+name+'.png')});}
  };
  const info=page.locator('#info');
  const open=async name=>{
    if (!await info.isVisible()) await page.click('#infoToggle');
    await openRoomInfo(info, name);
  };
  const ask=async text=>{
    if (!await page.locator('#question').isVisible()) await page.click('#chatToggle');
    await page.fill('#question',text);await page.press('#question','Enter');
  };
  const view=()=>electronApp.evaluate(async ({BrowserWindow})=>{
    const layers = BrowserWindow.getAllWindows()[0].contentView.children;
    const v=layers.find(v=>v.webContents.getURL().startsWith('http://127.0.0.1:'));
    return v && {id:v.webContents.id, visible:v.getVisible(), text:await v.webContents.executeJavaScript('document.body.innerText'),
      dock:layers.find(l=>l.webContents.getURL().includes('dock.html'))?.getVisible()};
  });
  const text=async value=>until(value,async()=> (await view())?.text.includes(value));
  const project=async()=>{
    await page.evaluate(() => {
      window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{
        if(state.model)window.roomRuntime={instanceId,busy:state.dock?.busy,enabled:state.coordination?.enabled,readOnly:state.readOnly,provider:state.model.provider};
      });
      const key = 'aha.launcher.prefs';
      localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: 'codex' }));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    await native.nextOpenDialog({filePaths:[cwd]});
    await page.getByRole('button',{name:'新建项目'}).click();
    // Request human review explicitly. The R9 default auto-reviews this synthetic command.
    await page.locator('.rc-initial .room-config-trigger[data-provider=codex]').click();
    await page.locator('.rc-permission').click();
    await page.locator('[data-tier=ask]').click();
    await page.getByRole('button',{name:'应用',exact:true}).click();
    await page.getByRole('button', { name: '确认创建项目', exact: true }).click();
    await page.locator('#chat #empty').waitFor();
    await page.locator('#composeBar .room-config-trigger[data-permission=ask]').waitFor();
    await electronApp.evaluate(({BrowserWindow})=>{
      const host=BrowserWindow.getAllWindows()[0].artifactTestHost;
      host.captures=[];
      const snapshots=host.workspaceBinding.snapshots, capture=snapshots.capture.bind(snapshots);
      snapshots.capture=async (...args)=>{
        const r=await capture(...args);
        // Compete for the same directory from the snapshot restore path during a live turn.
        const lock = await snapshots.externalLock(args[0],async()=> 'free').catch(e=>e.code);
        host.captures.push([Date.now(),args[1]?.trigger,args[1]?.agentId,r.snapshot.snapshotId,lock]);
        return r;
      };
    });
  };
  const captures=()=>electronApp.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].artifactTestHost.captures);
  try {
    await scenario({cwd,page,native,open,ask,view,text,until,events,shot,info,project,captures,electronApp});
    t.diagnostic('Snapshots ' + JSON.stringify(await captures()));
  } catch(e) {
    t.diagnostic((await page.locator('body').innerText().catch(()=>'' )).slice(-1200));
    await shot('failure').catch(()=>{});
    throw e;
  } finally {
    t.diagnostic(events().split('\n').filter(s=>/^\d+ \d+ /.test(s)).join('\n'));
  }
  await quitApp(app);
  await leakCheck(ctx);
}
spec('17-room-coordination','R6a plans, serial shared writers, empty room, native view, wakes and automatic dispatch',
  (t,ctx)=>exercise(t,ctx,async({cwd,page,open,ask,view,text,until,events,shot,info,project,captures})=>{
    await project();
    await ask('R6_PLAN');
    await page.locator('.room-plan').waitFor();
    assert.match(events(),/CreateTask 403/);
    assert.doesNotMatch(events(), /SpawnAgent/);
    await shot('plan');
    await page.getByText('确认并启动').click();
    await until('first starts',()=>events().includes('begin first'));
    await until('two admissions',()=>events().match(/SpawnAgent 200/g)?.length===2);
    assert.doesNotMatch(events(), /begin second/);
    await open('助理');
    await info.locator('.room-secondary [data-entry=agents] .room-dot').waitFor();
    await info.locator('.room-slots [data-entry=tasks] .room-dot').waitFor();
    assert.equal(await info.locator('.room-slots [data-entry=tasks] .room-count').innerText(), '2');
    assert.equal(await info.locator('.room-secondary [data-entry=list] .room-count').innerText(), '2');
    assert.equal(await info.locator('.room-secondary [data-entry=list] .room-dot').count(), 0);
    await shot('permission');
    await info.locator('.ws-agent-actions .is-approve').first().click();
    await until('permission accepted',()=>events().includes('permission accept'));
    await info.locator('.room-secondary [data-entry=agents] .room-count',{hasText:/^1$/}).waitFor();
    const first=info.locator('.ws-agent-title',{hasText:'first'});
    await first.click();
    await page.locator('aside #info').waitFor();
    await info.locator('.ws-agent-title',{hasText:'first'}).click();
    assert.equal(await page.locator('.room-agent-tab').count(),1);
    await shot('agent-empty');
    await page.locator('#stage .ws-board-ref-btn',{hasText:'TASK-1'}).first().click();
    await info.locator('.ws-task-detail').waitFor();
    await shot('agent-task');
    await open('助理');
    await page.getByLabel('关闭 @first',{exact:true}).click();
    await page.locator('.room-center #info').waitFor();
    writeFileSync(join(ctx.root,'release'),'');
    await until('second starts',()=>events().includes('begin second'));
    assert.ok(events().indexOf('end first') < events().indexOf('begin second'));
    await text('交付 first');
    await until('dock attached after promotion', async () => (await view())?.dock);
    const before=await view();
    assert.equal(before.visible,true);
    await open('助理');
    await info.locator('.ws-agent-title',{hasText:'second'}).click();
    await until('native view hidden',async()=> (await view())?.visible===false);
    const hidden=await view();
    assert.equal(before.id,hidden.id);
    assert.ok(!hidden.dock);
    await page.getByLabel('返回主产物',{exact:true}).first().click();
    await until('native resumes',async()=> (await view())?.visible);
    assert.deepEqual(await view(),before);
    t.diagnostic('resumed without reload ' + JSON.stringify(await view()));
    await page.locator('.room-agent-tab button').first().click();
    await until('hidden again',async()=> !(await view())?.visible);
    writeFileSync(join(ctx.root,'finish'),'');
    await until('second finishes',()=>events().includes('end second'));
    await until('second snapshot',async()=> (await captures()).filter(x=>x[1]==='post-turn').length>=3);
    assert.deepEqual(await view(),hidden);
    await shot('agent');
    await page.getByLabel('返回主产物',{exact:true}).first().click();
    await text('交付 second');
    t.diagnostic('native ' + JSON.stringify({before,hidden,returned:await view()}));
    await page.click('#chatToggle');
    await page.locator('.answer',{hasText:'林夏汇总了子任务结果'}).first().waitFor({timeout:20000});
    const reports=page.locator('.answer',{hasText:'林夏汇总了子任务结果 TASK-1、TASK-2'});
    await reports.first().waitFor();
    assert.equal(await reports.count(),1);
    assert.equal(events().match(/FINAL-REPORT /g)?.length,1);
    assert.ok(events().indexOf('end second')<events().indexOf('FINAL-REPORT'));
    t.diagnostic('C2 final bubbles='+await reports.count()+' after second, '+await reports.first().innerText());
    await shot('wake');
    await page.waitForFunction(() => window.roomRuntime?.busy === false);
    await ask('R6_SIMPLE');
    await text('直接写入');
    await ask('R6_ASK');
    await page.locator('.ws-ask').waitFor();
    await page.locator('#infoToggle .room-dot').waitFor();
    await open('清单');
    await info.locator('[data-entry=list] .room-dot').waitFor();
    await info.locator('[data-entry=tasks] .room-dot').waitFor();
    const more = info.getByLabel('更多栏目');
    await more.click();
    await info.locator('.room-catalog [data-entry=settings]').press('Alt+2');
    await info.locator('.room-slots [data-entry=settings]').waitFor();
    await info.locator('[aria-label=更多栏目] .room-dot').waitFor();
    await shot('ask-rollup');
    await more.press('Alt+Backspace');
    await info.locator('.room-slots [data-entry=tasks]').waitFor();
    assert.equal(await info.locator('[aria-label=更多栏目] .room-dot').count(),0);
    await page.click('#chatToggle');
    await page.locator('.answer',{hasText:'继续独立工作'}).waitFor();
    await shot('ask');
    await page.locator('.ws-ask').getByText('蓝色').click();
    await page.getByText('答复',{exact:true}).click();
    await page.locator('.answer',{hasText:'已收到你的答复'}).waitFor();
    await open('工作流设置');
    await page.getByLabel('编排启动方式').selectOption('auto');
    await shot('auto');
    await ask('R6_AUTO');
    await text('交付 third');
    assert.equal(await page.locator('.room-plan').count(),0);
    assert.equal((await captures()).filter(x=>x[1]==='post-turn').length>=7,true);
    assert.equal(events().match(/FINAL-REPORT /g)?.length,1);
    await shot('completed');
  }));

for (const unconfirmed of [false, true]) spec('17-room-git' + (unconfirmed ? '-offline' : ''),
  'R6a Git worktrees stay independent until person-approved delivery and clean finalize ' + (unconfirmed ? '(offline)' : '(confirmed)'),
  (t,ctx)=>exercise(t,ctx,async({cwd,page,open,ask,view,text,until,events,shot,info,project,native,electronApp})=>{
    await git(ctx,['init','-q','-b','preview'],cwd);
    await git(ctx,['config','user.name','Fixture'],cwd);
    await git(ctx,['config','user.email','fixture@example.invalid'],cwd);
    writeFileSync(join(cwd,'index.html'),'<body>主目录原文</body>');
    await git(ctx,['add','index.html'],cwd);
    await git(ctx,['commit','-qm','fixture'],cwd);
    const start=await git(ctx,['rev-parse','HEAD'],cwd);
    // R9 confirmed writers supply the real ceiling. Also exercise the original
    // offline denial with an unconfirmed driver report, without changing Git or policy code.
    if (unconfirmed) await electronApp.evaluate(() => {
      const load = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json');
      const proto = load('./dist-electron/workstream/workstream-session-sync.js').WorkstreamSessionSync.prototype;
      const report = proto.onRoomTurn;
      proto.onRoomTurn = function (info) { return report.call(this, { ...info, effectivePermission: null }); };
    });
    await project();
    await text('主目录原文');
    await page.waitForFunction(() => window.roomRuntime?.enabled);
    const before=await view();
    const policy=await page.evaluate(async()=>{
      const api=window.vibeMeet.workstream;
      const workstreamId=(await api.snapshot()).snapshot.activeWorkstreamId;
      return api.updateGitDelivery({workstreamId,config:{ceiling:'deliver-target',allowedTargetBranches:['preview'],allowedRemotes:['origin'],protectedBranches:['main','release']},goal:'deliver-target'});
    });
    assert.ok(policy.ok,policy.error);
    t.diagnostic('delivery ' + JSON.stringify(policy));
    await open('工作流设置');
    await page.getByLabel('编排启动方式').selectOption('auto');
    await ask('R6_GIT');
    await until('parallel workers',()=>events().includes('begin alpha')&&events().includes('begin beta'));
    assert.equal(new Set([...events().matchAll(/begin (?:alpha|beta) (.+)/g)].map(m=>m[1])).size,2);
    await page.locator('.room-pending-git').waitFor();
    t.diagnostic('before '+ JSON.stringify(before) + ' and both workers active ' + JSON.stringify(await view()));
    writeFileSync(join(ctx.root,'parallel'),'');
    await until('review two isolated commits',()=>events().match(/GitCommit 200/g)?.length===2);
    await page.locator('.room-pending-git button',{hasText:'查看代理'}).click();
    await info.locator('.room-secondary [data-entry=agents][aria-pressed=true]').waitFor();
    await open('清单');
    await info.getByText('交付 alpha',{exact:true}).first().click();
    await info.locator('.ws-task-detail .ws-wt-actions button',{hasText:'查看变更'}).first().click();
    const selected=await info.locator('.wrp-git-target-label').getAttribute('title');
    assert.equal(selected,events().match(/begin alpha (.+)/)[1]);
    if (!unconfirmed) await checkWorktreeRefresh(t, ctx, page, info, cwd, selected);
    await info.getByText('index.html',{exact:true}).first().click();
    await info.getByText(/交付 alpha/).first().waitFor();
    await shot('git-diff');
    t.diagnostic('worktree review ' + selected);
    await info.locator('.wrp-git-target-back').click();
    await info.locator('.wrp-change-list').getByText(/工作区干净/).waitFor();
    assert.equal(await info.locator('.wrp-git-target-label').count(), 0);
    await page.locator('.room-pending-git button',{hasText:'待审批'}).click();
    await info.locator('.room-secondary [data-entry=worktrees][aria-pressed=true]').waitFor();
    const approve=info.locator('.gdb-approval-card .is-primary');
    await approve.first().waitFor();
    await shot('git-approval');
    for(let i=0;i<2;i++) {
      await approve.first().click();
      await until('approved ' + i,async()=> (await approve.count())===1-i);
    }
    const observed=await view();
    t.diagnostic('after approvals '+JSON.stringify(observed));
    assert.equal(observed.text,before.text);
    assert.equal(await git(ctx,['rev-parse','HEAD'],cwd),start);
    writeFileSync(join(cwd,'user.txt'),'in progress');
    for(const button of ['取消','确认','确认'])
      await native.nextMessageBox({match:'确认本次本地快进合入',button});
    writeFileSync(join(ctx.root,'integrate'),'');
    await until('dirty target refused',()=>events().includes('DIRTY '));
    assert.match(events(),/已取消本次合入/);
    assert.match(events(),/target_dirty/);
    assert.equal(await git(ctx,['rev-parse','HEAD'],cwd),start);
    await page.click('#chatToggle');
    await page.getByText(/主目录有未提交/).first().waitFor();
    await shot('target-dirty');
    renameSync(join(cwd,'user.txt'),join(ctx.root,'preserved.txt'));
    writeFileSync(join(ctx.root,'finalize'),'');
    await text('交付 alpha');
    await until('finalized',()=>events().includes('FINAL true'));
    if (unconfirmed) assert.match(events(),/GitPush 403 .*network permission is off/);
    else assert.match(events(),/GitPush 409 .*remote_unconfirmed/);
    assert.equal(await git(ctx,['remote'],cwd),'');
    assert.doesNotMatch(events(), /GitPush 200/);
    const tip=await git(ctx,['rev-parse','HEAD'],cwd);
    assert.notEqual(start,tip);
    assert.ok(events().includes('FINAL true '+tip));
    assert.match(readFileSync(join(cwd,'beta.txt'),'utf8'),/beta/);
    assert.equal(await git(ctx,['status','--porcelain'],cwd),'');
    t.diagnostic('main '+start+' -> '+tip+' '+JSON.stringify(await view()));
    const dialogs=(await native.calls()).filter(c=>c.message?.includes('确认本次本地快进合入'));
    assert.deepEqual(dialogs.map(d=>d.response),[0,1,1]);
    for(const d of dialogs) assert.ok(d.message.includes('目标分支 preview') && d.message.includes('待合入提交 '+tip));
    const ceiling=await page.evaluate(async()=>{
      const snapshot=(await window.vibeMeet.workstream.snapshot()).snapshot;
      return snapshot.workstreams.find(w=>w.id===snapshot.activeWorkstreamId).autonomy.memberCeiling;
    });
    assert.equal(ceiling.network,!unconfirmed);
    assert.deepEqual(ceiling.permission,{permissionMode:'ask',readOnly:false});
    t.diagnostic(JSON.stringify({dialogs,ceiling}));
    await native.assertClean();
    await page.getByText(/主目录有未提交/).first().waitFor({state:'detached'});
    assert.equal(await page.getByText(/主目录有未提交/).count(),0);
    t.diagnostic('C1 dirty warning cleared after matching local fast-forward');
    await shot('git-final');
    assert.equal(observed.id,before.id);
  }));

spec('17-room-handover','R6a historical preview holds queued worker, active worker finishes, explicit workbench takeover consumes once',
  (t,ctx)=>exercise(t,ctx,async({cwd,page,open,ask,view,text,until,events,shot,info,project,native,captures})=>{
    writeFileSync(join(cwd,'index.html'),'<body>初始</body>');
    await project();
    const version=page.locator('#versionMenu');
    const picker=page.getByRole('dialog',{name:'版本号'});
    await ask('@阿澈 核对样式');
    await page.locator('.answer',{hasText:'参谋意见'}).waitFor();
    assert.match(events(),/readOnly mcp=false .*核对样式/);
    await ask('R6_SIMPLE');
    await text('直接写入');
    const direct=(await captures()).slice(0,2);
    assert.deepEqual(direct.map(row=>[row[1], row[4]]),[['pre-turn','workspace_write_locked'],['post-turn','workspace_write_locked']]);
    assert.notEqual(direct[0][3],direct[1][3]);
    const frozen=direct[0][3];
    await until('version synchronized after write', async () => await version.getAttribute('data-version') === direct[1][3]);
    assert.equal(await version.getAttribute('data-version'),direct[1][3]);
    assert.match(frozen,/^[0-9a-f]{64}$/);
    const ensure=()=>page.evaluate(async()=>{
      const api=window.vibeMeet.workstream;
      return api.ensureOrchestrator({workstreamId:(await api.snapshot()).snapshot.activeWorkstreamId});
    });
    await native.nextMessageBox({match:'由开发工作台接管',button:'取消'});
    const canceled=await ensure();
    assert.equal(canceled.ok,false);
    await ask('R6_PLAN');
    await page.locator('.room-plan').waitFor();
    const liveId=(await view()).id;
    await version.click();
    await picker.getByRole('button',{name:'检查并刷新工作区更新'}).click();
    await picker.getByText('已是最新').waitFor();
    assert.equal((await view()).id,liveId);
    assert.equal(await version.getAttribute('data-version'),direct[1][3]);
    await page.keyboard.press('Escape');
    await picker.waitFor({state:'hidden'});
    await page.getByText('确认并启动').click();
    await until('waiting on user',()=>events().includes('begin first'));
    await open('助理');
    await info.locator('.ws-agent-actions .is-approve').first().click();
    await until('permission',()=>events().includes('permission accept'));
    await page.click('#chatToggle');
    await version.click();
    await picker.locator('[data-version="'+frozen+'"]').click();
    await text('初始');
    await page.waitForFunction(()=>window.roomRuntime?.readOnly && !window.roomRuntime?.enabled);
    const before=await view();
    writeFileSync(join(ctx.root,'release'),'');
    await until('ongoing write accepted',()=>events().includes('end first'));
    await until('post-turn on inactive version',async()=> (await captures()).some(x=>x[1]==='post-turn'&&x[2].startsWith('wsa_')));
    await ask('@林夏 核对历史');
    await until('historical denied MCP',()=>/readOnly mcp=false .*核对历史/.test(events()));
    assert.doesNotMatch(events(),/begin second/);
    assert.equal((await view()).id,before.id);
    await page.waitForFunction(()=>window.roomRuntime?.busy===false);
    await shot('historical');
    await native.nextMessageBox({match:'由开发工作台接管',button:'确认'});
    const takeover=await ensure();
    assert.ok(takeover.ok,takeover.error);
    await until('pending completion transferred',()=>events().includes('WORKBENCH WAKE TASK-1'));
    assert.doesNotMatch(events(),/begin second/);
    await version.click();
    await picker.locator('[data-version=working]').click();
    await page.waitForFunction(()=>window.roomRuntime?.enabled);
    await until('second resumed',()=>events().includes('begin second'));
    await text('交付 first');
    assert.equal(events().match(/WORKBENCH WAKE TASK-1/g)?.length,1);
    assert.doesNotMatch(events(),/\d+ WAKE \[Workstream/);
    writeFileSync(join(ctx.root,'finish'),'');
    await text('交付 second');
    await ask('R6_SIMPLE');
    await until('idle old suspended and room resumes',()=>events().match(/workspaceWrite mcp=true R6_SIMPLE/g)?.length===2);
    await text('直接写入');
    assert.equal(events().match(/WORKBENCH WAKE TASK-1/g)?.length,1);
    t.diagnostic('takeover '+JSON.stringify((await native.calls()).filter(c=>c.message?.includes('接管'))));
    await native.assertClean();
    await shot('handover');
  }));

spec('17-room-opencode','R6a OpenCode blocks mutations and retains reports until the person restores a writable CLI',
  (t,ctx)=>exercise(t,ctx,async({cwd,page,open,ask,view,text,until,events,shot,info,project,native})=>{
    writeFileSync(join(cwd,'index.html'),'<body>原始版本</body>');
    await project();
    await ask('R6_PLAN');
    await page.getByText('确认并启动').click();
    await open('助理');
    await info.locator('.ws-agent-actions .is-approve').first().click();
    await until('permission',()=>events().includes('permission accept'));
    await page.click('#chatToggle');
    const select = async cli => {
      await page.waitForFunction(()=>window.roomRuntime?.busy===false);
      await page.locator('#composeBar .room-config-trigger').click();
      await page.locator('.rc-engines [data-engine="'+cli+'"]').click();
      await page.getByRole('button',{name:'应用',exact:true}).click();
      await page.locator('.room-config-menu').waitFor({state:'hidden'});
      await page.waitForFunction(id=>window.roomRuntime?.provider===id,cli);
    };
    await select('opencode');
    const current=await page.evaluate(async()=>{
      const api=window.vibeMeet.workstream;
      const workstreamId=(await api.snapshot()).snapshot.activeWorkstreamId;
      const mutation=await api.updateGitDelivery({workstreamId,goal:'deliver-target'});
      return {...window.roomRuntime,mutation};
    });
    t.diagnostic(JSON.stringify(current));
    assert.ok(!current.enabled && current.readOnly && !current.mutation.ok);
    assert.match(current.mutation.error,/只读/);
    writeFileSync(join(ctx.root,'release'),'');
    await text('交付 first');
    await page.locator('.room-wake-hint').waitFor();
    assert.doesNotMatch(events(),/begin second| WAKE /);
    await shot('opencode-paused');
    await select('codex');
    await until('second resumed',()=>events().includes('begin second'));
    writeFileSync(join(ctx.root,'finish'),'');
    await text('交付 second');
    await page.locator('.answer',{hasText:'林夏汇总了子任务结果'}).first().waitFor({timeout:20000});
    await native.assertClean();
  }));

spec('17-room-detached','R6a directory loss stops live writer and fences queue until relocation and review, demo has no MCP',
  (t,ctx)=>exercise(t,ctx,async({cwd,page,open,ask,text,until,events,shot,info,project,native})=>{
    writeFileSync(join(cwd,'index.html'),'<body>原始版本</body>');
    await project();
    await ask('R6_PLAN');
    await page.getByText('确认并启动').click();
    await until('two admissions',()=>events().match(/SpawnAgent 200/g)?.length===2);
    await open('助理');
    await info.locator('.ws-agent-actions .is-approve').first().click();
    await until('permission',()=>events().includes('permission accept'));
    await page.click('#chatToggle');
    const moved=join(ctx.root,'moved');
    renameSync(cwd,moved);
    writeFileSync(join(moved,'note.txt'),'changed');
    const relocate=page.getByRole('button',{name:'重定位文件夹'}).first();
    await relocate.waitFor({timeout:14000});
    const workers=()=>page.evaluate(async()=>{
      const api=window.vibeMeet.workstream, snapshot=(await api.snapshot()).snapshot;
      return snapshot.agents.filter(a=>['first','second'].includes(a.handle))
        .map(a=>({handle:a.handle,status:a.status,unknown:a.lastOutcomeUnknown,queued:a.pendingMessageCount,cwd:a.cwd}));
    });
    await until('writer unknown',async()=> (await workers()).some(a=>a.handle==='first'&&a.unknown));
    t.diagnostic('detached '+JSON.stringify(await workers()));
    assert.ok((await workers()).some(a=>a.handle==='second' && a.queued>0));
    await ask('@林夏 核对失效目录');
    await until('detached no mcp',()=>events().includes('readOnly mcp=false 核对失效目录'));
    await page.waitForFunction(()=>window.roomRuntime?.busy===false);
    await shot('detached');
    await native.nextOpenDialog({filePaths:[moved]});
    await native.nextMessageBox({match:'目录内容已变化',button:'确认重定位'});
    await native.nextMessageBox({match:'已重定位项目',button:'取消'});
    await relocate.click();
    const resume=page.getByText('核对重定位目录并恢复队列');
    await resume.waitFor();
    assert.doesNotMatch(events(),/end first|begin second/);
    await native.nextMessageBox({match:'已重定位项目',button:'确认'});
    await resume.click();
    await page.waitForFunction(()=>window.roomRuntime?.enabled);
    t.diagnostic('rebound '+JSON.stringify(await workers()));
    await open('助理');
    await shot('review-unknown');
    assert.doesNotMatch(events(),/end first|begin second/);
    await info.getByText('Acknowledge',{exact:true}).click();
    await until('queue releases in moved directory',()=>events().includes('begin second '+moved));
    writeFileSync(join(ctx.root,'finish'),'');
    await text('交付 second');
    assert.ok(!existsSync(cwd));
    await page.getByRole('button',{name:'体验只读演示房'}).click();
    await page.getByText('只读演示房 · 潮汐音乐节 · 选票',{exact:true}).waitFor();
    await page.locator('#chat #empty').waitFor();
    await page.locator('#composeBar .room-config-trigger[data-permission=read-only]').waitFor();
    await ask('核对演示只读');
    await until('demo no mcp',()=>events().includes('readOnly mcp=false 核对演示只读'));
    await page.locator('.answer',{hasText:'参谋意见'}).first().waitFor();
    await shot('demo');
    await native.assertClean();
  }));

for (const owner of ['child', 'external']) {
  spec('17-room-lock-' + owner, 'web crop retry after a real directory lock refusal by ' + owner, async (t, ctx) => {
    await exercise(t, ctx, async ({ cwd, page, project, text, ask, open, info, until, events, shot, electronApp, native }) => {
      const child = owner === 'child';
      const entry = child ? 'index.html' : 'dist/index.html';
      const signal = name => writeFileSync(join(ctx.root, name), '');
      if (!child) mkdirSync(join(cwd, 'dist'));
      writeFileSync(join(cwd, entry),
        '<meta charset="utf-8"><button style="position:fixed;top:90px;left:30px;width:180px;height:60px">原选区按钮</button>');
      await project();
      await text('原选区按钮');
      if (child) {
        assert.equal(existsSync(join(cwd, '.git')), false);
        signal('lock-only');
        await ask('R6_PLAN');
        await page.getByText('确认并启动').click();
        await until('first started', () => events().includes('begin first'));
        await open('助理');
        await info.locator('.ws-agent-actions .is-approve').first().click();
        await until('first approved', () => events().includes('permission accept'));
        await page.click('#chatToggle');
        await until('main idle', () => page.evaluate(() => window.roomRuntime?.busy === false));
      }
      await page.evaluate(() => {
        window.tokens = [];
        window.vibeMeet.artifactView.onState(s => {
          if ('packet' in s) {
            window.tokens.push(s.packet?.token ?? null);
            window.crop = s.packet;
          }
        });
      });
      await page.click('#chatArea');
      await page.locator('#cancelSelection').waitFor();
      await until('drag ready', () => electronApp.evaluate(({ webContents }) =>
        webContents.getAllWebContents().find(w => w.getURL().startsWith('http://127.0.0.1:'))
          .executeJavaScript('document.documentElement.style.cursor === "crosshair"')));
      for (const [type, x, y] of [['mouseMove',24,84], ['mouseDown',24,84], ['mouseMove',216,156], ['mouseUp',216,156]])
        await electronApp.evaluate(({ webContents }, input) => {
          const wc = webContents.getAllWebContents().find(w => w.getURL().startsWith('http://127.0.0.1:'));
          wc.focus();
          wc.sendInputEvent({ ...input, button:'left', clickCount:1 });
        }, { type, x, y });
      await page.locator('#chatSelection img').waitFor();
      const token = await page.evaluate(() => window.crop.token);
      assert.ok(token);
      const starts = () => events().split('\n').filter(line => line.includes('turn ') && line.includes('R6_CHECK_READY')).length;
      const frame = async name => {
        // Count the actual blue border in the native view, not a hidden overlay node.
        const { blue, png } = await electronApp.evaluate(async ({ webContents }, save) => {
          const wc = webContents.getAllWebContents().find(w => w.getURL().startsWith('http://127.0.0.1:'));
          const image = await wc.capturePage();
          const data = image.toBitmap();
          let blue = 0;
          for (let i = 0; i < data.length; i += 4)
            if (data[i] > 210 && data[i+1] < 125 && data[i+2] < 110) blue++;
          return { blue, png: save && image.toPNG().toString('base64') };
        }, !!name && !!process.env.AHA_ROOM_SHOTS);
        if (png) writeFileSync(join(process.env.AHA_ROOM_SHOTS, '17-' + name + '-web.png'), Buffer.from(png, 'base64'));
        return blue;
      };
      const snapshot = async stage => {
        const name = owner + '-' + stage;
        await shot(name);
        assert.ok(await page.locator('#chatSelection img').isVisible());
        const src = await page.locator('#chatSelection img').getAttribute('src');
        const hash = createHash('sha256').update(Buffer.from(src.split(',')[1], 'base64')).digest('hex');
        const result = {
          sameToken: await page.evaluate(t => window.crop?.token === t && window.tokens.slice(window.tokens.indexOf(t)).every(v => v === t), token),
          hash, page: await page.evaluate(() => window.crop.sceneState.pagePath),
          capsule: await page.locator('#chatSelection').count(), blue: await frame(name),
          question: await page.inputValue('#question'), starts: starts(),
        };
        t.diagnostic(name + ' ' + JSON.stringify(result));
        assert.ok(result.sameToken && result.blue > 100);
        assert.equal(result.page, entry);
        assert.equal(result.capsule, 1);
        assert.equal(result.starts, 0);
        return result;
      };
      await until('blue border', async () => await frame() > 100);
      const before = await snapshot('before');
      if (!child) {
        const held = await electronApp.evaluate(async ({ BrowserWindow }, cwd) => {
          const s = BrowserWindow.getAllWindows()[0].artifactTestHost.workspaceBinding.snapshots;
          const ready = Promise.withResolvers(), done = Promise.withResolvers();
          const end = s.externalLock(cwd, () => { ready.resolve(); return done.promise; });
          globalThis.releaseTestLock = () => { done.resolve(); return end; };
          await ready.promise;
          return s.externalLock(cwd, async () => 'unexpected').catch(e => e.code);
        }, cwd);
        assert.equal(held, 'workspace_write_locked');
        t.diagnostic('externalLock contention ' + held);
      }
      await ask('R6_CHECK_READY');
      const error = page.locator('#error').filter({ hasText: '目录正在由' });
      await error.waitFor();
      t.diagnostic(await error.innerText());
      await until('draft restored', async () => await page.inputValue('#question') === 'R6_CHECK_READY');
      const denied = await snapshot('refused');
      assert.equal(denied.hash, before.hash);
      assert.equal(denied.question, 'R6_CHECK_READY');
      assert.equal(existsSync(join(ctx.root, 'retry.json')), false);
      if (child) {
        assert.match(await error.innerText(), /@first/);
        assert.ok(!events().includes('end first'));
        signal('release');
        await until('second started', () => events().includes('begin second'));
        signal('finish');
        await until('one final report', () => events().includes('FINAL-REPORT TASK-1、TASK-2'));
        await until('report finished', () => page.evaluate(() => window.roomRuntime?.busy === false));
        assert.equal(events().split('FINAL-REPORT').length, 2);
      } else await electronApp.evaluate(() => globalThis.releaseTestLock());
      await page.press('#question', 'Enter');
      await until('retry delivered', () => existsSync(join(ctx.root, 'retry.json')));
      const wire = JSON.parse(readFileSync(join(ctx.root, 'retry.json'), 'utf8'));
      assert.deepEqual(wire, { hash: before.hash, page: entry });
      await page.locator('#chatSelection').waitFor({ state: 'detached' });
      await until('blue border cleared', async () => await frame() === 0);
      assert.equal(await page.evaluate(() => window.crop), null);
      assert.equal(await page.inputValue('#question'), '');
      assert.equal(starts(), 1);
      await shot(owner + '-accepted');
      const blue = await frame(owner + '-accepted');
      t.diagnostic(owner + ' accepted before reply ' + JSON.stringify({ wire, starts: starts(), blue,
        capsule: await page.locator('#chatSelection').count(), question: await page.inputValue('#question') }));
      assert.equal(blue, 0);
      signal('reply');
      await page.getByText('原截图已收到', { exact: true }).waitFor();
      assert.equal(starts(), 1);
      assert.equal(await page.locator('#chatSelection').count(), 0);
      await native.assertClean();
    });
  });
}

spec('17-room-owner', 'R7 same file task approvals, independent discussion, delayed reports and tabs',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI');
    await exercise(t, ctx, async ({cwd, page, open, ask, info, project, shot, events, until}) => {
      await project();
      mkdirSync(join(cwd, 'a'));
      writeFileSync(join(cwd, 'a/报告.md'), '同一份报告');
      const pick = name => page.getByRole('button', {name, exact:true}).click();
      const room = name => page.locator('.roomItem', {hasText:name});
      const snapshot = () => page.evaluate(async () => (await window.vibeMeet.workstream.snapshot({})).snapshot);
      const enter = async name => {
        await room(name).click();
        await page.locator('.roomItem.on', {hasText:name}).waitFor();
        await page.locator('#question').waitFor();
      };
      await pick('选择主产物');
      await page.locator('.discussion-products button',{hasText:'a/报告.md'}).click();
      await page.locator('.art-markdown').waitFor();
      await ask('R6_PLAN');
      await page.getByText('确认并启动').click();
      await until('both workers admitted', () => events().match(/SpawnAgent 200/g)?.length === 2);
      await open('助理');
      await info.locator('.ws-agent-actions .is-approve').first().waitFor();
      await pick("宽屏展开");
      const a = await snapshot(), permission = a.permissionRequests[0];
      assert.ok(a.roomId && permission && a.tasks.length === 2);
      const show = () => info.locator('.ws-agent-title', {hasText:'first'}).click();
      await show();
      await show();
      assert.equal(await page.locator('.room-agent-tab').count(), 1);
      await shot('owner-permission');
      await pick('新建讨论室');
      await page.locator('.discussion-products button',{hasText:'a/报告.md'}).click();
      await pick('另开一室');
      await room('报告.md').waitFor();
      await page.locator('#question').waitFor();
      const b = await snapshot();
      assert.ok(b.roomId && b.roomId !== a.roomId);
      assert.equal(b.activeWorkstreamId, a.activeWorkstreamId);
      assert.deepEqual([b.tasks, b.agents, b.permissionRequests], [[], [], []]);
      assert.equal(await page.locator('.room-agent-tab').count(), 0);
      const refused = await page.evaluate(async ({agentId, workstreamId, id}) => {
        const api = window.vibeMeet.workstream;
        return [await api.respondAgentPermission({agentId, workstreamId, requestId:id, allow:true}),
          await api.agentTimeline({agentId, workstreamId}),
          await api.updateTaskStatus({workstreamId, taskId:'TASK-1', status:'done'})];
      }, permission);
      for (const r of refused) { assert.equal(r.ok, false); assert.match(r.error, /发起讨论室/); }
      t.diagnostic('Stale actions ' + JSON.stringify(refused));
      assert.doesNotMatch(events(), /permission accept|begin second/);
      await ask('乙室独立讨论');
      await page.locator('.answer', {hasText:'参谋意见'}).waitFor();
      assert.match(events(), /turn readOnly mcp=false 乙室独立讨论/);
      await shot('owner-other');
      await enter('项目讨论室');
      await page.locator('.room-agent-tab[data-active=true]').waitFor();
      await pick('关闭 @first');
      await open('助理');
      await info.locator('.ws-agent-actions .is-approve').first().click();
      await until('first still accepts permission after tab close', () => events().includes('permission accept'));
      await show();
      await page.getByLabel('返回主产物',{exact:true}).first().click();
      await enter('报告.md');
      writeFileSync(join(ctx.root, 'release'), '');
      await until('second writer begins', () => events().includes('begin second'));
      assert.ok(events().indexOf('end first') < events().indexOf('begin second'));
      writeFileSync(join(ctx.root, 'finish'), '');
      await until('two reports in review', () => events().match(/UpdateTask 200/g)?.length === 2);
      await page.waitForTimeout(1400);
      assert.doesNotMatch(events(), /FINAL-REPORT|WORKBENCH WAKE/);
      assert.doesNotMatch(await page.locator('#chat').innerText(), /子任务结果|已派工/);
      await enter('项目讨论室');
      await page.locator('.answer', {hasText:'林夏汇总了子任务结果 TASK-1、TASK-2'}).first().waitFor({timeout:18000});
      await page.locator('.room-agent-tab').waitFor();
      assert.equal(events().match(/FINAL-REPORT /g)?.length, 1);
      await shot('owner-report');
      await page.waitForFunction(() => window.roomRuntime?.busy === false);
      await ask('R6_ASK');
      await page.locator('.ws-ask').waitFor();
      const item = (await snapshot()).askUserQueue[0];
      await enter('报告.md');
      assert.deepEqual((await snapshot()).askUserQueue, []);
      assert.equal(await page.locator('.ws-ask').count(), 0);
      const answer = await page.evaluate(input => window.vibeMeet.workstream.answerAskUser(input),
        {workstreamId:a.activeWorkstreamId, askId:item.id, answers:null});
      assert.equal(answer.ok, false);
      assert.match(answer.error, /发起讨论室/);
      await enter('项目讨论室');
      await page.locator('.ws-ask').getByText('蓝色').click();
      await page.getByText('答复',{exact:true}).click();
      await page.locator('.answer',{hasText:'已收到你的答复'}).waitFor();
      t.diagnostic('Two rooms ' + JSON.stringify({alpha:a.roomId, beta:b.roomId, answer}));
    });
    const app = await launchApp(ctx,{roomShell:true});
    await app.page.locator('.room-agent-tab', {hasText:'@first'}).waitFor({timeout:8000});
    await app.page.locator('.answer',{hasText:'已收到你的答复'}).waitFor();
    assert.equal(await app.page.locator('#tabs > :first-child.room-primary').innerText(), 'a/报告.md');
    if (process.env.AHA_R7_PROOF) await app.page.screenshot({path:join(process.env.AHA_R7_PROOF,'17-restart.png')});
    await quitApp(app);
    await leakCheck(ctx);
  });

spec('17-room-deleted-owner', 'R7 deleting the author room preserves pending workers and explicit takeover',
  (t, ctx) => exercise(t, ctx, async ({cwd, page, open, ask, info, project, shot, events, until, native}) => {
    writeFileSync(join(cwd,'report.md'), '保留产物');
    await project();
    await ask('R6_PLAN');
    await page.getByText('确认并启动').click();
    await until('both jobs admitted', () => events().match(/SpawnAgent 200/g)?.length === 2);
    await open('助理');
    await info.locator('.ws-agent-actions .is-approve').first().waitFor();
    const snapshot = () => page.evaluate(async () => (await window.vibeMeet.workstream.snapshot()).snapshot);
    const {roomId, permissionRequests:[{workstreamId, agentId, id}]} = await snapshot();
    const history = join(ctx.userData,'profiles/default/artifact-rooms',createHash('sha256').update('room:' + roomId).digest('hex') + '.json');
    assert.ok(existsSync(history));
    const pick = name => page.getByRole('button', {name, exact:true}).click();
    await pick('新建讨论室');
    await page.locator('.discussion-products button').click();
    await pick('另开一室');
    await page.locator('.roomItem.on', {hasText:'report.md'}).waitFor();
    await page.locator('.roomItem', {hasText:'项目讨论室'}).click({button:'right'});
    await page.getByRole('menuitem', {name:'删除'}).click();
    await pick('确认删除');
    await until('deleted origin', () => !existsSync(history));
    await page.locator('.roomItem', {hasText:'项目讨论室'}).waitFor({state:'detached'});
    await ask('删除后另室独立讨论');
    await page.locator('.answer',{hasText:'参谋意见'}).waitFor();
    await page.waitForFunction(() => window.roomRuntime?.busy === false && !document.querySelector('.job .receipt'));
    assert.deepEqual((await snapshot()).permissionRequests, []);
    assert.doesNotMatch(events(), /permission accept|begin second|WORKBENCH WAKE/);
    await shot('deleted-owner');
    await pick('开发工作台');
    await page.locator('.wl, .local-terminal-workspace').first().waitFor();
    assert.equal((await snapshot()).permissionRequests[0].id, id);
    const reply = await page.evaluate(input => window.vibeMeet.workstream.respondAgentPermission(input),
      {workstreamId, agentId, requestId:id, allow:true});
    assert.ok(reply.ok, reply.error);
    await until('original permission accepted', () => events().includes('permission accept'));
    assert.doesNotMatch(events(), /begin second|WORKBENCH WAKE/);
    writeFileSync(join(ctx.root, 'release'), '');
    await until('second worker retained', () => events().includes('begin second'));
    assert.ok(events().indexOf('end first') < events().indexOf('begin second'));
    writeFileSync(join(ctx.root, 'finish'), '');
    await until('finished after deletion', () => events().match(/UpdateTask 200/g)?.length === 2);
    await page.waitForTimeout(1150);
    assert.doesNotMatch(events(), /WORKBENCH WAKE/);
    await native.nextMessageBox({match:'由开发工作台接管',button:'确认'});
    const takeover = await page.evaluate(workstreamId => window.vibeMeet.workstream.ensureOrchestrator({workstreamId}), workstreamId);
    assert.ok(takeover.ok, takeover.error);
    await until('pending reports transferred', () => events().includes('WORKBENCH WAKE TASK-1'));
    await page.waitForTimeout(650);
    assert.equal(events().match(/WORKBENCH WAKE TASK-1/g)?.length, 1);
    assert.ok(!existsSync(history));
    assert.equal(readFileSync(join(cwd,'report.md'),'utf8'), '保留产物');
    await pick('项目室');
    await page.locator('.roomItem.on', {hasText:'report.md'}).waitFor();
    await page.locator('.answer',{hasText:'参谋意见'}).waitFor();
    assert.equal((await snapshot()).tasks.length, 0);
    assert.ok(!existsSync(history));
    await shot('deleted-owner-back');
  }));

// A pending task targets its own worktree. The two navigation counts still describe the project root.
async function checkWorktreeRefresh(t, ctx, page, info, cwd, selected) {
  const list = info.locator('.wrp-change-list');
  await list.getByText('index.html', { exact: true }).waitFor();
  const original = await list.elementHandle();
  const extra = join(selected, 'background.txt');
  await page.evaluate(() => {
    window.worktreeFocusEvents = [];
    for (const type of ['blur', 'focus']) window.addEventListener(type, () => window.worktreeFocusEvents.push(type));
  });
  for (const step of ['add', 'remove']) {
    await info.getByLabel('更多栏目').click();
    const menu = info.locator('.room-catalog');
    await menu.waitFor();
    if (step === 'add') writeFileSync(extra, 'temporary file');
    else renameSync(extra, join(ctx.root, 'removed.txt'));
    await info.locator('.room-slots [data-entry=version]').click();
    await menu.waitFor({ state: 'detached' });
    await list.getByText('background.txt', { exact: true }).waitFor({ state: step === 'add' ? 'visible' : 'detached' });
    const child = await git(ctx, ['status', '--porcelain'], selected);
    const root = await git(ctx, ['status', '--porcelain'], cwd);
    const snapshot = await original.evaluate(el => ({
      same: el === document.querySelector('#info .wrp-change-list'),
      focus: document.hasFocus(),
      events: window.worktreeFocusEvents,
      files: [...el.querySelectorAll('.wrp-file-name')].map(node => node.textContent).sort(),
      badges: ['.room-slots [data-entry=version]', '.room-secondary [data-entry=changes]']
        .map(selector => document.querySelector('#info ' + selector + ' .room-count')?.textContent ?? null),
    }));
    t.diagnostic(JSON.stringify({ worktree: step, root, child, ...snapshot }));
    assert.equal(await info.locator('.wrp-git-target-label').getAttribute('title'), selected);
    assert.equal(root, '');
    assert.equal(child, step === 'add' ? 'M index.html\n?? background.txt' : 'M index.html');
    assert.deepEqual(snapshot.files, child.split('\n').map(line => line.replace(/^(M |\?\? )/, '')).sort());
    assert.ok(snapshot.same && snapshot.focus);
    assert.deepEqual(snapshot.events, []);
    assert.deepEqual(snapshot.badges, [null, null]);
    if (process.env.AHA_R10_IMAGES) {
      await info.screenshot({ path: join(process.env.AHA_R10_IMAGES, 'worktree-' + step + '.png'), scale: 'css' });
    }
  }
}
