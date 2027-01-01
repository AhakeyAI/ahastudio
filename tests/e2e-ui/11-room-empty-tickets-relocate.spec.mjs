import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec(
  '11-room-empty-tickets-relocate',
  'default two-column shell, empty room, first surface and reopen',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'empty-demo');
    mkdirSync(cwd);
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
        .replace(
          'if (id === undefined) continue;',
          "if(id==='demo-request'){log(JSON.parse(line).error?'DEMO_DENIED':'DEMO_EXECUTED');continue} if (id === undefined) continue;",
        )
        .replace(
          "if (method === 'initialize')",
          "if(params?.config?.features?.shell_tool===false){log('DEMO_LOCKED '+JSON.stringify(params.config));send({id:'demo-request',method:'item/commandExecution/requestApproval',params:{command:'synthetic-only'}})} if (method === 'initialize')",
        )
        .replace(
          'const turn = { id:',
          "for(const x of params.input)if(x.type==='localImage'&&existsSync(x.path))log('CROP_PATH '+x.path);const turn = { id:",
        )
        .replace(
          'reply({ thread: { id: threadId }',
          "if(params.config?.web_search)log('ROOM_CONFIG '+JSON.stringify([params.config.web_search,params.sandbox,params.approvalPolicy,params.approvalsReviewer]));reply({ thread: { id: threadId }",
        )
        .replace(
          'const prompt = params.input',
          "log('ROOM_CWD '+cwd);log('ROOM_TURN '+JSON.stringify(params.sandboxPolicy));const prompt = params.input",
        )
        .replace(
          "if (prompt.includes('P0C_DISPATCH')",
          "if(prompt.split('当前用户请求：').at(-1).includes('R2_MASK')){const replies=createInterface({input:process.stdin});send({id:'mask-approval',method:'item/commandExecution/requestApproval',params:{threadId,turnId:turn.id,cwd,command:'printf synthetic'}});for await(const reply of replies){const m=JSON.parse(reply);if(m.id==='mask-approval'){if(m.result?.decision!=='accept')throw Error('not approved');break}}log('MASK_READY');for(let i=0;i<400&&!existsSync(join(root,'release-mask'));i++)await delay(50)} if (prompt.includes('P0C_DISPATCH')",
        )
        .replace("name + '.txt'", "'index.html'")
        .replace(
          "send({ method: 'turn/completed'",
          "send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'ROOM_REPLY'}}});send({ method: 'turn/completed'",
        ),
    );
    symlinkSync(process.execPath, join(ctx.root, 'node'));
    writeFileSync(
      join(ctx.root, 'codex'),
      '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n',
      { mode: 0o755 },
    );
    ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
    // A private SDK fixture. No adb on PATH, device, desktop or microphone access.
    ctx.env.ANDROID_SDK_ROOT = join(ctx.root, 'mock-sdk');
    mkdirSync(join(ctx.env.ANDROID_SDK_ROOT, 'platform-tools'), { recursive: true });
    writeFileSync(
      join(ctx.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb'),
      [
        '#!/bin/sh',
        'case "$*" in',
        'version) echo Android-Debug-Bridge;;',
        '"-H 127.0.0.1 -P 5037 devices -l") echo "emulator-5554 device transport_id:7";;',
        '"-H 127.0.0.1 -P 5037 -t 7 emu avd name") echo PixelFixture; echo OK;;',
        '"-H 127.0.0.1 -P 5037 -t 7 shell "*) echo unsupported;;',
        '"-H 127.0.0.1 -P 5037 -t 7 exec-out screencap -p") cat "' + join(ctx.root, 'synthetic.png') + '";;',
        '*) exit 1;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
    await initProfile(ctx.userData);
    const first = await launchApp(ctx, { roomShell: true });
    const { page } = first;
    await first.cdp.send('Emulation.clearDeviceMetricsOverride');
    if (process.env.AHA_ROOM_SHOTS)
      await first.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
    page.setDefaultTimeout(12000);
    const dock = (script) => page.evaluate(script);
    const floating = (script) =>
      first.electronApp.evaluate(
        ({ webContents }, script) =>
          webContents
            .getAllWebContents()
            .find((w) => w.getURL().endsWith('/room/dock.html'))
            ?.executeJavaScript(script),
        script,
      );
    const shot = async (name) => {
      assert.equal(
        await page.locator('.room-bar .art-tools,#room-tools,.room-bar [data-room-native]').count(),
        0,
      );
      if (await page.locator('#chatToggle').count())
        assert.deepEqual(await page.locator('.room-bar button').evaluateAll((bs) => bs.map((b) => b.title)), [
          '讨论室',
          '关联信息',
        ]);
      if (!process.env.AHA_ROOM_SHOTS) return;
      const dir = process.env.AHA_ROOM_SHOTS;
      mkdirSync(dir, { recursive: true });
      if (process.platform === 'darwin') {
        await page.waitForTimeout(400);
        const id = await first.electronApp.evaluate(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMediaSourceId().split(':')[1],
        );
        execFileSync('/usr/sbin/screencapture', ['-x', '-o', '-l', id, join(dir, name + '-window.png')]);
      }
      await page.screenshot({ path: join(dir, name + '.png') });
      const images = await first.electronApp.evaluate(async ({ BrowserWindow }) =>
        Promise.all(
          BrowserWindow.getAllWindows()[0]
            .contentView.children.filter((x) => x.getVisible())
            .map(async (v) => ({
              bounds: v.getBounds(),
              image: (await v.webContents.capturePage()).toPNG().toString('base64'),
            })),
        ),
      );
      for (const [i, item] of images.entries())
        writeFileSync(join(dir, name + '-' + i + '.png'), Buffer.from(item.image, 'base64'));
      writeFileSync(join(dir, name + '.json'), JSON.stringify(images.map((i) => i.bounds)));
    };
    const exclusive = async (p) => {
      assert.equal(await p.locator('.room-shell #tree').count(), 1);
      assert.equal(await p.locator('.room-shell #stage').count(), 1);
      assert.equal(
        await p
          .locator(
            '.local-terminal-workspace,.workspace-stage-split,.workspace-stage-agent,.workspace-right-panel:not(#info)',
          )
          .count(),
        0,
      );
    };
    await exclusive(page);
    const native = dialogs(first);
    await native.nextOpenDialog({ filePaths: [cwd] });
    await page.getByRole('button', { name: '新建项目' }).click();
    await page.getByRole('button', { name: '确认创建项目', exact: true }).click();
    await page.locator('[aria-label="居中讨论室"]').waitFor();
    await page.locator('#stage #chat').waitFor();
    await exclusive(page);
    assert.deepEqual(readdirSync(cwd), []);
    const checkPanel = async () => {
      assert.equal(await page.locator('#chat #ticket,#chat #engine,#chat #target,#chat #speak').count(), 0);
      assert.equal(await page.locator('#composeBar button').count(), 6);
      assert.equal(await page.locator('#composeBar .room-config-trigger').count(), 1);
      assert.equal(await page.locator('#composeBar button#versionMenu').count(), 1);
      assert.equal(await page.locator('select#chatVersion').count(), 0);
    };
    await checkPanel();
    assert.ok(await page.locator('#versionMenu').isDisabled());
    await shot('empty');
    const send = async (text) => {
      await page.locator('#question').fill(text);
      await page.locator('#question').press('Enter');
    };
    await page.click('#invite');
    await page.fill('#guestName', '测试员');
    await page.fill('#guestRole', '质量检查');
    await page.click('#details .primary');
    await waitFor('invite fourth role', () =>
      page
        .locator('#avatars button')
        .count()
        .then((n) => n === 4),
    );
    await page.click('#options');
    assert.equal(await page.getByText('重定位文件夹', { exact: true }).count(), 0);
    await page.getByText('自动关联源码', { exact: true }).click();
    await page.keyboard.press('Escape');
    await send('@未知角色 请检查');
    await page.locator('#error').waitFor();
    assert.equal(await page.inputValue('#question'), '@未知角色 请检查');
    await page.click('#infoToggle');
    await page.locator('#stage #info').waitFor();
    await page.click('#infoToggle');
    const driftOrder = process.env.AHA_TEST_PROMOTION_DRIFT;
    if (driftOrder === '1' || driftOrder === 'early') {
      const early = driftOrder === 'early';
      assert.deepEqual(readdirSync(cwd), []);
      const inspect = (op) =>
        first.electronApp.evaluate(
          ({ BrowserWindow }, { op, early }) => {
            const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
            if (op === 'install') {
              const open = host.open.bind(host);
              host.open = async (...args) => {
                host.open = open;
                const snapshots = host.workspaceBinding.snapshots;
                const freeze = snapshots.freezePreview.bind(snapshots);
                snapshots.freezePreview = async (...params) => {
                  snapshots.freezePreview = freeze;
                  if (early)
                    await new Promise((resolve) => {
                      host.resumePromotion = resolve;
                    });
                  host.mountedVersion = await freeze(...params);
                  return host.mountedVersion;
                };
                const result = await open(...args);
                if (!early)
                  await new Promise((resolve) => {
                    host.resumePromotion = resolve;
                  });
                return result;
              };
              const binding = host.workspaceBinding,
                refresh = binding.switchVersion.bind(binding);
              host.refreshCalls = 0;
              binding.switchVersion = (...args) => {
                host.refreshCalls++;
                return refresh(...args);
              };
            }
            if (op === 'ready') return !!host.resumePromotion;
            if (op === 'resume') host.resumePromotion();
            if (op === 'mounted') return host.mountedVersion;
            return host.refreshCalls;
          },
          { op, early },
        );
      await inspect('install');
      await send('@主助手 TASK-1 P0C_WRITE_direct');
      await waitFor('first surface injection point', () => inspect('ready'));
      const path = join(cwd, 'drift.txt');
      writeFileSync(path, 'changed');
      await inspect('resume');
      await page.locator('.art-view').waitFor();
      const expectedError = '回复已保存，预览未能自动刷新';
      await page.locator('#error').filter({ hasText: expectedError }).waitFor();
      assert.doesNotMatch(await page.locator('#error').innerText(), /Error:|与本次执行版本不一致/);
      await page.locator('aside #chat').waitFor();
      await waitFor('expanded promotion error', () => dock('!document.querySelector("#chat").hidden'));
      assert.equal(await page.locator('[data-ticket]').count(), 0);
      assert.equal(await inspect('calls'), 0);
      const archive = join(ctx.userData, 'profiles', 'default', 'artifact-rooms');
      const [file] = readdirSync(archive).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
      const [request] = JSON.parse(readFileSync(join(archive, file), 'utf8'));
      assert.ok(request.execution.version);
      assert.ok(!request.execution.refreshed);
      assert.equal((await inspect('mounted')) === request.execution.version, !early);
      assert.equal(readFileSync(join(ctx.root, 'events'), 'utf8').split('ROOM_TURN ').length - 1, 1);
      t.diagnostic('Direct promotion rejected workspace drift, turns=1, ' + expectedError);
      if (process.env.AHA_ROOM_SHOTS)
        await first.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
      await quitApp(first);
      await leakCheck(ctx);
      return;
    }
    const projectState = (p) => p.evaluate(async () => {
      const { snapshot } = await window.vibeMeet.workstream.snapshot();
      const project = snapshot.workstreams.find((w) => w.id === snapshot.activeWorkstreamId);
      return { id: project.id, repo: project.repos[0], tasks: snapshot.tasks.length };
    });
    const original = await projectState(page);
    assert.equal(original.repo.kind, 'folder');
    await page.click('#infoToggle');
    await page.getByRole('button', { name: '版本', exact: true }).click();
    await page.getByLabel('快照更多操作').click();
    await page.getByText('高级：初始化为 Git 仓库').click();
    assert.deepEqual(readdirSync(cwd), []);
    await page.getByRole('button', { name: '确认初始化' }).click();
    await page.getByText('已初始化空 Git 仓。').waitFor();
    const initialized = await projectState(page);
    assert.equal(initialized.repo.kind, 'git');
    assert.equal(initialized.repo.gitState, 'unborn');
    assert.equal(initialized.repo.repoId, original.repo.repoId);
    assert.ok(initialized.repo.defaultBranch);
    await page.click('#infoToggle');
    await page.evaluate(async () => {
      window.roomErrors = [];
      window.vibeMeet.artifacts.onRoom(({ state }) => {
        if (state.reply?.error) window.roomErrors.push(state.reply.error);
        if (state.dock) window.readOnlyTurn = state.readOnly;
      });
      new MutationObserver(() => {
        const error = document.querySelector('#error')?.textContent;
        if (error && /Error:|讨论室已|尚未就绪|未能自动刷新/.test(error)) window.roomErrors.push(error);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
      const api = window.vibeMeet.workstream;
      const workstreamId = (await api.snapshot()).snapshot.activeWorkstreamId;
      for (let i = 0; i < 2; i++) {
        const result = await api.setActive({ workstreamId });
        if (!result.ok) throw Error(result.error);
      }
      window.dispatchEvent(new Event('blur'));
    });
    await send('@主助手 P0C_WRITE_direct');
    await page.locator('.art-view').waitFor({ timeout: 22000 });
    await page.locator('aside #chat').waitFor();
    assert.deepEqual(readdirSync(cwd).sort(), ['.git', 'index.html']);
    await exclusive(page);
    assert.deepEqual(
      await floating(
        `[getComputedStyle(document.body).backgroundColor,...['#openChat','#shrink','#area'].map(id=>getComputedStyle(document.querySelector(id)).borderTopWidth)]`,
      ),
      ['rgba(0, 0, 0, 0)', '0px', '0px', '0px'],
    );
    await page.locator('.job .receipt').first().waitFor({ state: 'detached' });
    assert.equal(await page.locator('[data-ticket]').count(), 0);
    assert.equal(await page.locator('#error').count(), 0);
    const history = join(ctx.userData, 'profiles', 'default', 'artifact-rooms');
    const saved = () =>
      readdirSync(history)
        .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
        .flatMap((name) => JSON.parse(readFileSync(join(history, name), 'utf8')));
    await waitFor('first artifact verified', () => saved()[0]?.execution?.refreshed);
    assert.deepEqual(await page.evaluate(() => window.roomErrors), []);
    await shot('surface');
    const events = readFileSync(join(ctx.root, 'events'), 'utf8');
    assert.ok(events.includes('ROOM_CONFIG ["live","workspace-write","on-request","auto_review"]'), events);
    const turn = JSON.parse(events.split('ROOM_TURN ').at(-1).split('\n')[0]);
    assert.deepEqual(turn, {
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });
    await page.locator('aside #chat').waitFor();
    await first.electronApp.evaluate(({ BrowserWindow }) => {
      const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
      const binding = host.workspaceBinding;
      const refresh = binding.switchVersion.bind(binding);
      host.refreshCalls = 0;
      binding.switchVersion = (...args) => {
        host.refreshCalls++;
        return refresh(...args);
      };
    });
    const refreshCalls = () =>
      first.electronApp.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].artifactTestHost.refreshCalls,
      );
    const covered = () =>
      first.electronApp.evaluate(
        ({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].artifactTestHost.layers.hidden,
      );
    const tier = async name => {
      await page.locator('#composeBar .room-config-trigger').click();
      await page.locator('.rc-permission').click();
      await page.locator('[data-tier="'+name+'"]').click();
      await page.getByRole('button',{name:'应用',exact:true}).click();
      await page.locator('#composeBar .room-config-trigger[data-permission="'+name+'"]').waitFor();
    };
    await tier('ask');
    await send('@林夏 R2_MASK');
    await page.locator('.room-approval').getByText('允许',{exact:true}).click();
    await waitFor('writer waiting after confirmation', () =>
      readFileSync(join(ctx.root, 'events'), 'utf8').includes('MASK_READY'),
    );
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await waitFor('settings cover', covered);
    await page.getByRole('button', { name: /返回讨论室/ }).click();
    await waitFor('settings closed', async () => !(await covered()));
    await page.getByRole('button', { name: '全局搜索', exact: true }).click();
    await page.getByLabel('搜索历史').waitFor();
    await waitFor('search cover', covered);
    writeFileSync(join(ctx.root, 'release-mask'), '');
    await waitFor(
      'saved without refreshing under search',
      () => saved()[3]?.job?.status === 'completed' && !saved()[2]?.execution?.refreshed,
    );
    await page.locator('#avatars .working').waitFor({ state: 'detached' });
    assert.equal(await refreshCalls(), 0);
    await page.keyboard.press('Escape');
    await waitFor('one deferred refresh verified', () => saved()[2]?.execution?.refreshed);
    assert.equal(await refreshCalls(), 1);
    await tier('auto');
    assert.deepEqual(await page.evaluate(() => window.roomErrors), []);
    t.diagnostic(
      'First surface and one deferred refresh verified after confirmation, settings, search and same-project activation',
    );
    await page.getByRole('button', { name: '关联信息', exact: true }).click();
    await page.locator('#info').waitFor();
    assert.equal(await page.getByRole('button', { name: '工单', exact: true }).count(), 0);
    await first.electronApp.evaluate(({ BrowserWindow }) => {
      const binding = BrowserWindow.getAllWindows()[0].artifactTestHost.workspaceBinding;
      const refresh = binding.switchVersion.bind(binding);
      binding.switchVersion = async (...args) => {
        binding.switchVersion = refresh;
        throw Error('synthetic refresh failure');
      };
    });
    await page.click('#chatToggle');
    await send('@主助手 TASK-1 和 TASK-2 请复核');
    await page.locator('#error').filter({ hasText: '回复已保存，预览未能自动刷新' }).waitFor();
    assert.doesNotMatch(await page.locator('#error').innerText(), /Error:|synthetic|讨论室已隐藏/);
    assert.equal(await page.locator('.answer').filter({ hasText: 'ROOM_REPLY' }).count(), 3);
    assert.equal(readFileSync(join(ctx.root, 'events'), 'utf8').split('ROOM_TURN ').length - 1, 3);
    await shot('refreshFailure');
    await checkPanel();
    writeFileSync(join(cwd, 'README.md'), 'second document');
    const createRoom = () => page.getByRole('button', {name:'新建讨论室'}).click();
    await createRoom();
    await page.locator('.discussion-products button', {hasText:'README.md'}).click();
    await page.locator('.room-primary', {hasText:'README.md'}).waitFor();
    assert.equal(await page.locator('#tabs select').count(), 0);
    await page.locator('.roomItem').first().click();
    await page.locator('.room-primary', {hasText:'index.html'}).waitFor();
    await page.locator('#messages .question').filter({ hasText: 'TASK-1 和 TASK-2' }).waitFor();
    const version = page.locator('#versionMenu');
    const picker = page.getByRole('dialog', { name: '版本号' });
    const oldVersion = saved()[0].execution.version;
    assert.match(oldVersion, /^[a-f0-9]{64}$/);
    // The first saved workspace has index.html but predates the new README.
    await version.click();
    await picker.getByRole('button', { name: '检查并刷新工作区更新' }).click();
    await waitFor('live version includes README', async () =>
      (await version.getAttribute('data-version')) !== oldVersion && await version.isEnabled());
    assert.match(await version.getAttribute('data-version'), /^[a-f0-9]{64}$/);
    assert.equal(await picker.locator('[aria-pressed=true][data-version=working]').count(), 1);
    assert.doesNotMatch(await picker.innerText(), /临时预览|保存对比点/);
    const checkPolicy = async () => {
      await page.locator('#chat #inputBox').waitFor();
      assert.equal(await page.locator('#chat .room-readonly').count(), 0);
      assert.doesNotMatch(await page.locator('#inputBox').innerText(), /沙箱|断网|离线/);
      await page.click('#options');
      await page
        .locator('.room-model')
        .filter({ hasText: /Codex.*操作系统.*每轮断网/ })
        .waitFor();
      await page.keyboard.press('Escape');
    };
    await picker.locator('[data-version="' + oldVersion + '"]').click();
    // The mounted view can publish readOnly before its version list has settled.
    await waitFor('historical version ready for questions', async () =>
      await version.isEnabled() && await version.getAttribute('data-version') === oldVersion &&
      await page.evaluate(() => window.readOnlyTurn === true));
    assert.equal(await version.getAttribute('data-version'), oldVersion);
    assert.match(await version.innerText(), /只读/);
    await checkPolicy();
    await send('@林夏 核对历史版本');
    await waitFor(
      'historical reply',
      async () => (await page.locator('.answer').filter({ hasText: 'ROOM_REPLY' }).count()) === 4,
    );
    const historic = readFileSync(join(ctx.root, 'events'), 'utf8');
    assert.deepEqual(JSON.parse(historic.split('ROOM_TURN ').at(-1).split('\n')[0]),
      { type: 'readOnly', networkAccess: false });
    await version.click();
    assert.equal(await picker.locator('[aria-pressed=true]').getAttribute('data-version'), oldVersion);
    await picker.locator('[data-version=working]').click();
    await waitFor('live version ready', async () =>
      await version.isEnabled() && await version.getAttribute('data-historical') === 'false' &&
      await page.evaluate(() => window.readOnlyTurn === false));
    await checkPolicy();
    const moved = join(ctx.root, 'moved');
    renameSync(cwd, moved);
    writeFileSync(join(moved, 'README.md'), 'changed');
    const relocate = page.getByRole('button', { name: '重定位文件夹' }).first();
    await relocate.waitFor();
    await page.waitForFunction(() => window.readOnlyTurn === true);
    await checkPolicy();
    const replies = page.locator('#messages').getByText('ROOM_REPLY', { exact: false });
    const before = await replies.count();
    await send('@林夏 只读讨论目录失效');
    await waitFor('detached read-only reply', async () => (await replies.count()) > before);
    const detached = readFileSync(join(ctx.root, 'events'), 'utf8');
    const scratch = detached.split('ROOM_CWD ').at(-1).split('\n')[0];
    assert.match(scratch, /\/runtime\/room-readonly-/);
    assert.deepEqual(readdirSync(scratch), []);
    assert.equal(existsSync(cwd), false);
    assert.deepEqual(JSON.parse(detached.split('ROOM_TURN ').at(-1).split('\n')[0]),
      { type: 'readOnly', networkAccess: false });
    await page.getByRole('button', { name: '关联信息', exact: true }).click();
    await page.locator('#infoFooter').getByRole('button',{name:'重定位文件夹'}).waitFor();
    await page.locator('#info .room-nav strong',{hasText:'目录归档'}).waitFor();
    assert.equal(await page.locator('#info [data-entry],#info [aria-label=更多栏目],#info [aria-label=自定义导航]').count(),0);
    assert.deepEqual(await page.locator('#info .room-nav button').evaluateAll(bs => bs.map(b => b.ariaLabel)), ['宽屏展开','关闭关联信息']);
    await page.locator('.room-archive').waitFor();
    const proof = async name => {
      if (process.env.AHA_R10_IMAGES) await page.locator('#info').screenshot({path:join(process.env.AHA_R10_IMAGES,name+'.png')});
    };
    await proof('offline');
    await page.locator('.room-archive').getByText('ROOM_REPLY', { exact: false }).nth(1).waitFor();
    assert.ok((await page.locator('.room-archive option').count()) > 1);
    await page.getByRole('button', { name: '关联信息', exact: true }).click();
    for (const button of ['取消', '确认重定位']) {
      await native.nextOpenDialog({ filePaths: [moved] });
      await native.nextMessageBox({ match: '目录内容已变化', button });
      await relocate.click();
      await waitFor('relocation ' + button, async () =>
        button === '取消' ? await relocate.isEnabled() : (await relocate.count()) === 0,
      );
    }
    await page.locator('.art-view').waitFor();
    await waitFor('retained history', () =>
      dock('(document.querySelector("#messages")?.textContent??"").includes("ROOM_REPLY")'),
    );
    const restored = await projectState(page);
    assert.deepEqual(restored, { ...initialized, repo: { ...initialized.repo, rootPath: moved } });
    assert.equal(restored.tasks, 0);
    await shot('relocated');
    await page.getByRole('button', { name: '体验只读演示房' }).click();
    await page.getByText('只读演示房 · 潮汐音乐节 · 选票', { exact: true }).waitFor();
    assert.ok(await page.locator('#versionMenu').isDisabled());
    await page.locator('#chat #empty').waitFor();
    await exclusive(page);
    const demoId = await page.locator('[data-instance]').first().getAttribute('data-instance');
    const policy = await first.electronApp.evaluate(({ BrowserWindow }, id) => {
      const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
      return [host.roomReadOnly(id), host.descriptor(id)];
    }, demoId);
    assert.equal(policy[0], true);
    assert.equal(policy[1].capabilities.snapshotSwitchable, false);
    assert.equal(policy[1].entry, 'tickets.html');
    assert.ok(policy[1].workspaceRoot.includes('/runtime/room-demos/'));
    assert.deepEqual(readdirSync(policy[1].workspaceRoot), ['tickets.html']);
    const refused = await page.evaluate(
      ({ instanceId, cwd }) =>
        window.vibeMeet.artifacts.switchSnapshot({ instanceId, snapshotId: 'working' }),
      { instanceId: demoId, cwd: policy[1].workspaceRoot },
    );
    assert.equal(refused.ok, false);
    await page.click('#options');
    assert.ok(await page.getByText('自动关联源码', { exact: true }).locator('input').isDisabled());
    await page.getByText('语音设置', { exact: true }).click();
    assert.ok(await page.locator('option[value=cloud]').isDisabled());
    await page.keyboard.press('Escape');
    await shot('demo');
    await send('只读讨论');
    await waitFor('demo answered', () =>
      dock('(document.querySelector("#messages")?.textContent??"").includes("ROOM_REPLY")'),
    );
    const log = readFileSync(join(ctx.root, 'events'), 'utf8');
    assert.deepEqual(JSON.parse(log.split('ROOM_TURN ').at(-1).split('\n')[0]),
      { type: 'readOnly', networkAccess: false });
    assert.match(log, /DEMO_LOCKED .*"web_search":"disabled"/);
    assert.match(log, /DEMO_DENIED/);
    assert.doesNotMatch(log, /DEMO_EXECUTED/);
    await page.locator('.roomItem').first().click();
    await waitFor('back to project', () =>
      dock('(document.querySelector("#messages")?.textContent??"").includes("ROOM_REPLY")'),
    );
    await exclusive(page);
    await createRoom();
    await page.getByRole('button', { name: '先开始讨论' }).click();
    await page.locator('.room-center #chat').waitFor();
    await page.getByRole('button', { name: '关联信息', exact: true }).click();
    await page.getByLabel('更多栏目',{exact:true}).click();
    await page.locator('.room-catalog').getByText('画面',{exact:true}).click();
    const screenActive = async () => {
      await page.locator('#info .room-nav [aria-label=更多栏目][aria-pressed=true]').waitFor();
      assert.equal(await page.locator('#info .room-secondary,#info [aria-label=返回更多]').count(),0);
      await page.locator('#info [aria-label=更多栏目]').click();
      await page.locator('.room-catalog [data-entry=screen][aria-pressed=true]').waitFor();
      await page.keyboard.press('Escape');
      assert.deepEqual(await page.locator('.room-slots button').allTextContents(), ['文件','任务','版本','协作']);
      assert.deepEqual(await page.getByLabel('外部画面类型').locator('option').allTextContents(),
        ['桌面窗口','iOS 模拟器','Android 模拟器']);
    };
    await screenActive();
    await proof('picker');
    // NativeHost.list returns only the generic macOS launcher (window:0:0).
    // Do not click #start, invoke the system picker or enumerate any real windows.
    if (process.env.AHA_ROOM_SHOTS && process.platform === 'darwin') {
      const permission = await first.electronApp.evaluate(({ systemPreferences }) =>
        systemPreferences.getMediaAccessStatus('screen'),
      );
      t.diagnostic('screen permission before capture = ' + permission);
      if (permission !== 'granted') {
        await page.getByText('查找来源', { exact: true }).click();
        await page.getByText(/屏幕录制权限未确认/).waitFor();
      } else {
        await page.getByText('查找来源', { exact: true }).click();
        const list = page.getByLabel('选择预览来源');
        await list.waitFor();
        assert.deepEqual(await list.locator('option').allTextContents(), [
          '选择来源',
          '使用 macOS 系统选择器选择单个窗口',
        ]);
        await list.selectOption({ label: '使用 macOS 系统选择器选择单个窗口' });
        await waitFor('single window launcher before authorization', () =>
          first.electronApp.evaluate(({ webContents }) =>
            webContents
              .getAllWebContents()
              .find((w) => w.getURL().endsWith('/capture/index.html'))
              ?.executeJavaScript(
                'document.querySelector("#start")?.textContent.includes("授权预览 系统单窗口")',
              ),
          ),
        );
        await screenActive();
        await page.getByText(/当前来源/).waitFor();
        t.diagnostic('desktop launcher only, no source selected and no start command');
      }
    }
    await shot('08-entry');
    const png = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 240;
      c.height = 320;
      const g = c.getContext('2d');
      g.fillStyle = 'teal';
      g.fillRect(0, 0, 240, 320);
      g.fillStyle = 'white';
      g.textAlign = 'center';
      g.fillText('验证码 密码 token', 120, 160);
      return c.toDataURL().split(',')[1];
    });
    writeFileSync(join(ctx.root, 'synthetic.png'), Buffer.from(png, 'base64'));
    await page.getByLabel('外部画面类型').selectOption('android');
    await page.getByText('查找来源', { exact: true }).click();
    await page.getByLabel('选择预览来源').selectOption({ index: 1 });
    const capture = (script) =>
      first.electronApp.evaluate(
        ({ webContents }, script) =>
          webContents
            .getAllWebContents()
            .find((w) => w.getURL().endsWith('/capture/index.html'))
            ?.executeJavaScript(script),
        script,
      );
    const startTime = Date.now();
    await waitFor('visible simulator host', () =>
      first.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .flatMap((w) => w.contentView.children)
          .some(
            (view) =>
              view.webContents?.getURL().endsWith('/capture/index.html') &&
              view.getVisible() &&
              view.getBounds().width > 0 &&
              view.getBounds().height > 0,
          ),
      ),
    );
    await waitFor('isolated simulator view', () =>
      capture(
        'document.readyState==="complete" && !document.hidden && !document.querySelector("#start").disabled && document.querySelector("#start").textContent.includes("PixelFixture")',
      ),
    );
    t.diagnostic('visible and ready ms=' + (Date.now() - startTime));
    await screenActive();
    await capture('document.querySelector("#start").click()');
    await waitFor('mock frame', () => capture('document.querySelector("img").naturalWidth===240'));
    await capture('document.querySelector("#freeze").click()');
    assert.equal(await capture('document.querySelector("#freeze").textContent'), '恢复实时');
    await capture('document.querySelector("#freeze").click()');
    await page.getByTitle('刷新源码对比点，不保存画面').click();
    await page.getByText(/源码 · [a-f0-9]{8} · 刷新对比点/).waitFor();
    await page.locator('#info .art-tools').getByText('圈选', { exact: true }).click();
    await waitFor('ready to select', () => capture('!document.querySelector("canvas").hidden'));
    await screenActive();
    assert.equal(await page.locator('aside #info').isVisible(),true);
    await proof('native-select');
    await capture(`{
       const canvas=document.querySelector('canvas'),r=canvas.getBoundingClientRect();
       canvas.setPointerCapture=()=>{};
       canvas.onpointerdown({clientX:r.left+r.width/2-20,clientY:r.top+r.height/2-20});
       canvas.onpointerup({clientX:r.left+r.width/2+20,clientY:r.top+r.height/2+20});
      }`);
    assert.equal(
      await capture(
        '!document.querySelector("#confirm").disabled && !document.querySelector("footer").hidden',
      ),
      true,
    );
    assert.match(
      await capture('document.querySelector("footer").innerText'),
      /定格为暂停瞬间画面，若期间曾旋转或改动设备界面，请先恢复实时再重新定格/,
    );
    await shot('confirm');
    await capture(`{
        if(document.querySelector('footer input') || document.querySelector('#confirm').disabled) throw Error('save unavailable');
        document.querySelector('#confirm').click()
      }`);

    await page.getByRole('button', { name: '裁片发给开发' }).waitFor();
    await shot('08-synthetic');
    await page.getByRole('button', { name: '裁片发给开发' }).click();
    await waitFor('explicit direct attachment and cleanup', () => {
      const data = readFileSync(join(ctx.root, 'events'), 'utf8');
      const hit = data.match(/CROP_PATH ([^\n]+)/);
      return !!hit && !existsSync(hit[1]);
    });
    await exclusive(page);
    assert.match(await page.locator('.room-primary').innerText(), /PixelFixture/);
    const target = page.getByLabel('发送目标', { exact: true });
    await target.selectOption('设计');
    await page.getByRole('button', { name: '发送到对话', exact: true }).click();
    await page.getByText('已发送给设计成员', { exact: true }).waitFor();
    await page.getByAltText('选区缩略图').waitFor();
    await shot('native');
    await first.electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(920, 720),
    );
    await waitFor('narrow', () => page.evaluate(() => innerWidth <= 1000));
    assert.ok(
      await page.locator('#info .art-selection > *').evaluateAll(
        (els) =>
          els.length >= 4 &&
          els.every((el) => {
            const r = el.getBoundingClientRect();
            return (
              r.width > 0 &&
              r.right <= innerWidth &&
              r.bottom <= innerHeight &&
              el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
            );
          }),
      ),
    );
    await shot('narrow');
    await page.click('#chatToggle');
    await page.click('#options');
    const speak = page.getByText('自动播报回复', { exact: true }).locator('input');
    await speak.click();
    if (process.platform === 'darwin') {
      await waitFor('speak on', () => speak.isChecked());
      await speak.click();
    }
    await page.keyboard.press('Escape');
    await send('@未知角色 窄屏发送验证');
    await page.locator('#error').waitFor();
    assert.equal(await page.inputValue('#question'), '@未知角色 窄屏发送验证');
    await page.click('#infoToggle');
    await screenActive();

    await page.getByLabel('清除选区').click();
    await page.getByAltText('选区缩略图').waitFor({ state: 'hidden' });
    await capture('document.querySelector("#freeze").click()');
    const bigger = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 480;
      c.height = 640;
      return c.toDataURL().split(',')[1];
    });
    writeFileSync(join(ctx.root, 'synthetic.png'), Buffer.from(bigger, 'base64'));
    await capture('document.querySelector("#freeze").click()');
    await waitFor('same ratio source resize retires frozen view on resume', () =>
      capture(
        '!document.querySelector("#reselect").hidden && !document.querySelector("img").hasAttribute("src")',
      ),
    );
    await page.click('#chatToggle');
    await page.locator('#info').waitFor({state:'detached'});
    await capture('document.querySelector("#reselect").click()');
    await screenActive();
    await proof('native-reselect');
    await page.locator('.roomItem').first().click();
    await page.locator('.room-primary', {hasText:'index.html'}).waitFor();
    await page.getByRole('button', { name: '开发工作台' }).click();
    await page.locator('.wl,.local-terminal-workspace').first().waitFor();
    await waitFor('no parallel floating room', async () => (await floating('true')) === undefined);
    await page.getByRole('button', { name: '项目室', exact: true }).click();
    await page.locator('.art-view').waitFor();
    await exclusive(page);
    const legacy = await page.evaluate(() =>
      window.vibeMeet.workspaceState.set({
        version: 1,
        activeWindowId: 'legacy',
        windows: [
          { type: 'activity', id: 'activity', title: '工作区' },
          { type: 'agent-session', workerId: 'retained', id: 'legacy', title: '旧工作台对话' },
        ],
      }),
    );
    assert.equal(legacy.ok, true);
    if (process.env.AHA_ROOM_SHOTS)
      await first.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    await quitApp(first);
    const second = await launchApp(ctx, { roomShell: true, label: 'reopen' });
    await second.page.locator('.art-view').waitFor();
    await exclusive(second.page);
    assert.deepEqual(await projectState(second.page), restored);
    await second.page.locator('#messages .answer', { hasText: 'ROOM_REPLY' }).first().waitFor();
    assert.equal(await second.page.locator('.projectName').first().getAttribute('title'), moved);
    await quitApp(second);
    await leakCheck(ctx);
  },
);
