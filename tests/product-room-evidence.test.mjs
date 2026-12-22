import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { plan, specs } from '../room-a/context.mjs';
import { SourceContextManager } from '../room-a/source-context.mjs';
import { sourceIndex } from '../room-a/sources.mjs';
import { fileSelection } from '../room-a/file-content.mjs';
import { fingerprint } from '../room-a/versions.mjs';
import { prepareSourceRanges } from '../dist-electron/product-room/source-ranges.js';
import { numberedSummary, summaryId } from '../dist-electron/product-room/evidence.js';
import { credentialLines, containsCredential } from '../dist-electron/product-room/credential-guard.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';

const file = 'src/票务.tsx';
const header = '\uFEFF// 说明 🎫\r\n';
const raw = '\t  const label = "' + '长'.repeat(300) + '未裁剪的结尾";  \r\n\r\n'
  + '  const price = 198;\n  return label + price; \r\n';
const source = header + raw + 'export const after = 1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const read = (tool, ids) => tool.read('turn', 'room_read_evidence', {ids});

function fixture(bytes = Buffer.from(source), selected) {
  const files = new Map([['index.html',Buffer.from('<div />')], [file,bytes]]);
  const buildId = fingerprint(files);
  const room = {kind:'p-11111111-1111-1111-1111-111111111111', id:'topic', turns:[], session:{delivered:[]}};
  const manager = new SourceContextManager(sourceIndex('/unused', files), buildId);
  const focus = selected
    ? {token:'focus', ...fileSelection({kind:room.kind, id:buildId, key:'version', files},
      {active:room.kind, version:'version', file, ...selected})}
    : {token:'focus', buildId, items:[{id:'t1', label:'票价', locations:[{file,line:2}]}]};
  const ask = (question = '计价怎么实现', enabled = true) => plan(room, focus, question, null, enabled, manager);
  const prepared = ask();
  const id = prepared.entries.find(e => e.file === file && e.start <= 2 && e.end >= 2)?.id ?? prepared.entries[0].id;
  const scope = {kind:room.kind, threadId:room.id, focusRef:focus.token, buildId, files, turnKey:'turn', enabled:true};
  const grant = {turnKey:'turn', approvedIds:[id], current:()=>scope};
  return {files,buildId,room,focus,manager,ask,prepared,id,scope,grant};
}

test('credentials are detected in source literals without confusing a reference with a value', () => {
  for (const sample of [
    'const secretToken="fake-only"', "const API_KEY = 'not-a-real-key'", '{"password":"hidden"}',
    'Authorization: Bearer example-1234', 'https://user:private@example.invalid',
    'const key = "ghp_fake123456789012345"', 'const key = "sk-proj-fake123456789012345"',
    'accessToken =\n  "not-a-real-key"', 'clientSecret: "dummy"',
  ]) assert.equal(containsCredential(sample),true,sample);
  for (const sample of ['const token = process.env.API_KEY', 'const password = readPassword()', 'type Props = {token: string}',
    '<input type="password" />', 'const endpoint = "https://example.invalid"'])
    assert.equal(containsCredential(sample),false,sample);
  const pem=['start','-----BEGIN PRIVATE KEY-----','secret material','-----END PRIVATE KEY-----','after'];
  assert.deepEqual([...credentialLines(pem)],[2,3,4]);
  assert.deepEqual([...credentialLines(['safe','apiKey =','"fake-only"','after'])],[2,3]);
});

test('private neighboring code is absent from previews, known IDs, lookup tools and full ranges', () => {
  const lines=['const title="票价"', 'return title', ' '.repeat(300)+'const secretToken="fake-only"',
    'const another=1', 'const more=2', 'export const safe=3'];
  const {prepared,scope,grant,ask,manager,focus,room} = fixture(Buffer.from(lines.join('\n')));
  const code=numberedSummary(lines,[1,2,3,4,5]);
  const entry={file,code,line:1,start:1,end:5,id:summaryId(file,code),score:10};
  const approved={...grant,approvedIds:[entry.id]};
  assert.deepEqual(manager.index.localEvidence(focus.items),[]);
  assert.deepEqual(prepared.entries.map(e=>e.start),[6]);
  assert.equal(prepared.preview().initial.length,prepared.stats().codeCount);
  assert.equal(prepared.preview().stats.chars,prepared.stats().chars);
  assert.doesNotMatch(JSON.stringify(prepared.preview())+prepared.context,/fake-only/);
  assert.throws(()=>prepared.prepareRangeRead(approved),/唯一证据/);
  assert.throws(()=>prepareSourceRanges(scope,[entry],approved),/凭据/);
  room.session={...room.session,threadId:'thread',delivered:[entry.id]};
  const continuation=ask('继续');
  assert.equal(continuation.preview().optional.length,1);
  assert.equal(continuation.stats().reused,0);
  assert.deepEqual(continuation.read('room_find_evidence',{query:''}).map(e=>e.line),[6]);
  assert.throws(()=>continuation.read('room_read_evidence',{ids:[entry.id]}),/无此证据/);
  assert.equal(continuation.delivered.size,0);
  assert.throws(()=>fixture(Buffer.from(lines.join('\n')),{start:2,end:3}),/凭据/);
});

test('inspection uses full lines before the 280-character cutoff, including a split assignment',()=>{
  const lines=['return price()', 'x'.repeat(300)+'; const password="not-real"', 'a', 'b',
    'const apiKey =', '"fake-only"', 'c', 'd', 'e', 'f', 'safe()'];
  const {prepared,scope,grant}=fixture(Buffer.from(lines.join('\n')));
  assert.deepEqual(prepared.entries.map(e=>e.start),[11]);
  const code=numberedSummary(lines,[1,2,3,4,5]);
  assert.doesNotMatch(code,/not-real/);
  const entry={id:summaryId(file,code),file,code,line:1,start:1,end:5,score:1};
  assert.throws(()=>prepareSourceRanges(scope,[entry],{...grant,approvedIds:[entry.id]}),/凭据/);
  const first=numberedSummary(lines,[1,2]);
  const one={...entry,id:summaryId(file,first),code:first,end:2};
  assert.throws(()=>prepareSourceRanges(scope,[one],{...grant,approvedIds:[one.id]}),/凭据/);
});

test('quoted suggestions are attributed by version, isolated from evidence and excluded after invalidation',()=>{
  const {room,focus,manager,buildId}=fixture();
  const old={id:'other',buildId:'old-build',question:'旧问题',answer:'历史建议',status:'complete',pin:true};
  function quoted(parent) {
    room.turns=[parent];
    return plan(room,focus,'继续','other',true,manager);
  }
  const historical=quoted(old);
  const meta=JSON.parse(historical.context);
  assert.equal(meta.replyTo.turnId,'other');
  assert.equal(meta.replyTo.sourceBuildId,old.buildId);
  assert.equal(meta.replyTo.assistant,old.answer);
  assert.match(meta.replyTo.usage,/重新取证/);
  assert.equal(meta.recovery,undefined);
  assert.equal(historical.stats().codeCount,0);
  assert.equal(quoted({...old,buildId:undefined}).preview().context.replyTo.sourceBuildId,null);
  assert.equal(quoted({...old,buildId}).preview().context.replyTo.usage,'当前版本的历史讨论');
  for(const invalid of [
    {stale:true},{unknown:true},{delivery:'unknown'},{status:'failed'},{status:'interrupted'},
    {answer:'  '},{answer:'token="fake-only"'},{jobs:[{status:'complete',stale:true}]},
  ]){
    const context=quoted({...old,buildId,...invalid}).preview().context;
    assert.equal(context.replyTo,undefined);
    assert.equal(context.recovery,undefined);
  }
});

test('B2 tools stay bounded to numbered excerpts, even after an offline grant and attempted argument injection', () => {
  const {prepared, id, grant, ask} = fixture();
  assert.deepEqual(specs.map(s=>s.name), ['room_focus','room_find_evidence','room_read_evidence']);
  assert.deepEqual(specs[2].inputSchema.required, ['ids']);
  const before = JSON.stringify(prepared.preview());
  assert.doesNotMatch(before + prepared.context, /未裁剪的结尾|sourceDigest|startByte/);
  const tool = prepared.prepareRangeRead(grant);
  assert.equal(tool.specs, specs);
  assert.match(read(tool, [id])[0].code, /未裁剪的结尾/);
  assert.equal(JSON.stringify(prepared.preview()), before);
  assert.equal(prepared.stats().calls, 0);
  for (const extra of [{exact:true},{file},{path:'../a'},{start:1},{raw:true}]) {
    assert.throws(()=>prepared.read('room_read_evidence', {ids:[id], ...extra}));
  }
  assert.deepEqual(prepared.read('room_read_evidence', {ids:[id]}), [{id,alreadyInContext:true}]);
  assert.throws(()=>ask('实现',false).prepareRangeRead(grant));
  assert.throws(()=>ask('读出金额').prepareRangeRead(grant));
  const continuation = ask('继续');
  assert.equal(continuation.immediate.length, 0);
  assert.doesNotMatch(JSON.stringify(continuation.read('room_read_evidence',{ids:[id]})),/未裁剪的结尾/);
});

test('restricted raw ranges round-trip UTF-8 bytes, BOM, CRLF, blank lines, tabs, trailing space and missing final LF', () => {
  for (const [selected, prefix, expected] of [
    [undefined,'\uFEFF',header.slice(1) + raw],
    [{start:2,end:5},header,raw],
    [{start:6,end:6},header+raw,'export const after = 1'],
  ]) {
    const {prepared, id, scope, grant, files} = fixture(Buffer.from(source), selected);
    const tool = prepared.prepareRangeRead(grant);
    const [row] = tool.ranges;
    assert.ok(Object.isFrozen(row) && Object.isFrozen(tool.ranges));
    assert.equal(row.startByte, Buffer.byteLength(prefix));
    assert.equal(row.endByte, Buffer.byteLength(prefix + expected));
    assert.equal(row.fileDigest, digest(files.get(file)));
    assert.equal(row.buildId, scope.buildId);
    assert.equal(row.sourceDigest, digest(expected));
    assert.ok(!Object.hasOwn(row,'code'));
    const [exact] = read(tool,[id,id]);
    assert.deepEqual(exact, {...row,code:expected});
    assert.deepEqual(files.get(file).subarray(row.startByte,row.endByte), Buffer.from(exact.code));
    tool.close();
    assert.throws(()=>read(tool,[id]));
  }
});

test('grant cannot reach a neighboring row, another member, stale scene, changed files or an expired turn', () => {
  const {prepared,id,grant,scope} = fixture();
  const tool = prepared.prepareRangeRead(grant);
  const other = prepared.entries.find(e=>e.id!==id).id;
  assert.throws(()=>read(tool,[id,other]));
  assert.throws(()=>tool.read('turn','room_read_evidence',{ids:[id],file}));
  assert.throws(()=>tool.read('other','room_read_evidence',{ids:[id]}));
  assert.throws(()=>tool.read('turn','room_focus',{}));
  assert.throws(()=>read(tool,[id,id,id,id,id]));
  for (const ids of [[],[id,id],['e000000000000'],['../data']]) {
    assert.throws(()=>prepared.prepareRangeRead({...grant,approvedIds:ids}));
  }
  for (const change of [{kind:'other'}, {threadId:'other'}, {focusRef:'other'}, {enabled:false},
    {turnKey:'other'}, {buildId:'0'.repeat(64)}]) {
    let current = scope;
    const reader = prepared.prepareRangeRead({...grant, current:()=>current});
    current = {...scope, ...change};
    assert.throws(()=>read(reader,[id]));
    current = scope;
    assert.throws(()=>read(reader,[id]));
  }
  scope.files.get(file)[Buffer.byteLength(header)] = 32;
  assert.throws(()=>read(tool,[id]));
  assert.throws(()=>prepared.prepareRangeRead(grant));
  const another = fixture();
  another.scope.files.set('index.html',Buffer.from('changed'));
  assert.throws(()=>another.prepared.prepareRangeRead(another.grant));
});

test('host table checks safe filenames, real line bounds, matching evidence, UTF-8 and read budget', () => {
  const first = fixture();
  const {scope,grant,id,prepared} = first;
  const entry = prepared.entries.find(e=>e.id===id);
  const create = (attrs, rows = [{...entry, ...attrs}]) => prepareSourceRanges(scope, rows, grant);
  for (const file of ['../a.ts','src/../index.html','/a.ts','C:\\a.ts','src//a.ts','src/.env.ts','src/%2e%2e/a.ts',
    'secrets.ts','src/node_modules/demo.ts','/dev/null','src/a.png','src/a\u0000.ts']) {
    assert.throws(()=>create({file}),/路径/);
  }
  for (const attrs of [{start:0}, {start:1.2}, {start:'1'}, {end:0}, {end:99}, {end:Infinity},
    {line:5}, {code:'forged'}, {end:entry.end-1}]) assert.throws(()=>create(attrs));
  assert.throws(()=>create({},[entry,entry]));
  for (const bytes of [Buffer.from([0x41,0x00,0x42]),Buffer.from([0x61,0xc0,0xc1])]) {
    const f = fixture(bytes);
    assert.throws(()=>f.prepared.prepareRangeRead(f.grant), /UTF-8/);
  }
  const large = fixture(Buffer.from('a'.repeat(12001)));
  assert.throws(()=>large.prepared.prepareRangeRead(large.grant),/预算/);
  const budget = fixture(Buffer.from('a'.repeat(8000)));
  const reader = budget.prepared.prepareRangeRead(budget.grant);
  assert.equal(read(reader,[budget.id])[0].code.length,8000);
  assert.throws(()=>read(reader,[budget.id]),/预算/);
});

// Run the actual app-server driver over in-memory JSON-RPC pipes. No provider,
// filesystem, network, or CLI is started. The only source reader is host-bound.
test('visual room pilot accepts authorized item/tool/call only for its live read-only turn', async t => {
  const {prepared, id, grant} = fixture();
  const tools = prepared.prepareRangeRead(grant);
  const child = Object.assign(new EventEmitter(), {
    stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(), exitCode:null, signalCode:null,
  });
  const requests = new Map();
  const results = new Map();
  const send = packet => child.stdout.write(JSON.stringify({jsonrpc:'2.0', ...packet}) + '\n');
  createInterface({input:child.stdin}).on('line', line => {
    const {method, id, params, result} = JSON.parse(line);
    if (!method) { results.set(id,result); return; }
    requests.set(method,params);
    if (method === 'initialize') send({id,result:{}});
    if (method === 'thread/start') send({id,result:{
      thread:{id:'remote'},sandbox:{type:'readOnly'},approvalPolicy:params.approvalPolicy,
    }});
    if (method === 'turn/start') send({id,result:{turn:{id:'remote-turn'}}});
  });
  const events = {onTurnStarted(){}, onTurnCompleted(){}, onExit(){}, onRequest:async()=>({decision:'decline'})};
  const pilot = new CodexAppServerPilot(child,events,1000,[],null,false,tools);
  t.after(async()=>{
    child.emit('close',0,null);
    await pilot.close();
  });
  const permission = {permissionMode:'ask', readOnly:true};
  const open = {cwd:process.cwd(), model:null, policy:'read-only', permission};
  await assert.rejects(pilot.open({...open,network:true}),/read-only/);
  await assert.rejects(pilot.open({...open,permission:{...permission,readOnly:false}}),/read-only/);
  await pilot.open(open);
  assert.equal(requests.get('thread/start').sandbox,'read-only');
  assert.deepEqual(requests.get('thread/start').dynamicTools,specs);
  assert.ok(!requests.has('mcpServerStatus/list'));
  const delivery = await pilot.startTurn({turnKey:'turn', prompt:'查看计价', roomContext:prepared.context,permission});
  assert.equal(delivery.status,'accepted');
  assert.doesNotMatch(JSON.stringify(requests.get('turn/start')),/未裁剪的结尾/);
  const params = {threadId:'remote',turnId:'remote-turn',tool:'room_read_evidence',arguments:{ids:[id]}};
  send({id:100,method:'item/tool/call',params});
  assert.equal(results.get(100).success,true);
  const [row] = JSON.parse(results.get(100).contentItems[0].text);
  assert.equal(row.code,header.slice(1)+raw);
  let seq = 101;
  for (const diff of [{turnId:'stale'},{threadId:'other'},{tool:'room_read_file'},
      {arguments:{ids:[id], path:file}}, {arguments:{ids:['e000000000000']}}]) {
    send({id:seq,method:'item/tool/call',params:{...params,...diff}});
    assert.equal(results.get(seq).success,false);
    assert.doesNotMatch(JSON.stringify(results.get(seq++)),/未裁剪的结尾/);
  }
});
