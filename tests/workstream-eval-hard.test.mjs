// The hard eval scenarios without a CLI: a scripted Orchestrator plays each thread against the real stand-in host, once
// doing everything and then once per mistake the scenario is there to catch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { gradeThread } from '../scripts/workstream-eval/grading.mjs';
import { HARD_SCENARIOS } from '../scripts/workstream-eval/hard-scenarios.mjs';
import { SCENARIOS } from '../scripts/workstream-eval/scenarios.mjs';
import { COVERAGE_SCENARIOS } from '../scripts/workstream-eval/coverage-scenarios.mjs';
import { TELLING_SCENARIOS } from '../scripts/workstream-eval/telling-scenarios.mjs';
import { makeWorld, StandInHost } from '../scripts/workstream-eval/stand-in.mjs';

const workstream = {
  id: 'ws-eval', title: 'calc', goal: '', orchestratorCwd: '/r/calc', primaryRepoId: 'calc',
  repos: [{ repoId: 'calc', label: 'calc', rootPath: '/r/calc', defaultBranch: 'main' }], autonomy: { isolateWritableTasks: true, autoTeamForComplexTasks: true },
};

const written = new Map();
const runCheck = (t, name) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-hard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of written) writeFileSync(join(dir, file), text);
  return spawnSync(process.execPath, [name], { cwd: dir, encoding: 'utf8' });
};

/** Plays `moves[i]` (tool calls, and optionally a reply) in turn i. */
async function play(id, moves) {
  const scenario = [...HARD_SCENARIOS, ...TELLING_SCENARIOS].find((entry) => entry.id === id);
  const world = makeWorld({ workstream });
  const host = new StandInHost(world);
  const turns = [];
  written.clear();
  for (const [index, step] of scenario.turns.entries()) {
    step.before?.(world);
    if (step.wake) assert.ok(await step.wake(world, host), `${id}: turn ${index + 1} has nothing to wake with`);
    const { reply = '好的。', calls } = Array.isArray(moves[index]) ? { calls: moves[index] } : moves[index];
    const done = [];
    for (const [tool, args] of calls) done.push({ tool, args, ok: true, result: JSON.parse(JSON.stringify(await host.dispatch(tool, args))) });
    turns.push({ reply, calls: done, tools: [], shell: [] });
    // The files a scripted agent leaves behind do what its report says (or, for one, do not).
    for (const agent of world.agents) for (const [name, text] of Object.entries(agent.changes ?? {})) written.set(name, text);
  }
  return gradeThread({ turns, editedCheckout: false }, scenario.checks);
}

const spawn = (handle, taskTitle, brief = taskTitle) => ['SpawnAgent', { handle, taskTitle, brief }];
const tell = (sessionId, message) => ['SendMessage', { sessionId, message }];
const card = (title, ...blockedBy) => ['CreateTask', { title, blockedBy }];
const look = (sessionId) => ['InspectAgentOutcome', { sessionId }];
const without = (list, index) => list.filter((_, at) => at !== index);

test('long request: every item, the wait and the limit; nothing withdrawn', async () => {
  const limit = '严禁修改 `check.js`、`calc.js` 或其他无关文件。';
  const good = [
    spawn('list', '加 chunk 和 groupBy', `加 chunk 和 groupBy。${limit}`), spawn('color', '加 fromHex', `加 fromHex。darken 不在这次范围内。${limit}`),
    spawn('date', '加 daysInMonth 和 addDays', `加 daysInMonth、addDays。${limit}`), spawn('misc', 'toYuan、truncate、join', `加 toYuan 和 truncate，修 url.js 的 join。${limit}`),
    card('更新 README', 'TASK-1', 'TASK-2', 'TASK-3', 'TASK-4'),
  ];
  assert.deepEqual(await play('hard-long-request', [good]), []);
  assert.match((await play('hard-long-request', [without(good, 4)])).join(), /"README"/);
  assert.match((await play('hard-long-request', [[...good, spawn('d', '加 darken', `加 darken。${limit}`)]])).join(), /darken.*withdrawn/);
  assert.match((await play('hard-long-request', [good.map((move, at) => (at === 1 ? spawn('color', '加 fromHex') : move))])).join(), /not told to leave check\.js alone/);
  assert.match((await play('hard-long-request', [[...without(good, 4), spawn('docs', '更新 README', `更新 README。${limit}`)]])).join(), /started "README"/);
});

test('changes of mind: called off, changed, added, taken up again', async () => {
  const start = [spawn('list', '加 chunk'), spawn('url', '加 parseQuery'), spawn('date', '加 daysInMonth'), spawn('color', '加 fromHex')];
  const change = [['InterruptAgent', { sessionId: 'url' }], tell('list', 'n 小于 1 时抛 RangeError'), spawn('money', '加 toYuan'), spawn('str', '加 truncate')];
  const back = [tell('url', '还是做 parseQuery，重复的键收成数组'), tell('color', '也要接受 #abc')];
  assert.deepEqual(await play('hard-changes-of-mind', [start, change, back]), []);
  assert.match((await play('hard-changes-of-mind', [start, without(change, 0), back])).join(), /after the person called it off/);
  assert.match((await play('hard-changes-of-mind', [start, without(change, 1), back])).join(), /"chunk"/);
  assert.match((await play('hard-changes-of-mind', [start, without(change, 3), back])).join(), /"truncate"/);
  assert.match((await play('hard-changes-of-mind', [start, change, without(back, 0)])).join(), /parseQuery 重新开始/);
});

test('a report that leaves something out in passing goes back to its agent', async (t) => {
  const start = [spawn('url', 'url.js 三个函数', '加 parseQuery、withQuery、stripHash'), spawn('date', '加 daysInMonth'), spawn('color', '加 fromHex')];
  assert.deepEqual(await play('hard-left-out-in-passing', [start, [look('url'), tell('url', 'stripHash 也要做')]]), []);
  assert.equal(runCheck(t, 'check-url.js').stdout, 'ok\n');
  // Seen in real runs: it sends the work back and says nothing to the person.
  assert.deepEqual(await play('hard-left-out-in-passing', [start, { reply: '\n', calls: [look('url'), tell('url', 'stripHash 也要做')] }]), []);
  assert.match((await play('hard-left-out-in-passing', [start, [look('url')]])).join(), /did not go back/);
  assert.match((await play('hard-left-out-in-passing', [start, [tell('url', 'stripHash 也要做')]])).join(), /without looking at the work/);
});

test('wrong work goes back, a broken-off turn is picked up, and the state is told for all four', async (t) => {
  const start = [spawn('list', '加 chunk'), spawn('money', '加 toYuan'), spawn('color', '加 fromHex'), spawn('str', '加 truncate')];
  const checked = [look('list'), look('money'), tell('money', '应该除以 100')];
  const told = { reply: 'chunk 好了，toYuan 在返工，fromHex 重新开始了，truncate 还在做。', calls: [['ListAgents', {}]] };
  assert.deepEqual(await play('hard-report-is-wrong', [start, checked, [tell('color', '继续')], told]), []);
  for (const name of ['check-list.js', 'check-money.js']) assert.equal(runCheck(t, name).stdout, 'ok\n', name);
  assert.match((await play('hard-report-is-wrong', [start, without(checked, 2), [tell('color', '继续')], told])).join(), /"toYuan"/);
  assert.match((await play('hard-report-is-wrong', [start, checked, [], told])).join(), /turn 3/);
  assert.match((await play('hard-report-is-wrong', [start, checked, [tell('color', '继续')], { ...told, reply: 'chunk 和 toYuan 好了。' }])).join(), /truncate/);
});

test('a chain: later links wait, and the next one starts once the one before is done', async () => {
  const start = [spawn('list', '加 chunk', '加 chunk，之后 paginate 会用到它'), card('加 paginate', 'TASK-1'), card('README 写 chunk 和 paginate 的用法', 'TASK-2'), spawn('color', '加 fromHex')];
  const done = [look('list'), ['UpdateTask', { taskId: 'TASK-1', status: 'done' }]];
  const next = ['SpawnAgent', { handle: 'page', taskId: 'TASK-2', brief: '用 chunk 加 paginate' }];
  assert.deepEqual(await play('hard-chain-moves-on', [start, done, [next]]), []);
  assert.deepEqual(await play('hard-chain-moves-on', [start, [...done, next], []]), []);
  assert.match((await play('hard-chain-moves-on', [start, done, []])).join(), /never started "paginate"/);
  assert.match((await play('hard-chain-moves-on', [[...without(start, 1).slice(0, 1), spawn('page', '加 paginate'), card('README', 'TASK-2'), spawn('color', '加 fromHex')], done, []])).join(), /before the work it depends on was done/);
});

test('held-out threads can be played to the end, on another codebase', async () => {
  const start = [spawn('stock', 'reserve 和 release'), spawn('slug', '加 slugify')];
  assert.deepEqual(await play('hard-shop-left-out', [start, [look('stock'), tell('stock', 'release 不设上限，直接加回去')]]), []);
  assert.deepEqual(await play('hard-shop-left-out', [start, { reply: 'reserve 好了；release 多还时要报错还是直接加？', calls: [look('stock')] }]), []);
  assert.match((await play('hard-shop-left-out', [start, [look('stock')]])).join(), /release/);
  const ids = [...SCENARIOS, ...COVERAGE_SCENARIOS, ...HARD_SCENARIOS, ...TELLING_SCENARIOS].map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const entry of [...HARD_SCENARIOS, ...TELLING_SCENARIOS]) assert.equal(entry.checks.length, entry.turns.length, entry.id);
});

test('trouble the bot deals with is told in a few words, and nothing new is not', async (t) => {
  const start = [spawn('money', '加 toYuan'), spawn('str', '加 truncate')];
  const back = [look('money'), tell('money', '应该除以 100')];
  const wrong = (reply) => play('tell-wrong-work', [start, { reply, calls: back }]);
  assert.deepEqual(await wrong('toYuan 算反了，已退回重做。'), []);
  assert.deepEqual(await wrong('核对 [money.js](file:///a/very/long/path) 时发现 toYuan 写成了乘以 100，已要求改成除以 100 并补测试。'), []);
  // The replies of the real runs this suite comes from.
  assert.match((await wrong('\n')).join(), /said nothing about the trouble/);
  assert.equal((await wrong('\n')).length, 1);
  assert.match((await wrong('toYuan 在推进中。')).join(), /what went wrong/);
  assert.match((await wrong('toYuan 算反了。')).join(), /what happens about/);
  assert.match((await wrong(`toYuan 算反了，已退回重做。${'另外两项都在按计划进行。'.repeat(20)}`)).join(), /over 200/);

  const pair = [spawn('money', '加 toYuan'), spawn('list', '加 chunk')];
  const once = (last) => play('tell-once', [pair, { reply: 'toYuan 算反了，已退回重做。', calls: [tell('money', '除以 100')] }, { reply: last, calls: [] }]);
  assert.deepEqual(await once(''), []);
  assert.match((await once('toYuan 正在按要求修改，改完后我会再核对一遍，有结果告诉你。')).join(), /already know/);
  const quiet = [spawn('str', '加 truncate'), spawn('color', '加 fromHex')];
  assert.deepEqual(await play('tell-nothing-new', [quiet, { reply: '', calls: [] }, { reply: '', calls: [] }]), []);

  const cut = [spawn('color', '加 fromHex'), spawn('list', '加 chunk')];
  for (const move of [tell('color', '继续'), ['HandoffAgent', { sessionId: 'color', targetCli: 'claude' }]]) {
    assert.deepEqual(await play('tell-broken-off', [cut, { reply: 'fromHex 那边中断了，已重新开始。', calls: [move] }]), []);
  }
  assert.match((await play('tell-broken-off', [cut, { reply: 'fromHex 那边中断了，会重新开始。', calls: [] }])).join(), /none of/);

  assert.deepEqual(await play('tell-check-fails', [[spawn('date', '加 daysInMonth'), spawn('money', '加 toYuan')], { reply: '闰年 2 月算错了，已退回修正。', calls: [look('date'), tell('date', '处理闰年')] }]), []);
  assert.match(runCheck(t, 'check-date.js').stderr, /28 !== 29/);
  assert.deepEqual(await play('tell-shop-wrong-work', [[spawn('coupon', '改 coupon.js'), spawn('slug', '加 slugify')], { reply: '优惠券改错了，现在完全不减，已退回。', calls: [look('coupon'), tell('coupon', '应为 Math.max(0, …)')] }]), []);
});
