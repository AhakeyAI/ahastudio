// Activity center IPC (dist-electron): the taskbar badge / overlay and background notifications that
// open the center on the request the person clicked.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ipcMain, Notification } from 'electron';

const handlers = new Map();
ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
const { registerActivityIpc } = await import('../dist-electron/ipc/activity.js');

function fakeWindow({ focused = false } = {}) {
  const calls = { overlay: [], flash: [], sent: [], focus: 0, on: [] };
  const win = {
    focused,
    webContents: { id: 7, send: (channel, payload) => calls.sent.push([channel, payload]) },
    isFocused: () => win.focused,
    isMinimized: () => false,
    isDestroyed: () => false,
    setOverlayIcon: (icon, description) => calls.overlay.push([icon ? 'icon' : null, description]),
    flashFrame: (flag) => calls.flash.push(flag),
    on: (event, fn) => calls.on.push([event, fn]),
    restore: () => {},
    show: () => {},
    focus: () => { calls.focus += 1; },
  };
  return { win, calls };
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const main = { sender: { id: 7 } };

test('badge: count and overlay go to the window; a rising count flashes a background window', async () => {
  const { win, calls } = fakeWindow();
  const { dispose } = registerActivityIpc({ liveWindow: () => win, getCurrentCwd: () => undefined });
  const setBadge = handlers.get('activity:set-badge');
  assert.deepEqual(await setBadge(main, { count: 2, overlay: PNG }), { ok: true });
  assert.deepEqual(calls.flash, [true]);
  assert.equal(calls.on[0]?.[0], 'focus');
  if (process.platform === 'win32') assert.deepEqual(calls.overlay.at(-1)?.[1], '2 项待处理');
  // Same or lower count: no new flash; zero stops it and clears the overlay.
  await setBadge(main, { count: 1, overlay: PNG });
  assert.deepEqual(calls.flash, [true]);
  await setBadge(main, { count: 0 });
  assert.deepEqual(calls.flash, [true, false]);
  if (process.platform === 'win32') assert.deepEqual(calls.overlay.at(-1), [null, '']);
  // A focused window is not flashed.
  win.focused = true;
  await setBadge(main, { count: 4, overlay: PNG });
  assert.deepEqual(calls.flash, [true, false]);
  dispose();
});

test('badge and notify reject other senders and malformed input', async () => {
  const { win } = fakeWindow();
  registerActivityIpc({ liveWindow: () => win, getCurrentCwd: () => undefined });
  const setBadge = handlers.get('activity:set-badge');
  const notify = handlers.get('activity:notify');
  assert.equal((await setBadge({ sender: { id: 99 } }, { count: 1 })).ok, false);
  assert.equal((await setBadge(main, { count: 1, overlay: 'https://example.com/x.png' })).ok, false);
  assert.equal((await setBadge(main, { count: -1 })).ok, false);
  assert.equal((await notify(main, { title: '', body: '', itemId: 'a' })).ok, false);
  assert.equal((await notify(main, { title: 't', body: 'b', itemId: 'a', extra: 1 })).ok, false);
});

test('notify: only in the background; a click restores the window and opens the item', async () => {
  const { win, calls } = fakeWindow({ focused: true });
  const { dispose } = registerActivityIpc({ liveWindow: () => win, getCurrentCwd: () => undefined });
  const notify = handlers.get('activity:notify');
  assert.deepEqual(await notify(main, { title: 'Codex 等待授权', body: '安装依赖 · app', itemId: 'session:s1' }), { ok: true, shown: false });
  win.focused = false;
  const before = Notification.instances.length;
  assert.deepEqual(await notify(main, { title: 'Codex 等待授权', body: '安装依赖 · app', itemId: 'session:s1' }), { ok: true, shown: true });
  const shown = Notification.instances[before];
  assert.equal(shown.options.title, 'Codex 等待授权');
  assert.equal(shown.shown, true);
  shown.handlers.click();
  assert.equal(calls.focus, 1);
  assert.deepEqual(calls.sent, [['activity:open-item', { itemId: 'session:s1' }]]);
  dispose();
});
