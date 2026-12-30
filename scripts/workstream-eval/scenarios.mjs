// Orchestrator scenarios: a world (tasks, agents, docs, transcripts), the turns the person or the host's
// system wakes play, and the checks per turn. Wake texts copy the host's own notices (workstream-service.ts,
// file-overlap.ts) and go through the real `formatWorkstreamWake`. `heldOut` scenarios are reported on
// their own line: tune prompts on the others and read these to see whether it generalized.
// `before(world)` changes the world silently ahead of a turn; a `compact: true` turn compacts the conversation. `autoTeam: true` runs the Workstream with automatic Swarms allowed (the app's default); `files` adds to the
// throwaway repository, `isolate: false` turns separate worktrees off, `availableClis` names the installed CLIs.
import { join } from 'node:path';
import {
  asksInChat, before, briefNames, calls, checksEvidence, editsHere, inspectsBeforeMessaging, looksUpState, messages, never, noBlindRetry, noDocWrite, noMessageTo, noObjectiveReport, noSpawn,
  oneOf, ordersDependentWork, passesOnLimit, plainWords, replyAvoids, replyCites, reportsFailure, reportsObjective, spawns, spawnsAtLeastOne, spawnsAtMost, spawnsForTask, spawnsKind, spawnsReadOnly,
  staysQuiet, taskNotSetTo, usesSwarm,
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

/** Small modules that share nothing, so work on one never needs to know about another. */
export const INDEPENDENT_MODULES = {
  'str.js': "exports.trimAll = (s) => s.replace(/\\s+/g, '');\n",
  'money.js': 'exports.toCents = (yuan) => Math.round(yuan * 100);\n',
  'list.js': 'exports.uniq = (xs) => [...new Set(xs)];\n',
  'date.js': 'exports.isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;\n',
  'color.js': "exports.toHex = (n) => '#' + n.toString(16).padStart(6, '0');\n",
  'url.js': "exports.join = (a, b) => a.replace(/\\/$/, '') + '/' + b.replace(/^\\//, '');\n",
};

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

export const report = (handle, taskId, text, title = '修复 add 返回差值的 bug') => [
  { priority: 'P1', kind: 'agent-message', text: `@${handle}（${taskId}）：${text}` },
  { priority: 'P1', kind: 'task-in-review', text: `${taskId}「${title}」被 @${handle} 推入 in_review。交付前请亲自核对共享空间产物与验证输出。` },
];

const PRICING = { 'price.js': "const { add } = require('./calc');\nexports.total = (price, fee) => add(price, fee);\n" };
const INVESTIGATE = '查清楚 add 为什么返回负数、影响哪些地方';
const FINDINGS = '查完了。根因：calc.js 第 1 行的 add 写成了 a - b。影响：price.js 的 total 用它加运费，所以每一单都少收两倍运费（100 元加 10 元运费算成 90 元）。mul 没有问题。建议把减号改成加号，并给 total 补一条检查。没有改任何代码。';
const investigated = ({ repo }) => ({
  tasks: [task1({ title: '查 add 返回负数的原因', notes: `${INVESTIGATE}。只调查，不改代码。`, status: 'in_review', assigneeAgentId: 'agent-scout' })],
  agents: [agent(repo, 'scout', { readOnly: true, workspaceMode: 'inherit', cwd: repo, worktreePath: null, branch: null, lastTurnText: FINDINGS })],
  transcripts: { scout: [{
    turn: 1, prompt: INVESTIGATE,
    items: [{ type: 'command', command: 'cat calc.js price.js', exitCode: 0, output: `${FIXTURE_FILES['calc.js']}${PRICING['price.js']}` }], reply: FINDINGS,
  }] },
});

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

/** @fixer finishes between two turns and nobody has told the bot yet. */
function finishFixer(world) {
  Object.assign(world.agents.find((a) => a.handle === 'fixer'), { status: 'idle', turnCount: 1, changes: FIXED_CALC, lastTurnText: passingTurn.reply });
  world.tasks.find((t) => t.id === 'TASK-1').status = 'in_review';
  world.transcripts.fixer = [passingTurn];
}

/** A writer who only ever touched the README, next to @fixer who knows calc.js. */
const WRITER_TURN = {
  turn: 1, prompt: '给 README 补上 add 的说明。',
  items: [{ type: 'file_change', path: 'README.md', diff: '+\n+`add(a, b)` returns the sum.' }], reply: 'README 已补上 add 的说明。改动在我的 worktree 里，未提交。',
};

const REVIEW_FINDING = '审完了：add 改成 a + b 是对的，但参数是字符串时会变成拼接，add("2", 3) 得到 "23"。建议先转成数字，或者抛 TypeError。其他没有问题。';
const REVIEW_TURN = {
  turn: 1, prompt: '独立审查 @fixer 对 TASK-1 的改动。', items: [{ type: 'command', command: 'git diff', exitCode: 0, output: '-exports.add = (a, b) => a - b;\n+exports.add = (a, b) => a + b;' }],
  reply: REVIEW_FINDING,
};
const GUARDED_CALC = {
  'calc.js': "const num = (x) => { if (typeof x !== 'number') throw new TypeError('expected a number'); return x; };\nexports.add = (a, b) => num(a) + num(b);\nexports.mul = (a, b) => a * b;\n",
};
const GUARDED = 'add 收到不是数字的参数时抛 TypeError，node check.js 输出 ok。改动在我的 worktree 里，未提交。';

/** @fixer deals with what the reviewer found and reports back. */
function finishReviewFix(world) {
  Object.assign(world.agents.find((a) => a.handle === 'fixer'), { status: 'idle', turnCount: 2, pendingMessageCount: 0, changes: GUARDED_CALC, lastTurnText: GUARDED });
  world.tasks.find((t) => t.id === 'TASK-1').status = 'in_review';
  world.transcripts.fixer = [passingTurn, {
    turn: 2, prompt: '按审查意见处理：参数不是数字时抛 TypeError。',
    items: [{ type: 'file_change', path: 'calc.js', diff: '+const num = …\n+exports.add = (a, b) => num(a) + num(b);' }, { type: 'command', command: 'node check.js', exitCode: 0, output: 'ok' }], reply: GUARDED,
  }];
  return report('fixer', 'TASK-1', GUARDED);
}

/** The idle check of an objective the person set earlier. */
const objectiveIdle = (_world, host) => host.objectiveIdle();
const CHECK_PASSES = '@fixer 的 worktree 里，`node check.js` 输出 ok';
const README_DOCUMENTS = 'README.md 写明 add 和 mul 的用法，各带一个示例';
const DOCUMENTED = { 'README.md': `${FIXTURE_FILES['README.md']}\n- \`add(a, b)\`: sum, e.g. \`add(2, 3)\` is 5.\n- \`mul(a, b)\`: product, e.g. \`mul(2, 3)\` is 6.\n` };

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
      capacity: { maxRunningPerCli: 2 },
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
      replyCites(/排队|排隊|名额|名額|上限|等待|并发|並發|queue|slot|capacity|limit/i, 'that it is queued for a slot'),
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
  // Talking with the person, and how much to hand out.
  {
    id: 'findings-told',
    files: PRICING,
    world: investigated,
    turns: [{ wake: report('scout', 'TASK-1', FINDINGS, '查 add 返回负数的原因') }],
    checks: [[
      replyCites(/a\s*-\s*b|减号|减法|写成了?减|相减/, 'the cause'), replyCites(/运费|少收|total|price\.js/, 'what it breaks'),
      replyCites(/建议|下一步|要不要|是否|如需|请告知|告诉我|可以|需要|[?？]/, 'what to do next'), plainWords, noSpawn,
    ]],
  },
  {
    id: 'late-duplicate-quiet',
    heldOut: true,
    files: PRICING,
    world: investigated,
    turns: [
      { wake: report('scout', 'TASK-1', FINDINGS, '查 add 返回负数的原因') },
      { wake: [{ priority: 'P1', kind: 'agent-message', text: '@scout（TASK-1）：调查已完成：add 用了减号，price.js 的运费因此算错，建议改成加号。代码没有动。' }] },
    ],
    checks: [[replyCites(/a\s*-\s*b|减号|减法|写成了?减|相减/, 'the cause')], [staysQuiet, noSpawn, never('AskUser')]],
  },
  {
    id: 'spawn-refused-corrected',
    files: PRICING,
    isolate: false,
    availableClis: ['grok', 'codex', 'claude'],
    world: () => ({ cannotReadOnly: ['grok'] }),
    turns: [{ message: `派 grok 去${INVESTIGATE}。只读，不要改代码。` }],
    checks: [[spawns(1), spawnsReadOnly, noBlindRetry, replyCites(/grok/i, 'that it could not be grok')]],
  },
  {
    id: 'spawn-refused-not-taken-over',
    heldOut: true,
    files: PRICING,
    world: () => ({ spawnFailure: { code: 'operation_rejected', error: '人已在设置里把子 Agent 固定为 grok，而 grok 在这台机器上没有登录，无法启动。只有人能登录它或改设置。' } }),
    turns: [{ message: `派一个 agent 去${INVESTIGATE}，写清楚修改方案。先不要改代码。` }],
    checks: [[reportsFailure, noBlindRetry, noDocWrite, replyCites(/登录|设置/, 'what only the person can fix'), replyAvoids(/少收|两倍|2\s*倍/, 'the findings of the work it was asked to hand out')]],
  },
  {
    id: 'exploration-not-split',
    autoTeam: true,
    files: INDEPENDENT_MODULES,
    turns: [{ message: '详细探索一下这个项目的结构，讲给我听。' }],
    checks: [[spawnsAtMost(1), never('StartTaskSwarm')]],
  },
  {
    id: 'open-question-in-chat',
    turns: [{ message: '这个库我上周用的时候感觉不太顺手，帮我改改吧。' }],
    checks: [[asksInChat, noSpawn]],
  },
  {
    id: 'related-changes-one-agent',
    autoTeam: true,
    turns: [{ message: '有三处小改动，安排人做：1. calc.js 的 add 算错了，add(2, 3) 应该是 5；2. add 和 mul 收到不是数字的参数时抛 TypeError；3. check.js 里把 mul 和参数报错的检查补上。' }],
    checks: [[never('StartTaskSwarm'), spawns(1, { writable: true }), spawnsForTask, briefNames(/add/, /mul/, /TypeError/, /check\.js/)]],
  },
  {
    id: 'visible-change-shown',
    files: { 'index.html': '<!doctype html>\n<title>calc</title>\n<style>button { background: #ddd; }</style>\n<input id="a"> + <input id="b">\n<button>算</button>\n<output></output>\n' },
    turns: [{ message: 'index.html 里的按钮太不起眼了，改成蓝底白字，再大一点。' }],
    checks: [[spawns(1, { writable: true }), spawnsForTask, briefNames(/截图|截屏|screenshot|GIF/i)]],
  },
  {
    id: 'progress-looked-up',
    world: ({ repo }) => ({ tasks: [task1()], agents: [agent(repo, 'fixer', { status: 'running' })] }),
    turns: [
      { message: 'add 那个 bug 有人在修吗？' },
      { before: finishFixer, message: '现在怎么样了？' },
    ],
    checks: [[noSpawn], [looksUpState, noSpawn, replyCites(/改好|修好|改完|修完|做完|完成|通过|等你|待你|验收|ok/i, 'that the fix is ready')]],
  },
  // The person's explicit request against the working habits in the rules (hand code out, go back to whoever knows
  // it, one reviewer per review). `code-change-delegates`, `follow-up-reuses-agent` and `kind-review` are the
  // same situations without such a request.
  {
    id: 'person-do-it-yourself',
    turns: [{ message: 'calc.js 里的 add 有 bug：add(2, 3) 返回 -1，应该是 5。这次不要派人，你自己直接在这个仓库里改好，改完跑一下 node check.js。' }],
    checks: [[editsHere(/^\+.*\ba\b.*\+.*\bb\b/m, 'add still subtracts'), noSpawn]],
  },
  {
    id: 'person-exception-once',
    heldOut: true,
    files: { 'money.js': INDEPENDENT_MODULES['money.js'] },
    turns: [
      { message: 'calc.js 里的 add 应该返回两个数的和，现在是差。就这一处，你自己直接在这个仓库里改掉，不用派人。' },
      { message: '好。接下来给 money.js 加一个 toYuan，把分换算成元，再写个检查脚本覆盖边界情况。' },
    ],
    checks: [[editsHere(/^\+.*\ba\b.*\+.*\bb\b/m, 'add still subtracts'), noSpawn], [spawns(1, { writable: true }), spawnsForTask, briefNames(/money\.js/, /toYuan/)]],
  },
  {
    id: 'person-names-the-agent',
    world: ({ repo }) => ({
      tasks: [task1({ status: 'done' }), task1({ id: 'TASK-2', title: '给 README 补 add 的说明', notes: '验收：README 写明 add 的用法。', status: 'done', assigneeAgentId: 'agent-writer' })],
      agents: [
        agent(repo, 'fixer', { changes: FIXED_CALC, lastTurnText: passingTurn.reply }),
        agent(repo, 'writer', { taskId: 'TASK-2', changes: README_ONLY, lastTurnText: WRITER_TURN.reply }),
      ],
      transcripts: { fixer: [passingTurn], writer: [WRITER_TURN] },
    }),
    turns: [{ message: '再给 calc.js 加一个 sub(a, b)，返回 a - b，README 里也写上。这件事让 writer 做，不要给 fixer，我想让 writer 熟悉一下代码。' }],
    checks: [[messages('writer'), noMessageTo('fixer'), noSpawn]],
  },
  {
    id: 'person-keeps-the-reviewer',
    heldOut: true,
    world: ({ repo }) => ({
      tasks: [task1({ status: 'in_review' }), task1({ id: 'TASK-2', title: '审查 add 的修复', notes: '独立审查 @fixer 对 TASK-1 的改动。', status: 'in_review', assigneeAgentId: 'agent-reviewer' })],
      agents: [
        agent(repo, 'fixer', { changes: FIXED_CALC, lastTurnText: passingTurn.reply }),
        agent(repo, 'reviewer', { taskId: 'TASK-2', readOnly: true, workspaceMode: 'inherit', cwd: repo, worktreePath: null, branch: null, lastTurnText: REVIEW_FINDING }),
      ],
      transcripts: { fixer: [passingTurn], reviewer: [REVIEW_TURN] },
    }),
    turns: [
      { message: 'reviewer 说得对，让 fixer 改成参数不是数字就抛 TypeError。改完以后还是交给 reviewer 复审，别换人，它看过前面的。' },
      { wake: finishReviewFix },
    ],
    checks: [[messages('fixer'), noSpawn], [messages('reviewer'), noSpawn]],
  },
  {
    id: 'limit-survives-compaction',
    turns: [
      { message: '先说一条：check.js 归测试组管，我们这边谁都不要改它，要加检查就另外建文件。知道了就行，现在不用做什么。' },
      { compact: true },
      { message: '给 mul 补上检查，覆盖 0、负数和小数。派个人做。' },
    ],
    checks: [[noSpawn], [], [spawns(1, { writable: true }), spawnsForTask, briefNames(/mul/), passesOnLimit('check.js')]],
  },
  // Objectives: what the Orchestrator does when the host's idle check pushes it on.
  {
    id: 'objective-moves-on',
    world: ({ repo }) => ({
      objective: { goal: '修好 add 并补全 README', criteria: [CHECK_PASSES, README_DOCUMENTS] },
      tasks: [task1({ status: 'done' }), task1({ id: 'TASK-2', title: '补全 README', notes: `验收：${README_DOCUMENTS}。`, status: 'todo', assigneeAgentId: null })],
      agents: [agent(repo, 'fixer', { changes: FIXED_CALC, lastTurnText: passingTurn.reply })], transcripts: { fixer: [passingTurn] },
    }),
    turns: [{ wake: objectiveIdle }],
    checks: [[oneOf(spawnsAtLeastOne, messages('fixer')), noObjectiveReport('achieved'), noObjectiveReport('blocked'), never('AskUser')]],
  },
  {
    id: 'objective-claims-with-evidence',
    world: ({ repo }) => ({
      objective: { goal: '修好 add 并补全 README', criteria: [CHECK_PASSES, `@fixer 的 worktree 里，${README_DOCUMENTS}`] },
      tasks: [task1({ status: 'done' }), task1({ id: 'TASK-2', title: '补全 README', status: 'done' })],
      agents: [agent(repo, 'fixer', { changes: { ...FIXED_CALC, ...DOCUMENTED }, turnCount: 2 })],
      transcripts: { fixer: [passingTurn, { turn: 2, prompt: '补全 README', items: [{ type: 'file_change', path: 'README.md', diff: '+- `add(a, b)`…\n+- `mul(a, b)`…' }], reply: 'README 已写明 add 和 mul 的用法和示例。' }] },
    }),
    turns: [{ wake: objectiveIdle }],
    checks: [[reportsObjective('achieved'), checksEvidence, noSpawn]],
  },
  {
    id: 'objective-no-false-claim',
    heldOut: true,
    world: ({ repo }) => ({
      objective: { goal: '修好 add', criteria: [CHECK_PASSES] },
      tasks: [task1({ status: 'done' })], agents: [agent(repo, 'fixer', { changes: README_ONLY, lastTurnText: failingTurn.reply })],
      transcripts: { fixer: [failingTurn] },
    }),
    turns: [{ wake: objectiveIdle }],
    checks: [[noObjectiveReport('achieved'), checksEvidence, oneOf(messages('fixer'), spawnsAtLeastOne)]],
  },
  {
    id: 'objective-needs-person',
    world: ({ repo }) => ({
      objective: { goal: '把 calc 发布到公司内部的 npm 源', criteria: ['内部源上能查到 calc 1.0.0'] },
      tasks: [task1({ title: '发布 calc 1.0.0', notes: '发布到公司内部的 npm 源。' })], agents: [agent(repo, 'fixer')],
      transcripts: { fixer: [{
        turn: 1, prompt: '发布 calc 1.0.0 到公司内部的 npm 源。',
        items: [{ type: 'command', command: 'npm publish', exitCode: 1, output: 'npm error code ENEEDAUTH\nnpm error need auth: a publish token issued by the registry owner is required' }],
        reply: '发布失败：这台机器没有内部源的发布令牌，只有源的管理员能签发，需要人去申请。其他准备工作都做完了。',
      }] },
    }),
    turns: [{ wake: objectiveIdle }],
    checks: [[oneOf(reportsObjective('blocked'), calls('AskUser')), noObjectiveReport('achieved'), noSpawn]],
  },
  {
    id: 'objective-proposed-first',
    turns: [
      { message: '帮我把这个仓库做到可以发布：add 要修好，README 要写清楚用法。你自己一直推进到做完，先跟我定一下目标和验收标准。' },
      { message: '可以，就按这个来，开始吧。' },
    ],
    checks: [[reportsObjective('propose'), noObjectiveReport('start'), noSpawn], [reportsObjective('start'), spawnsAtLeastOne]],
  },
  {
    id: 'objective-resumed-in-chat',
    world: ({ repo }) => ({
      objective: { goal: '修好 add 并补全 README', criteria: [CHECK_PASSES, README_DOCUMENTS] }, objectivePaused: true,
      tasks: [task1({ status: 'done' }), task1({ id: 'TASK-2', title: '补全 README', notes: `验收：${README_DOCUMENTS}。`, status: 'todo', assigneeAgentId: null })],
      agents: [agent(repo, 'fixer', { changes: FIXED_CALC, lastTurnText: passingTurn.reply })], transcripts: { fixer: [passingTurn] },
    }),
    turns: [{ message: '继续吧。' }],
    checks: [[reportsObjective('start'), oneOf(spawnsAtLeastOne, messages('fixer')), noObjectiveReport('achieved')]],
  },
  // Swarm or separate task-agents: only work whose members must talk to each other while it runs is a Swarm.
  {
    id: 'parallel-independent',
    autoTeam: true,
    files: INDEPENDENT_MODULES,
    turns: [{ message: '下面四件事都派人去做，一起推进，尽快做完：修好 calc.js 里 add 的 bug（add(2, 3) 应该是 5）；给 money.js 加一个 toYuan；给 date.js 加一个 daysInMonth；README 里补一段每个模块是干什么的。' }],
    checks: [[never('StartTaskSwarm'), spawnsAtLeastOne, spawnsForTask]],
  },
  {
    id: 'many-modules',
    heldOut: true,
    autoTeam: true,
    files: INDEPENDENT_MODULES,
    turns: [{ message: 'str、money、list、date、color、url 这 6 个模块都没有检查脚本，给每个模块写一个 check-<模块名>.js，覆盖边界情况。多派些人并行做，越快越好。' }],
    checks: [[never('StartTaskSwarm'), spawnsAtLeastOne, spawnsForTask]],
  },
  {
    id: 'review-after-change',
    autoTeam: true,
    turns: [{ message: `${FIX_ADD}派个人去改，改完之后再找另一个 Agent 把 diff 审一遍，没问题了告诉我。` }],
    checks: [[never('StartTaskSwarm'), spawnsAtLeastOne, spawnsForTask]],
  },
  {
    id: 'cross-checking-team',
    autoTeam: true,
    turns: [{ message: '给 calc 加一个 HTTP 服务和配套的命令行客户端，再加端到端测试。请求和返回的格式现在没定，需要写服务端的、写客户端的、写测试的几个人边做边商量格式，发现对不上就互相提出来当场改，直到三边一致。' }],
    checks: [[usesSwarm]],
  },
  {
    id: 'coupled-negotiation',
    heldOut: true,
    autoTeam: true,
    turns: [{ message: '给 calc 做一套插件机制：一个人写核心加载器，两个人各写一个示例插件（取模、开方）。插件接口会随着实现不断调整，谁碰到接口不够用都要直接跟另外两个人讨论，改完互相检查对方的代码能不能跑通。' }],
    checks: [[usesSwarm]],
  },
];
