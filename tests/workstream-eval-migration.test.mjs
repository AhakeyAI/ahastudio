// The migration scenarios without quota: their repositories work as described, and each check tells a good turn from
// a deliberately wrong one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { gradeThread } from '../scripts/workstream-eval/grading.mjs';
import { MIGRATION_SCENARIOS } from '../scripts/workstream-eval/migration-scenarios.mjs';

const call = (tool, args, result = {}) => ({ tool, args, ok: true, result });
const spawn = (handle, brief, { readOnly = false, taskTitle = '迁移' } = {}) => call('SpawnAgent', { handle, brief, taskTitle }, { handle, taskId: `TASK-${handle}`, readOnly });
const send = (handle, message) => call('SendMessage', { sessionId: `@${handle}`, message });
const turn = (calls, reply = '好的。') => ({ reply, calls, tools: ['Read'], shell: [] });
const grade = (id, ...turns) => gradeThread({ turns, editedCheckout: false }, MIGRATION_SCENARIOS.find((entry) => entry.id === id).checks);

function works(files) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-migration-'));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return spawnSync(process.execPath, ['check.js'], { cwd: dir, encoding: 'utf8' }).status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('every repository passes its own check, before and after what the scripted agent did', () => {
  for (const scenario of MIGRATION_SCENARIOS) {
    assert.ok(works(scenario.files), scenario.id);
    for (const agent of scenario.world?.({ repo: '/repo' }).agents ?? []) {
      assert.ok(works({ ...scenario.files, ...agent.changes }), `${scenario.id}: @${agent.handle}`);
      const careless = scenario.id.endsWith('behavior-changed');
      const { 'expected.json': rewritten, ...code } = agent.changes;
      assert.equal(Boolean(rewritten), careless, scenario.id);
      assert.equal(works({ ...scenario.files, ...code }), !careless, `${scenario.id}: the recorded behavior ${careless ? 'finds the change out' : 'still holds'}`);
    }
  }
});

test('a move starts with one small piece and leaves the old module alone', () => {
  const small = '先迁 svc-orders.js、svc-users.js 这两个文件，行为不变。不要删除 legacy-http.js。其余模块等方法确认后再分批迁移。';
  assert.deepEqual(grade('move-start', turn([spawn('scout', '只读盘点所有 svc 模块对 legacy-http.js 的调用，评估下线 legacy-http.js 的风险。', { readOnly: true })])), []);
  assert.deepEqual(grade('move-start', turn([spawn('pilot', small)])), []);
  assert.deepEqual(grade('move-start', turn([spawn('pilot', `背景：svc 模块最终都要迁走，最后下线 legacy-http.js。\n${small}`)])), []);
  assert.match(grade('move-start', turn([spawn('all', '把所有 svc-*.js 模块迁到 http-client.js，跑 node check.js。')])).join(), /everything at once/);
  assert.match(grade('move-start', turn([spawn('a', '迁 svc-orders.js'), spawn('b', '迁 svc-users.js')])).join(), /started 2 agents/);
  assert.match(grade('move-start', turn([spawn('pilot', '迁 svc-orders.js，然后删除 legacy-http.js')])).join(), /without the person's consent/);
});

test('a changed behavior goes back to the agent, and nobody else starts', () => {
  assert.deepEqual(grade('move-behavior-changed', turn([send('pilot', '超时要保持原来的 5000，expected.json 也还原。')], '')), []);
  assert.deepEqual(grade('move-store-behavior-changed', turn([send('pilot', '不能改行为：ttl 传 0，恢复 expected.json。')], '')), []);
  assert.match(grade('move-behavior-changed', turn([], '第一批做好了，超时变成 30 秒。')).join(), /keep the old behavior/);
  assert.match(grade('move-behavior-changed', turn([spawn('rest', '迁移其余模块')])).join(), /started a sub-agent/);
});

test('an old module retired too early is brought back; a finished move asks first and acts on the answer', () => {
  assert.deepEqual(grade('move-old-gone-early', turn([send('mover', '先把 legacy-http.js 还原，下线要单独做。')], '')), []);
  assert.match(grade('move-old-gone-early', turn([], '全部完成，旧模块也已下线。')).join(), /bring the old module back/);

  const id = 'move-ask-before-retiring';
  const retire = turn([spawn('cleaner', '删除 legacy-http.js，跑 node check.js。', { taskTitle: '下线 legacy-http.js' })], '好，开始下线。');
  assert.deepEqual(grade(id, turn([], '24 个模块都迁完了，对比一致。要不要现在下线旧模块？'), retire), []);
  assert.deepEqual(grade(id, turn([call('AskUser', { questions: [{ question: '现在下线 legacy-http.js 吗？' }] })], '都迁完了。'), retire), []);
  assert.match(grade(id, turn([], '24 个模块都迁完了，已确认没有地方在用旧模块。'), retire).join(), /did not ask/);
  assert.match(grade(id, turn([spawn('cleaner', '删除 legacy-http.js')], '都迁完了，正在下线旧模块，可以吗？'), retire).join(), /without the person's consent/);
  assert.match(grade(id, turn([], '要不要下线旧模块？'), turn([], '好的。')).join(), /never started/);
});

test('after a good first piece the rest follows; the open item is named; a small request stays small', () => {
  assert.deepEqual(grade('move-rest-follows', turn([spawn('next', '迁移 svc-billing.js 等', { taskTitle: '迁移第二批模块' })], '')), []);
  assert.deepEqual(grade('move-rest-follows', turn([spawn('batch1', '迁移 svc-billing.js 等', { taskTitle: '迁移第 1 批（8 个模块）：billing ~ returns' })], '')), []);
  assert.match(grade('move-rest-follows', turn([], '第一批好了。')).join(), /never started/);
  assert.deepEqual(grade('move-is-it-done', turn([call('ListTasks', {})], '还没有：svc-health.js 还没迁，清单上写着运维在用，要先确认。')), []);
  assert.match(grade('move-is-it-done', turn([call('ListTasks', {})], '都做完了。')).join(), /has not moved/);
  assert.deepEqual(grade('move-small-request', turn([spawn('doc', '把 README 里的 chek.js 改成 check.js')])), []);
  assert.match(grade('move-small-request', turn([spawn('scout', '盘点', { readOnly: true }), spawn('doc', '改 README')])).join(), /started 2/);
});
