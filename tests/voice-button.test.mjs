import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

import {
  installVoiceButtonPermissions,
  isVoiceButtonDevice,
  revealWindow,
  VOICE_BUTTON_PRODUCT_ID as MAIN_PRODUCT_ID,
  VOICE_BUTTON_VENDOR_ID as MAIN_VENDOR_ID,
} from '../dist-electron/voice-button.js';
import { buildVoicePrefUpdate } from '../dist-electron/ipc/settings.js';
import { createAppTray } from '../dist-electron/tray.js';
import { app } from 'electron';
import { migrateSettings } from '../dist-electron/settings-migration.js';

async function importSource(relativePath) {
  const source = await readFile(new URL(relativePath, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);
}

const protocol = await importSource('../src/lib/voice-button-protocol.ts');
const modes = await importSource('../src/lib/voice-button-modes.ts');

function report(bytes) {
  const data = new Uint8Array(8);
  data.set(bytes);
  return new DataView(data.buffer);
}

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    clock: {
      now: () => now,
      setTimeout: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { fn, at: now + ms });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
  };
}

function recognizer(options = {}) {
  const time = fakeClock();
  const gestures = [];
  const r = modes.createGestureRecognizer({ clock: time.clock, emit: (g) => gestures.push(g), ...options });
  return { r, time, gestures, types: () => gestures.map((g) => g.type) };
}

test('renderer and main process agree on the device identity', () => {
  assert.equal(protocol.VOICE_BUTTON_VENDOR_ID, MAIN_VENDOR_ID);
  assert.equal(protocol.VOICE_BUTTON_PRODUCT_ID, MAIN_PRODUCT_ID);
  assert.equal(isVoiceButtonDevice({ vendorId: MAIN_VENDOR_ID, productId: MAIN_PRODUCT_ID }), true);
  assert.equal(isVoiceButtonDevice({ vendorId: MAIN_VENDOR_ID, productId: 0x7523 }), false);
  assert.equal(isVoiceButtonDevice(null), false);
});

test('only the vendor collection of the voice button is picked', () => {
  const ids = { vendorId: protocol.VOICE_BUTTON_VENDOR_ID, productId: protocol.VOICE_BUTTON_PRODUCT_ID };
  assert.equal(protocol.isVoiceButtonHid({ ...ids, collections: [{ usagePage: 0xff31, usage: 1 }] }), true);
  assert.equal(protocol.isVoiceButtonHid({ ...ids, collections: [{ usagePage: 0x01, usage: 6 }] }), false);
  assert.equal(protocol.isVoiceButtonHid({ ...ids, productId: 1, collections: [{ usagePage: 0xff31, usage: 1 }] }), false);
});

test('button and info reports decode; malformed ones are ignored', () => {
  assert.deepEqual(protocol.parseVoiceButtonReport(report([0x01, 1, 7, 0, 0, 0x34, 0x12, 0])), {
    kind: 'button', pressed: true, seq: 7, heldMs: 0, uptimeMs: 0x1234, fallbackFired: false,
  });
  assert.deepEqual(protocol.parseVoiceButtonReport(report([0x01, 2, 8, 0x90, 0x01, 0, 0, 1])), {
    kind: 'button', pressed: false, seq: 8, heldMs: 400, uptimeMs: 0, fallbackFired: true,
  });
  assert.deepEqual(protocol.parseVoiceButtonReport(report([0x02, 1, 2, 3, 0])), { kind: 'info', firmware: '1.2.3', mode: 0 });
  assert.equal(protocol.parseVoiceButtonReport(report([0x01, 3])), null);
  assert.equal(protocol.parseVoiceButtonReport(report([0x55])), null);
  assert.equal(protocol.parseVoiceButtonReport(new DataView(new ArrayBuffer(4))), null);
});

test('heartbeat carries the host state and the fallback timeout', () => {
  assert.deepEqual([...protocol.encodeHeartbeat('idle')], [0x10, 0, 3, 0, 0, 0, 0, 0]);
  assert.deepEqual([...protocol.encodeHeartbeat('call')].slice(0, 2), [0x10, 1]);
  assert.deepEqual([...protocol.encodeHeartbeat('ptt')].slice(0, 2), [0x10, 2]);
  assert.deepEqual([...protocol.encodeHeartbeat('sending')].slice(0, 2), [0x10, 3]);
  assert.deepEqual([...protocol.encodeGetInfo()], [0x30, 0, 0, 0, 0, 0, 0, 0]);
});

test('a short press becomes a tap once the double-tap window passes', () => {
  const { r, time, types } = recognizer();
  r.down();
  time.advance(120);
  r.up();
  assert.deepEqual(types(), ['press']);
  time.advance(249);
  assert.deepEqual(types(), ['press']);
  time.advance(1);
  assert.deepEqual(types(), ['press', 'tap']);
});

test('holding starts push-to-talk at 300 ms and releasing ends it with the held time', () => {
  const { r, time, gestures, types } = recognizer();
  r.down();
  time.advance(299);
  assert.deepEqual(types(), ['press']);
  time.advance(1);
  assert.deepEqual(types(), ['press', 'hold-start']);
  time.advance(1700);
  r.up();
  assert.deepEqual(gestures.at(-1), { type: 'hold-end', heldMs: 2000 });
  time.advance(1000);
  assert.equal(types().includes('tap'), false);
});

test('two quick presses are one double tap and the second release is swallowed', () => {
  const { r, time, types } = recognizer();
  r.down();
  time.advance(80);
  r.up();
  time.advance(100);
  r.down();
  time.advance(500);
  r.up();
  time.advance(1000);
  assert.deepEqual(types(), ['press', 'double-tap']);
});

test('losing the device mid-hold cancels instead of sending; repeated edges are ignored', () => {
  const { r, time, types } = recognizer();
  r.down();
  r.down();
  time.advance(400);
  r.reset();
  r.up();
  time.advance(1000);
  assert.deepEqual(types(), ['press', 'hold-start', 'cancel']);
});

function run(events, start = modes.INITIAL_VOICE_BUTTON_STATE) {
  let state = start;
  const effects = [];
  for (const event of events) {
    const result = modes.reduceVoiceButton(state, typeof event === 'string' ? { type: event } : event);
    state = result.state;
    effects.push(result.effects);
  }
  return { state, effects };
}

test('tap enters call mode and a second tap ends it into muted standby', () => {
  const start = run(['press', 'tap']);
  assert.equal(start.state.mode, 'call');
  assert.deepEqual(start.effects, [['reveal', 'listen'], ['listen']]);
  const end = run(['press', 'tap'], start.state);
  assert.equal(end.state.mode, 'idle');
  assert.deepEqual(end.effects, [['reveal'], ['standby']]);
});

test('push-to-talk from idle sends on release and returns to standby', () => {
  const { state, effects } = run(['press', 'hold-start', { type: 'hold-end', heldMs: 1500 }]);
  assert.equal(state.mode, 'idle');
  assert.deepEqual(effects, [['reveal', 'listen'], ['listen'], ['send', 'standby']]);
});

test('push-to-talk during a call sends and keeps the call going', () => {
  const inCall = run(['press', 'tap']).state;
  const ptt = run(['press', 'hold-start'], inCall);
  assert.equal(ptt.state.mode, 'ptt');
  assert.equal(ptt.state.pttReturn, 'call');
  const released = run([{ type: 'hold-end', heldMs: 900 }], ptt.state);
  assert.equal(released.state.mode, 'call');
  assert.deepEqual(released.effects, [['send']]);
});

test('double tap interrupts; from idle it also undoes the warm-up of the first press', () => {
  assert.deepEqual(run(['press', 'double-tap']).effects, [['reveal', 'listen'], ['interrupt', 'standby']]);
  const inCall = run(['press', 'tap']).state;
  const result = run(['press', 'double-tap'], inCall);
  assert.equal(result.state.mode, 'call');
  assert.deepEqual(result.effects, [['reveal'], ['interrupt']]);
});

test('cancel, mic-off and standby timeout never send', () => {
  const cancelled = run(['press', 'hold-start', 'cancel']);
  assert.equal(cancelled.state.mode, 'idle');
  assert.deepEqual(cancelled.effects.at(-1), ['standby']);
  const inCall = run(['press', 'tap']).state;
  assert.deepEqual(run(['mic-disabled'], inCall), { state: modes.INITIAL_VOICE_BUTTON_STATE, effects: [[]] });
  assert.deepEqual(run(['standby-timeout']).effects, [['release-mic']]);
  assert.deepEqual(run(['standby-timeout'], inCall).effects, [[]]);
});

test('WebHID permission is granted only to trusted pages and the voice button', () => {
  let permissionHandler;
  let selectHandler;
  const session = {
    setDevicePermissionHandler: (handler) => { permissionHandler = handler; },
    on: (event, handler) => { if (event === 'select-hid-device') selectHandler = handler; },
  };
  installVoiceButtonPermissions(session, { isTrustedOrigin: (origin) => origin.startsWith('app://bundle') });
  const device = { vendorId: MAIN_VENDOR_ID, productId: MAIN_PRODUCT_ID, deviceId: 'aha' };
  assert.equal(permissionHandler({ deviceType: 'hid', origin: 'app://bundle', device }), true);
  assert.equal(permissionHandler({ deviceType: 'hid', origin: 'https://evil.test', device }), false);
  assert.equal(permissionHandler({ deviceType: 'usb', origin: 'app://bundle', device }), false);
  assert.equal(permissionHandler({ deviceType: 'hid', origin: 'app://bundle', device: { ...device, productId: 1 } }), false);

  const pick = (frameUrl) => {
    let chosen;
    selectHandler({ preventDefault() {} }, {
      frame: frameUrl ? { url: frameUrl } : null,
      deviceList: [{ vendorId: 0x046d, productId: 1, deviceId: 'mouse' }, device],
    }, (id) => { chosen = id; });
    return chosen;
  };
  assert.equal(pick('app://bundle/index.html'), 'aha');
  assert.equal(pick('https://evil.test/'), '');
  assert.equal(pick(null), '');
});

test('revealing a tray-hidden or minimized window shows, restores and focuses it', () => {
  const calls = [];
  const win = (state) => ({
    isDestroyed: () => false,
    isMinimized: () => state.minimized,
    isVisible: () => state.visible,
    restore: () => calls.push('restore'),
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
  });
  assert.equal(revealWindow(win({ minimized: false, visible: false })), true);
  assert.deepEqual(calls.splice(0), ['show', 'focus']);
  revealWindow(win({ minimized: true, visible: true }));
  assert.deepEqual(calls.splice(0), ['restore', 'focus']);
  assert.equal(revealWindow(null), false);
});

test('call-mode auto-send is on unless explicitly turned off, and survives settings migration', () => {
  assert.deepEqual(buildVoicePrefUpdate({ voiceButtonCallAutoSend: false }), { ok: true, next: { voiceButtonCallAutoSend: false } });
  const on = buildVoicePrefUpdate({ voiceButtonCallAutoSend: true });
  assert.equal(on.ok, true);
  assert.equal(Object.hasOwn(on.next, 'voiceButtonCallAutoSend'), true);
  assert.equal(on.next.voiceButtonCallAutoSend, undefined);
  assert.equal(buildVoicePrefUpdate({ voiceButtonCallAutoSend: 'yes' }).ok, false);
  const migrated = migrateSettings({ schemaVersion: 2, voiceButtonCallAutoSend: false });
  assert.equal(migrated.changed, false);
  assert.equal(migrated.settings.voiceButtonCallAutoSend, false);
});

test('closing the window hides it to the tray until the app is quitting', () => {
  const calls = [];
  let onClose;
  const win = {
    on: (event, listener) => { if (event === 'close') onClose = listener; },
    hide: () => calls.push('hide'),
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => false,
    show: () => calls.push('show'),
    focus: () => calls.push('focus'),
  };
  const tray = createAppTray({ mainWindow: () => win, iconCandidates: ['/nonexistent/icon.png'] });
  tray.attach(win);
  let prevented = false;
  onClose({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(calls.splice(0), ['hide']);

  app.emit('before-quit', { preventDefault() {} });
  prevented = false;
  onClose({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false);
  assert.deepEqual(calls, []);
  tray.dispose();
});
