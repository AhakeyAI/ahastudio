import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec('21-room-versions', 'room counts live among five visible and ten total versions, preserving the shared archive', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const cwd = join(ctx.root, 'versions');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'index.html'), '<h1>观测记录</h1>');
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  const cli = join(ctx.root, 'fixture.mjs');
  writeFileSync(cli, readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8').replace(
    "if (prompt.includes('P0C_DISPATCH')",
    `if (prompt.includes('R149_READER')) send({method:'item/completed',params:{threadId,turnId:turn.id,
      item:{id:'reader',type:'agentMessage',text:'版面核对完成'}}});
    else if (prompt.includes('R149_PLAN')) send({method:'item/completed',params:{threadId,turnId:turn.id,
      item:{id:'plan',type:'agentMessage',text:JSON.stringify({roomPlan:{summary:'刷新保留计划',
      tasks:[{title:'核对版面',role:'检查',writes:false,dependsOn:[]}]}})}}});
    if (prompt.includes('P0C_DISPATCH')`,
  ));
  writeFileSync(join(ctx.root, 'codex'), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', { mode: 0o755 });
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  await initProfile(ctx.userData);
  const app = await launchApp(ctx, { roomShell: true });
  const { page } = app;
  try {
    await page.evaluate(() => {
      const key = 'aha.launcher.prefs';
      localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: 'codex' }));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    await dialogs(app).nextOpenDialog({ filePaths: [cwd] });
    await page.getByRole('button', { name: '新建项目', exact: true }).click();
    await page.getByRole('button', { name: '确认创建项目' }).click();
    const trigger = page.locator('#versionMenu');
    await trigger.waitFor();
    const menu = page.getByRole('dialog', { name: '版本号' });
    const history = menu.locator('.room-version-history [data-version]');
    const more = menu.getByRole('button', { name: '更多', exact: true });
    const ids = [];
    const capsule = page.locator('#composeBar .room-config-trigger');
    const name = 'synthetic-long-model-name-20261231';
    await capsule.click();
    await page.fill('[aria-label="模型 ID"]', name);
    await page.getByRole('button', {name:'应用',exact:true}).click();
    await page.locator('.room-config-menu').waitFor({ state:'hidden' });
    const shot = async label => {
      if (!process.env.AHA_ROOM_SHOTS) return;
      mkdirSync(process.env.AHA_ROOM_SHOTS, {recursive:true});
      await page.screenshot({path:join(process.env.AHA_ROOM_SHOTS, label + '.png'), scale:'css'});
    };
    for (const width of [1280, 913]) {
      await app.electronApp.evaluate(({BrowserWindow}, width) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.setMinimumSize(900, 700);
        win.setContentSize(width, 800);
      }, width);
      await page.waitForFunction(width => innerWidth === width, width);
      if (width === 913) {
        await app.electronApp.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setMinimumSize(860, 700));
        for (let w = 904; w >= 887; w--) {
          await app.electronApp.evaluate(({BrowserWindow}, n) => BrowserWindow.getAllWindows()[0].setContentSize(n, 800), w);
          await page.waitForFunction(n => innerWidth === n, w);
          if ((await page.locator('#chat').boundingBox()).width === 322) break;
        }
      }
      const result = await page.evaluate(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect();
        const span = document.querySelector('.room-config-trigger span');
        const buttons = Array.from(document.querySelectorAll('#composeBar button'), b => {
          const {left, right, width} = b.getBoundingClientRect();
          return { id:b.id || b.className, left, right, width };
        });
        return { width:box('#chat').width, from:box('#composeBar').left, to:box('#composeBar').right, buttons,
          clipped:span.clientWidth < span.scrollWidth, ellipsis:getComputedStyle(span).textOverflow };
      });
      t.diagnostic(JSON.stringify(result));
      assert.deepEqual(result.buttons.map(b => b.id), ['attach','room-config-trigger','versionMenu','chatArea','chatMic','ask']);
      assert.ok(result.buttons.every((b,i) => b.width > 0 && b.left >= (result.buttons[i-1]?.right ?? result.from)-1 && b.right <= result.to+1));
      if (width === 913) assert.equal(result.width, 322);
      assert.ok(result.clipped && result.ellipsis === 'ellipsis');
      await capsule.hover();
      assert.ok((await capsule.getAttribute('title') || await capsule.getAttribute('data-tip')).includes(name));
      await shot('bar-' + result.width);
      await capsule.click();
      await shot('config-' + result.width);
      await page.keyboard.press('Escape');
      await trigger.click();
      await menu.waitFor();
      const a = await trigger.boundingBox(), b = await menu.boundingBox();
      t.diagnostic(JSON.stringify({ anchor:a, version:b }));
      assert.ok(Math.abs(a.x+a.width-b.x-b.width)<2 && b.y+b.height<=a.y);
      await shot('version-' + result.width);
      await page.keyboard.press('Escape');
    }
    await app.electronApp.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
    const verifyRows = async () => {
      const { snapshots } = await page.evaluate(cwd => window.vibeMeet.snapshots.list({ cwd }), cwd);
      const rows = await history.evaluateAll(items => items.map(row => ({
        key: row.dataset.version, text: row.textContent,
        // TitleTooltips moves the native title on focus or hover (including the first row after More).
        title: row.getAttribute('title') ?? row.getAttribute('data-tip'),
        time: row.querySelector('time')?.textContent, height: row.getBoundingClientRect().height,
        fits: row.scrollWidth <= row.clientWidth && row.scrollHeight <= row.clientHeight,
        selected: row.getAttribute('aria-pressed') === 'true',
      })));
      const pad = n => String(n).padStart(2, '0');
      for (const row of rows) {
        const snapshot = snapshots.find(s => s.snapshotId === row.key);
        const date = new Date(snapshot.createdAt);
        const short = `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
        const full = date.getFullYear() + '-' + short;
        assert.equal(row.time, date.getFullYear() === new Date().getFullYear() ? short : full);
        assert.equal(row.title, snapshot.label ? full + ' · ' + snapshot.label : full);
        assert.equal(row.text, (snapshot.pinned ? '★ ' : '') + row.key.slice(0, 7) + row.time + (row.selected ? '只读' : ''));
        assert.ok(row.fits && row.height >= 28 && row.height <= 30, JSON.stringify(row));
      }
    };
    for (let i = 1; i <= 11; i++) {
      writeFileSync(join(cwd, 'note.txt'), '历史 ' + i);
      ids.push(await page.evaluate(async ({ cwd, i }) => {
        const api = window.vibeMeet.snapshots;
        const result = await api.create({ cwd, label: i === 2 ? '' : '观测日 ' + i });
        if (!result.ok) throw Error(result.error);
        const snapshotId = result.snapshot.snapshotId;
        if (i === 1 && !(await api.pin({ cwd, snapshotId, pinned: true })).ok) throw Error('pin failed');
        return snapshotId;
      }, { cwd, i }));
      const total = 1 + i; // Live is always the first version.
      if (![5, 6, 10, 11, 12].includes(total)) continue;
      writeFileSync(join(cwd, 'note.txt'), '实时 ' + i);
      const before = await trigger.getAttribute('data-version');
      await trigger.click();
      await menu.getByRole('button', { name: '检查并刷新工作区更新' }).click();
      await waitFor('refresh after ' + i, async () =>
        await trigger.isEnabled() && (await trigger.getAttribute('data-version')) !== before && (await history.count()) === 4);
      assert.equal(await menu.locator('[data-version]').count(), 5);
      assert.equal(await more.count(), Number(total > 5));
      if (total === 10) {
        const { width, height } = await menu.boundingBox();
        assert.ok(width >= 240 && width <= 248 && height >= 195 && height <= 210);
        await verifyRows();
        const title = await history.first().getAttribute('title');
        assert.ok(title);
        await history.first().hover();
        const tooltip = page.locator('.aha-ui-title-tip');
        await tooltip.waitFor();
        assert.equal(await tooltip.textContent(), title);
      }
      if (total > 5) await more.click();
      const shown = await history.evaluateAll(items => items.map(item => item.dataset.version));
      assert.equal(await menu.locator('[data-version]').count(), Math.min(total, 10));
      const expected = ids.slice(-9).reverse();
      if (total <= 10) expected.unshift(expected.pop()); // The pinned first entry still fits.
      assert.deepEqual(shown, expected);
      assert.equal(await more.count(), 0);
      assert.equal(await menu.locator('[aria-pressed=true]').getAttribute('data-version'), 'working');
      if (total === 10) {
        const { height } = await menu.boundingBox();
        assert.ok(height >= 340 && height <= 360);
        await verifyRows();
      }
      if (i !== 11) await page.keyboard.press('Escape');
    }
    await history.last().click();
    await waitFor('oldest recent version', async () =>
      await trigger.isEnabled() && (await trigger.getAttribute('data-version')) === ids[2]);
    await trigger.click();
    assert.equal(await history.count(), 9);
    assert.equal(await menu.locator('[aria-pressed=true]').getAttribute('data-version'), ids[2]);
    assert.equal(await trigger.innerText(), ids[2].slice(0, 7) + ' 只读');
    await verifyRows();
    await menu.locator('[data-version=working]').click();
    await waitFor('return to live', async () =>
      await trigger.isEnabled() && (await trigger.getAttribute('data-historical')) === 'false');
    await trigger.click();
    assert.equal(await history.count(), 4);
    assert.equal(await more.count(), 1);
    await history.first().click();
    await waitFor('first historical version', async () =>
      await trigger.isEnabled() && (await trigger.getAttribute('data-version')) === ids.at(-1));
    await capsule.click();
    assert.ok((await page.locator('.rc-lock').innerText()).includes('历史快照'));
    assert.ok(await page.locator('.rc-permission.rc-lock').isDisabled());
    assert.equal(await page.locator('[data-tier]').count(),0);
    await shot('historical');
    await page.keyboard.press('Escape');
    await trigger.click();
    await more.click();
    assert.equal(await history.count(), 9);
    await menu.getByRole('button', { name: '检查并刷新工作区更新' }).click();
    await waitFor('header refresh returns to first page without reopening', async () =>
      await trigger.isEnabled() && (await trigger.getAttribute('data-historical')) === 'false' &&
      (await history.count()) === 4 && (await more.count()) === 1);
    assert.equal(await menu.locator('[aria-pressed=true]').getAttribute('data-version'), 'working');
    assert.equal(await menu.locator('.room-version-history').evaluate(list => list.scrollTop), 0);
    const archive = await page.evaluate(cwd => window.vibeMeet.snapshots.list({ cwd }), cwd);
    assert.equal(archive.snapshots.length, 11);
    assert.ok(archive.snapshots.find(row => row.snapshotId === ids[0])?.pinned);
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      window.vibeMeet.artifacts.onRoom(({ instanceId, state }) => {
        if (state.dock) window.dockVerification = { instanceId, plan: state.coordination?.plan?.id };
      });
    });
    await page.click('#chatToggle');
    await verifyDock(t, app, cwd);
  } finally {
    await quitApp(app);
    await leakCheck(ctx);
  }
});

// The dock and static page are separate native child views, outside Playwright's main page.
async function verifyDock(t, { electronApp, page }, cwd) {
  const probe = (code, web = false) => electronApp.evaluate(({ BrowserWindow }, { code, web }) => {
    const views = BrowserWindow.getAllWindows()[0].contentView.children;
    const view = views.find(v => web ? v.webContents.getURL().startsWith('http://127.0.0.1:')
      : v.webContents.getURL().endsWith('/room/dock.html'));
    return view.webContents.executeJavaScript(code);
  }, { code, web });
  const inspect = () => electronApp.evaluate(async ({ BrowserWindow }) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find(v =>
      v.webContents.getURL().endsWith('/room/dock.html'));
    const bounds = view.getBounds();
    const dom = await view.webContents.executeJavaScript(`(() => {
      const get = id => document.getElementById(id);
      const card = get('dock').getBoundingClientRect(), menu = get('versionPopover');
      const rect = menu.getBoundingClientRect(), history = get('versionHistory');
      const rows = [...history.children], current = menu.querySelector('[aria-pressed=true]');
      const fifth = rows[4]?.getBoundingClientRect(), clip = history.getBoundingClientRect();
      return {
        keys: rows.map(r => r.dataset.version), fifthVisible: fifth && fifth.top >= clip.top && fifth.bottom <= clip.bottom,
        card: [card.x, card.y], size: [innerWidth, innerHeight],
        trigger: get('version').textContent.trim(), disabled: get('version').disabled,
        side: menu.dataset.side, open: !menu.hidden, menu: [rect.x, rect.y, rect.width, rect.height],
        fits: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
          menu.scrollHeight <= menu.clientHeight && rows.every(r => r.offsetHeight === 30 && r.scrollWidth <= r.clientWidth),
        count: rows.length + 1, more: !get('versionMore').hidden, scroll: history.scrollTop,
        selected: current?.dataset.version, labels: rows.map(r => r.innerText),
        titles: rows.map(r => r.title), active: document.activeElement.dataset.version,
        fifth: rows[4]?.dataset.version, status: get('versionStatus').textContent,
      };
    })()`);
    return { ...dom, bounds, visible: view.getVisible(), anchor: [bounds.x + dom.card[0], bounds.y + dom.card[1]] };
  });
  const until = (name, predicate) => waitFor(name, async () => {
    const s = await inspect();
    return s.bounds.height === s.size[1] && predicate(s) && s;
  }, { intervalMs: 45, timeoutMs: 8000 });
  const input = event => electronApp.evaluate(({ BrowserWindow }, event) => {
    const wc = BrowserWindow.getAllWindows()[0].contentView.children.find(v =>
      v.webContents.getURL().endsWith('/room/dock.html')).webContents;
    wc.focus();
    wc.sendInputEvent(event);
  }, event);
  const mouse = (type, x, y) => input({ type, x, y, button: 'left', clickCount: 1 });
  const click = selector => probe(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const capture = async name => {
    if (!process.env.AHA_ROOM_SHOTS) return;
    mkdirSync(process.env.AHA_ROOM_SHOTS, { recursive: true });
    const data = await electronApp.evaluate(async ({ BrowserWindow }) => {
      const view = BrowserWindow.getAllWindows()[0].contentView.children.find(v =>
        v.webContents.getURL().endsWith('/room/dock.html'));
      return (await view.webContents.capturePage()).toPNG().toString('base64');
    });
    writeFileSync(join(process.env.AHA_ROOM_SHOTS, 'dock-' + name + '.png'), Buffer.from(data, 'base64'));
  };
  const anchor = async (name, s, expected) => {
    assert.deepEqual(s.anchor, expected.anchor);
    assert.equal(s.bounds.width, 350);
    assert.equal(s.menu[2], 248);
    assert.ok(s.fits && s.bounds.height > expected.bounds.height, JSON.stringify(s));
    t.diagnostic(JSON.stringify({ name, anchor: s.anchor, bounds: s.bounds, menu: s.menu, side: s.side }));
    await capture(name);
  };
  const closed = (height = 182) => until('closed dock ' + height, s =>
    s.visible && !s.open && !s.disabled && s.bounds.height === height);
  const open = async (n = 5) => {
    await click('#version');
    return until('menu with ' + n + ' items', s => s.open && s.side && s.count === n && !s.disabled);
  };
  const more = async () => {
    await click('#versionMore');
    return until('more in place', s => s.open && s.count === 10 && !s.more && s.active === s.fifth);
  };
  const width = await page.evaluate(() => innerWidth);
  const base = await until('full stage after sidebar closes', s =>
    s.visible && !s.disabled && s.bounds.height === 182 && s.bounds.x + s.bounds.width === width);
  assert.equal(await probe('document.querySelector("button#version").type'), 'button');
  assert.equal(await probe('document.querySelectorAll("select").length'), 0);
  assert.equal(await probe('document.querySelectorAll(".room-config-trigger").length'), 0);
  await capture('closed-350x182');
  // Change the independent archive while folded. The dock must fetch the new row and pin on open.
  writeFileSync(join(cwd, 'note.txt'), '浮卡备注');
  const id = await page.evaluate(async cwd => {
    const api = window.vibeMeet.snapshots;
    const { snapshot } = await api.create({ cwd, label: '浮卡新增备注' });
    const result = await api.pin({ cwd, snapshotId: snapshot.snapshotId, pinned: true });
    if (!result.ok) throw Error(result.error);
    return snapshot.snapshotId;
  }, cwd);
  writeFileSync(join(cwd, 'note.txt'), '实时 11');
  await open();
  const first = await until('pin + title on open', s => s.labels[0]?.includes('★ ' + id.slice(0, 7)));
  assert.match(first.titles[0], /^\d{4}-\d\d-\d\d \d\d:\d\d · 浮卡新增备注$/);
  assert.equal(first.side, 'bottom');
  assert.equal(first.more, true);
  assert.equal(await probe('document.getElementById("versionFreeze").hidden'), true);
  await anchor('first', first, base);
  await anchor('more', await more(), base);
  await click('#versionHistory button:last-child');
  const historical = await until('read-only trigger', s => !s.open && !s.disabled && s.trigger.endsWith('只读'));
  assert.deepEqual(historical.bounds, base.bounds);
  const selected = await open(10);
  assert.equal(selected.labels.filter(x => x.includes('只读')).length, 1);
  assert.equal(selected.trigger, selected.selected.slice(0, 7) + ' 只读');
  await capture('read-only');
  await click('#versionRefresh');
  const reset = await until('historical refresh stays open', s =>
    s.open && s.selected === 'working' && s.count === 5 && s.more && !s.disabled);
  assert.equal(reset.scroll, 0);
  await click('#versionHistory button');
  await until('first read-only row', s => !s.open && !s.disabled && s.trigger.endsWith('只读'));
  await open();
  await click('#versionLive');
  await until('back to live', s => !s.open && !s.disabled && s.trigger === base.trigger);
  const view = await page.evaluate(() => window.dockVerification.instanceId);
  const resize = height => page.evaluate(async ({ instanceId, height }) => {
    const result = await window.vibeMeet.artifactView.setBounds({
      instanceId, rect: { x: 300, y: 50, width: 980, height }, visible: true,
    });
    if (!result.ok) throw Error(result.error);
  }, { instanceId: view, height });
  // Invert the normal order above. Let More finish before the real pin update arrives.
  await resize(310);
  await closed();
  const setPin = pinned => page.evaluate(async ({ cwd, snapshotId, pinned }) => {
    const result = await window.vibeMeet.snapshots.pin({ cwd, snapshotId, pinned });
    if (!result.ok) throw Error(result.error);
  }, { cwd, snapshotId: id, pinned });
  await setPin(false);
  await open();
  const warm = await until('unpinned first row', s => s.keys[0] === id && !s.labels[0].includes('★'));
  await click('#version');
  await closed();
  await setPin(true);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
    const original = host.versions;
    host.versions = async (...args) => {
      host.versions = original;
      const result = await host.versions(...args);
      await new Promise(resolve => { host.releaseDockList = resolve; });
      return result;
    };
  });
  await open();
  await waitFor('fresh dock list held', () => electronApp.evaluate(({ BrowserWindow }) =>
    !!BrowserWindow.getAllWindows()[0].artifactTestHost.releaseDockList));
  const cached = await more();
  assert.ok(!cached.labels[0].includes('★') && cached.fifthVisible && cached.scroll > 0);
  await electronApp.evaluate(({ BrowserWindow }) => {
    const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
    host.releaseDockList();
    delete host.releaseDockList;
  });
  const updated = await until('pin updated in place', s => s.open && s.count === 10 && s.labels[0].includes('★'));
  assert.deepEqual(updated.keys, cached.keys);
  assert.equal(updated.titles[0], warm.titles[0]);
  assert.equal(updated.active, cached.fifth);
  assert.equal(updated.selected, 'working');
  assert.ok(updated.fifthVisible);
  assert.equal(updated.scroll, cached.scroll);
  assert.deepEqual(updated.anchor, cached.anchor);
  for (const type of ['keyDown', 'char', 'keyUp']) await input({ type, keyCode: type === 'char' ? '\r' : 'Enter' });
  await until('Enter activates the focused history row', s =>
    !s.open && !s.disabled && s.trigger === cached.fifth.slice(0, 7) + ' 只读');
  const actual = await electronApp.evaluate(({ BrowserWindow }, id) => {
    const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
    return { key: host.descriptor(id).snapshotId, historical: host.isHistorical(id) };
  }, view);
  assert.deepEqual(actual, { key: cached.fifth, historical: true });
  const reopened = await open(10);
  assert.equal(reopened.selected, cached.fifth);
  assert.ok(reopened.fifthVisible);
  t.diagnostic('Pending pin update kept ' + updated.active + ' at scroll ' + updated.scroll + ', Enter opened ' + reopened.trigger);
  await click('#versionRefresh');
  await until('historical refresh resets the expanded list', s =>
    s.open && !s.disabled && s.selected === 'working' && s.count === 5 && s.more && !s.scroll);
  await resize(750);
  await closed();
  await open();
  await mouse('mouseDown', 312, 250);
  await mouse('mouseUp', 312, 250);
  assert.deepEqual((await closed()).bounds, base.bounds);
  await open();
  await input({ type: 'keyDown', keyCode: 'Escape' });
  await input({ type: 'keyUp', keyCode: 'Escape' });
  assert.deepEqual((await closed()).bounds, base.bounds);
  await open();
  // Hidden Electron windows report (0,0) for screenX/Y on injected mouse moves.
  // Use the real grip's pointer capture, supplying only the missing screen delta.
  await probe(`document.getElementById('grip').addEventListener('pointerdown', e => {
    window.dragOrigin = { pointerId:e.pointerId, screenX:e.screenX, screenY:e.screenY };
  }, { once:true })`);
  await mouse('mouseDown', 208, 32);
  assert.deepEqual((await closed()).bounds, base.bounds);
  await probe(`document.getElementById('grip').dispatchEvent(new PointerEvent('pointermove',
    { ...window.dragOrigin, screenY:window.dragOrigin.screenY + 900, buttons:1 }))`);
  await mouse('mouseUp', 208, 32);
  const bottom = await until('dragged to bottom', s => s.bounds.y > base.bounds.y + 100);
  const up = await open();
  assert.equal(up.side, 'top');
  await anchor('bottom', up, bottom);
  await anchor('bottom-more', await more(), bottom);
  await click('#version');
  assert.deepEqual((await closed()).bounds, bottom.bounds);
  await open();
  await click('#shrink');
  await until('mini restored', s => !s.open && s.bounds.width === 62 && s.bounds.height === 58);
  await click('#expand');
  assert.deepEqual((await closed()).bounds, bottom.bounds);
  await open();
  await click('#openChat');
  await until('sidebar hides a collapsed view', s => !s.visible && !s.open && s.bounds.height === 182);
  await page.locator('#question').fill('R149_PLAN');
  await page.locator('#question').press('Enter');
  await page.locator('.room-plan').waitFor({ timeout: 10000 });
  const reader = async n => {
    await page.locator('#avatars .working').waitFor({ state: 'detached' });
    await page.fill('#question', '@阿澈 R149_READER ' + n);
    await page.press('#question', 'Enter');
    await page.locator('.answer', { hasText: '版面核对完成' }).nth(n - 1).waitFor({ timeout: 10000 });
    await page.locator('#avatars .working').waitFor({ state: 'detached' });
  };
  await reader(1);
  await page.click('#chatToggle');
  await until('fold after plan', s => !s.disabled && s.visible && s.bounds.x + s.bounds.width === width);
  await open();
  await click('#area');
  await until('selection mode closes the layer', s => !s.visible && !s.open && s.bounds.height === 182);
  await electronApp.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].contentView.children.find(v =>
      v.webContents.getURL().startsWith('http://127.0.0.1:')).webContents;
    wc.focus();
    for (const [type, x, y] of [['mouseMove', 4, 8], ['mouseDown', 4, 8],
      ['mouseMove', 195, 75], ['mouseUp', 195, 75]]) {
      wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
      await new Promise(resolve => setTimeout(resolve, 55));
    }
  });
  const selection = await closed(230);
  const packet = () => electronApp.evaluate(({ BrowserWindow }, id) => {
    const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
    return { token: host.evidenceService.getActivePacket(id)?.token, web: host.instances.get(id)?.view.webContents.id };
  }, view);
  const original = await packet();
  assert.ok(original.web && original.token);
  const cliTurns = () => readFileSync(join(cwd, '..', 'events'), 'utf8').match(/^\d+ turn\/start$/gm);
  const turns = cliTurns();
  assert.ok(turns?.length);
  const pid = Number(turns.at(-1).split(' ')[0]);
  process.kill(pid, 0); // Signal zero checks that the fixture process is still alive.
  const plan = await page.evaluate(() => window.dockVerification.plan);
  assert.ok(plan);
  await probe('window.persisted = 149', true);
  await anchor('selection', await open(), selection);
  const spinning = await probe(`(() => {
    const button = document.querySelector('#versionRefresh');
    window.refreshTest = { clicks: 0 };
    button.addEventListener('click', () => window.refreshTest.clicks++);
    new MutationObserver(() => {
      const key = document.querySelector('#versionStatus').textContent ? 'shown' : 'cleared';
      window.refreshTest[key] ??= performance.now();
    }).observe(document.querySelector('#versionStatus'), {childList:true});
    button.click();
    button.click();
    return [button.disabled, button.ariaBusy, getComputedStyle(button.firstElementChild).animationDuration];
  })()`);
  assert.deepEqual(spinning, [true, 'true', '0.8s']);
  await until('no-change feedback', s => s.open && s.status === '已是最新' && !s.disabled);
  await capture('up-to-date');
  await until('feedback clears', s => s.open && !s.status);
  const timing = await probe('window.refreshTest');
  assert.equal(timing.clicks, 1);
  const duration = timing.cleared - timing.shown;
  assert.ok(duration >= 2100 && duration < 3200, JSON.stringify(timing));
  assert.deepEqual(await packet(), original);
  assert.equal(await probe('window.persisted', true), 149);
  assert.equal(await page.evaluate(() => window.dockVerification.plan), plan);
  assert.deepEqual(cliTurns(), turns);
  process.kill(pid, 0);
  t.diagnostic('Unchanged refresh preserved web view, selection, plan and CLI ' + pid + ' for ' + duration + ' ms');
  await click('#version');
  assert.deepEqual((await closed(230)).bounds, selection.bounds);
  await click('#dismissFocus');
  await closed();
  await open();
  await resize(310);
  const low = await closed();
  await open();
  const scrolled = await more();
  await anchor('low', scrolled, low);
  assert.ok(scrolled.scroll > 0 && scrolled.menu[3] < 340 && scrolled.bounds.height <= 310);
  await resize(750);
  await closed();
  await click('#openChat');
  await reader(2);
  assert.equal(cliTurns().at(-1), pid + ' turn/start', 'the warm read-only session is reused');
}
