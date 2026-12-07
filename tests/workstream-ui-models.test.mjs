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

test('sidebar: Workstream folders follow its repos; the default one keeps unowned legacy folders; the legacy import is read-only and idempotent', () => {
  const ws = (id, repos, isDefault = false) => ({ id, title: id, isDefault, repos: repos.map((rootPath, i) => ({ repoId: `r${i}`, label: 'r', rootPath, defaultBranch: 'main', hostId: 'local', addedAt: '' })) });
  const core = ws('ws_core', ['C:\\code\\app', 'C:\\code\\docs']);
  const uncategorized = ws('ws_default', ['C:\\code\\old'], true);
  const all = [core, uncategorized];
  const folders = ['C:\\code\\app\\packages\\ui', 'C:\\code\\scratch', 'c:/code/APP', 'C:\\code\\old'];
  assert.deepEqual(m.workstreamFolders(folders, core, all), ['C:\\code\\app', 'C:\\code\\docs', 'C:\\code\\app\\packages\\ui']);
  assert.deepEqual(m.workstreamFolders(folders, uncategorized, all), ['C:\\code\\old', 'C:\\code\\scratch']);
  assert.deepEqual(m.workstreamFolders(folders, null, all), folders);

  const raw = JSON.stringify(['C:\\code\\old', 'c:\\code\\OLD', 'relative/path', 42, '/home/me/repo', 'C:\\code\\new']);
  const legacy = m.readLegacyDirectories(raw);
  assert.deepEqual(legacy, ['C:\\code\\old', '/home/me/repo', 'C:\\code\\new']);
  assert.deepEqual(m.readLegacyDirectories('not json'), []);
  assert.deepEqual(m.planLegacyImport(legacy, uncategorized), ['/home/me/repo', 'C:\\code\\new'], 'already-bound folders are skipped');
  assert.deepEqual(m.planLegacyImport(legacy, null), []);
  assert.equal(raw, JSON.stringify(['C:\\code\\old', 'c:\\code\\OLD', 'relative/path', 42, '/home/me/repo', 'C:\\code\\new']), 'the stored list is never rewritten');
  assert.equal(m.LEGACY_DIRECTORIES_KEY, 'aha.terminal.directories');
});


test('W2a.1: nested Swarm dock resolution, batched legacy import and platform-aware path comparison', () => {
  assert.equal(m.activeNestedSwarmId({ sw_a: { phase: 'executing' }, sw_b: { phase: 'completed' } }), 'sw_a');
  assert.equal(m.activeNestedSwarmId({ sw_a: { phase: 'scoping' }, sw_b: { phase: 'executing' } }), null, 'two live Swarms: no guess');
  assert.equal(m.activeNestedSwarmId(null), null);
  const many = Array.from({ length: 120 }, (_, i) => `/home/me/repo${i}`);
  assert.deepEqual(m.legacyImportBatches(many).map((b) => b.length), [50, 50, 20], 'no folder is cut off by the per-call cap');
  assert.equal(m.normPath('C:\\Code\\App\\'), 'c:/code/app');
  assert.equal(m.normPath('/home/Me/Repo'), '/home/Me/Repo', 'POSIX paths keep their case');
  assert.deepEqual(m.readLegacyDirectories(JSON.stringify(['/home/me/Repo', '/home/me/repo'])), ['/home/me/Repo', '/home/me/repo'], 'distinct POSIX folders stay distinct');
});

test('W2b N-4 & N-6: legacy import auto-attempt guard and WorkstreamClient refreshSpace ordering + cache cleanup', async () => {
  assert.equal(m.shouldAutoAttemptLegacyImport({
    hasDefaultWorkstream: true, readOnly: false, inFlight: false, attemptedThisLaunch: false, markerPresent: false,
  }), true);
  assert.equal(m.shouldAutoAttemptLegacyImport({
    hasDefaultWorkstream: true, readOnly: false, inFlight: false, attemptedThisLaunch: true, markerPresent: false,
  }), false, 'a failed first attempt never auto-loops in the same launch');
  assert.equal(m.shouldAutoAttemptLegacyImport({
    hasDefaultWorkstream: true, readOnly: true, inFlight: false, attemptedThisLaunch: false, markerPresent: false,
  }), false);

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
    automations: [],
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

  // P2-07: when host answers `{ ok: false, disabled: true }` (workstreamsEnabled === false), client cleanly disables with zero retries/errors.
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
  assert.equal(disabledClient.getSnapshot().error, null);
  assert.equal(disabledCalls, 1);
  // Subsequent refresh() / watchSpace() must not invoke snapshot again.
  await disabledClient.refresh();
  const unwatchDisabled = disabledClient.watchSpace('ws_any');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(disabledCalls, 1, 'P2-07: no extra snapshot IPC calls after host reports disabled');
  unwatchDisabled();
});
