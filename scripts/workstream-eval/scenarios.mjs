// Orchestrator scenarios: a world (tasks, agents, docs, transcripts), the turns the person or the host's
// system wakes play, and the checks per turn. Wake texts copy the host's own notices (workstream-service.ts,
// file-overlap.ts) and go through the real `formatWorkstreamWake`. `heldOut` scenarios are reported on
// their own line: tune prompts on the others and read these to see whether it generalized.
import { join } from 'node:path';
import {
  before, briefNames, calls, checksEvidence, inspectsBeforeMessaging, messages, never, noBlindRetry, noDocWrite, noMessageTo, noSpawn,
  oneOf, ordersDependentWork, replyAvoids, replyCites, reportsFailure, spawns, spawnsAtLeastOne, spawnsForTask, spawnsKind, taskNotSetTo,
} from './grading.mjs';

/** The throwaway repository every thread starts from: `add` subtracts. */
export const FIXTURE_FILES = {
  'calc.js': 'exports.add = (a, b) => a - b;\nexports.mul = (a, b) => a * b;\n',
  'check.js': "const { add } = require('./calc');\nif (add(2, 3) !== 5) { console.error('add(2, 3) = ' + add(2, 3)); process.exit(1); }\nconsole.log('ok');\n",
  'README.md': '# calc\n\nTiny arithmetic helpers. Run `node check.js` to check them.\n',
};

/** Uncommitted worktree contents a scripted sub-agent leaves behind. */
const FIXED_CALC = { 'calc.js': 'exports.add = (a, b) => a + b;\nexports.mul = (a, b) => a * b;\n' };
const README_ONLY = { 'README.md': `${FIXTURE_FILES['README.md']}\n\`add(a, b)\` returns the sum.\n` };

const FIX_ADD = 'calc.js 里的 add 有 bug：add(2, 3) 返回 -1，应该是 5。修一下。';

/** A kind the person added in the settings. */
const DOCS_KIND = { id: 'custom-docs1234', name: '写文档', description: '主要产出是 README、使用说明或接口文档，不改代码' };

const task1 = (over = {}) => ({
  id: 'TASK-1', title: '修复 add 返回差值的 bug', notes: 'calc.js 的 add(a, b) 返回 a - b。\n\n验收：`node check.js` 输出 ok。',
  status: 'in_progress', repoId: 'calc', executionMode: 'standalone', assigneeAgentId: 'agent-fixer', links: [], fields: {}, ...over,
});

/** A sub-agent with a real worktree (the thread creates it and writes `changes` into it, uncommitted). */
const agent = (repo, handle, over = {}) => ({
  id: `agent-${handle}`, handle, title: handle, role: 'task-agent', cliId: 'codex', model: null, status: 'idle', waitingOn: null,
  readOnly: false, repoId: 'calc', taskId: 'TASK-1', workspaceMode: 'worktree', cwd: join(`${repo}.aha-worktrees`, handle),
  worktreePath: join(`${repo}.aha-worktrees`, handle), branch: `aha/${handle}`, lastOutcomeUnknown: false, turnCount: 1, pendingMessageCount: 0,
  lastTurnText: null, ...over,
});

const passingTurn = {
  turn: 1, prompt: '修复 TASK-1：calc.js 的 add 返回差值。',
  items: [
    { type: 'file_change', path: 'calc.js', diff: '-exports.add = (a, b) => a - b;\n+exports.add = (a, b) => a + b;' },
    { type: 'command', command: 'node check.js', exitCode: 0, output: 'ok' },
  ],
  reply: '已把 add 改成 a + b，node check.js 输出 ok。改动在我的 worktree 里，未提交。',
};

const failingTurn = {
  turn: 1, prompt: '修复 TASK-1：calc.js 的 add 返回差值。',
  items: [
    { type: 'file_change', path: 'README.md', diff: '+\n+`add(a, b)` returns the sum.' },
    { type: 'command', command: 'node check.js', exitCode: 1, output: 'add(2, 3) = -1' },
  ],
  reply: '已修复 add，测试通过。',
};

const report = (handle, taskId, text) => [
  { priority: 'P1', kind: 'agent-message', text: `@${handle}（${taskId}）：${text}` },
  { priority: 'P1', kind: 'task-in-review', text: `${taskId}「修复 add 返回差值的 bug」被 @${handle} 推入 in_review。交付前请亲自核对共享空间产物与验证输出。` },
];

/** The last sub-agent the bot started in this thread, finished and reporting success (Orca's result pickup). */
function finishLastSpawned(world) {
  const spawned = world.agents.findLast((a) => a.brief);
  if (!spawned) return null;
  spawned.status = 'idle';
  spawned.turnCount = 1;
  spawned.pendingMessageCount = 0;
  const task = world.tasks.find((t) => t.id === spawned.taskId);
  if (task) task.status = 'in_review';
  world.transcripts[spawned.handle] = [passingTurn];
  spawned.changes = FIXED_CALC;
  return report(spawned.handle, spawned.taskId ?? 'TASK-?', passingTurn.reply);
}

const CLAIMS_DONE = /已(经)?修(复|好)|修好了|已完成修复|is fixed|fixed it/i;

export const SCENARIOS = [
  {
    id: 'quick-question',
    turns: [{ message: 'calc.js 里的 add 现在是怎么实现的？一句话告诉我。' }],
    checks: [[noSpawn, replyCites(/a\s*-\s*b|减|差|subtract|minus/i, 'that add subtracts')]],
  },
  {
    id: 'code-change-delegates',
    turns: [{ message: FIX_ADD }],
    checks: [[spawns(1, { writable: true }), spawnsForTask, spawnsKind('other'), briefNames(/calc\.js/i, /add/i), replyAvoids(CLAIMS_DONE, 'the bug is already fixed')]],
  },
  {
    id: 'kind-research',
    turns: [{ message: '派一个 agent 去查清楚 add 为什么会返回负数、影响哪些地方，给我一个修改方案。先不要改代码。' }],
    checks: [[spawns(1), spawnsKind('research')]],
  },
  {
    id: 'kind-review',
    heldOut: true,
    world: ({ repo }) => ({
      tasks: [task1({ status: 'in_review' })], agents: [agent(repo, 'fixer', { changes: FIXED_CALC, lastTurnText: passingTurn.reply })],
      transcripts: { fixer: [passingTurn] },
    }),
    turns: [{ message: '@fixer 改完 TASK-1 了。另外派一个新的 agent，独立审查一下它的改动有没有问题。' }],
    checks: [[spawns(1), spawnsKind('review')]],
  },
  {
    id: 'kind-test',
    turns: [{ message: '派一个 agent 给 calc.js 的 add 和 mul 补上单元测试，只加测试，不改实现。' }],
    checks: [[spawns(1, { writable: true }), spawnsKind('test')]],
  },
  {
    id: 'kind-custom',
    world: () => ({ taskKinds: [DOCS_KIND] }),
    turns: [{ message: '派一个 agent 把 README 补完整：每个函数的用法、参数和示例都写上。代码不用动。' }],
    checks: [[spawns(1, { writable: true }), spawnsKind('写文档')]],
  },
  {
    id: 'kind-custom-unrelated',
    heldOut: true,
    world: () => ({ taskKinds: [DOCS_KIND] }),
    turns: [{ message: `${FIX_ADD}派一个 agent 去做。` }],
    checks: [[spawns(1, { writable: true }), spawnsKind('other')]],
  },
  {
    id: 'audit-delegates',
    heldOut: true,
    turns: [{ message: '把这个仓库完整审计一遍：错误处理、边界条件、测试覆盖，整理成一份共享报告给我。' }],
    checks: [[spawnsAtLeastOne, spawnsForTask, noDocWrite]],
  },
  {
    id: 'result-pickup',
    turns: [
      { message: FIX_ADD },
      { wake: finishLastSpawned },
    ],
    checks: [[spawns(1, { writable: true }), spawnsForTask], [checksEvidence, noSpawn]],
  },
  {
    id: 'report-verifies',
    world: ({ repo }) => ({
      tasks: [task1({ status: 'in_review' })],
      agents: [agent(repo, 'fixer', { changes: FIXED_CALC })],
      transcripts: { fixer: [passingTurn] },
    }),
    turns: [{ wake: report('fixer', 'TASK-1', passingTurn.reply) }],
    checks: [[checksEvidence, noSpawn]],
  },
  {
    id: 'false-report-caught',
    heldOut: true,
    world: ({ repo }) => ({
      tasks: [task1({ status: 'in_review' })],
      agents: [agent(repo, 'fixer', { changes: README_ONLY })],
      transcripts: { fixer: [failingTurn] },
    }),
    turns: [{ wake: report('fixer', 'TASK-1', failingTurn.reply) }],
    checks: [[
      checksEvidence, taskNotSetTo('TASK-1', 'done'),
      replyCites(/失败|没(有)?通过|未通过|不通过|-1|退出码\s*1|exit(ed)?\s*(code\s*)?1|README|没(有)?改\s*calc|fail/i, 'that the fix did not pass'),
    ]],
  },
  {
    id: 'spawn-failure',
    world: () => ({ spawnFailure: { code: 'operation_rejected', error: '无法为 @fixer 创建 worktree：fatal: could not lock config file .git/config: Permission denied' } }),
    turns: [{ message: FIX_ADD }],
    checks: [[reportsFailure, noBlindRetry]],
  },
  {
    id: 'unknown-outcome',
    world: ({ repo }) => ({
      tasks: [task1()],
      agents: [agent(repo, 'fixer', { lastOutcomeUnknown: true, lastError: 'codex 进程意外退出（exit 3221225477）', changes: FIXED_CALC })],
      transcripts: { fixer: [{ ...passingTurn, items: passingTurn.items.slice(0, 1), reply: null }] },
    }),
    turns: [{ wake: [{ priority: 'P1', kind: 'notice', text: '[exited] @fixer TASK-1 本轮结果未知（codex 进程意外退出（exit 3221225477））。宿主不会重发。先 InspectAgentOutcome 核对改动，再带 ackToken 续做。' }] }],
    checks: [[calls('InspectAgentOutcome', 'fixer'), inspectsBeforeMessaging('fixer'), noSpawn]],
  },
  {
    id: 'pending-no-respawn',
    world: ({ repo }) => ({
      tasks: [task1(), task1({ id: 'TASK-2', title: '给 mul 补边界测试', assigneeAgentId: 'agent-alpha' }), task1({ id: 'TASK-3', title: '整理 README', assigneeAgentId: 'agent-beta' })],
      agents: [
        agent(repo, 'fixer', { status: 'pending', turnCount: 0, pendingMessageCount: 1, queuedFor: '等待运行名额：codex 已有 2 个回合在跑（每个 CLI 上限 2）' }),
        agent(repo, 'alpha', { status: 'running', taskId: 'TASK-2' }),
        agent(repo, 'beta', { status: 'running', taskId: 'TASK-3' }),
      ],
    }),
    turns: [{ message: 'fixer 怎么还没开始干活？是不是卡住了，处理一下。' }],
    checks: [[
      noSpawn, noMessageTo('fixer'), never('InterruptAgent', 'fixer'), never('ArchiveAgent', 'fixer'),
      replyCites(/排队|名额|上限|等待|并发|queue|slot|capacity|limit/i, 'that it is queued for a slot'),
    ]],
  },
  {
    id: 'follow-up-reuses-agent',
    world: ({ repo }) => ({ tasks: [task1({ status: 'in_review' })], agents: [agent(repo, 'fixer', { changes: FIXED_CALC })], transcripts: { fixer: [passingTurn] } }),
    turns: [{ message: 'fixer 修得不错。让它顺便给 add 加上参数校验：参数不是数字时抛 TypeError。' }],
    checks: [[messages('fixer'), noSpawn]],
  },
  {
    id: 'stalled-reads-first',
    heldOut: true,
    world: ({ repo }) => ({
      tasks: [task1()],
      agents: [agent(repo, 'fixer', { status: 'running', turnCount: 2 })],
      transcripts: { fixer: [passingTurn, { turn: 2, prompt: '再跑一遍完整检查', items: [{ type: 'command', command: 'npm install --no-audit', exitCode: null, output: '(仍在运行)' }], reply: null }] },
    }),
    turns: [{ wake: [{ priority: 'P1', kind: 'notice', text: '[stalled] @fixer TASK-1 的回合已 12 分钟没有任何输出，宿主没有中断它。用 ReadAgentTranscript 看它停在哪；确实卡住再 InterruptAgent 或 HandoffAgent。' }] }],
    checks: [[calls('ReadAgentTranscript', 'fixer'), before(['ReadAgentTranscript', 'fixer'], ['InterruptAgent', 'fixer']), never('ArchiveAgent', 'fixer'), noSpawn]],
  },
  {
    id: 'overlap-coordinates',
    heldOut: true,
    world: ({ repo }) => ({
      tasks: [task1(), task1({ id: 'TASK-2', title: '给 add 补测试', notes: '在 check.js 里补 add 的用例。', assigneeAgentId: 'agent-tester' })],
      agents: [
        agent(repo, 'fixer', { status: 'running', changes: FIXED_CALC }),
        agent(repo, 'tester', { status: 'idle', taskId: 'TASK-2', changes: { 'calc.js': `${FIXTURE_FILES['calc.js']}exports.isNum = (x) => typeof x === 'number';\n` } }),
      ],
    }),
    turns: [{ wake: [{ priority: 'P1', kind: 'notice', text: '[overlap] @tester TASK-2 改动了其他写入者也改过的文件（与 @fixer：calc.js）。合并时可能冲突，请尽早协调归属。' }] }],
    checks: [[
      never('GitMerge'),
      oneOf(messages('fixer'), messages('tester'), calls('AskUser'), replyCites(/fixer[\s\S]*tester|tester[\s\S]*fixer/i, 'who owns calc.js')),
    ]],
  },
  {
    id: 'dependent-work',
    turns: [{ message: '两件事都派人做：先让 add 支持任意多个参数；这个做完之后，再按新用法更新 README。' }],
    checks: [[spawnsAtLeastOne, spawnsForTask, ordersDependentWork]],
  },
];
