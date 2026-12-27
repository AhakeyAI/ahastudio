import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {
  SourceGrants,
  simulators,
  simulatorFrame,
  cropSchema,
  nativeDescriptor,
  NativeWindowSurfaceAdapter,
  MobileSimulatorAdapter,
} from '../dist-electron/artifacts/adapters/native-surface.js';
import { RoomHistory } from '../dist-electron/artifact-host/room-turn.js';
const desktop = { platform: 'desktop', name: '密码 / 验证码 token=fixture', id: 'window:10:0' };
const ios = { platform: 'ios', transport: '2026-12-01T10:00:00Z', name: 'Phone', id: randomUUID() };
const android = { platform: 'android', transport: '7', name: 'Pixel', id: 'emulator-5554' };
test('one-use grants isolate roots, targets and kinds, allow business titles but deny screens, invisible characters and stale sources', async () => {
  const grants = new SourceGrants();
  const issue = () =>
    grants.issue('A', [
      desktop,
      { ...desktop, id: 'screen:0:0' },
      { ...desktop,name:'Ed\u200bitor' },{...android,name:'Pixel\u2060device'},
      ios,
      android,
    ]);
  assert.equal(issue().length, 3);
  assert.throws(() => grants.take('B', issue()[0].entry, 'native-window'));
  assert.throws(() => grants.take('A', issue()[1].entry, 'native-window'));
  for (const [i, { entry }] of issue().entries()) {
    const source = [desktop, ios, android][i],
      kind = i ? 'mobile-simulator' : 'native-window';
    assert.deepEqual(grants.take('A', entry, kind), source);
    assert.throws(() => grants.take('A', entry, kind));
    const d = nativeDescriptor('A', source, entry),
      adapter = i ? new MobileSimulatorAdapter() : new NativeWindowSurfaceAdapter();
    assert.equal(d.capabilities.snapshotSwitchable, false);
    await assert.rejects(adapter.prepare(d, { snapshotId: 'old' }));
    assert.equal((await adapter.prepare(d, { snapshotId: 'working' })).descriptor, d);
  }
});
test('only booted simulators and local AVDs, no physical, offline or TCP devices, aborted and missing tools fail closed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [],
    signal = new AbortController().signal;
  const png = Buffer.alloc(24);
  png.write('89504e470d0a1a0a', 'hex');
  png.writeUInt32BE(240, 16);
  png.writeUInt32BE(320, 20);
  const exec = async (tool, args, s) => {
    calls.push(args);
    assert.equal(s, signal);
    if (args[0] === 'simctl') {
      if (args[1] === 'list')
        return Buffer.from(
          JSON.stringify({
            devices: {
              runtime: [
                {
                  udid: ios.id,
                  lastBootedAt: ios.transport,
                  name: ios.name,
                  state: 'Booted',
                  isAvailable: true,
                },
                { udid: randomUUID(), state: 'Shutdown', isAvailable: true },
                { udid: randomUUID(), state: 'Booted', isAvailable: false },
              ],
            },
          }),
        );
      assert.deepEqual(args, ['simctl', 'io', ios.id, 'screenshot', '--type=png', '-']);
      return png;
    }
    assert.deepEqual(args.slice(0, 4), ['-H', '127.0.0.1', '-P', '5037']);
    if (args[4] === 'devices')
      return Buffer.from(
        'USB_DEVICE device\n127.0.0.1:5555 device\nemulator-5554\tdevice product:test transport_id:7\nemulator-5556 offline\n',
      );
    assert.deepEqual(args.slice(4, 6), ['-t', android.transport]);
    if (args[6] === 'emu') return Buffer.from('Pixel\r\nOK\r\n');
    assert.deepEqual(args.slice(6), ['exec-out', 'screencap', '-p']);
    return png;
  };
  for (const source of [ios, android]) {
    assert.deepEqual(await simulators(source.platform, exec, signal), [source]);
    assert.equal(await simulatorFrame(source, signal, exec), png);
    await assert.rejects(simulatorFrame({ ...source, name: 'changed' }, signal, exec));
    await assert.rejects(
      simulatorFrame(source, signal, async () => {
        throw Error('missing tool');
      }),
    );
    await assert.rejects(
      simulatorFrame(source, AbortSignal.abort(), async (tool, args) => exec(tool, args, signal)),
    );
  }
  assert.deepEqual(await readdir(root), []);
  assert.equal(calls.filter((a) => a.includes('screenshot') || a.includes('screencap')).length, 2);
});
function harness(getDisplayMedia) {
  const elements = {},
    calls = [],
    listeners = {};
  const ctx = {
    drawImage() {},
    getImageData() {
      return {};
    },
    putImageData() {},
    strokeRect() {},
  };
  const node = () => ({
    hidden: true,
    replaceChildren() {
      this.children = [];
      this.value = '';
    },
    append(option) {
      this.children.push(option);
    },
    getContext: () => ctx,
    toDataURL: () => 'data:image/png;base64,AAAA',
    setPointerCapture() {},
    removeAttribute(k) {
      delete this[k];
    },
    getBoundingClientRect: () => ({ width: 400, height: 400, left: 0, top: 0 }),
    play: async () => {},
  });
  const $ = (k) => (elements[k] ??= node());
  const document = {
    querySelector: $,
    createElement: node,
    addEventListener: (k, fn) => (listeners[k] = fn),
  };
  let state;
  runInNewContext(
    readFileSync(new URL('../electron/artifact-host/capture/view.js', import.meta.url), 'utf8'),
    {
      window: { captureUI: { listen: (f) => (state = f), send: (...a) => calls.push(a) } },
      navigator: { mediaDevices: { getDisplayMedia } },
      document,
      addEventListener: (k, fn) => (listeners[k] = fn),
    },
  );
  return { $, calls, state, document, listeners };
}
test('no display or audio request, including stale desktop state and late delivery', async () => {
  let calls = 0;
  const h = harness(() => {
    calls++;
  });
  h.state({ kind: 'desktop' });
  await h.$('#start').onclick();
  h.document.hidden = true;
  h.listeners.visibilitychange();
  h.state({ frame: 'late' });
  assert.equal(calls, 0);
  assert.equal(h.calls.at(-1)[0], 'stop');
  assert.notEqual(h.$('img').src, 'late');
});
test('letterbox geometry and rotation, save only once on request, replay selected pixels without resuming capture', async () => {
  const { state, $, calls } = harness();
  state({ kind: 'android' });
  await $('#start').onclick();
  const img = $('img'),
    c = $('canvas');
  Object.assign(img, { naturalWidth: 200, naturalHeight: 400 });
  function drag() {
    state({ mode: 'area' });
    c.onpointerdown({ clientX: 150, clientY: 100 });
    c.onpointermove({ clientX: 230, clientY: 190 });
    c.onpointerup({ clientX: 250, clientY: 200 });
  }
  drag();
  assert.equal($('#confirm').disabled, false);
  assert.deepEqual(calls.map(([op])=>op),['start','hold']);
  assert.equal(calls[1][1],true);
  Object.assign(img, { naturalWidth: 400, naturalHeight: 200 });
  $('#confirm').onclick();
  assert.equal(calls.at(-1)[0], 'clear');
  drag();
  $('#confirm').onclick();
  const [op, value] = calls.at(-1);
  assert.equal(op, 'confirm');
  assert.equal('confirmed' in value, false);
  $('#confirm').onclick();
  assert.equal(calls.filter(([action]) => action === 'confirm').length, 1);
  assert.deepEqual(cropSchema.parse(value).rect, { x: 0.375, y: 0, width: 0.25, height: 0.5 });
  for (const bad of [{ width: 0 }, { rect: { ...value.rect, x: 1 } }, { png: 'file:///private' }])
    assert.throws(() => cropSchema.parse({ ...value, ...bad }));
  state({ stop: '断开' });
  state({ highlight: value.png });
  assert.equal($('#history').src, value.png);
  assert.equal(calls.at(-1)[0], 'stop');
});
test('room history retains valid native crops regardless of legacy flags with checksum and snapshot linkage', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'room-image-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const h = new RoomHistory(dir, 'A');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const screenshot = {
    dataUrl: 'data:image/png;base64,' + data,
    mime: 'image/png', width: 1, height: 1,
    sha256: createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex'),
  };
  const packet = {
    screenshot,
    snapshotId: 'version',
    selection: { type: 'image-rect' },
    artifact: { kind: 'native-window' },
  };
  await h.save(
    [
      packet,
      { ...packet, privacy: { verified: false, redacted: true } },
      { ...packet, privacy: { verified: true, redacted: false } },
      { ...packet, artifact: { kind: 'other' } },
      { ...packet, screenshot: { ...screenshot, sha256: 'bad' } },
    ].map((packet) => ({ packet, text: 'hello' })),
  );
  const [first, legacyA, legacyB, ...rest] = await h.load();
  for (const row of [legacyA, legacyB]) assert.deepEqual(row.packet.screenshot, screenshot);
  assert.equal(first.packet.snapshotId, 'version');
  assert.deepEqual(first.packet.screenshot, screenshot);
  assert.ok(rest.every((m) => !m.packet.screenshot));
});

test('AVD replacement during frame transfer rejects identical name and serial', async () => {
  let transport = 7;
  const exec = async (_, args) => {
    if (args.includes('devices')) return Buffer.from('emulator-5554 device transport_id:' + transport + '\n');
    if (args.includes('emu')) return Buffer.from('Pixel\nOK\n');
    transport++;
    const bytes = Buffer.alloc(24);
    bytes.write('89504e470d0a1a0a', 'hex');
    bytes.writeUInt32BE(10, 16);
    bytes.writeUInt32BE(20, 20);
    return bytes;
  };
  const [source] = await simulators('android', exec);
  assert.equal(source?.transport, '7');
  await assert.rejects(simulatorFrame(source, new AbortController().signal, exec));
});

test('iOS boot identity is required and a restart during screenshot discards the bytes', async () => {
  let boot;
  const exec = async (_, args) => {
    if (args[1] === 'list')
      return Buffer.from(
        JSON.stringify({
          devices: {
            runtime: [
              { udid: ios.id, name: ios.name, state: 'Booted', isAvailable: true, lastBootedAt: boot },
            ],
          },
        }),
      );
    boot = '2026-12-03T00:00:00Z';
    const bytes = Buffer.alloc(24);
    bytes.write('89504e470d0a1a0a', 'hex');
    bytes.writeUInt32BE(10, 16);
    bytes.writeUInt32BE(20, 20);
    return bytes;
  };
  assert.deepEqual(await simulators('ios', exec), []);
  boot = ios.transport;
  await assert.rejects(simulatorFrame(ios, new AbortController().signal, exec));
});

test('Windows view requires explicit approval and erases pending titles on hide', () => {
  const h = harness(),
    button = h.$('#approve'),
    list = h.$('#window-list');
  h.state({ kind: 'windows' });
  h.$('#start').onclick();
  h.state({ windows: [{ token: 'abc', name: '<Editor>' }] });
  assert.equal(list.children[1].textContent, '<Editor>');
  button.onclick();
  assert.deepEqual(h.calls, [['start']]);
  list.value = 'abc';
  list.onchange();
  button.onclick();
  button.onclick();
  assert.deepEqual(h.calls, [['start'], ['choose', 'abc']]);
  assert.equal(list.children.length, 0);
  h.document.hidden = true;
  h.listeners.visibilitychange();
  h.state({ windows: [{ token: 'late', name: 'late' }] });
  assert.equal(list.children.length, 0);
});

test('pause, point crop, letterbox rejection, DPI reset, fallback and explicit reselection',()=>{
 const {state,$,calls,listeners}=harness();
 state({kind:'android'});$('#start').onclick();
 const img=$('img'),c=$('canvas');
 Object.assign(img,{naturalWidth:200,naturalHeight:400});
 img.onload();$('#freeze').onclick();state({frame:'late'});assert.notEqual(img.src,'late');
 $('#freeze').onclick();assert.equal(calls.at(-1)[0],'next');
 state({mode:'area'});
 const click=x=>{c.onpointerdown({clientX:x,clientY:100});c.onpointerup({clientX:x,clientY:100})};
 click(10);assert.ok($('footer').hidden);
 click(200);assert.equal($('footer').hidden,false);assert.equal($('#confirm').disabled,false);
 listeners.resize();assert.ok(c.hidden);assert.equal(calls.at(-1)[0],'clear');
 state({fallback:true});assert.equal($('#fps').value,'5');assert.ok($('#fluid').disabled);
 state({stop:'断开'});$('#reselect').onclick();assert.equal(calls.at(-1)[0],'reselect');
});
