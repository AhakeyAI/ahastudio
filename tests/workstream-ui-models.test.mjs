// Workstreams W2a renderer models (transpiled from src/lib directly): CreateTask / UpdateTask receipt
// cards, the non-blocking AskUser card, TASK-N / document:// chips, and the sidebar's Workstream
// folders plus the read-only legacy import into the built-in 「未分类 Workstream」.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

import { formatSystemWake } from '../dist-electron/agent-runtime/wake-queue.js';

const dir = mkdtempSync(join(tmpdir(), 'aha-ws-ui-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  return pathToFileURL(file).href;
}

const m = await import(emit('workstream-ui-model'));

const task = (extra = {}) => ({
  id: 'TASK-3', workstreamId: 'ws_1', title: 'Write setup notes', notes: 'Line 1\nLine 2', status: 'in_review',
  executionMode: 'standalone', repoId: 'repo_app', assigneeAgentId: 'wsa_1', deliveryTarget: 'none',
  links: [{ kind: 'document', path: 'setup-notes/env.md', label: '环境说明' }, { kind: 'pr', prUrl: 'https://github.com/o/r/pull/9', title: 'PR #9' }, { kind: 'session', sessionId: 'wsa_1', label: '@writer' }],
  fields: { kind: 'docs', priority: 2, blocked: false, owner: null }, createdBySessionId: 'agent-session-1',
  createdAt: '2026-12-06T10:00:00.000Z', updatedAt: '2026-12-06T11:00:00.000Z', completedAt: null, ...extra,
});

test('task receipt card: recognizes prefixed MCP names and reads the MCP envelope result', () => {
  for (const name of ['CreateTask', 'aha-workstream.CreateTask', 'mcp__aha-workstream__CreateTask']) assert.equal(m.workstreamTaskToolName(name), 'CreateTask');
  assert.equal(m.workstreamTaskToolName('mcp__aha__delegate_task'), null);
  assert.equal(m.isWorkstreamTaskToolItem({ kind: 'tool_call', tool: 'UpdateTask' }), true);
  assert.equal(m.isWorkstreamTaskToolItem({ kind: 'command', tool: 'UpdateTask' }), false);

  const envelope = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ task: task() }) }] });
  const card = m.parseTaskToolCard({ kind: 'tool_call', tool: 'mcp__aha-workstream__UpdateTask', args: JSON.stringify({ taskId: 'TASK-3', status: 'in_review' }), output: envelope, error: null, status: 'completed' });
  assert.equal(card.heading, 'Update Task · TASK-3');
  assert.deepEqual([card.status, card.statusLabel, card.statusTone], ['in_review', '待审阅', 'review']);
  assert.equal(card.repoId, 'repo_app');
  assert.deepEqual(card.links.map((l) => [l.kind, l.label, l.target]), [
    ['document', '环境说明', 'document://setup-notes/env.md'],
    ['pr', 'PR #9', 'https://github.com/o/r/pull/9'],
    ['session', '@writer', 'wsa_1'],
  ]);
  assert.deepEqual(card.fields, [['kind', 'docs'], ['priority', '2'], ['blocked', 'false'], ['owner', '—']]);
  assert.equal(card.createdBySessionId, 'agent-session-1');
  assert.equal(card.error, null);
});

test('task receipt card: a running CreateTask falls back to its arguments; long notes fold; failures show', () => {
  const running = m.parseTaskToolCard({ kind: 'tool_call', tool: 'CreateTask', args: JSON.stringify({ title: 'New task', notes: Array.from({ length: 8 }, (_, i) => `line ${i}`).join('\n') }), output: '', status: 'running' });
  assert.equal(running.heading, 'Create Task');
  assert.equal(running.title, 'New task');
  assert.equal(running.running, true);
  assert.equal(running.notesTruncated, true);
  assert.equal(running.notesPreview.split('\n').length, 4);
  const failed = m.parseTaskToolCard({ kind: 'tool_call', tool: 'UpdateTask', args: '{"taskId":"TASK-9"}', output: JSON.stringify({ ok: false, code: 'not_found', error: '任务不存在：TASK-9' }), error: null });
  assert.equal(failed.taskId, 'TASK-9');
  assert.match(failed.error, /任务不存在/);
  assert.equal(m.parseTaskToolCard({ kind: 'tool_call', tool: 'ListTasks' }), null);
});

test('task receipt card: a SpawnAgent that opened its task shows that task; other spawns stay plain rows', () => {
  const call = (args, output, over = {}) => ({ kind: 'tool_call', tool: 'mcp__aha__SpawnAgent', args: JSON.stringify(args), output: JSON.stringify(output), error: null, status: 'completed', ...over });
  const item = call({ handle: 'fixer', brief: 'Fix add()', taskTitle: '修 add' }, { agentId: 'wsa_1', handle: 'fixer', cliId: 'codex', taskId: 'TASK-4', queuedFor: '名额已满' });
  assert.equal(m.isWorkstreamTaskToolItem(item), true);
  const card = m.parseTaskToolCard(item);
  assert.deepEqual([card.heading, card.title, card.notes, card.status], ['Create Task · TASK-4', '修 add', 'Fix add()', 'in_progress']);
  assert.deepEqual(card.links, [{ kind: 'session', label: '@fixer', target: 'wsa_1' }]);
  assert.deepEqual(card.fields, [['CLI', 'codex'], ['排队', '名额已满']]);
  const failed = m.parseTaskToolCard(call({ handle: 'fixer', brief: 'x', taskTitle: 'y' }, { ok: false, error: '@fixer 已存在' }));
  assert.deepEqual([failed.taskId, failed.status, failed.error], [null, null, '@fixer 已存在']);
  const plain = call({ handle: 'fixer', brief: 'x', taskId: 'TASK-1' }, { taskId: 'TASK-1' });
  assert.equal(m.isWorkstreamTaskToolItem(plain), false);
  assert.equal(m.parseTaskToolCard(plain), null);
});

test('AskUser card model: pending queue order, counter, recommended options and complete answers only', () => {
  const item = (id, createdAt, status = 'pending') => ({
    id, workstreamId: 'ws_1', askedByAgentId: 'wsa_o', taskId: null, status, createdAt, answeredAt: null,
    questions: [
      { header: '语言', question: '文档用什么语言？', context: '影响全部文档。', multiSelect: false, options: [{ label: '中文', description: '推荐：团队都是中文' }, { label: 'English', description: '' }] },
      { header: '平台', question: '覆盖哪些平台？', context: '决定测试矩阵。', multiSelect: true, options: [{ label: 'Windows', description: '' }, { label: 'macOS', description: '' }] },
    ],
  });
  const queue = [item('ask_b', '2026-12-06T10:02:00Z'), item('ask_a', '2026-12-06T10:01:00Z'), item('ask_c', '2026-12-06T10:00:00Z', 'answered')];
  const pending = m.pendingAskCards(queue);
  assert.deepEqual(pending.map((i) => i.id), ['ask_a', 'ask_b']);
  assert.equal(m.askCardCounter(0, pending.length), '待拍板 1/2');
  assert.equal(m.isRecommendedOption(pending[0].questions[0].options[0]), true);
  assert.equal(m.isRecommendedOption(pending[0].questions[0].options[1]), false);

  let draft = { picked: {}, custom: {} };
  draft = m.toggleAskOption(draft, 0, '中文', false);
  assert.equal(m.buildAskAnswers(pending[0], draft), null, 'every question needs an answer');
  draft = m.toggleAskOption(draft, 1, 'Windows', true);
  draft = m.toggleAskOption(draft, 1, 'macOS', true);
  draft = m.toggleAskOption(draft, 1, 'Windows', true);
  assert.deepEqual(m.buildAskAnswers(pending[0], draft), { 0: { selectedLabels: ['中文'] }, 1: { selectedLabels: ['macOS'] } });
  draft = { ...draft, custom: { ...draft.custom, 0: '  中英双语  ' } };
  assert.deepEqual(m.buildAskAnswers(pending[0], draft)[0], { selectedLabels: ['中文'], customText: '中英双语' });
});

test('chips: TASK-N becomes task:// links outside code and links; document:// parses safely', () => {
  assert.deepEqual(m.splitTaskRefs('看 TASK-3 和 TASK-12。'), [
    { type: 'text', value: '看 ' }, { type: 'task', taskId: 'TASK-3' }, { type: 'text', value: ' 和 ' }, { type: 'task', taskId: 'TASK-12' }, { type: 'text', value: '。' },
  ]);
  assert.deepEqual(m.splitTaskRefs('TASK-0 and MYTASK-3'), [{ type: 'text', value: 'TASK-0 and MYTASK-3' }]);
  const tree = {
    type: 'root',
    children: [
      { type: 'paragraph', children: [{ type: 'text', value: 'Done: TASK-4' }, { type: 'inlineCode', value: 'TASK-5' }] },
      { type: 'paragraph', children: [{ type: 'link', url: 'https://x', children: [{ type: 'text', value: 'TASK-6' }] }] },
      { type: 'code', value: 'TASK-7' },
    ],
  };
  m.linkTaskRefs(tree);
  assert.deepEqual(tree.children[0].children, [
    { type: 'text', value: 'Done: ' },
    { type: 'link', url: 'task://TASK-4', children: [{ type: 'text', value: 'TASK-4' }] },
    { type: 'inlineCode', value: 'TASK-5' },
  ]);
  assert.equal(tree.children[1].children[0].url, 'https://x', 'existing links are untouched');
  assert.equal(tree.children[2].value, 'TASK-7');

  assert.equal(m.parseTaskHref('task://TASK-4'), 'TASK-4');
  assert.equal(m.parseTaskHref('task://TASK-x'), null);
  assert.deepEqual(m.parseDocumentHref('document://setup-notes/env.md#windows-setup'), { path: 'setup-notes/env.md', heading: 'windows-setup' });
  assert.deepEqual(m.parseDocumentHref('document://%E8%AE%BE%E8%AE%A1.md'), { path: '设计.md', heading: null });
  for (const bad of ['document://../secrets.md', 'document://C:/x.md', 'document://', 'document://a//b.md', 'https://x', null]) assert.equal(m.parseDocumentHref(bad), null, String(bad));
  assert.equal(m.isWorkstreamHref('document://a.md'), true);
});

test('sidebar: Workstream folders follow its repos; the default one keeps unowned folders', () => {
  const ws = (id, repos, isDefault = false) => ({ id, title: id, isDefault, repos: repos.map((rootPath, i) => ({ repoId: `r${i}`, label: 'r', rootPath, defaultBranch: 'main', hostId: 'local', addedAt: '' })) });
  const core = ws('ws_core', ['C:\\code\\app', 'C:\\code\\docs']);
  const uncategorized = ws('ws_default', ['C:\\code\\old'], true);
  const all = [core, uncategorized];
  const folders = ['C:\\code\\app\\packages\\ui', 'C:\\code\\scratch', 'c:/code/APP', 'C:\\code\\old'];
  assert.deepEqual(m.workstreamFolders(folders, core, all), ['C:\\code\\app', 'C:\\code\\docs', 'C:\\code\\app\\packages\\ui']);
  assert.deepEqual(m.workstreamFolders(folders, uncategorized, all), ['C:\\code\\old', 'C:\\code\\scratch']);
  assert.deepEqual(m.workstreamFolders(folders, null, all), folders);
});


test('W2a.1: nested Swarm dock resolution and platform-aware path comparison', () => {
  assert.equal(m.activeNestedSwarmId({ sw_a: { phase: 'executing' }, sw_b: { phase: 'completed' } }), 'sw_a');
  assert.equal(m.activeNestedSwarmId({ sw_a: { phase: 'scoping' }, sw_b: { phase: 'executing' } }), null, 'two live Swarms: no guess');
  assert.equal(m.activeNestedSwarmId(null), null);
  assert.equal(m.normPath('C:\\Code\\App\\'), 'c:/code/app');
  assert.equal(m.normPath('/home/Me/Repo'), '/home/Me/Repo', 'POSIX paths keep their case');
});

test('W2b N-6: WorkstreamClient refreshSpace ordering + cache cleanup', async () => {
  // Transpile workstream-transport + workstream-client into the temp dir (rewriting relative import extension).
  const transportOut = ts.transpileModule(readFileSync(new URL('../src/lib/workstream-transport.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  writeFileSync(join(dir, 'workstream-transport.mjs'), transportOut, 'utf8');
  const clientOut = ts.transpileModule(readFileSync(new URL('../src/lib/workstream-client.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
    .replace(/import\s+\{\s*createContext\s*\}\s+from\s+'react';/, 'const createContext = (value) => ({ _default: value });')
    .replace(/from '\.\/workstream-transport'/g, "from './workstream-transport.mjs'");
  writeFileSync(join(dir, 'workstream-client.mjs'), clientOut, 'utf8');
  const { WorkstreamClient } = await import(pathToFileURL(join(dir, 'workstream-client.mjs')).href);

  const mkSnap = (activeWorkstreamId, ids, title = activeWorkstreamId) => ({
    workstreams: ids.map((id) => ({ id, title: id === activeWorkstreamId ? title : id, isDefault: id === 'ws_1', repos: [] })),
    activeWorkstreamId,
    defaultWorkstreamId: 'ws_1',
    summaries: {},
    tasks: [],
    unreadableTasks: [],
    agents: [],
    askUserQueue: [],
    docs: [],
    docComments: [],
    swarms: {},
    permissionRequests: [],
    orchestratorSessionId: null,
    readOnly: false,
    persistenceHealth: null,
  });

  const resolvers = [];
  let activeIds = ['ws_1', 'ws_2'];
  let activeCurrent = 'ws_1';
  const transport = {
    onEvent: () => () => {},
    setActive: async ({ workstreamId }) => { activeCurrent = workstreamId; return { ok: true }; },
    snapshot: ({ workstreamId } = {}) => {
      if (workstreamId === 'ws_race') {
        return new Promise((resolve) => { resolvers.push(resolve); });
      }
      const id = workstreamId ?? activeCurrent;
      return Promise.resolve({ ok: true, snapshot: mkSnap(id, activeIds) });
    },
  };
  const client = new WorkstreamClient({ transport: () => transport, isAvailable: () => true });

  // Concurrent refreshSpace: older slow response must NOT overwrite newer fast response.
  const first = client.refreshSpace('ws_race');
  const second = client.refreshSpace('ws_race');
  assert.equal(resolvers.length, 2);
  resolvers[1]({ ok: true, snapshot: mkSnap('ws_race', ['ws_1', 'ws_2', 'ws_race'], 'NEWER') });
  await second;
  assert.equal(client.getSnapshot().spaces.ws_race.workstreams.find((w) => w.id === 'ws_race').title, 'NEWER');
  resolvers[0]({ ok: true, snapshot: mkSnap('ws_race', ['ws_1', 'ws_2', 'ws_race'], 'STALE') });
  await first;
  assert.equal(client.getSnapshot().spaces.ws_race.workstreams.find((w) => w.id === 'ws_race').title, 'NEWER', 'stale response dropped');

  // Unwatching drops the cached space snapshot; switching prunes unwatched caches; removing a Workstream prunes even watched caches.
  const unwatch = client.watchSpace('ws_2');
  const unwatch2 = client.watchSpace('ws_2');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(client.getSnapshot().spaces.ws_2);
  unwatch();
  // Calling the same disposer twice must be idempotent and never evict the second watcher.
  unwatch();
  assert.ok(client.getSnapshot().spaces.ws_2, 'idempotent unwatch preserves active second watcher');
  unwatch2();
  assert.equal(client.getSnapshot().spaces.ws_2, undefined, 'unwatched space evicted once all watchers release');

  await client.refreshSpace('ws_1');
  assert.ok(client.getSnapshot().spaces.ws_1);
  await client.setActive('ws_2');
  assert.equal(client.getSnapshot().spaces.ws_1, undefined, 'unwatched previous space pruned on switch');

  const keepWatch = client.watchSpace('ws_1');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(client.getSnapshot().spaces.ws_1);
  activeIds = ['ws_2'];
  await client.refresh();
  assert.equal(client.getSnapshot().spaces.ws_1, undefined, 'removed Workstream evicted from spaces cache');
  keepWatch();

  // Round 3: refresh() keeps watched spaces[activeId] in lockstep (never shadowed by stale space),
  // and setActive(ws_b) during an in-flight refresh(ws_a) drops stale ws_a and waits until ws_b lands.
  let versionA = 1;
  let holdWsARefresh = null;
  const raceTransport = {
    onEvent: () => () => {},
    setActive: async () => ({ ok: true }),
    snapshot: ({ workstreamId } = {}) => {
      const id = workstreamId ?? 'ws_a';
      if (id === 'ws_a' && holdWsARefresh === 'ARM') {
        return new Promise((resolve) => {
          holdWsARefresh = () => resolve({ ok: true, snapshot: mkSnap('ws_a', ['ws_a', 'ws_b'], `A-v${versionA}`) });
        });
      }
      return Promise.resolve({
        ok: true,
        snapshot: mkSnap(id, ['ws_a', 'ws_b'], id === 'ws_a' ? `A-v${versionA}` : 'B-v1'),
      });
    },
  };
  const raceClient = new WorkstreamClient({ transport: () => raceTransport, isAvailable: () => true });
  await raceClient.refresh();
  const stopWatchA = raceClient.watchSpace('ws_a');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(raceClient.spaceSnapshot('ws_a').workstreams[0].title, 'A-v1');
  // Mutate ws_a on host and call refresh(): BOTH snapshot and watched spaces['ws_a'] must advance to A-v2.
  versionA = 2;
  await raceClient.refresh();
  assert.equal(raceClient.getSnapshot().snapshot.workstreams[0].title, 'A-v2');
  assert.equal(raceClient.getSnapshot().spaces.ws_a.workstreams[0].title, 'A-v2', 'refresh() syncs watched spaces[activeId]');
  assert.equal(raceClient.spaceSnapshot('ws_a').workstreams[0].title, 'A-v2');

  // Start a slow refresh() for ws_a, then call setActive('ws_b') concurrently.
  holdWsARefresh = 'ARM';
  const slowRefreshA = raceClient.refresh();
  assert.equal(typeof holdWsARefresh, 'function');
  const switchingToB = raceClient.setActive('ws_b');
  // Release the stale ws_a response while setActive('ws_b') is waiting.
  holdWsARefresh();
  await Promise.all([slowRefreshA, switchingToB]);
  assert.equal(raceClient.getSnapshot().snapshot.activeWorkstreamId, 'ws_b', 'setActive(ws_b) awaits actual ws_b snapshot and never flashes stale ws_a');
  stopWatchA();

  // P2-03: ABA probe — slow watchSpace #1 -> unsubscribe -> re-subscribe #2 -> resolve #2 (new) before #1 (old).
  // Global monotonic nextSpaceSeq ensures #1 cannot alias #2's seq and overwrite newer state.
  let abaCall = 0;
  let resolveAbaOld = null;
  let resolveAbaNew = null;
  const abaTransport = {
    onEvent: () => () => {},
    setActive: async () => ({ ok: true }),
    snapshot: ({ workstreamId } = {}) => {
      abaCall += 1;
      const n = abaCall;
      return new Promise((resolve) => {
        if (n === 1) resolveAbaOld = () => resolve({ ok: true, snapshot: mkSnap(workstreamId ?? 'ws_aba', ['ws_aba'], 'OLD-v1') });
        else resolveAbaNew = () => resolve({ ok: true, snapshot: mkSnap(workstreamId ?? 'ws_aba', ['ws_aba'], 'NEW-v2') });
      });
    },
  };
  const abaClient = new WorkstreamClient({ transport: () => abaTransport, isAvailable: () => true });
  const abaUnwatch1 = abaClient.watchSpace('ws_aba');
  assert.equal(typeof resolveAbaOld, 'function');
  abaUnwatch1(); // deletes spaceSeq['ws_aba']
  const abaUnwatch2 = abaClient.watchSpace('ws_aba');
  assert.equal(typeof resolveAbaNew, 'function');
  resolveAbaNew();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(abaClient.getSnapshot().spaces.ws_aba.workstreams[0].title, 'NEW-v2');
  resolveAbaOld();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(abaClient.getSnapshot().spaces.ws_aba.workstreams[0].title, 'NEW-v2', 'P2-03: stale pre-unwatch response must never overwrite newer re-subscribed snapshot');
  abaUnwatch2();

  // An obsolete rollback response is an error, not a permanent switch to a second backend.
  let disabledCalls = 0;
  const disabledTransport = {
    onEvent: () => () => {},
    setActive: async () => ({ ok: false, disabled: true, error: 'Workstreams 已关闭' }),
    snapshot: async () => {
      disabledCalls += 1;
      return { ok: false, disabled: true, error: 'Workstreams 已关闭' };
    },
  };
  const disabledClient = new WorkstreamClient({ transport: () => disabledTransport, isAvailable: () => true });
  await disabledClient.refresh();
  assert.equal(disabledClient.getSnapshot().loaded, true);
  assert.equal(disabledClient.getSnapshot().available, false);
  assert.equal(disabledClient.getSnapshot().error, 'Workstreams 已关闭');
  assert.equal(disabledCalls, 1);
  // Both refresh and watch must retry the only backend.
  await disabledClient.refresh();
  const unwatchDisabled = disabledClient.watchSpace('ws_any');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(disabledCalls, 3);
  unwatchDisabled();
});

test('B1: WorkstreamClient fetches one snapshot per relevant push and patches other Workstreams from the push itself', async () => {
  const transportOut = ts.transpileModule(readFileSync(new URL('../src/lib/workstream-transport.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  writeFileSync(join(dir, 'workstream-transport.mjs'), transportOut, 'utf8');
  const clientOut = ts.transpileModule(readFileSync(new URL('../src/lib/workstream-client.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
    .replace(/import\s+\{\s*createContext\s*\}\s+from\s+'react';/, 'const createContext = (value) => ({ _default: value });')
    .replace(/from '\.\/workstream-transport'/g, "from './workstream-transport.mjs'");
  writeFileSync(join(dir, 'workstream-client-b1.mjs'), clientOut, 'utf8');
  const { WorkstreamClient } = await import(pathToFileURL(join(dir, 'workstream-client-b1.mjs')).href);

  const ids = ['ws_a', 'ws_b', 'ws_c'];
  const counts = (inProgress = 0, readOnly = false) => ({ inProgress, inReview: 0, pendingAsks: 0, waitingOnYou: 0, readOnly });
  const host = { summaries: Object.fromEntries(ids.map((id) => [id, counts()])) };
  const record = (id, title = id) => ({ id, title, updatedAt: '2026-12-01T00:00:00.000Z', repos: [] });
  const snap = (active) => ({
    workstreams: ids.map((id) => record(id)), activeWorkstreamId: active, defaultWorkstreamId: 'ws_a', summaries: { ...host.summaries },
    tasks: [], unreadableTasks: [], agents: [], askUserQueue: [], docs: [], docComments: [], swarms: {}, permissionRequests: [],
    orchestratorSessionId: null, readOnly: false, persistenceHealth: null,
  });
  let listener = null;
  let hold = null;
  const calls = [];
  const transport = {
    onEvent: (cb) => { listener = cb; return () => { listener = null; }; },
    setActive: async () => ({ ok: true }),
    snapshot: ({ workstreamId } = {}) => {
      calls.push(workstreamId ?? null);
      const result = { ok: true, snapshot: snap(workstreamId ?? 'ws_a') };
      if (hold === 'ARM') return new Promise((resolve) => { hold = () => resolve(result); });
      return Promise.resolve(result);
    },
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const settle = () => wait(140);
  const client = new WorkstreamClient({ transport: () => transport, isAvailable: () => true });
  const off = client.subscribe(() => {});
  await settle();
  const unwatchA = client.watchSpace('ws_a');
  await settle();
  calls.length = 0;
  const push = (workstreamId, reasons, extra = {}) => listener({ workstreamId, reason: reasons.at(-1), reasons, workstream: record(workstreamId), summary: counts(), ...extra });

  // The active and watched Workstream: one snapshot, never a second one for its space.
  push('ws_a', ['state']);
  push('ws_a', ['board:event']);
  await settle();
  assert.deepEqual(calls, ['ws_a'], 'active + watched collapse into a single refresh');
  assert.equal(client.getSnapshot().spaces.ws_a, client.getSnapshot().snapshot, 'the watched space follows the active snapshot');

  // Another Workstream nobody shows: no snapshot at all, its list entry and counters are patched.
  calls.length = 0;
  push('ws_b', ['task:updated', 'board:event'], { workstream: record('ws_b', 'B renamed'), summary: counts(3) });
  await settle();
  assert.deepEqual(calls, [], 'a non-active, unwatched Workstream never costs a full snapshot');
  assert.equal(client.getSnapshot().snapshot.summaries.ws_b.inProgress, 3);
  assert.equal(client.getSnapshot().snapshot.workstreams.find((w) => w.id === 'ws_b').title, 'B renamed');
  assert.equal(client.getSnapshot().spaces.ws_a.summaries.ws_b.inProgress, 3, 'cached spaces see the counters too');

  // List-level changes, pushes without a record (older host / deleted) and a read-only flip refresh once.
  for (const event of [
    { workstreamId: 'ws_c', reason: 'workstream:created', reasons: ['workstream:created'], workstream: record('ws_c'), summary: counts() },
    { workstreamId: 'ws_c', reason: 'state' },
    { workstreamId: 'ws_c', reason: 'state', reasons: ['state'], workstream: record('ws_c'), summary: counts(0, true) },
  ]) {
    calls.length = 0;
    listener(event);
    await settle();
    assert.deepEqual(calls, ['ws_a'], JSON.stringify(event));
  }

  // A watched, non-active Workstream refreshes its own space only.
  const unwatchB = client.watchSpace('ws_b');
  await settle();
  calls.length = 0;
  push('ws_b', ['state'], { summary: counts(4) });
  await settle();
  assert.deepEqual(calls, ['ws_b']);
  assert.equal(client.getSnapshot().snapshot.summaries.ws_b.inProgress, 4);
  unwatchB();

  // A snapshot requested before a push never rolls that Workstream's counters back.
  hold = 'ARM';
  const inflight = client.refresh();
  push('ws_c', ['task:created'], { summary: counts(9) });
  assert.equal(client.getSnapshot().snapshot.summaries.ws_c.inProgress, 9);
  hold();
  hold = null;
  await inflight;
  assert.equal(client.getSnapshot().snapshot.summaries.ws_c.inProgress, 9, 'the stale response is patched with the newer push');
  host.summaries.ws_c = counts(9);
  await client.refresh();
  host.summaries.ws_c = counts(1);
  await client.refresh();
  assert.equal(client.getSnapshot().snapshot.summaries.ws_c.inProgress, 1, 'a later snapshot is authoritative again');
  unwatchA();
  off();
});

const agents = [
  { id: 'wsa_orc', handle: 'orchestrator', title: 'Orchestrator', role: 'orchestrator', cliId: 'codex' },
  { id: 'wsa_ui', handle: 'ui-dev', title: 'Sidebar redesign', role: 'task-agent', cliId: 'claude' },
  { id: 'wsa_same', handle: 'reviewer', title: 'reviewer', role: 'task-agent', cliId: 'codex' },
];
const msgCtx = { workstreamTitle: 'Core Development Partner', agents };
const toolItem = (tool, args, extra = {}) => ({ kind: 'tool_call', tool, args: JSON.stringify(args), output: '', error: null, status: 'completed', ...extra });

test('message cards: recognizes SendMessage / SpawnAgent under every MCP name and nothing else', () => {
  for (const name of ['SendMessage', 'mcp__aha__SendMessage', 'aha-workstream.SendMessage']) assert.equal(m.workstreamMessageToolName(name), 'SendMessage');
  for (const name of ['SpawnAgent', 'mcp__aha__SpawnAgent']) assert.equal(m.workstreamMessageToolName(name), 'SpawnAgent');
  assert.equal(m.isWorkstreamMessageToolItem({ kind: 'tool_call', tool: 'mcp__aha__SendMessage' }), true);
  assert.equal(m.isWorkstreamMessageToolItem({ kind: 'command', tool: 'SendMessage' }), false);
  assert.equal(m.isWorkstreamMessageToolItem({ kind: 'tool_call', tool: 'mcp__aha__CreateTask' }), false);
  assert.equal(m.isWorkstreamCardToolItem({ kind: 'tool_call', tool: 'CreateTask' }), true);
  assert.equal(m.isWorkstreamCardToolItem({ kind: 'tool_call', tool: 'read_board' }), false);
  assert.equal(m.parseMessageToolCard({ kind: 'tool_call', tool: 'UpdateTask', args: '{}' }), null);
});

test('message cards: SendMessage back to the orchestrator uses the Workstream title and keeps Markdown', () => {
  const message = '**Done** — see [notes](document://reviews/a.md)\n\n- item 1\n- item 2';
  const card = m.parseMessageToolCard(toolItem('mcp__aha__SendMessage', { sessionId: 'orchestrator', message }), msgCtx);
  assert.equal(card.verb, '回传消息给');
  assert.deepEqual([card.target.kind, card.target.label, card.target.agentId], ['orchestrator', 'Core Development Partner', null]);
  assert.equal(card.body, message);
  assert.equal(card.running, false);
  assert.equal(card.error, null);
  const bare = m.parseMessageToolCard(toolItem('SendMessage', { sessionId: '@orchestrator', message: 'hi' }), {});
  assert.equal(bare.target.label, 'Orchestrator');
});

test('message cards: SendMessage to a sub-agent resolves title, id and the task hand-over', () => {
  const byHandle = m.parseMessageToolCard(toolItem('SendMessage', { sessionId: '@UI-Dev', message: 'Fix the pill', taskId: 'TASK-13' }), msgCtx);
  assert.equal(byHandle.verb, '发送消息给');
  assert.deepEqual([byHandle.target.kind, byHandle.target.label, byHandle.target.agentId, byHandle.taskId], ['agent', 'Sidebar redesign', 'wsa_ui', 'TASK-13']);
  const byId = m.parseMessageToolCard(toolItem('SendMessage', { sessionId: 'wsa_same', message: 'x' }), msgCtx);
  assert.equal(byId.target.label, '@reviewer');
  const unknown = m.parseMessageToolCard(toolItem('SendMessage', { sessionId: 'ghost', message: 'x' }), msgCtx);
  assert.deepEqual([unknown.target.label, unknown.target.agentId], ['@ghost', null]);
});

test('message cards: SpawnAgent shows the brief, CLI / read-only meta, task and running / error states', () => {
  const output = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ agentId: 'wsa_new', handle: 'auditor', cliId: 'claude', readOnly: true, taskId: 'TASK-4' }) }] });
  const card = m.parseMessageToolCard(toolItem('mcp__aha__SpawnAgent', { handle: 'auditor', title: 'Security audit', brief: '## Goal\nAudit it', readOnly: true }, { output }), msgCtx);
  assert.equal(card.verb, '启动并派发给');
  assert.deepEqual([card.target.label, card.target.agentId, card.taskId], ['Security audit', 'wsa_new', 'TASK-4']);
  assert.deepEqual(card.meta, ['claude', '只读']);
  assert.equal(card.body, '## Goal\nAudit it');
  const writable = m.parseMessageToolCard(toolItem('SpawnAgent', { handle: 'auditor', brief: 'b', readOnly: true }, { output: JSON.stringify({ handle: 'auditor', cliId: 'grok', readOnly: false }) }), msgCtx);
  assert.deepEqual(writable.meta, ['grok'], 'the host could not make it read-only');
  const running = m.parseMessageToolCard(toolItem('SpawnAgent', { handle: 'x', brief: 'b' }, { status: 'running' }), msgCtx);
  assert.equal(running.running, true);
  assert.equal(running.target.label, '@x');
  const failed = m.parseMessageToolCard(toolItem('SendMessage', { sessionId: 'ui-dev', message: 'm' }, { output: JSON.stringify({ ok: false, error: '@ui-dev 正在归档' }) }), msgCtx);
  assert.equal(failed.error, '@ui-dev 正在归档');
  const thrown = m.parseMessageToolCard(toolItem('SendMessage', { sessionId: 'ui-dev', message: 'm' }, { status: 'failed', error: 'permission_denied' }), msgCtx);
  assert.equal(thrown.error, 'permission_denied');
});

test('received messages: sub-agent turn prompts and Orchestrator wakes become message cards', () => {
  assert.deepEqual(m.parseIncomingAgentMessages('[from @orchestrator] [task TASK-3: Write docs] Please **start**'), [
    { from: 'orchestrator', taskId: 'TASK-3', taskTitle: 'Write docs', body: 'Please **start**' },
  ]);
  const batch = m.parseIncomingAgentMessages('(1) [from @orchestrator] first\nline\n\n(2) [from @user] second');
  assert.deepEqual(batch.map((x) => [x.from, x.body]), [['orchestrator', 'first\nline'], ['user', 'second']]);
  assert.equal(m.parseIncomingAgentMessages('请修一下这个 bug'), null);
  assert.equal(m.parseIncomingAgentMessages('[permission granted] 人已放行一次'), null);
  assert.equal(m.resolveMessageParty('user', msgCtx).kind, 'person');

  const wake = [
    '[AhaStudio system wake-up — not a message from the user.]',
    '[Workstream Core Development Partner · system wake]',
    '- [P1][agent-message] @ui-dev（TASK-13）：Done.',
    '- bullet in body',
    '- [P2][task-in-review] TASK-9 待审阅',
    '- …另有 2 条更新在排队，会在下一次唤醒送达。',
    '',
    'Act on what concerns you with the Workstream tools, then give the person a one-line status here.',
  ].join('\n');
  const parsed = m.parseWorkstreamWake(wake);
  assert.equal(parsed.title, 'Core Development Partner');
  assert.deepEqual(parsed.events.map((e) => [e.priority, e.kind]), [['P1', 'agent-message'], ['P2', 'task-in-review']]);
  assert.equal(parsed.events[0].text, '@ui-dev（TASK-13）：Done.\n- bullet in body');
  assert.deepEqual(parsed.notes, ['…另有 2 条更新在排队，会在下一次唤醒送达。']);
  assert.deepEqual(m.parseAgentMessageEvent(parsed.events[0].text), { from: 'ui-dev', taskId: 'TASK-13', taskTitle: null, body: 'Done.\n- bullet in body' });
  assert.equal(m.parseAgentMessageEvent('TASK-9 待审阅'), null);
  assert.equal(m.parseWorkstreamWake('Worker news: done'), null);
  // U3: a plain conversation coordinating a Swarm gets the same wake format from the shared queue.
  const swarmWake = m.parseWorkstreamWake([
    '[Swarm login refactor · system wake]',
    '- [P1][swarm-post] #4 [main] @writer: [done] tests pass',
    '',
    'Act on what concerns you with the Swarm tools, then give the person a one-line status here.',
  ].join('\n'));
  assert.equal(swarmWake.title, 'login refactor');
  assert.deepEqual(swarmWake.events.map((e) => [e.kind, e.text]), [['swarm-post', '#4 [main] @writer: [done] tests pass']]);
  assert.deepEqual(swarmWake.notes, []);
  // The footer the host writes today is an instruction too, never part of the last event.
  for (const scope of ['Workstream', 'Swarm']) {
    const current = m.parseWorkstreamWake(formatSystemWake('Core', [{ priority: 'P1', kind: 'notice', text: 'news' }], 0, { scope }));
    assert.deepEqual([current.events.map((e) => e.text), current.notes], [['news'], []]);
  }
});

test('system wake: one summary line with senders, flat rows, raw fallback for other wakes', () => {
  const wake = [
    '[Workstream Core · system wake]',
    '- [P1][agent-message] @ui-dev（TASK-13）：Done.',
    '- bullet in body',
    '- [P1][agent-message] @api（TASK-2）：Merged.',
    '- [P1][agent-message] @ui-dev：One more thing.',
    '- [P1][notice] @db 的消息没有送达，消息仍在排队。',
    '- [P2][task-in-review] TASK-9 待审阅',
    '- …另有 2 条更新在排队，会在下一次唤醒送达。',
    '',
    'Act on what concerns you with the Workstream tools, then give the person a one-line status here.',
  ].join('\n');
  const view = m.describeSystemWake(wake);
  assert.equal(view.summary, '3 条消息（@ui-dev、@api） · 1 条提示 · 1 个任务待验收');
  assert.deepEqual(view.rows.map((row) => [row.label, row.message?.from ?? null, row.head, row.detail]), [
    ['消息', 'ui-dev', 'Done.', 'Done.\n- bullet in body'],
    ['消息', 'api', 'Merged.', ''],
    ['消息', 'ui-dev', 'One more thing.', ''],
    ['提示', null, '@db 的消息没有送达，消息仍在排队。', ''],
    ['待验收', null, 'TASK-9 待审阅', ''],
  ]);
  assert.deepEqual(view.notes, ['…另有 2 条更新在排队，会在下一次唤醒送达。']);
  assert.equal(view.body, null);

  const other = m.describeSystemWake('## Worker news\n@a finished TASK-1.');
  assert.deepEqual([other.summary, other.rows.length, other.body], ['Worker news', 0, '## Worker news\n@a finished TASK-1.']);
});

test('sidebar: relative age, Orchestrator de-duplication and flat Workstream rows', () => {
  const now = Date.parse('2026-12-09T12:00:00.000Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  assert.equal(m.formatRelativeTime(ago(20_000), now), '刚刚');
  assert.equal(m.formatRelativeTime(ago(35 * 60_000), now), '35m');
  assert.equal(m.formatRelativeTime(ago(2 * 3_600_000), now), '2h');
  assert.equal(m.formatRelativeTime(ago(3 * 86_400_000), now), '3d');
  assert.equal(m.formatRelativeTime(ago(15 * 86_400_000), now), '2w');
  assert.equal(m.formatRelativeTime(ago(800 * 86_400_000), now), '2y');
  assert.equal(m.formatRelativeTime(new Date(now + 60_000).toISOString(), now), '刚刚');
  assert.equal(m.formatRelativeTime('nope', now), '');
  assert.equal(m.formatRelativeTime(null, now), '');

  const sessions = [
    { id: 's-orc-1', sessionRole: 'orchestrator', workstreamId: 'ws_1', status: 'running', provider: 'codex' },
    { id: 's-orc-2', sessionRole: 'orchestrator', workstreamId: 'ws_2', status: 'idle', provider: 'claude' },
    { id: 's-plain', sessionRole: null, status: 'idle' },
  ];
  const ids = m.orchestratorSessionIds(sessions);
  assert.deepEqual([...ids], ['s-orc-1', 's-orc-2']);
  const lineage = [
    { win: { id: 'w1', type: 'agent-session', workerId: 's-orc-1' }, depth: 0 },
    { win: { id: 'w2', type: 'agent-session', workerId: 's-plain' }, depth: 0 },
    { win: { id: 'w3', type: 'terminal' }, depth: 0 },
    { win: { id: 'w4', type: 'file', workerId: 's-orc-2' }, depth: 0 },
  ];
  assert.deepEqual(m.filterNonOrchestratorLineage(lineage, ids).map((i) => i.win.id), ['w2', 'w3', 'w4']);
  assert.equal(m.filterNonOrchestratorLineage(lineage, new Set()).length, 4);

  const ws = (id, title, extra = {}) => ({ id, title, status: 'active', repos: [{}], orchestratorAgentId: `orc_${id}`, updatedAt: ago(35 * 60_000), ...extra });
  const snapshot = {
    workstreams: [ws('ws_1', 'Core Development Partner'), ws('ws_2', 'Docs', { repos: [] }), ws('ws_3', 'Old', { status: 'archived' })],
    summaries: { ws_1: { pendingAsks: 1, waitingOnYou: 2 }, ws_2: { pendingAsks: 0, waitingOnYou: 0 } },
    activeWorkstreamId: 'ws_1',
    agents: [],
    orchestratorSessionId: 's-orc-1',
  };
  const rows = m.sidebarWorkstreamRows(snapshot, sessions, { activeSessionId: 's-orc-2', now });
  assert.deepEqual(rows.map((r) => [r.id, r.attention, r.live, r.current, r.active, r.sessionId, r.cliId, r.age]), [
    ['ws_1', 3, true, false, true, 's-orc-1', 'codex', '35m'],
    ['ws_2', 0, false, true, false, 's-orc-2', 'claude', '35m'],
  ]);
  assert.equal(rows[0].tooltip, 'Core Development Partner · 1 个仓库');
  assert.equal(rows[1].tooltip, 'Docs · 未绑定仓库');
  assert.deepEqual(m.sidebarWorkstreamRows(snapshot, sessions, { query: 'core', now }).map((r) => r.id), ['ws_1']);
  assert.deepEqual(m.sidebarWorkstreamRows(snapshot, sessions, { query: 'zzz', now }), []);
});

test('Workstream lifecycle menu: built-in default and read-only Workstreams cannot be archived or deleted', () => {
  assert.equal(m.workstreamLifecycleActions({ isDefault: false, status: 'active' }, { readOnly: false }).canDelete, true);
  assert.equal(m.workstreamLifecycleActions({ isDefault: true, status: 'active' }, { readOnly: false }).reason, '默认 Workstream 不能归档或删除');
  assert.equal(m.workstreamLifecycleActions({ isDefault: false, status: 'active' }, { readOnly: true }).canRename, false);
  assert.deepEqual(m.dirtyWorktreeRefusal({ ok: false, data: { reason: 'dirty_worktrees', paths: ['/w'] } }), { count: 1, paths: ['/w'] });
});

// TASK-4: sub-agent AskUser cards, detailedContext, RequestAttention list, heading slug parity ------

const panel = await import(emit('workstream-panel-model'));
const headingsHost = await import('../dist-electron/workstream/workstream-headings.js');

const agentsFixture = [
  { id: 'wsa_orch', role: 'orchestrator', handle: 'orchestrator', title: 'Orchestrator', taskId: null },
  { id: 'wsa_dev', role: 'task-agent', handle: 'dev', title: '后端', taskId: 'TASK-2' },
  { id: 'wsa_gone', role: 'task-agent', handle: 'gone', title: '旧', taskId: 'TASK-5', archived: 'computer-deleted' },
  { id: 'wsa_ro', role: 'task-agent', handle: 'ro', title: '只读', taskId: 'TASK-6', readOnly: true },
];

test('TASK-4 AskUser card: @handle badge and routing text for task agent cards, Orchestrator cards unchanged', () => {
  assert.deepEqual(m.askCardAsker({ askedByAgentId: 'wsa_orch', taskId: null }, agentsFixture), { kind: 'orchestrator' });
  assert.deepEqual(m.askCardAsker({ askedByAgentId: 'wsa_unknown', taskId: null }, agentsFixture), { kind: 'orchestrator' });
  const dev = m.askCardAsker({ askedByAgentId: 'wsa_dev', taskId: 'TASK-3' }, agentsFixture);
  assert.deepEqual(dev, { kind: 'agent', agentId: 'wsa_dev', handle: 'dev', title: '后端', taskId: 'TASK-3', fallback: false });
  assert.equal(m.askCardAsker({ askedByAgentId: 'wsa_dev', taskId: null }, agentsFixture).taskId, 'TASK-2');
  assert.equal(m.askCardAsker({ askedByAgentId: 'wsa_ro', taskId: null }, agentsFixture).fallback, false, 'a read-only agent still takes messages');
  const gone = m.askCardAsker({ askedByAgentId: 'wsa_gone', taskId: null }, agentsFixture);
  assert.equal(gone.fallback, true);

  assert.equal(m.askCardHint({ kind: 'orchestrator' }), 'Orchestrator 不会等你，答复后立刻收到');
  assert.equal(m.askCardHint(dev), '@dev 在等你拍板，答复直接送达它');
  assert.equal(m.askCardHint(gone), '@gone 已无法接收，答复会转交 Orchestrator');
  assert.equal(m.askCardNotice({ kind: 'orchestrator' }, false), '已答复，Orchestrator 会立即收到');
  assert.equal(m.askCardNotice({ kind: 'orchestrator' }, true), '已跳过，Orchestrator 会按自己的判断推进');
  assert.equal(m.askCardNotice(dev, false), '已答复，@dev 会立即收到');
  assert.equal(m.askCardNotice(dev, true), '已跳过，@dev 会按自己的判断推进');
  assert.equal(m.askCardNotice(gone, false), '已答复，Orchestrator 会立即收到');
});

test('TASK-4 AskUser detailedContext: collapsed by default with 查看/收起 labels; blank or missing hides the toggle', () => {
  assert.equal(m.askDetailToggleLabel(false), '查看详细说明');
  assert.equal(m.askDetailToggleLabel(true), '收起详细说明');
  assert.equal(m.hasAskDetailedContext({ detailedContext: '## 背景\n\n说明' }), true);
  assert.equal(m.hasAskDetailedContext({ detailedContext: '  \n' }), false);
  assert.equal(m.hasAskDetailedContext({}), false, 'legacy cards have no detailedContext');
  // A legacy card still builds answers exactly as before.
  const legacy = { questions: [{ header: '方案', question: '选哪个？', multiSelect: false, options: [{ label: 'A', description: '' }] }] };
  assert.deepEqual(m.buildAskAnswers(legacy, { picked: { 0: ['A'] }, custom: {} }), { 0: { selectedLabels: ['A'] } });
});

test('TASK-4 RequestAttention list: attention-channel ask-user events only, newest first, document:// target parsed', () => {
  const ev = (seq, extra) => ({ seq, workstreamId: 'ws_1', kind: 'ask-user', taskId: null, swarmSessionId: null, channel: 'attention', from: 'orchestrator', summary: 'n', refs: [], createdAt: `2026-12-06T10:0${seq}:00.000Z`, ...extra });
  const events = [
    ev(1, { summary: '看计划', refs: [{ type: 'doc', value: 'document://specs/plan.md#data-migration-2' }] }),
    ev(2, { channel: 'general', summary: 'AskUser 卡片', refs: [] }),
    ev(3, { from: 'dev', taskId: 'TASK-2', summary: '报告写好了', refs: [{ type: 'doc', value: 'document://reports/%E6%8A%A5%E5%91%8A.md' }] }),
    ev(4, { kind: 'agent-message', refs: [{ type: 'doc', value: 'document://x.md' }] }),
    ev(5, { refs: [{ type: 'doc', value: 'document://../escape.md' }] }),
  ];
  const list = m.attentionRequests(events);
  assert.deepEqual(list.map((r) => [r.seq, r.fromLabel, r.note, r.path, r.heading, r.taskId]), [
    [3, '@dev', '报告写好了', 'reports/报告.md', null, 'TASK-2'],
    [1, 'Orchestrator', '看计划', 'specs/plan.md', 'data-migration-2', null],
  ]);
  // Board doc refs may be plain paths or document:// links.
  assert.deepEqual(m.docRefTarget('docs/env.md'), { path: 'docs/env.md', heading: null });
  assert.deepEqual(m.docRefTarget('document://docs/env.md#windows'), { path: 'docs/env.md', heading: 'windows' });
  assert.equal(m.docRefTarget('document://../x.md'), null);
});

test('TASK-4 heading slugs: the host and the Docs tab agree, including -2/-3 repeats', () => {
  const markdown = [
    '# 迁移计划', '', '## Data migration', 'a', '## Data migration', 'b', '## Data migration', 'c',
    '## Data migration 2', '', '```', '# not a heading', '```', '', 'Setext *Title*', '---', '',
    '### [链接](https://x.test) `code`', '#### §5.2.2 上下文 轻量护栏!', '',
  ].join('\n');
  const host = headingsHost.extractMarkdownHeadings(markdown);
  assert.deepEqual(host.map((h) => h.slug), ['迁移计划', 'data-migration', 'data-migration-2', 'data-migration-3', 'data-migration-2-2', 'setext-title', '链接-code', '522-上下文-轻量护栏']);
  // What the Docs tab sees: the rendered heading texts, in document order.
  const rendered = host.map((h) => h.text);
  assert.deepEqual(panel.dedupeHeadingSlugs(rendered.map(panel.slugifyHeading)), host.map((h) => h.slug));
  for (const [index, heading] of host.entries()) {
    assert.equal(panel.slugifyHeading(heading.text), headingsHost.slugifyHeading(heading.text));
    assert.equal(panel.matchHeadingAnchor(rendered, heading.slug), index, `#${heading.slug} scrolls to heading ${index}`);
  }
  assert.deepEqual(headingsHost.dedupeHeadingSlugs(['a', 'a', 'a-2', '', 'a']), panel.dedupeHeadingSlugs(['a', 'a', 'a-2', '', 'a']));
  assert.deepEqual(panel.dedupeHeadingSlugs(['a', 'a', 'a-2', '', 'a']), ['a', 'a-2', 'a-2-2', '', 'a-3']);
  // Typed anchors keep working as before.
  assert.equal(panel.matchHeadingAnchor(rendered, 'Data Migration'), 1);
  assert.equal(panel.matchHeadingAnchor(rendered, 'setext'), 5);
  assert.equal(panel.matchHeadingAnchor(rendered, 'nope'), -1);
});
