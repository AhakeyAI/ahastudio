import { docx } from '../fixtures/office-r8.mjs';
import { word } from '../fixtures/office.mjs';
import assert from 'node:assert/strict';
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
  const answer = (text) =>
    send({
      method: 'item/completed',
      params: { threadId, turnId: turn.id, item: { id: 'answer', type: 'agentMessage', text } },
    });
  const event = (text) => log(Date.now() + ' ' + text);
  const run = async (tool, args) => {
    const base = new URL(env.AHA_AGENT_URL);
    if (base.hostname !== '127.0.0.1') throw Error('loopback only');
    const res = await fetch(base.href + '/' + tool, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + env.AHA_AGENT_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify(args),
    });
    const body = await res.json();
    event(tool + ' ' + res.status + ' ' + (res.ok ? '' : JSON.stringify(body).slice(0, 220)));
    if (tool.startsWith('Git'))
      event(
        'git-result ' + tool + ' ' + (args.action ?? '') + ' ' + JSON.stringify(body.result ?? body).slice(0, 220),
      );
    return body.result;
  };
  const wait = async (name) => {
    for (let i = 0; i < 400 && !existsSync(join(root, name)); i++) await delay(100);
    if (!existsSync(join(root, name))) throw Error('missing ' + name);
  };
  event('turn ' + params.sandboxPolicy?.type + ' mcp=' + !!env.AHA_AGENT_URL + ' ' + request.slice(0, 74));
  const head = async (where) =>
    (await import('node:child_process'))
      .execFileSync('git', ['rev-parse', 'HEAD'], { cwd: where, encoding: 'utf8' })
      .trim();
  const child = request.match(/R6_WRITE_(first|second|third|alpha|beta)/)?.[1];
  if (!prompt.includes(marker) && prompt.includes('· system wake]')) {
    event('WORKBENCH WAKE ' + (prompt.includes('TASK-1') ? 'TASK-1' : 'notice'));
    answer('工作台收到汇报');
  } else if (prompt.includes(marker)) {
    if (request.includes('宿主已批准')) {
      const context = await run('_context', {});
      event('DISPATCH ' + context.tools.includes('OfficeEdit'));
      await run('OfficeEdit', { path: 'office.docx', edits: [{ blockIndex: 0, text: 'forbidden' }] });
      const tasks = JSON.parse(request.slice(request.indexOf('{'))).tasks;
      for (const { title } of tasks) {
        const task = await run('CreateTask', { title: '交付 ' + title });
        const taskId = task.task.id;
        await run('SpawnAgent', {
          taskId,
          handle: title,
          cli: 'codex',
          brief: 'R6_WRITE_' + title + ' ' + taskId,
        });
      }
      if (tasks[0].title === 'alpha') {
        await wait('integrate');
        const preview = await run('GitMergePreview', { sources: ['alpha', 'beta'] });
        const prepared = await run('GitMerge', { action: 'prepare' });
        for (const s of preview.sources)
          await run('GitMerge', { action: 'merge', source: s.agent, expectedSourceOid: s.sourceOid });
        const verifiedOid = await head(prepared.worktreePath);
        await run('GitMerge', { action: 'finalize', verifiedOid });
        const dirty = await run('GitMerge', { action: 'finalize', verifiedOid });
        event('DIRTY ' + (dirty?.code ?? dirty?.status));
        await wait('finalize');
        const finalized = await run('GitMerge', { action: 'finalize', verifiedOid });

        event('FINAL ' + String(finalized?.ok) + ' ' + verifiedOid);
      }
      answer('已派工 ' + tasks.map((t) => t.title).join(','));
    } else {
      event('WAKE ' + request.slice(0, 80));
      await run('ListTasks', {});
      answer('子任务已汇总');
    }
  } else if (child) {
    event('begin ' + child + ' ' + cwd);
    if (child === 'alpha' || child === 'beta') {
      await wait('parallel');
      const file = child === 'alpha' ? 'index.html' : 'beta.txt';
      writeFileSync(join(cwd, file), '<html><body>交付 ' + child + '</body></html>');
      if (child === 'alpha') {
        const context = await run('_context', {});
        event('TOOLS ' + context.tools.includes('OfficeEdit'));
        const edits = [{ blockIndex: 0, text: 'worktree office', bold: true }];
        const result = await run('OfficeEdit', { path: 'office.docx', edits });
        if (!result?.after) throw Error('OfficeEdit not executed');
        event('OFFICE ' + result.before + ' ' + result.after);
        await run('OfficeEdit', { path: join(root, 'project', 'office.docx'), edits });
      }
      await run('GitCommit', {
        paths: child === 'alpha' ? [file, 'office.docx'] : [file],
        message: 'change ' + child,
        expectedHeadOid: await head(cwd),
      });
      event('end ' + child);
      answer('等待个人批准');
      return;
    }
    const result = await run('OfficeEdit', {
      path: 'office.docx',
      edits: [{ blockIndex: 0, text: 'shared folder' }],
    });
    if (!result?.after) throw Error('shared OfficeEdit failed');
    event('SHARED ' + result.before + ' ' + result.after);
    await run('UpdateTask', {
      taskId: request.match(/R6_WRITE_\w+ (TASK-\d+)/)[1],
      status: 'in_review',
      appendNotes: child + ' 完成',
    });
    answer('已写入 ' + child);
  } else if (request.includes('R6_GIT') || request.includes('R8_FOLDER')) {
    const names = request.includes('R6_GIT') ? ['alpha', 'beta'] : ['third'];
    answer(
      JSON.stringify({
        roomPlan: {
          summary: '分组修改与校验',
          tasks: names.map((title) => ({ title, role: '实现', writes: true, dependsOn: [] })),
        },
      }),
    );
  } else answer('参谋意见');
}

function setup(ctx) {
  const cli = join(ctx.root, 'fixture.mjs');
  const code = readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8').replace(
    "if (prompt.includes('P0C_DISPATCH')",
    'await (' + respond.toString() + ")(); if (prompt.includes('P0C_DISPATCH')",
  );
  writeFileSync(cli, code);
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  for (const name of ['codex', 'opencode'])
    writeFileSync(join(ctx.root, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', {
      mode: 0o755,
    });
  ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
}
async function exercise(t, ctx, scenario) {
  if (process.platform === 'win32') return t.skip('POSIX CLI');
  const cwd = join(ctx.root, 'project');
  mkdirSync(cwd);
  setup(ctx);
  await initProfile(ctx.userData);
  const app = await launchApp(ctx, { roomShell: true });
  const { page, electronApp } = app,
    native = dialogs(app);
  page.setDefaultTimeout(8500);
  const events = () =>
    existsSync(join(ctx.root, 'events')) ? readFileSync(join(ctx.root, 'events'), 'utf8') : '';
  const until = (text, fn) => waitFor(text, fn, { timeoutMs: 16000 });
  const shot = async (name) => {
    const dir = process.env.AHA_ROOM_SHOTS;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, '19-' + name + '.png') });
    }
  };
  const info = page.locator('#info');
  const open = async (name) => {
    if (!(await info.isVisible())) await page.click('#infoToggle');
    await openRoomInfo(info, name);
  };
  const ask = async (text) => {
    if (!(await page.locator('#question').isVisible())) await page.click('#chatToggle');
    await page.fill('#question', text);
    await page.press('#question', 'Enter');
  };
  const view = () =>
    electronApp.evaluate(async ({ BrowserWindow }) => {
      const layers = BrowserWindow.getAllWindows()[0].contentView.children;
      const v = layers.find((v) => v.webContents.getURL().startsWith('http://127.0.0.1:'));
      return (
        v && {
          id: v.webContents.id,
          visible: v.getVisible(),
          text: await v.webContents.executeJavaScript('document.body.innerText'),
          dock: layers.find((l) => l.webContents.getURL().includes('dock.html'))?.getVisible(),
        }
      );
    });
  const text = async (value) => until(value, async () => (await view())?.text.includes(value));
  const project = async () => {
    await page.evaluate(() => {
      window.vibeMeet.artifacts.onRoom(({ instanceId, state }) => {
        if (state.model)
          window.roomRuntime = {
            instanceId,
            busy: state.dock?.busy,
            enabled: state.coordination?.enabled,
            readOnly: state.readOnly,
            provider: state.model.provider,
          };
      });
      const key = 'aha.launcher.prefs';
      localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: 'codex' }));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    await native.nextOpenDialog({ filePaths: [cwd] });
    await page.getByRole('button', { name: '新建项目' }).click();
    await page.locator('.ro-products button', { hasText: 'index.html' }).click();
    await page.locator('#chat #empty').waitFor();
    await electronApp.evaluate(({ BrowserWindow }) => {
      const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
      host.captures = [];
      const snapshots = host.workspaceBinding.snapshots,
        capture = snapshots.capture.bind(snapshots);
      snapshots.capture = async (...args) => {
        const r = await capture(...args);
        // Compete for the same directory from the snapshot restore path during a live turn.
        const lock = await snapshots.externalLock(args[0], async () => 'free').catch((e) => e.code);
        host.captures.push([Date.now(), args[1]?.trigger, args[1]?.agentId, r.snapshot.snapshotId, lock]);
        return r;
      };
    });
  };
  const captures = () =>
    electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].artifactTestHost.captures);
  try {
    await scenario({
      cwd,
      page,
      native,
      open,
      ask,
      view,
      text,
      until,
      events,
      shot,
      info,
      project,
      captures,
      electronApp,
    });
    t.diagnostic('Snapshots ' + JSON.stringify(await captures()));
  } catch (e) {
    t.diagnostic(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-1200),
    );
    await shot('failure').catch(() => {});
    throw e;
  } finally {
    t.diagnostic(
      events()
        .split('\n')
        .filter((s) => /^\d+ \d+ /.test(s))
        .join('\n'),
    );
  }
  await quitApp(app);
  await leakCheck(ctx);
}
for (const unconfirmed of [false, true]) spec(
  '19-room-office-git' + (unconfirmed ? '-offline' : ''),
  'R8 Git OfficeEdit stays isolated until person-approved delivery and clean finalize ' + (unconfirmed ? '(offline)' : '(confirmed)'),
  (t, ctx) =>
    exercise(t, ctx, async ({ cwd, page, open, ask, view, text, until, events, shot, info, project, native, electronApp }) => {
      await git(ctx, ['init', '-q', '-b', 'preview'], cwd);
      await git(ctx, ['config', 'user.name', 'Fixture'], cwd);
      await git(ctx, ['config', 'user.email', 'fixture@example.invalid'], cwd);
      writeFileSync(join(cwd, 'index.html'), '<body>主目录原文</body>');
      const original = await word('before');
      writeFileSync(join(cwd, 'office.docx'), original);
      await git(ctx, ['add', 'index.html', 'office.docx'], cwd);
      await git(ctx, ['commit', '-qm', 'fixture'], cwd);
      const start = await git(ctx, ['rev-parse', 'HEAD'], cwd);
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
      const before = await view();
      const policy = await page.evaluate(async () => {
        const api = window.vibeMeet.workstream;
        const workstreamId = (await api.snapshot()).snapshot.activeWorkstreamId;
        return api.updateGitDelivery({
          workstreamId,
          config: {
            ceiling: 'deliver-target',
            allowedTargetBranches: ['preview'],
            allowedRemotes: ['origin'],
            protectedBranches: ['main', 'release'],
          },
          goal: 'deliver-target',
        });
      });
      assert.ok(policy.ok, policy.error);
      t.diagnostic('delivery ' + JSON.stringify(policy));
      await open('工作流设置');
      await page.getByLabel('编排启动方式').selectOption('auto');
      await ask('R6_GIT');
      await until('parallel workers', () => events().includes('begin alpha') && events().includes('begin beta'));
      assert.equal(new Set([...events().matchAll(/begin (?:alpha|beta) (.+)/g)].map((m) => m[1])).size, 2);
      await page.locator('.room-pending-git').waitFor();
      t.diagnostic(
        'before ' + JSON.stringify(before) + ' and both workers active ' + JSON.stringify(await view()),
      );
      writeFileSync(join(ctx.root, 'parallel'), '');
      await until('review two isolated commits', () => events().match(/GitCommit 200/g)?.length === 2);
      assert.match(events(), /DISPATCH false/);
      assert.match(events(), /TOOLS true/);
      assert.match(events(), /OFFICE [a-f0-9]{64} [a-f0-9]{64}/);
      assert.match(events(), /OfficeEdit 403/);
      assert.match(events(), /OfficeEdit (400|409|500)/);
      assert.deepEqual(readFileSync(join(cwd, 'office.docx')), original);
      assert.equal((await view()).id, before.id);
      await open('任务');
      await info.getByText('交付 alpha', { exact: true }).first().click();
      await info.locator('.ws-task-detail .ws-wt-actions button', { hasText: '查看变更' }).first().click();
      const selected = await info.locator('.wrp-git-target-label').getAttribute('title');
      assert.equal(selected, events().match(/begin alpha (.+)/)[1]);
      await info.getByText('index.html', { exact: true }).first().click();
      await info
        .getByText(/交付 alpha/)
        .first()
        .waitFor();
      await shot('git-diff');
      t.diagnostic('worktree review ' + selected);
      await info.locator('.wrp-git-target-back').click();
      await open('工作树');
      const approve = info.locator('.gdb-approval-card .is-primary');
      await approve.first().waitFor();
      await shot('git-approval');
      for (let i = 0; i < 2; i++) {
        await approve.first().click();
        await until('approved ' + i, async () => (await approve.count()) === 1 - i);
      }
      const observed = await view();
      t.diagnostic('after approvals ' + JSON.stringify(observed));
      assert.equal(observed.text, before.text);
      assert.equal(await git(ctx, ['rev-parse', 'HEAD'], cwd), start);
      writeFileSync(join(cwd, 'user.txt'), 'in progress');
      for (const button of ['取消', '确认', '确认'])
        await native.nextMessageBox({ match: '确认本次本地快进合入', button });
      writeFileSync(join(ctx.root, 'integrate'), '');
      await until('dirty target refused', () => events().includes('DIRTY '));
      assert.match(events(), /已取消本次合入/);
      assert.match(events(), /target_dirty/);
      assert.equal(await git(ctx, ['rev-parse', 'HEAD'], cwd), start);
      await page.click('#chatToggle');
      await page
        .getByText(/主目录有未提交/)
        .first()
        .waitFor();
      await shot('target-dirty');
      renameSync(join(cwd, 'user.txt'), join(ctx.root, 'preserved.txt'));
      writeFileSync(join(ctx.root, 'finalize'), '');
      await text('交付 alpha');
      await until('finalized', () => events().includes('FINAL true'));

      const tip = await git(ctx, ['rev-parse', 'HEAD'], cwd);
      assert.notEqual(start, tip);
      const { parseDocx } = await import('../../dist-electron/artifacts/office/docx-parser.js');
      assert.equal((await parseDocx(readFileSync(join(cwd, 'office.docx')))).paragraphs[0], 'worktree office');
      assert.ok(events().includes('FINAL true ' + tip));
      assert.match(readFileSync(join(cwd, 'beta.txt'), 'utf8'), /beta/);
      assert.equal(await git(ctx, ['status', '--porcelain'], cwd), '');
      t.diagnostic('main ' + start + ' -> ' + tip + ' ' + JSON.stringify(await view()));
      const dialogs = (await native.calls()).filter((c) => c.message?.includes('确认本次本地快进合入'));
      assert.deepEqual(
        dialogs.map((d) => d.response),
        [0, 1, 1],
      );
      for (const d of dialogs)
        assert.ok(d.message.includes('目标分支 preview') && d.message.includes('待合入提交 ' + tip));
      const ceiling = await page.evaluate(async () => {
        const snapshot = (await window.vibeMeet.workstream.snapshot()).snapshot;
        return snapshot.workstreams.find((w) => w.id === snapshot.activeWorkstreamId).autonomy.memberCeiling;
      });
      assert.equal(ceiling.network, !unconfirmed);
      assert.deepEqual(ceiling.permission, { permissionMode: unconfirmed ? 'ask' : 'auto', readOnly: false });
      t.diagnostic(JSON.stringify({ dialogs, ceiling }));
      await native.assertClean();
      await page
        .getByText(/主目录有未提交/)
        .first()
        .waitFor({ state: 'detached' });
      assert.equal(await page.getByText(/主目录有未提交/).count(), 0);
      t.diagnostic('C1 dirty warning cleared after matching local fast-forward');
      await shot('git-final');
      assert.equal(observed.id, before.id);
    }),
);

spec('19-room-office-folder', 'R8 approved folder worker reuses its own workspace lease', (t, ctx) =>
  exercise(t, ctx, async ({ cwd, page, open, ask, until, events, project }) => {
    writeFileSync(join(cwd, 'index.html'), '<body>shared</body>');
    writeFileSync(join(cwd, 'office.docx'), await docx());
    await project();
    await open('文件');
    await page.locator('.wrp-tree-row[title="office.docx"]').click();
    await page.locator('.art-word').getByText('R8Word').waitFor();
    await ask('R8_FOLDER');
    await page.getByText('确认并启动').click();
    await until('folder worker snapshots', () => /SHARED [a-f0-9]{64} [a-f0-9]{64}/.test(events()));
    await page.locator('.art-word').getByText('shared folder').waitFor();
    assert.match(events(), /DISPATCH false/);
    assert.match(events(), /OfficeEdit 403/);
  }),
);
