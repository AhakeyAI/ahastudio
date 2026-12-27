import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { readFileSync } from 'node:fs';

const editor = { token: 'a'.repeat(32), name: '密码和验证码 · token', kind: 'window' };
const mockPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDv+AAAAAElFTkSuQmCC';
async function setup(t, { authorize = async () => {}, timeout = 1000 } = {}) {
  const { monitorWindows } = await import('../dist-electron/artifact-host/windows-picker.js');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
  const writes = [],
    frames = [],
    catalogs = [],
    errors = [];
  const c = new AbortController();
  const picker = monitorWindows(
    child,
    c.signal,
    {
      catalog: (items) => catalogs.push(items),
      authorize,
      frame: (f) => frames.push(f),
      fail: (e) => {
        errors.push(e);
        c.abort();
      },
    },
    timeout,
  );
  t.after(() => {
    c.abort();
    child.stdout.end();
  });
  child.stdin.on('data', (data) => writes.push(data.toString().trim()));
  const line = (x) => child.stdout.write(x + '\n');
  return {
    picker,
    frames,
    writes,
    catalogs,
    errors,
    child,
    c,
    line,
    list: (...rows) => line('windows:' + JSON.stringify(rows)),
  };
}
test('bound Windows object requires a separate explicit selection, host permission and demand per frame', async (t) => {
  let grants = 0;
  const f = await setup(t, {
    authorize: async () => {
      grants++;
    },
  });
  f.list(editor, { ...editor, token: 'b'.repeat(32), name: 'hidden\u200btitle' });
  assert.deepEqual(f.catalogs, [[{ token: editor.token, name: editor.name }]]);
  assert.deepEqual(f.writes, []);
  f.picker.choose(editor.token);
  assert.deepEqual(f.writes, ['select:' + editor.token]);
  f.line('selected:' + editor.token);
  await tick();
  assert.equal(grants, 1);
  assert.equal(f.writes.at(-1), 'start');
  f.line(mockPng);
  assert.equal(f.frames.length, 1);
  f.picker.next();
  f.picker.next();
  assert.deepEqual(f.writes.slice(2), ['next']);
  f.line('idle');
  f.line(mockPng);
  assert.equal(f.frames.length, 2);
  f.c.abort();
  f.line(mockPng);
  assert.equal(f.frames.length, 2);
});
for (const scenario of [
  'screen',
  'duplicate',
  'unbound',
  'unknown',
  'twice',
  'early',
  'forged',
  'expired',
  'cancel',
  'disconnect',
  'invalid',
  'idle',
  'timeout',
  'unsolicited',
]) {
  test('Windows denies ' + scenario, async (t) => {
    let release;
    const f = await setup(t, {
      authorize: async () => {
        if (scenario === 'expired') throw Error();
        if (scenario === 'cancel') await new Promise((resolve) => (release = resolve));
      },
      timeout: 25,
    });
    if (scenario === 'screen') f.list({ ...editor, kind: 'monitor' });
    else if (scenario === 'duplicate') f.list(editor, { ...editor, token: 'b'.repeat(32) });
    else if (scenario === 'unbound') f.list({ ...editor, token: 'window:4:0' });
    else {
      f.list(editor);
      if (scenario === 'early') f.line(mockPng);
      else {
        f.picker.choose(scenario === 'unknown' ? 'b'.repeat(32) : editor.token);
        if (scenario === 'twice') f.picker.choose(editor.token);
        f.line('selected:' + (scenario === 'forged' ? 'b'.repeat(32) : editor.token));
        if (scenario === 'cancel') {
          f.c.abort();
          release();
        }
        await tick();
        if (scenario === 'disconnect') f.child.emit('close', 4);
        if (scenario === 'idle') f.line('idle');
        if (scenario === 'invalid') f.line('iVBORw0KGgo=');
        if (scenario === 'timeout') await new Promise((r) => setTimeout(r, 50));
        if (scenario === 'unsolicited') {
          f.line(mockPng);
          f.line(mockPng);
        }
      }
    }
    f.line(mockPng);
    await tick();
    assert.equal(f.frames.length, scenario === 'unsolicited' ? 1 : 0);
    if (scenario !== 'cancel') assert.equal(f.errors.length, 1);
    if (!['disconnect', 'invalid', 'idle', 'timeout', 'unsolicited'].includes(scenario))
      assert.ok(!f.writes.includes('start'));
  });
}
test('Windows production path uses only CreateForWindow and a bound capture item', () => {
  const read = (file) => readFileSync('native/window-capture/' + file, 'utf8');
  const source = read('Program.cs') + read('WindowsApi.cs');
  assert.doesNotMatch(
    source,
    /CreateForMonitor|GraphicsCapturePicker|BitBlt|PrintWindow|GetWindowText|GetDisplayMedia|CopyFromScreen/,
  );
  assert.match(source, /CreateForWindow/);
  assert.match(source, /CreateCaptureSession\(item\)/);
  assert.match(source, /CreateFreeThreaded/);
  assert.match(source, /GraphicsCaptureSession.IsSupported/);
  assert.ok(source.indexOf('ReadLine() != "start"') >= 0);
  const config = JSON.parse(readFileSync('electron-builder.json', 'utf8'));
  assert.ok(config.asarUnpack.includes('dist-electron/artifact-host/capture/single-window.exe'));
});

test('Windows capability check rejects missing, non-file, old, and unsupported hosts', async (t) => {
  const { checkWindows } = await import('../dist-electron/artifact-host/windows-picker.js');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'windows-capability-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = join(root, 'single-window.exe');
  await assert.rejects(checkWindows('10.0.19040', helper, 'x64'), /Windows 10/);
  await assert.rejects(checkWindows('10.0.26100', helper, 'ia32'), /x64/);
  await assert.rejects(checkWindows('10.0.26100', helper, 'arm64'), /组件/);
  await assert.rejects(checkWindows('10.0.26100', root, 'x64'), /组件/);
  await writeFile(helper, 'mock executable is never run');
  await checkWindows('10.0.19041', helper, 'x64');
});

test('idle after first frame cannot renew the deadline, late frames are dropped',async t=>{
 const f=await setup(t,{timeout:65});
 f.list(editor);f.picker.choose(editor.token);f.line('selected:'+editor.token);await tick();
 f.line(mockPng);f.picker.next();
 for(let i=0;i<6;i++){await new Promise(r=>setTimeout(r,18));f.line('idle')}
 f.line(mockPng);
 assert.equal(f.errors.length,1);assert.equal(f.frames.length,1);
});

test('held window must answer the original object check before saving',async t=>{
 const f=await setup(t);
 f.list(editor);f.picker.choose(editor.token);f.line('selected:'+editor.token);await tick();
 f.line(mockPng);
 const ok=f.picker.verify();
 assert.equal(f.writes.at(-1),'check');
 f.line('valid');await ok;
 const late=f.picker.verify();
 f.child.emit('close',4);
 await assert.rejects(late);
 f.line(mockPng);assert.equal(f.frames.length,1);assert.equal(f.errors.length,1);
});

for(const responsive of [false,true])test('held Windows metadata heartbeat responsive='+responsive,async t=>{
 const f=await setup(t);
 f.list(editor);f.picker.choose(editor.token);f.line('selected:'+editor.token);await tick();
 f.line(mockPng);
 if(responsive)f.child.stdin.on('data',data=>{
   if(data.toString().trim()==='check')setImmediate(()=>f.line('valid'));
 });
 f.picker.hold(true);
 await new Promise(resolve=>setTimeout(resolve,1700));
 assert.ok(f.writes.includes('check'));
 assert.equal(f.writes.includes('next'),false);
 assert.equal(f.frames.length,1);
 assert.equal(f.c.signal.aborted,!responsive);
 f.picker.hold(false);
});
