import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realpath, mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function fakeDesktop(platform) {
  const output = await build({
    entryPoints: ['electron/artifact-host/native-host.ts'],
    write: false,
    bundle: true,
    format: 'esm',
    platform: 'node',
    define: {
      'process.platform': JSON.stringify(platform),
      'import.meta.url': JSON.stringify(pathToFileURL('electron/artifact-host/native-host.ts').href),
    },
    plugins: [
      {
        name: 'fake-electron',
        setup(b) {
          b.onLoad({ filter: /native-surface[.]ts$/ }, async (a) => ({
            loader: 'ts',
            contents: (await (await import('node:fs/promises')).readFile(a.path, 'utf8'))
              .replace(
                'export async function simulators(',
                'export const simulators=async()=>globalThis.fixture.online?[globalThis.fixture.source]:[]; async function unused(',
              )
              .replace(
                'export async function simulatorFrame(',
                'export const simulatorFrame=async()=>{globalThis.fixture.calls++;if(!globalThis.fixture.online)throw Error();return globalThis.fixture.frame ? globalThis.fixture.frame() : globalThis.fixture.png}; async function unused2(',
              ),
          }));
          b.onResolve({ filter: /(?:windows-picker|window-generation)\.js$/ }, () => ({
            path: 'observer',
            namespace: 'window',
          }));
          b.onLoad({ filter: /.*/, namespace: 'window' }, () => ({
            contents: `
          export async function checkWindows(){if(globalThis.fixture.missing)throw Error('组件不可用')}
          export function windowsPicker(signal,callbacks){
            globalThis.fixture.picker={signal,...callbacks};
            return {choose:token=>globalThis.fixture.choices.push(token),next:()=>{}}
          }
          export async function checkPicker(){}
          export function systemPicker(excluded,signal,authorize,send,fail){
            globalThis.fixture.picker={excluded,signal,authorize,send,fail};return ()=>{}
          }`,
          }));
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture' }));
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: `
    import {EventEmitter} from 'node:events';
    export const systemPreferences={getMediaAccessStatus:()=>globalThis.fixture.status};
    export const desktopCapturer={getSources:async options=>{globalThis.fixture.options=options;return globalThis.fixture.sources}};
    export const BrowserWindow={getAllWindows:()=>[{getMediaSourceId:()=>'window:1:0'}]};
    export const nativeImage={createFromBuffer:b=>({isEmpty:()=>false,getSize:()=>({width:120,height:160}),toPNG:()=>b})};
    export class WebContentsView{
     constructor(options){
      const wc=this.webContents=new EventEmitter()
      this.options=options
      Object.assign(wc,{ipc:new EventEmitter(),mainFrame:{},session:{
       setDisplayMediaRequestHandler(fn){this.request=fn},
       setPermissionCheckHandler(fn){this.check=fn},
       setPermissionRequestHandler(fn){this.permission=fn}
      },send:(key,value)=>globalThis.fixture.packets.push(value),isDestroyed:()=>false,setWindowOpenHandler(){},loadFile:async()=>{}})
     }
     getVisible(){return this.visible}
    }`,
          }));
        },
      },
    ],
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64')
  );
}
for (const scenario of [
  'denied',
  'revoked-while-frozen',
  'authorized',
  'cancelled',
  'expired',
  'hidden',
  'before-hide',
  'before-expiry',
  'destroyed',
])
  test('macOS picker ' + scenario, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'picker-')));
    const now = Date.now;
    t.after(() => {
      Date.now = now;
      delete globalThis.fixture;
      return rm(root, { recursive: true, force: true });
    });
    const mock = (globalThis.fixture = { status: 'granted', packets: [] });
    const { NativeHost } = await fakeDesktop('darwin');
    const published = [];
    const row = { descriptor: { workspaceRoot: root, kind: 'native-window', title: '验证码 token' }, mode: 'area', sequence: 1 };
    let view, hide;
    const host = new NativeHost({
      workspaceBinding: {
        inspect: async () => ({ rootPath: root }),
        captureCheckpoint: async () => ({ snapshot: { snapshotId: 'desktop-version' } }),
      },
      documents: {
        rows: new Map([['id', row]]),
        publish: (_id, _row, packet) => published.push(packet),
        command: () => {},
      },
      layers: {
        mount: (_, v, h) => {
          view = v;
          hide = h;
        },
      },
    });
    if (scenario === 'denied') {
      mock.status = 'denied';
      await assert.rejects(host.list(root, 'desktop'), /屏幕录制/);
      assert.equal(mock.picker, undefined);
      assert.equal(mock.options, undefined);
      assert.deepEqual(mock.packets, []);
      return;
    }
    const { sources } = await host.list(root, 'desktop');
    assert.equal(mock.options, undefined);
    await host.mount(
      'id',
      host.grants.take(root, sources[0].entry, 'native-window'),
      new AbortController().signal,
    );
    view.visible = true;
    const wc = view.webContents;
    assert.equal(wc.session.check(wc, 'display-capture'), false);
    wc.ipc.emit('capture:action', { senderFrame: {} }, 'start');
    if (scenario === 'before-hide') {
      hide();
      view.visible = true;
    }
    if (scenario === 'before-expiry') Date.now = () => now() + 61000;
    if (scenario === 'destroyed') wc.emit('destroyed');
    wc.ipc.emit('capture:action', { senderFrame: wc.mainFrame }, 'start');
    if (['before-hide', 'before-expiry', 'destroyed'].includes(scenario)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(mock.picker, undefined);
      assert.equal(
        mock.packets.some((p) => p.frame),
        false,
      );
      host.dispose('id');
      return;
    }
    for (let i = 0; i < 80 && !mock.picker; i++) await new Promise((r) => setTimeout(r, 5));
    const picker = mock.picker;
    assert.deepEqual(picker.excluded, ['1']);
    if (scenario === 'hidden') hide();
    if (scenario === 'expired') Date.now = () => now() + 61000;
    if (scenario === 'cancelled') picker.fail();
    let frames = 0;
    try {
      await picker.authorize();
      frames++;
      picker.send('data:image/png;base64,' + png(240, 320).toString('base64'));
    } catch {}
    if (scenario === 'authorized') {
      const emit = (op, value) => wc.ipc.emit('capture:action', { senderFrame: wc.mainFrame }, op, value);
      emit('hold', true);
      assert.equal(published.length, 0);
      const crop = {
        width: 240, height: 320, rect: { x: 0, y: 0, width: 0.5, height: 0.5 },
        png: 'data:image/png;base64,' + png(120, 160).toString('base64'),
      };
      emit('confirm', crop);
      emit('confirm', crop);
      for (let i = 0; i < 80 && !published.length; i++) await delay(5);
      assert.equal(published.length, 1);
      assert.equal(published[0].artifact.kind, 'native-window');
      assert.equal(published[0].snapshotId, 'desktop-version');
      assert.equal('privacy' in published[0], false);
      assert.equal(published[0].screenshot.dataUrl, crop.png);
    }
    if (scenario === 'revoked-while-frozen') {
      wc.ipc.emit('capture:action', { senderFrame: wc.mainFrame }, 'hold', true);
      mock.status = 'denied';
      const started = Date.now();
      while (!picker.signal.aborted && Date.now() - started < 1400)
        await new Promise((r) => setTimeout(r, 20));
      assert.equal(picker.signal.aborted, true);
      assert.match(mock.packets.find((p) => p.stop)?.stop, /撤销/);
      picker.send('late');
    }
    host.dispose('id');
    assert.equal(frames, ['authorized', 'revoked-while-frozen'].includes(scenario) ? 1 : 0);
    assert.equal(picker.signal.aborted, true);
    assert.equal(mock.packets.filter((p) => p.frame).length, frames);
  });

for (const mode of [
  'authorized',
  'expired',
  'before-hide',
  'hidden',
  'destroyed',
  'cancel',
  'foreign',
  'missing',
  'disconnected',
  'switched',
]) {
  test('Windows bound window host ' + mode, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'bound-')));
    const now = Date.now;
    t.after(() => {
      Date.now = now;
      delete globalThis.fixture;
      return rm(root, { recursive: true, force: true });
    });
    const mock = (globalThis.fixture = { packets: [], choices: [], missing: mode === 'missing' });
    const { NativeHost } = await fakeDesktop('win32');
    let view, hide;
    const rows = new Map([['id', { descriptor: { workspaceRoot: root } }]]);
    const host = new NativeHost({
      workspaceBinding: { inspect: async () => ({ rootPath: root }) },
      documents: { rows },
      layers: {
        mount: (_, v, h) => {
          view = v;
          hide = h;
        },
      },
    });
    await assert.rejects(
      host.mount(
        'id',
        { platform: 'desktop', id: 'window:123:0', picker: true },
        new AbortController().signal,
      ),
      /Windows.*单窗口/,
    );
    if (mock.missing) {
      await assert.rejects(host.list(root, 'desktop'), /组件/);
      return;
    }
    const { sources } = await host.list(root, 'desktop');
    assert.equal(mock.options, undefined);
    await host.mount(
      'id',
      host.grants.take(root, sources[0].entry, 'native-window'),
      new AbortController().signal,
    );
    view.visible = true;
    const wc = view.webContents;
    assert.equal(wc.session.check(wc, 'display-capture'), false);
    const emit = (op, value, frame = wc.mainFrame) =>
      wc.ipc.emit('capture:action', { senderFrame: frame }, op, value);
    if (mode === 'before-hide') hide();
    emit('start');
    for (let i = 0; i < 40 && !mock.picker; i++) await new Promise((r) => setTimeout(r, 5));
    const p = mock.picker;
    if (mode === 'before-hide') {
      assert.equal(p, undefined);
      host.dispose('id');
      return;
    }
    p.catalog([{ token: '123', name: 'Editor' }]);
    assert.deepEqual(mock.choices, []);
    if (mode === 'hidden') hide();
    if (mode === 'destroyed') wc.emit('destroyed');
    if (mode === 'expired') Date.now = () => now() + 61000;
    if (mode === 'cancel') emit('stop');
    if (mode === 'switched') rows.clear();
    if (mode === 'disconnected') p.fail('断开');
    emit('choose', '123', mode === 'foreign' ? {} : wc.mainFrame);
    await new Promise((r) => setTimeout(r, 20));
    if (mock.choices.length) {
      try {
        await p.authorize();
        p.frame(
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        );
      } catch {}
    }
    if (mode === 'authorized') {
      assert.deepEqual(mock.choices, ['123']);
      hide();
    }
    if (mode === 'foreign') assert.deepEqual(mock.choices, []);
    host.dispose('id');
    p.frame('late');
    assert.equal(p.signal.aborted, true);
    assert.equal(mock.packets.filter((x) => x.frame).length, mode === 'authorized' ? 1 : 0);
  });
}
test('mac picker capability refuses unsupported, missing and non-executable helpers', async (t) => {
  const { checkPicker } = await import('../dist-electron/artifact-host/window-generation.js');
  const { writeFile, chmod } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'picker-helper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'helper');
  await assert.rejects(checkPicker(23, path), /macOS 15/);
  await assert.rejects(checkPicker(24, path), /组件/);
  await writeFile(path, 'fixture', { mode: 0o600 });
  await assert.rejects(checkPicker(24, path), /组件/);
  await chmod(path, 0o700);
  await checkPicker(24, path);
});
for (const mode of ['timeout', 'cancel', 'title', 'disconnect', 'signal', 'frame', 'abort'])
  test('picker lifecycle ' + mode, async () => {
    const { monitorPicker } = await import('../dist-electron/artifact-host/window-generation.js');
    const { PassThrough } = await import('node:stream');
    const { EventEmitter } = await import('node:events');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
    const c = new AbortController(),
      fails = [],
      frames = [];
    monitorPicker(
      child,
      c.signal,
      async () => {},
      (frame) => frames.push(frame),
      (reason) => fails.push(reason),
      15,
    );
    if (['cancel', 'title', 'disconnect', 'signal'].includes(mode))
      child.emit('close', { cancel: 2, title: 11, disconnect: 4 }[mode] ?? null);
    else {
      child.stdout.write('selected:' + Buffer.from('密码 验证码 token').toString('base64') + '\n');
      await new Promise((r) => setImmediate(r));
      if (mode === 'abort') c.abort();
      if (mode === 'frame') child.stdout.write('iVBORw0KGgo=\n');
      await new Promise((r) => setTimeout(r, 40));
    }
    child.stdout.write('iVBORw0KGgo=\n');
    child.stdout.end();
    if (['abort', 'frame'].includes(mode)) assert.deepEqual(fails, []);
    else {
      assert.equal(fails.length, 1);
      assert.match(
        fails[0],
        { timeout: /首帧/, cancel: /取消/, title: /标题/, disconnect: /断开/, signal: /异常/ }[mode],
      );
    }
    assert.equal(frames.length, mode === 'frame' ? 2 : 0);
  });

test('invisible title is rejected before grant and start', async () => {
  const { monitorPicker } = await import('../dist-electron/artifact-host/window-generation.js');
  const { PassThrough } = await import('node:stream');
  const { EventEmitter } = await import('node:events');
  for (const name of ['Ed\u200bitor', 'pass\u2060word=x', 'x\u00ady', '\u200e']) {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    let grants = 0,
      failures = 0;
    monitorPicker(
      child,
      new AbortController().signal,
      async () => {
        grants++;
      },
      () => assert.fail(),
      () => failures++,
    );
    child.stdout.write('selected:' + Buffer.from(name).toString('base64') + '\n');
    await new Promise((r) => setImmediate(r));
    assert.equal(grants, 0);
    assert.equal(child.stdin.readableLength, 0);
    assert.equal(failures, 1);
  }
});

const delay = (n) => new Promise((r) => setTimeout(r, n));
function png(w, h) {
  const b = Buffer.alloc(24);
  b.write('89504e470d0a1a0a', 'hex');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
for (const scenario of [
  'paused',
  'geometryABA',
  'geometryMidABA',
  'geometryLost',
  'geometryStable',
  'geometrySwap',
  'geometryPreHold',
  'geometryPreHold2',
  'geometryLateFrame',
  'resumeInFlight',
  'geometryTimeout',
  'iosStable',
  'iosMidABA',
  'rotateCheckpoint',
  'identityCheckpoint',
  'changeAtCheckpoint',
  'revokeAtCheckpoint',
  'generation',
  'stable',
])
  test('held ' + scenario, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'sim-')));
    const source = {
      name: 'mock',
      platform: 'android',
      id: 'emulator-5554',
      transport: '1',
      valid: () => true,
      guard: async () => {},
      expires: Date.now() + 60000,
    };
    if (scenario.startsWith('ios')) source.platform='ios';
    const mock = (globalThis.fixture = { calls: 0, packets: [], source, online: true, png: png(240, 320) });
    let orientation=0, cancellations=0, reads=0;
    if (scenario.startsWith('geometry')) source.geometry=async()=>{
      reads++;
      if(scenario==='geometryTimeout')throw new DOMException('timeout','TimeoutError');
      if(scenario==='geometrySwap' && checkpoints && mock.source===source){
        mock.source={...source,transport:'2'};
        await delay(35);
      }
      if(orientation===-1) throw Error('lost');
      return '240x320@'+orientation;
    };
    const rotate=async ms=>{
      orientation=1;mock.png=png(320,240);
      await delay(ms);
      orientation=0;mock.png=png(240,320);
    };
    const { NativeHost } = await fakeDesktop('darwin');
    let view,
      published = 0,
      checkpoints = 0;
    const row = { descriptor: { workspaceRoot: root }, mode: 'area', sequence: 1 };
    const host = new NativeHost({
      workspaceBinding: {
        captureCheckpoint: async () => {
          checkpoints++;
          if (scenario==='geometryMidABA' || scenario==='iosMidABA') await rotate(900);
          if (scenario === 'generation') row.sequence++;
          if (scenario === 'rotateCheckpoint') mock.png = png(320, 240);
          if (scenario === 'identityCheckpoint') mock.source = { ...source, transport: '2' };
          if (scenario === 'changeAtCheckpoint') mock.png = png(480, 640);
          if (scenario === 'revokeAtCheckpoint') mock.online = false;
          return { snapshot: { snapshotId: 'v' } };
        },
      },
      documents: {
        rows: new Map([['id', row]]),
        publish() {
          published++;
        },
        command(_,op){if(op==="cancel")cancellations++},
      },
      layers: { mount: (_, v) => (view = v) },
    });
    t.after(async () => {
      host.hide();
      await rm(root, { recursive: true, force: true });
    });
    await host.mount('id', source, new AbortController().signal);
    view.visible = true;
    const wc = view.webContents,
      op = (name, v) => wc.ipc.emit('capture:action', { senderFrame: wc.mainFrame }, name, v);
    op('start');
    for (let i = 0; i < 400 && !mock.packets.some((x) => x.frame || x.stop); i++) await delay(10);
    if(scenario==='geometryTimeout'){
      assert.equal(mock.calls,0);
      assert.ok(mock.packets.some(p=>p.stop));
      return;
    }
    assert.ok(mock.packets.some((x) => x.frame));
    if(scenario==='resumeInFlight'){
      mock.frame=async()=>{
        if(mock.calls===2){
          op('hold',true);
          mock.png=png(480,640);
          op('hold',false);
          op('next');
          return png(240,320);
        }
        return mock.png;
      };
      op('next');
      for(let i=0;i<300&&!mock.packets.some(x=>x.stop);i++)await delay(10);
      assert.equal(mock.calls,3);
      assert.equal(mock.packets.filter(x=>x.frame).length,1);
      assert.match(mock.packets.find(x=>x.stop)?.stop,/尺寸变化/);
      return;
    }
    const fresh=scenario==='geometryLateFrame';
    if(scenario.startsWith('geometryPreHold') || fresh){
      row.mode='operate';
      op('quality',{fps:2,height:1200});
      if(fresh)mock.frame=async()=>{
        if(mock.calls===2){
          const old=mock.png;
          orientation=1;mock.png=png(320,240);
          await delay(450);
          return old;
        }
        return mock.png;
      };
      op('next');
      if(!fresh){orientation=1;mock.png=png(320,240);await delay(300)}
      for(let i=0;i<220&&!mock.packets.some(x=>x.stale);i++)await delay(10);
      assert.ok(mock.packets.some(x=>x.stale));
      if(fresh){
        for(let i=0;i<250&&mock.packets.filter(x=>x.frame).length<2;i++)await delay(10);
        assert.equal(mock.calls,3);
        assert.equal(mock.packets.filter(x=>x.frame).length,2);
      }
      row.mode='area';
    }
    op('hold', true);
    if(scenario==='geometryPreHold2')await delay(900);
    const now = Date.now();
    if(scenario==='geometryABA'){
      await rotate(1700);
      assert.equal(cancellations,1);
      assert.match(mock.packets.find(p=>p.stop)?.stop,/重新框选/);
    }
    if(scenario==='geometryLost')orientation=-1;
    if (scenario === 'paused') {
      row.mode = 'operate';
    } else if (scenario === 'same') mock.png = png(480, 640);
    else if (scenario === 'rotate') mock.png = png(320, 240);
    else if (scenario === 'offline') mock.online = false;
    else
      op('confirm', {
        width:fresh?320:240, height:fresh?240:320,
        rect:{x:0,y:0,width:fresh?120/320:0.5,height:fresh?160/240:0.5},
        png: 'data:image/png;base64,' + png(120, 160).toString('base64'),
      });
    while (!mock.packets.some((x) => x.stop || x.selectionFinished) && Date.now() - now < 1650)
      await delay(10);
    if(scenario==='geometryMidABA')await delay(950);
    console.log({
      cancellations,reads,calls: mock.calls,
      frames: mock.packets.filter((x) => x.frame).length,
      scenario,
      elapsed: Date.now() - now,
      published,
      checkpoints,
      stop: mock.packets.find((x) => x.stop)?.stop,
    });
    if(fresh){assert.equal(published,1);return}
    const success=['stable','iosStable','iosMidABA','geometryStable'].includes(scenario);
    assert.equal(published, success?1:0);
    if (scenario.startsWith('geometry')){
      assert.equal(mock.calls,1);
      assert.ok(reads>=2);
      if(!success)assert.equal(cancellations,1);
      if(scenario.endsWith('ABA'))assert.match(mock.packets.find(p=>p.stop)?.stop,/重新框选/);
      assert.equal(checkpoints, ['geometryStable','geometryMidABA','geometrySwap'].includes(scenario)?1:0);
      return;
    }
    if (scenario === 'paused') assert.equal(mock.calls, 1);
    else if (!success) assert.ok(mock.packets.some((p) => p.stop));
    else assert.equal(mock.calls, 3);
  });

test('geometry generation and scoped integer-only emulator check',async()=>{
  const {androidGeometry,GeometryTracker}=await import('../dist-electron/artifacts/adapters/simulator-geometry.js');
  const tracker=new GeometryTracker();
  assert.deepEqual(['240x320@0','240x320@1','240x320@0','240x320@0'].map(v=>tracker.observe(v)),[0,1,2,2]);
  const source={platform:'android',id:'emulator-5554',transport:'7'};
  const signal=new AbortController().signal;
  let calls=0;
  const exec=async(_,args)=>{
    calls++;
    assert.deepEqual(args.slice(0,7),['-H','127.0.0.1','-P','5037','-t','7','shell']);
    assert.match(args[7],/wm size.*dumpsys input.*orientation=/);
    assert.doesNotMatch(args[7],/screencap|logcat|uiautomator/);
    return Buffer.from('240x320\n1\n');
  };
  assert.equal(await androidGeometry(source,signal,exec),'240x320@1');
  await assert.rejects(androidGeometry({...source,id:'phone'},signal,exec));
  await assert.rejects(androidGeometry({...source,transport:'7;'},signal,exec));
  assert.equal(calls,1);
  await assert.rejects(androidGeometry(source,signal,async()=>Buffer.from('240x320\n1\nextra')));
});
