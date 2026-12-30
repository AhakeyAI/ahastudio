import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));

spec('18-room-directory', 'R7 shared product, legacy mapping, delayed receipt, navigation, deletion and restart', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  ctx.env.PATH = ctx.root + ":" + ctx.env.PATH;
  const output = process.env.AHA_R7_PROOF;
  if (output) mkdirSync(output, { recursive: true });
  const save = (name, data) => {
    if (output) writeFileSync(join(output, name + '.json'), JSON.stringify(data, null, 2));
  };
  const cli = join(ctx.root, 'fixture.mjs');
  writeFileSync(cli, readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
    .replace('reply({ turn });', `
      const question = params.input[0].text.split('当前用户请求：').at(-1).split('\\n')[0];
      const details = JSON.parse(params.input[0].text.split('\\n')[1]);
      log('wire ' + JSON.stringify({ question, threadId, policy:params.sandboxPolicy?.type, context: details.context, evidence: details.evidence }));
      if (question.includes('甲室延迟') || question.includes('删除前')) {
        for (let i=0; i<900 && !existsSync(join(root, question.includes('删除前') ? 'release-delete' : 'release')); i++) await delay(20);
      }
      reply({ turn });
    `)
    .replace("send({ method: 'turn/completed'", `
      send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'本地回复·'+question}}});
      send({ method: 'turn/completed'`));
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  writeFileSync(join(ctx.root, 'codex'), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', { mode: 0o755 });
  const wire = () => existsSync(join(ctx.root, 'events')) ? readFileSync(join(ctx.root, 'events'), 'utf8')
    .split('\n').filter(row => row.includes(' wire ')).map(row => JSON.parse(row.split(' wire ')[1])) : [];
  await initProfile(ctx.userData);
  const dir = join(ctx.userData, 'profiles/default/artifact-rooms');
  const project = join(ctx.root, '合成项目'), other = join(ctx.root, '保留项目');
  const a = 'a/报告.md', b = 'b/报告.md';
  for (const cwd of [project, other]) mkdirSync(join(cwd, 'a'), { recursive: true });
  mkdirSync(join(project, 'b'));
  writeFileSync(join(project, a), '甲段 Alpha\n\n乙段 Beta\n');
  writeFileSync(join(project, b), '不同路径 Gamma');
  writeFileSync(join(other, a), '其他项目 Delta');
  mkdirSync(dir, { recursive: true });
  const blob = key => join(dir, sha(key) + '.json');
  const meta = key => join(dir, sha(key) + '.meta.json');
  const original = join(ctx.root, '原目录');
  const rows = [{ id: 'old-1', name: '我', text: '迁移前第一条', files: [{ name: '旧附件.md', ext: 'md' }] },
    { id: 'old-2', name: '林夏', text: '迁移前第二条', member: 'main', execution: { key: 'historical', version: 'v1' } }];
  writeFileSync(blob(original), JSON.stringify(rows));
  writeFileSync(meta(original), JSON.stringify({ speak: false, engine: 'text', associate: true, threads: {},
    guests: [{ name: '老成员', role: '审阅' }], approval: 'auto' }));
  let app, page, native;
  const by = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const at = name => page.locator('.roomItem', { hasText: name });
  const ws = name => page.locator('.projectName', { hasText: name });
  const dialog = () => page.locator('.discussion-dialog');
  const shot = async name => { if (output) await page.screenshot({ path: join(output, name + '.png') }); };
  const start = async () => {
    app = await launchApp(ctx, { roomShell: true });
    page = app.page;
    native = dialogs(app);
    page.setDefaultTimeout(7500);
    await page.evaluate(() => {
      const key = 'aha.launcher.prefs';
      localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: 'codex' }));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
  };
  const stop = async () => { await quitApp(app); await leakCheck(ctx); };
  const create = async cwd => {
    await native.nextOpenDialog({ filePaths: [cwd] });
    await by('新建项目').click();
  };
  const context = async (locator, action) => {
    await page.evaluate(() => document.addEventListener('contextmenu', e => { window.pointer = {x:e.clientX, y:e.clientY}; }, {capture:true, once:true}));
    await locator.click({ button: 'right', position: { x: 20, y: 14 } });
    const menu = page.locator('.room-context');
    await menu.waitFor();
    const point = await page.evaluate(() => window.pointer);
    await waitFor('menu at pointer ' + JSON.stringify(point), async () => {
      const box = await menu.boundingBox();
      return box && Math.abs(box.x - point.x) < 12 && Math.abs(box.y - point.y) < 15;
    }, { timeoutMs: 1200 });
    if (action === '置顶') await shot('context-' + (await locator.getAttribute('class')).split(' ')[0]);
    await menu.getByRole('menuitem', { name: action, exact: true }).click();
    await menu.waitFor({ state: "detached" });
  };
  const rename = async (locator, name) => {
    await context(locator, '重命名');
    await dialog().getByLabel('名称').fill(name);
    await by('保存', dialog()).click();
    await page.locator('#projects button', { hasText: name }).first().waitFor();
  };
  const enter = async name => {
    await at(name).click();
    await page.locator('.roomItem.on', { hasText: name }).waitFor();
    await page.locator('#question').waitFor();
  };
  const history = id => blob('room:' + id);
  const state = () => json(join(dir, 'directory.json'));
  const stage = async entry => {
    await page.locator('.room-primary', { hasText: entry }).waitFor();
    await page.locator('.art-markdown').waitFor();
    assert.equal(await page.locator('#tabs select').count(), 0);
  };
  const plus = async path => {
    await by('新建讨论室', page.locator('.roomList', { hasText: '主项目' })).click();
    await by(path, dialog()).click();
  };
  const send = async text => {
    await page.fill('#question', text);
    await page.press('#question', 'Enter');
    await waitFor('driver received ' + text, () => wire().some(x => x.question.includes(text.replace(/^@开发 /, ''))));
  };
  const check = async (name, token) => {
    await page.locator('.art-markdown p', { hasText: name }).click();
    // The previous chip can still be visible while the host replaces its packet.
    await page.locator('#chatSelection', { hasText: 'L' + token + '–' + token }).waitFor();
    const id = await page.getAttribute('.art-stage', 'data-instance');
    const packet = await waitFor('selected line ' + token + ' on ' + id, async () => {
      const active = await app.electronApp.evaluate(({ BrowserWindow }, id) =>
        BrowserWindow.getAllWindows()[0].artifactTestHost.evidenceService.getActivePacket(id), id);
      return active?.selection.startLine === token && active;
    });
    assert.equal(packet.selection.startLine, token);
    return packet.token;
  };
  try {
    await start();
    // Simulate a pre-R7 Workstream whose pin points at a relocated history.
    const created = await page.evaluate(cwd => window.vibeMeet.workstream.createWorkstream({
      title: '合成项目', goal: '旧讨论室', repoPaths: [cwd],
    }), project);
    assert.ok(created.ok, JSON.stringify(created));
    const id = created.workstream.id;
    const saved = await page.evaluate(async () => {
      const api = window.vibeMeet.workspaceState;
      const r = await api.set({version:1, activeWindowId:'old-agent', windows:[
        {id:'activity',type:'activity',title:'工作区'},
        {id:'old-agent',type:'agent-session',title:'旧任务窗口',workerId:'wsa_legacy000',dispatchId:'TASK-97'},
      ]});
      if (!r.ok) throw Error(r.error);
      return (await api.get()).state;
    });
    const checkLegacy = async () => {
      assert.deepEqual(await page.evaluate(async () => (await window.vibeMeet.workspaceState.get()).state), saved);
      assert.equal(await page.getByText('旧任务窗口').count(), 0);
    };
    const staleTab = JSON.stringify({ key: 'ws:' + id, taskId: 'TASK-97', agentId: 'wsa_legacy000' });
    await page.evaluate(({ id, staleTab, b }) => {
      localStorage.setItem('aha.room.entry.' + id, b);
      localStorage.setItem('ws:' + id, staleTab);
    }, { id, staleTab, b });
    await stop();
    const { identity } = await import('../../dist-electron/artifact-host/room-relocate.js');
    writeFileSync(join(dir, sha(JSON.stringify([id, project])) + '.binding'),
      JSON.stringify({ root: project, identity: identity(project), hash: 'old', history: original }));
    await start();
    await page.getByText('迁移前第一条').waitFor();
    assert.deepEqual(json(blob(original)), rows);
    assert.equal(await page.locator('#avatars button').count(), 4);
    const record = () => state().projects.find(p => p.id === id);
    assert.equal(record().rooms.length, 1);
    assert.equal(record().rooms[0].primary, undefined);
    assert.equal(await page.locator('.room-agent-tab').count(), 0);
    await checkLegacy();
    await shot('legacy');
    await by('选择主产物').click();
    await by(a, dialog()).click();
    await stage(a);
    await rename(ws('合成项目'), '主项目');
    await rename(at('项目讨论室'), '甲室');
    await plus(a);
    await by('取消', dialog()).click();
    assert.equal(record().rooms.length, 1);
    assert.deepEqual(json(blob(original)), rows);
    await plus(a);
    await dialog().getByText('甲室').click();
    assert.equal(record().rooms.length, 1);
    await plus(a);
    await by('另开一室', dialog()).click();
    await page.locator('.roomItem.on', { hasText: '报告.md' }).waitFor();
    await stage(a);
    await rename(at('报告.md'), '乙室');
    const beta = record().selected;
    assert.equal(await page.getByText('迁移前第一条').count(), 0);
    await plus(a);
    assert.equal(await dialog().locator('.discussion-products button').count(), 2);
    await shot('shared');
    await dialog().getByText('乙室').click();
    assert.equal(record().rooms.length, 2);
    await plus(b);
    await stage(b);
    await page.getByText('不同路径 Gamma').waitFor();
    await rename(at('报告.md'), '丙室');
    await context(at('乙室'), '置顶');
    await page.locator('.roomItem').first().filter({ hasText: '乙室' }).waitFor();
    await context(at('乙室'), '取消置顶');
    await enter('甲室');
    await stage(a);
    const first = await check('甲段', 1);
    await send('甲室延迟');
    await enter('乙室');
    await stage(a);
    assert.equal(await page.locator('#chatSelection').count(), 0);
    const second = await check('乙段', 3);
    assert.notEqual(first, second);
    await send('乙室问题');
    await page.locator('.answer', { hasText: '本地回复' }).waitFor();
    assert.ok(!json(blob(original)).some(r => r.text.includes('本地回复')));
    writeFileSync(join(ctx.root, 'release'), '');
    await waitFor('delayed reply saved to original room', () => json(blob(original)).some(r => r.text.includes('本地回复')));
    assert.doesNotMatch(await page.locator('#chat').innerText(), /甲室延迟/);
    await page.locator('#chatSelection').waitFor();
    await shot('beta-selection');
    const [one, two] = wire();
    assert.deepEqual([one.policy,two.policy], ['workspaceWrite','readOnly']);
    assert.notEqual(one.threadId, two.threadId);
    assert.equal(one.evidence.selection.startLine, 1);
    assert.equal(two.evidence.selection.startLine, 3);
    assert.deepEqual(two.context, []);
    assert.ok(one.context.some(v => v.includes('迁移前第一条')));
    await enter('甲室');
    await page.locator('.answer', { hasText: '甲室延迟' }).waitFor();
    await stage(a);
    await page.locator('.art-markdown', { hasText: '甲段 Alpha' }).waitFor();
    assert.notEqual(await check('乙段', 3), first);
    assert.doesNotMatch(await page.locator('#stage').innerText(), /解析已中止/);
    await shot('alpha-reply');
    await create(other);
    await page.getByText('其他项目 Delta').waitFor();
    await send('保留项目问题');
    await page.locator('.answer', { hasText: '保留项目问题' }).waitFor();
    await context(ws('主项目'), '置顶');
    await page.locator('.projectName').first().filter({ hasText: '主项目' }).waitFor();
    await context(ws('主项目'), '取消置顶');
    await enter('乙室');
    await stage(a);
    assert.deepEqual(readdirSync(join(project, 'a')), ['报告.md']);
    await stop();
    await start();
    await stage(a);
    await page.locator('.answer', { hasText: '乙室问题' }).waitFor();
    assert.equal(await page.evaluate(id => localStorage.getItem('ws:' + id), id), staleTab);
    assert.equal(record().rooms.length, 3);
    await checkLegacy();
    await shot('restart');
    const preserved = readFileSync(history(beta));
    const before = state();
    save('before-delete', before);
    await context(at('甲室'), '删除');
    await dialog().getByText(/不可恢复/).waitFor();
    await shot('delete-room');
    await page.keyboard.press('Escape');
    assert.deepEqual(state(), before);
    await enter('甲室');
    await send('@开发 删除前');
    await enter('乙室');
    await context(at('甲室'), '删除');
    await by('确认删除', dialog()).click();
    await waitFor('both legacy files removed', () => !existsSync(blob(original)) && !existsSync(meta(original)));
    writeFileSync(join(ctx.root, 'release-delete'), '');
    assert.deepEqual(readFileSync(history(beta)), preserved);
    assert.equal(record().rooms.length, 2);
    assert.equal(readFileSync(join(project, a), 'utf8'), '甲段 Alpha\n\n乙段 Beta\n');
    await page.locator('.answer', { hasText: '乙室问题' }).waitFor();
    await shot('after-room-delete');
    await context(ws('主项目'), '删除');
    await dialog().getByText(/全部 2 间讨论室/).waitFor();
    await shot('delete-project');
    await by('取消', dialog()).click();
    assert.deepEqual(readFileSync(history(beta)), preserved);
    await context(ws('主项目'), '删除');
    await by('确认删除', dialog()).click();
    await ws('主项目').waitFor({ state: 'detached' });
    await page.locator('.answer', { hasText: '保留项目问题' }).waitFor();
    assert.equal(existsSync(history(beta)), false);
    assert.deepEqual(readdirSync(project).sort(), ['a', 'b']);
    save('after-delete', state());
    await stop();
    await start();
    await page.locator('.answer', { hasText: '保留项目问题' }).waitFor();
    assert.equal(await ws('主项目').count(), 0);
    await create(project);
    await page.locator('.ro-products button', { hasText: a }).click();
    await stage(a);
    await page.locator(".art-markdown p", { hasText: "甲段 Alpha" }).waitFor();
    assert.equal(record().rooms.length, 1);
    assert.equal(await page.locator('#messages .question').count(), 0);
    assert.equal(existsSync(blob(original)), false);
    assert.equal(existsSync(history(beta)), false);
    const refused = await page.evaluate(async ({ project, a }) => {
      const api = window.vibeMeet.artifacts;
      const artifact = await api.open({ cwd: project, kind: 'markdown', entry: a });
      const input = { instanceId: artifact.instanceId, preferredCli: 'codex' };
      const room = await api.room(input);
      const crop = await api.roomCrop({ ...input, token: crypto.randomUUID() });
      await api.dispose({ instanceId: artifact.instanceId });
      return [room, crop];
    }, { project, a });
    assert.match(refused[0].error, /请回到主界面，在左侧选择讨论室/);
    assert.match(refused[1].error, /本次裁片未发送/);
    assert.equal(wire().length, 4);
    await checkLegacy();
    save('evidence', { saved, wire: wire(), first, second, refused, state: state() });
    await shot('reopen');
    await stop();
  } catch (e) {
    await shot('failed').catch(() => {});
    t.diagnostic((await page?.locator('body').innerText().catch(() => ''))?.slice(-1300));
    t.diagnostic(JSON.stringify(wire()));
    throw e;
  }
});
