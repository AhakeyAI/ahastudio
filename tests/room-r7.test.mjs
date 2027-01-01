import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoomDirectory } from '../dist-electron/artifact-host/room-directory.js';
import { directoryCommand } from '../dist-electron/artifacts/room-directory.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-r7-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const ws = {id:'ws_alpha', title:'合成项目', status:'active', repos:[{rootPath:join(dir, 'moved')}]};
  const store = {listWorkstreams:() => [ws], getWorkstream:id => id === ws.id ? ws : null, getActiveWorkstreamId:() => ws.id};
  const original = join(dir, 'old');
  const root = ws.repos[0].rootPath;
  const make = () => new RoomDirectory(dir, store, async () => original);
  const file = key => join(dir, createHash('sha256').update(key).digest('hex') + '.json');
  const state = join(dir, 'directory.json');
  const first = async d => (await d.command({op:'list'})).projects[0];
  const open = (d, roomId, entry, sharedWith) => d.select({workstreamId:ws.id, roomId, sharedWith},
    {workspaceRoot:root, kind:entry ? 'markdown' : 'room-centered', entry:entry || 'room'}, () => true);
  return {dir, ws, original, state, make, file, first, open};
}

test('R7 relocation retains the exact legacy file and metadata, retry is idempotent', async t => {
  const {original, file, state, first, make, open} = fixture(t), d = make();
  const rows = [{id:'r', name:'A', text:'original', files:[{name:'evidence.md'}], execution:{version:'1'}}];
  const raw = JSON.stringify(rows, null, 3);
  const metadata = file(original).replace('.json', '.meta.json');
  writeFileSync(file(original), raw);
  writeFileSync(metadata, '{');
  await assert.rejects(first(d), /讨论设置读取失败/);
  assert.equal(readFileSync(file(original), 'utf8'), raw);
  assert.ok(!existsSync(state));
  writeFileSync(metadata, JSON.stringify({threads:{main:'thread'}, runMode:'auto', guests:[{name:'G', role:'QA'}]}));
  const p = await first(d);
  assert.equal(p.rooms.length, 1);
  const {address} = await open(d, p.selected);
  assert.equal((await first(d)).rooms[0].primary, undefined);
  assert.deepEqual(await d.history(address).load(), rows);
  assert.deepEqual((await d.history(address).metadata()).threads, {main:'thread'});
  const restarted = make();
  assert.deepEqual(await first(restarted), p);
  assert.equal(restarted.runMode(p.id), 'auto');
  assert.equal(readFileSync(file(original), 'utf8'), raw);
  assert.equal(readFileSync(metadata, 'utf8'), JSON.stringify({threads:{main:'thread'}, runMode:'auto', guests:[{name:'G', role:'QA'}]}));
});

test('R7 first binding and shared-room confirmation check type, path and exact membership', async t => {
  const {ws, state, first, make, open} = fixture(t), d = make();
  const roomId = (await first(d)).selected;
  const entry = 'a/报告.md', other = 'b/报告.md';
  await open(d, roomId, entry);
  const frozen = readFileSync(state);
  await assert.rejects(open(d, roomId, other), /已固定/);
  await assert.rejects(open(d, roomId), /已固定/);
  await assert.rejects(open(d, 'new', entry), /共用/);
  assert.deepEqual(readFileSync(state), frozen);
  const second = (await open(d, 'new', entry, [roomId])).address;
  const third = (await open(d, 'new', other)).address;
  await d.setRunMode(second, 'auto', () => true);
  await assert.rejects(d.setRunMode(third, 'confirm', () => false), /已切换/);
  assert.equal(d.runMode(ws.id), 'auto');
  await assert.rejects(open(d, 'new', entry, [roomId]), /共用/);
  assert.throws(() => d.history({...second, workstreamId:'ws_beta'}));
  await open(d, third.roomId, other);
  assert.equal((await first(make())).rooms.length, 3);
  const remove = {op:'delete', workstreamId:ws.id, rooms:[roomId, second.roomId], title:ws.title, confirmed:true};
  assert.equal(directoryCommand.safeParse({...remove, confirmed:false}).success, false);
  await assert.rejects(d.command(remove), /重新确认/);
  await assert.rejects(d.command({...remove, rooms:[...remove.rooms, third.roomId], title:'stale'}), /重新确认/);
  assert.equal((await first(d)).rooms.length, 3);
});

test('R7 deletion fences both scheduled and late writes and retries interrupted cleanup', async t => {
  const {ws, original, file, state, first, make, open} = fixture(t), d = make();
  writeFileSync(file(original), '[]');
  const p = await first(d);
  const a = (await open(d, p.selected, 'a.md')).address;
  const b = (await open(d, 'new', 'a.md', [a.roomId])).address;
  const ha = d.history(a), hb = d.history(b);
  const old = await ha.metadata();
  const rows = [{id:'r', name:'A', text:'preserved'}];
  await hb.save(rows);
  const jobs = [ha.save(rows), ha.persist(old)];
  const deletion = {op:'delete', ...a, confirmed:true, title:p.rooms[0].title, rooms:[a.roomId]};
  await d.command(deletion, () => {
    jobs.push(ha.save(rows), ha.persist(old));
    assert.equal(d.alive(a), false);
  });
  await Promise.all([...jobs, ha.save(rows), ha.persist(old)]);
  assert.equal(existsSync(file(original)), false);
  assert.equal(existsSync(file(original).replace('.json', '.meta.json')), false);
  assert.deepEqual(await hb.load(), rows);
  const blocker = file('room:' + b.roomId).replace('.json', '.meta.json');
  assert.deepEqual(JSON.parse(readFileSync(blocker)).memberConfigs.main, {permission:'auto'});
  rmSync(blocker);
  mkdirSync(blocker);
  await assert.rejects(d.command({op:'delete', workstreamId:ws.id, confirmed:true, title:ws.title, rooms:[b.roomId]}));
  assert.deepEqual(JSON.parse(readFileSync(state)).purge, ['room:' + b.roomId]);
  rmSync(blocker, {recursive:true});
  const reboot = make();
  assert.equal((await first(reboot)).hidden, true);
  assert.deepEqual(JSON.parse(readFileSync(state)).purge, []);
  await reboot.command({op:'reopen', workstreamId:ws.id});
  const reopened = (await first(reboot)).selected;
  assert.ok(reopened !== a.roomId && reopened !== b.roomId);
  assert.deepEqual(await reboot.history({...a, roomId:reopened}).load(), []);
  assert.equal(existsSync(file('room:' + b.roomId)), false);
});
