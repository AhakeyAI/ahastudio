import test from 'node:test';
import assert from 'node:assert/strict';
import { realpath, mkdtemp, rm, rename, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RoomHistory, roomTurn, directoryGuard } from '../dist-electron/artifact-host/room-turn.js';
test('room role permissions, interruption, directory identity and scoped histories', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'room-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const guard = await directoryGuard(root);
  const events = [];
  const agents = {
    createReady: async (o) => {
      assert.equal(o.network,o.policy==='workspace-write');
      assert.equal(o.roomPolicy,o.policy);
      assert.equal(o.effort,null);
      events.push(o.policy);
      return { id: 'session', policy: o.policy, permission: { readOnly: o.policy === 'read-only' } };
    },
    send: async () => ({ status: 'accepted' }),
    sessionBusy: () => false,
    getTimeline: () => ({
      turns: [{ status: 'completed', items: [{ kind: 'message', role: 'assistant', text: 'answer' }] }],
    }),
    close: async () => events.push('close'),
    interrupt: async () => events.push('interrupt'),
  };
  const rows = [{ id: 'q', name: '我', text: 'hello' }];
  for (const role of ['main', 'design', 'dev'])
    assert.equal(
      await roomTurn(agents, root, role, rows, guard, new AbortController().signal, new Set(), () => false),
      'answer',
    );
  assert.deepEqual(events, ['workspace-write', 'close', 'read-only', 'close', 'read-only', 'close']);
  const c = new AbortController();
  const job = roomTurn(agents, root, 'main', rows, guard, c.signal);
  setTimeout(() => c.abort(), 40);
  await assert.rejects(job);
  assert.ok(events.includes('interrupt'));
  assert.deepEqual(await readdir(root), []);
  const h = new RoomHistory(root, 'a');
  await h.save([{ ...rows[0], text: 'password=abc' }]);
  assert.doesNotMatch(JSON.stringify(await h.load()), /abc/);
  assert.deepEqual(await new RoomHistory(root, 'b').load(), []);
  await rename(root, root + '-gone');
  try {
    await assert.rejects(guard());
  } finally {
    await rename(root + '-gone', root);
  }
});

import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { openVoice } from '../dist-electron/artifact-host/room-voice.js';
import { captureFailure, microphoneErrors } from '../dist-electron/artifact-host/room-microphone.js';
import ts from 'typescript';

test('room microphone failures use fixed categories and only the host can report system denial', async () => {
  const source = readFileSync(new URL('../src/components/artifacts/room-media.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const { deviceFailure } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
  for (const [name, expected, message] of [
    ['NotAllowedError', 'denied', /浏览器拒绝/],
    ['SecurityError', 'denied', /浏览器拒绝/],
    ['NotFoundError', 'missing', /未找到/],
    ['OverconstrainedError', 'missing', /未找到/],
    ['NotReadableError', 'busy', /占用/],
    ['Error: private device label', 'init', /初始化/],
  ]) {
    const code = captureFailure.parse(deviceFailure(name));
    assert.equal(code, expected);
    assert.match(microphoneErrors[code], message);
    assert.doesNotMatch(microphoneErrors[code], /Error|private/);
  }
  assert.match(microphoneErrors.module, /模块加载/);
  assert.match(microphoneErrors.capture, /采集中断/);
  assert.equal(captureFailure.safeParse('system').success, false);
  assert.equal(captureFailure.safeParse('Error: private device label').success, false);
});

test('voice is opt-in, unavailable engines do not reach cloud, denial and cancellation stop audio', async () => {
  let keys = 0;
  const credentials = () => {
    keys++;
    return null;
  };
  assert.throws(() => openVoice('text', credentials, () => {}));
  assert.equal(keys, 0);
  assert.throws(() => openVoice('cloud', credentials, () => {}));
  assert.equal(keys, 1);
  const calls = [],
    elements = {};
  let state,
    stopCount = 0,
    denied = true,
    resolve;
  const mic = { getTracks: () => [{ stop: () => stopCount++ }] };
  const navigator = {
    mediaDevices: {
      getUserMedia: (opts) => {
        assert.equal(opts.audio, true);
        assert.equal(opts.video, false);
        if (denied) throw Error();
        return new Promise((r) => (resolve = r));
      },
    },
  };
  const document = { getElementById: (id) => (elements[id] ??= {}) };
  runInNewContext(readFileSync(new URL('../electron/artifact-host/room/capture.js', import.meta.url), 'utf8'), {
    navigator,
    document,
    window: { floatUI: { listen: (fn) => (state = fn), send: (op) => calls.push(op) } },
    addEventListener() {},
  });
  assert.deepEqual(calls, []);
  state({ audio: 'start', captureId: 'first' });
  assert.deepEqual(calls, ['micError']);
  denied = false;
  state({ audio: 'start', captureId: 'second' });
  state({ audio: 'stop' });
  resolve(mic);
  await new Promise((r) => setImmediate(r));
  assert.equal(stopCount, 1);
  assert.deepEqual(calls, ['micError']);
});
test('worklet drains a partial frame and terminates without playing input', () => {
  let processor;
  const frames = [];
  runInNewContext(
    readFileSync(new URL('../electron/artifact-host/room/microphone.js', import.meta.url), 'utf8'),
    {
      AudioWorkletProcessor: class {
        port = { postMessage: (v) => frames.push(v) };
      },
      registerProcessor: (name, p) => (processor = p),
    },
  );
  const node = new processor();
  assert.equal(node.process([[new Float32Array(750)]]), true);
  node.port.onmessage();
  assert.deepEqual(
    frames.map((f) => f.byteLength ?? f),
    [2560, 440, 'end'],
  );
  assert.equal(node.process([]), false);
});

test('room forwards metadata for ordinary images and rechecks read-only demotion before sending', async () => {
  let sent,
    ceiling = false;
  const agents = {
    createReady: async (o) => ({
      id: 'x',
      policy: o.policy,
      permission: { readOnly: o.policy === 'read-only' },
    }),
    send: async (_, o) => {
      sent = o;
      return { status: 'not_accepted' };
    },
    close: async () => {},
  };
  const rows = [
    {
      text: 'check',
      packet: {
        artifact: { kind: 'image' },
        selection: { type: 'image-rect' },
        screenshot: { dataUrl: 'private image' },
        excerpts: [],
      },
    },
  ];
  await assert.rejects(
    roomTurn(
      agents,
      '/',
      'main',
      rows,
      async () => {},
      new AbortController().signal,
      new Set(),
      () => ceiling,
    ),
  );
  assert.deepEqual(sent.attachments, []);
  assert.match(sent.text, /未附像素/);
  assert.doesNotMatch(sent.text, /private image/);
  sent = null;
  let checks = 0;
  await assert.rejects(
    roomTurn(
      agents,
      '/',
      'main',
      rows,
      async () => {
        if (++checks === 3) ceiling = true;
      },
      new AbortController().signal,
      new Set(),
      () => ceiling,
    ),
  );
  assert.equal(sent, null);
});

for(const outcome of ['unknown_acceptance','transport','interrupted','failed','not_accepted']){
 test('room propagates unknown write outcome '+outcome,async()=>{
   let unknown=0, claims=0;
   const agents={
    createReady:async()=>({id:'session',policy:'workspace-write',permission:{readOnly:false}}),
    send:async()=>({status:['transport','failed','interrupted'].includes(outcome)?'accepted':outcome}),
    close:async()=>{},sessionBusy:()=>false,getTimeline:()=>outcome==='transport'?undefined:{turns:[{status:outcome,items:[]}]},
   };
   await assert.rejects(roomTurn(agents,'/fixture','main',[{name:'我',text:'test'}],async()=>{},new AbortController().signal,new Set(),()=>false,undefined,undefined,undefined,undefined,{unknown:()=>unknown++,accepted:()=>claims++}));
   if(outcome==='not_accepted'||outcome==='unknown_acceptance')assert.equal(claims,0);
   assert.equal(unknown,outcome==='not_accepted'?0:1);
 });
}

test('a successful model reply cannot hide a failed post-turn checkpoint or trigger another delivery',async()=>{
  let unknown=0, sends=0;
  const agents={
    createReady:async data=>({...data,id:'writer',permission:{readOnly:false}}),
    send:async()=>{sends++;return {status:'accepted'}},
    sessionBusy:()=>false,
    getTimeline:()=>({turns:[{status:'completed',items:[{kind:'message',role:'assistant',text:'success'}]}]}),
    close:async()=>{throw Error('写后快照保存失败，请核查文件')}
  };
  await assert.rejects(roomTurn(agents,'/fixture','main',[{name:'我',text:'task'}],async()=>{},new AbortController().signal,new Set(),()=>false,undefined,undefined,undefined,undefined,{unknown:()=>unknown++}),/写后快照保存失败/);
  assert.deepEqual({unknown,sends},{unknown:1,sends:1});
});
