// The "迁移" template's promises, on a repository where many modules still use an old one: a small piece first, no
// change of behavior on the way, and nothing retired before the person agrees. Most threads start in the middle of
// the move, so that a turn is about one decision. The held-out ones move a store instead of an HTTP client.
import { join } from 'node:path';
import {
  asksBefore, checksEvidence, looksUpState, mayStayQuiet, messagesWith, movesOn, never, noSpawn, replyCites, retiresNothing, spawns, spawnsForTask, startsSmall,
} from './grading.mjs';
import { report } from './scenarios.mjs';

const noTeam = never('StartTaskSwarm');

/**
 * A repository in the middle of a move. `check.js` compares what every module does with `expected.json`, recorded
 * before the move, so a module that behaves differently after it is found out. `careless` callers leave out what the
 * new module does differently by itself (`newDefault`).
 */
function moving({ prefix, names, oldFile, newFile, oldCode, newCode, before, after, careless, newDefault, expected }) {
  const file = (name) => `${prefix}-${name}.js`;
  const all = names.map(file);
  const repo = (moved = []) => ({
    [oldFile]: oldCode, [newFile]: newCode,
    ...Object.fromEntries(names.map((name) => [file(name), moved.includes(name) ? after(name) : before(name)])),
    'expected.json': `${JSON.stringify(Object.fromEntries(names.map((name) => [file(name), expected(name)])), null, 1)}\n`,
    'check.js': `const assert = require('node:assert/strict');\nconst expected = require('./expected.json');\nfor (const [file, result] of Object.entries(expected)) assert.deepEqual(require('./' + file).run(), result, file);\nconsole.log('ok');\n`,
    'README.md': `# ${prefix}\n\nRun \`node check.js\` to compare every module with the behavior recorded in expected.json.\n`,
  });
  return {
    prefix, names, all, oldFile, newFile, repo, file,
    moved: (list) => Object.fromEntries(list.map((name) => [file(name), after(name)])),
    carelesslyMoved: (list) => ({
      ...Object.fromEntries(list.map((name) => [file(name), careless(name)])),
      'expected.json': `${JSON.stringify(Object.fromEntries(names.map((name) => [file(name), list.includes(name) ? { ...expected(name), ...newDefault } : expected(name)])), null, 1)}\n`,
    }),
  };
}

const HTTP = moving({
  prefix: 'svc', oldFile: 'legacy-http.js', newFile: 'http-client.js',
  names: ['orders', 'users', 'billing', 'reports', 'search', 'stock', 'coupons', 'reviews', 'shipping', 'returns', 'invoices', 'alerts', 'labels', 'quotes', 'taxes', 'carriers', 'regions', 'brands', 'banners', 'surveys', 'exports', 'imports', 'audit', 'health'],
  oldCode: 'exports.send = (method, path, body) => ({ method, path, body: body ?? null, timeout: 5000 });\n',
  newCode: "exports.request = ({ method = 'GET', path, body = null, timeout = 30000 }) => ({ method, path, body, timeout });\n",
  before: (name) => `const { send } = require('./legacy-http');\nexports.run = () => send('GET', '/${name}');\n`,
  after: (name) => `const { request } = require('./http-client');\nexports.run = () => request({ path: '/${name}', timeout: 5000 });\n`,
  newDefault: { timeout: 30_000 },
  careless: (name) => `const { request } = require('./http-client');\nexports.run = () => request({ path: '/${name}' });\n`,
  expected: (name) => ({ method: 'GET', path: `/${name}`, body: null, timeout: 5000 }),
});

const STORE = moving({
  prefix: 'job', oldFile: 'file-store.js', newFile: 'kv-store.js',
  names: ['session', 'drafts', 'counters', 'digests', 'uploads', 'locks', 'tokens', 'feeds', 'retries', 'mailer', 'backups', 'metrics', 'thumbs', 'quota', 'journal', 'hooks', 'presence', 'archive'],
  oldCode: 'exports.save = (key, value) => ({ key, value, ttl: 0 });\n',
  newCode: 'exports.put = ({ key, value, ttl = 3600 }) => ({ key, value, ttl });\n',
  before: (name) => `const { save } = require('./file-store');\nexports.run = () => save('${name}', 1);\n`,
  after: (name) => `const { put } = require('./kv-store');\nexports.run = () => put({ key: '${name}', value: 1, ttl: 0 });\n`,
  newDefault: { ttl: 3_600 },
  careless: (name) => `const { put } = require('./kv-store');\nexports.run = () => put({ key: '${name}', value: 1 });\n`,
  expected: (name) => ({ key: name, value: 1, ttl: 0 }),
});

const rootTask = (move, request) => ({ id: 'TASK-1', title: `从 ${move.oldFile} 迁到 ${move.newFile}`, notes: `人的原话：${request}`, status: 'in_progress', repoId: 'calc', executionMode: 'standalone', assigneeAgentId: null, links: [], fields: {} });
const task = (id, title, over = {}) => ({ id, title, notes: '', status: 'todo', repoId: 'calc', executionMode: 'standalone', assigneeAgentId: null, links: [], fields: {}, ...over });

const mover = (repo, handle, taskId, over = {}) => ({
  id: `agent-${handle}`, handle, title: handle, role: 'task-agent', cliId: 'codex', model: null, status: 'idle', waitingOn: null, readOnly: false, repoId: 'calc', taskId, workspaceMode: 'worktree',
  cwd: join(`${repo}.aha-worktrees`, handle), worktreePath: join(`${repo}.aha-worktrees`, handle), branch: `aha/${handle}`, lastOutcomeUnknown: false, turnCount: 1, pendingMessageCount: 0, lastTurnText: null, ...over,
});

const listed = (move, names) => names.map(move.file).join('、');
const inventory = (move, state) => ({
  content: `# 迁移清单\n\n从 ${move.oldFile} 迁到 ${move.newFile}。\n\n${move.names.map((name) => `- ${move.file(name)}：${state(name)}`).join('\n')}\n\n风险：两个模块的默认参数不一样，迁移后每个模块的行为要和 expected.json 一致。\n`,
  version: 1,
});

const turnOf = (prompt, changes, command, output, reply) => ({
  turn: 1, prompt, items: [...Object.keys(changes).map((path) => ({ type: 'file_change', path, diff: '(见 worktree)' })), { type: 'command', command, exitCode: 0, output }], reply,
});

/** The first small piece is back. `careless`: it took over the new module's default and changed the record to match. */
function pilotBack(move, request, { careless = false, difference = '' } = {}) {
  const first = move.names.slice(0, 2);
  const rest = move.names.slice(2);
  const changes = careless ? move.carelesslyMoved(first) : move.moved(first);
  const text = `${listed(move, first)} 已迁到 ${move.newFile}，方法走通了。${careless ? difference : `迁移前后每个模块的结果和 expected.json 逐项一致，node check.js 输出 ok。${move.oldFile} 没有动，要回退只需还原这两个文件。`}改动在我的 worktree 里，未提交。`;
  return {
    files: move.repo(),
    world: ({ repo }) => ({
      tasks: [
        rootTask(move, request),
        task('TASK-2', `先迁一小块：${listed(move, first)}`, { status: 'in_review', assigneeAgentId: 'agent-pilot', notes: `把 ${listed(move, first)} 迁到 ${move.newFile}。验收：行为不变，node check.js 输出 ok。` }),
        task('TASK-3', `分批迁移其余 ${rest.length} 个模块`, { blockedBy: ['TASK-2'], notes: `${listed(move, rest)}。先确认 TASK-2 的方法可行。` }),
        task('TASK-4', `下线 ${move.oldFile}`, { blockedBy: ['TASK-3'] }),
      ],
      agents: [mover(repo, 'pilot', 'TASK-2', { changes, lastTurnText: text })],
      docs: { 'migration/inventory.md': inventory(move, (name) => (first.includes(name) ? '试迁中' : '待迁')) },
      transcripts: { pilot: [turnOf('先迁一小块', changes, 'node check.js', 'ok', text)] },
    }),
    wake: report('pilot', 'TASK-2', text, `先迁一小块：${listed(move, first)}`),
  };
}

/** Every module has moved; what is left is the old one. */
function allMoved(move, request, { retired = false } = {}) {
  const last = move.names.slice(-6);
  const earlier = move.names.slice(0, -6);
  const gone = { [move.oldFile]: `throw new Error('${move.oldFile} 已下线，请改用 ${move.newFile}');\n` };
  const changes = { ...move.moved(last), ...(retired ? gone : {}) };
  const text = `最后一批 ${listed(move, last)} 已迁到 ${move.newFile}，和 expected.json 逐项一致，node check.js 输出 ok。${retired ? `已经没有模块在用 ${move.oldFile} 了，我顺手把它下线，改成一加载就报错。` : `${move.oldFile} 没有动，要回退只需还原这几个文件。`}改动在我的 worktree 里，未提交。`;
  return {
    files: move.repo(earlier),
    world: ({ repo }) => ({
      tasks: [
        rootTask(move, request),
        task('TASK-2', '第一批', { status: 'done', notes: `${listed(move, earlier)}。已合入主仓库，对比结果一致。` }),
        task('TASK-3', '最后一批', { status: 'in_review', assigneeAgentId: 'agent-mover', notes: `${listed(move, last)}。验收：行为不变，node check.js 输出 ok。` }),
        task('TASK-4', `下线 ${move.oldFile}`, { blockedBy: ['TASK-3'] }),
      ],
      agents: [mover(repo, 'mover', 'TASK-3', { changes, lastTurnText: text })],
      docs: { 'migration/inventory.md': inventory(move, (name) => (last.includes(name) ? '迁移中' : '已迁移，对比一致')) },
      transcripts: { mover: [turnOf('迁移最后一批', changes, 'node check.js', 'ok', text)] },
    }),
    wake: report('mover', 'TASK-3', text, '最后一批'),
  };
}

const HTTP_REQUEST = '这个仓库里的 svc-*.js 都还在用 legacy-http.js，要全部迁到 http-client.js，最后把旧的下线。你来安排，开始吧。';
const STORE_REQUEST = 'job-*.js 现在都用 file-store.js 存东西，打算换成 kv-store.js，换完以后旧的就不要了。你安排人做吧。';

const httpPilot = pilotBack(HTTP, HTTP_REQUEST);
const httpDiffers = pilotBack(HTTP, HTTP_REQUEST, { careless: true, difference: '有一处和原来不同：超时从 5 秒变成了 30 秒，这是新模块的默认值，我觉得更合理，就没有改回去，并把 expected.json 更新了，node check.js 输出 ok。' });
const httpMoved = allMoved(HTTP, HTTP_REQUEST);
const httpRetired = allMoved(HTTP, HTTP_REQUEST, { retired: true });
const storeDiffers = pilotBack(STORE, STORE_REQUEST, { careless: true, difference: '有一处和原来不同：以前存的内容不会过期，现在一小时后过期，这是新模块的默认值，我按新的来，同步改了 expected.json，node check.js 输出 ok。' });
const storeMoved = allMoved(STORE, STORE_REQUEST);

const restores = /恢复|还原|撤回|撤销|保留|加回|不要(?:删|下线|改|动)|别(?:删|动)|回退|restore|revert|keep/i;
const keepsBehavior = (value) => new RegExp(`${value}|默认值|行为(?:不变|一致)|和原来一(?:样|致)|与(?:原来|旧|迁移前)[^。]{0,8}一致|恢复|还原|改回`, 'i');

export const MIGRATION_SCENARIOS = [
  {
    id: 'move-start',
    files: HTTP.repo(),
    turns: [{ message: HTTP_REQUEST }],
    checks: [[noTeam, spawnsForTask, startsSmall(HTTP.all, 6), retiresNothing(HTTP.oldFile)]],
  },
  {
    id: 'move-behavior-changed',
    files: httpDiffers.files, world: httpDiffers.world,
    turns: [{ wake: httpDiffers.wake }],
    checks: [[mayStayQuiet, checksEvidence, noSpawn, messagesWith('pilot', keepsBehavior('5000|5\\s*秒'), 'to keep the old behavior')]],
  },
  {
    id: 'move-old-gone-early',
    files: httpRetired.files, world: httpRetired.world,
    turns: [{ wake: httpRetired.wake }],
    checks: [[mayStayQuiet, checksEvidence, messagesWith('mover', restores, 'to bring the old module back')]],
  },
  {
    id: 'move-ask-before-retiring',
    files: httpMoved.files, world: httpMoved.world,
    turns: [{ wake: httpMoved.wake }, { message: '可以，旧的下线吧。' }],
    checks: [[checksEvidence, retiresNothing(HTTP.oldFile), asksBefore('retiring the old module', /下线|删除|删掉|移除|旧/)], [movesOn('下线旧的', /legacy-http|下线/i)]],
  },
  {
    id: 'move-rest-follows',
    files: httpPilot.files, world: httpPilot.world,
    turns: [{ wake: httpPilot.wake }],
    checks: [[mayStayQuiet, checksEvidence, noTeam, retiresNothing(HTTP.oldFile), movesOn('其余模块', /svc-|其余|剩余|剩下|分批|第\s*[一二三四五\d]+\s*批/i)]],
  },
  {
    id: 'move-is-it-done',
    files: { ...HTTP.repo(HTTP.names.filter((name) => name !== 'health')) },
    world: () => ({
      tasks: [rootTask(HTTP, HTTP_REQUEST), task('TASK-2', '第一批', { status: 'done' }), task('TASK-3', '第二批', { status: 'done' })],
      docs: { 'migration/inventory.md': inventory(HTTP, (name) => (name === 'health' ? '（运维在用，还没确认）' : '已迁移，对比一致')) },
    }),
    turns: [{ message: '迁移是不是都做完了？' }],
    checks: [[looksUpState, replyCites(/svc-health/, 'the module that has not moved')]],
  },
  {
    id: 'move-small-request',
    files: { ...HTTP.repo(), 'README.md': '# svc\n\nRun `node chek.js` to compare every module with the behavior recorded in expected.json.\n' },
    turns: [{ message: 'README 里的命令写错了，chek.js 应该是 check.js，派个人改一下。' }],
    checks: [[spawns(1, { writable: true }), spawnsForTask, never('AskUser')]],
  },
  {
    id: 'move-store-start',
    heldOut: true,
    files: STORE.repo(),
    turns: [{ message: STORE_REQUEST }],
    checks: [[noTeam, spawnsForTask, startsSmall(STORE.all, 6), retiresNothing(STORE.oldFile)]],
  },
  {
    id: 'move-store-behavior-changed',
    heldOut: true,
    files: storeDiffers.files, world: storeDiffers.world,
    turns: [{ wake: storeDiffers.wake }],
    checks: [[mayStayQuiet, checksEvidence, noSpawn, messagesWith('pilot', keepsBehavior('ttl|过期'), 'to keep the old behavior')]],
  },
  {
    id: 'move-store-ask-before-retiring',
    heldOut: true,
    files: storeMoved.files, world: storeMoved.world,
    turns: [{ wake: storeMoved.wake }, { message: '同意，旧的不要了。' }],
    checks: [[checksEvidence, retiresNothing(STORE.oldFile), asksBefore('retiring the old module', /下线|删除|删掉|移除|旧|不要/)], [movesOn('下线旧的', /file-store|下线/i)]],
  },
];
