import assert from 'node:assert/strict';
import test from 'node:test';
import { members, invite } from '../dist-electron/artifact-host/room-members.js';
import { route, isStop } from '../dist-electron/artifact-host/room-routing.js';
test('personal names, aliases, guests, quotes, ambiguous dictation, and targeted stop', () => {
  const list = members.slice(),
    roster = () => Object.fromEntries(list.map((m) => [m.id, m]));
  for (const m of members)
    for (const name of [m.name, m.handle, ...m.aliases])
      for (const prefix of ['', '@', '＠'])
        assert.equal(route(roster(), prefix + name + ' 检查')[0].member.id, m.id);
  for (const name of ['开发', '阿澈', '停止', 'X', '@小张', 'main', '太长的称呼太长的称呼太长的称呼'])
    assert.throws(() => invite(list, { name, role: '复核' }));
  for (const name of ['文案', '测试员', '项目经理']) list.push(invite(list, { name, role: '只读复核' }));
  assert.equal(route(roster(), '文案 检查')[0].member.id, 'guest-1');
  assert.throws(() => invite(list, { name: '秘书', role: '只读' }));
  assert.equal(route(roster(), '“@阿澈 检查”是标题')[0].member.id, 'main');
  assert.throws(() => route(roster(), '小宇 检查'));
  assert.throws(() => route(roster(), '林夏和小屿 检查'));
  assert.throws(() => route(roster(), '@林夏 检查', 'design'));
  assert.equal(isStop(route(roster(), '@阿澈 暂停')[0].question), true);
});
