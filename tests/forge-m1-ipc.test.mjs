import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ipcMain } from 'electron';
import ts from 'typescript';
import { ForgeError } from '../dist-electron/forge/forge-types.js';
import { registerForgeIpc } from '../dist-electron/ipc/forge.js';

const MAIN = 1;
const SETTINGS = 2;
const HOST = 'github.com';

function setup(t, overrides = {}) {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  ipcMain.removeHandler ??= () => {};
  t.mock.method(ipcMain, 'removeHandler', channel => handlers.delete(channel));
  const calls = [];
  const record = (name, value) => async (...args) => { calls.push([name, ...args]); return value; };
  let announced = 0;
  const dispose = registerForgeIpc({
    service: {
      hostStatus: record('hostStatus', { host: HOST }),
      saveToken: record('saveToken', { host: HOST, login: 'octo', source: 'app' }),
      deleteToken: record('deleteToken'),
      branchStatus: record('branchStatus', { kind: 'no-remote' }),
      pullRequests: record('pullRequests', { sections: {}, incomplete: false }),
      pullRequest: record('pullRequest', { summary: 'summary' }),
      pullRequestFiles: record('pullRequestFiles', { files: [], more: false }),
      issues: record('issues', { sections: {}, incomplete: false }),
      issue: record('issue', { number: 7 }),
      issuePrompt: record('issuePrompt', { issue: { number: 7 }, prompt: { text: 'notes', included: 1, total: 1, notes: [] } }),
      fixPrompt: record('fixPrompt', { text: '', included: 0, total: 0, notes: [] }),
      pushState: record('pushState', { kind: 'up-to-date', uncommitted: 0 }),
      pushFixes: record('pushFixes'),
      ...overrides,
    },
    watch: {
      view: owner => { calls.push(['view', owner]); }, snapshot: () => ({}), seen: pullRequest => { calls.push(['seen', pullRequest]); },
      linkByNumber: record('linkByNumber'), unlink: record('unlink'), nudge: () => { calls.push(['nudge']); },
    },
    places: record('places', []),
    fixSource: async owner => ({ cwd: owner }),
    openCheckout: record('openCheckout', { cwd: 'C:/wt', created: true }),
    repositories: record('repositories', []),
    openIssueCheckout: record('openIssueCheckout', { cwd: 'C:/wt', created: true }),
    issueLinks: { add: record('addIssue'), ownersOf: () => ['session:a', 'session:gone'] },
    exists: owner => owner !== 'session:gone',
    importTask: record('importTask', { taskId: 'TASK-1', created: true, note: null }),
    redact: text => text,
    isMainWindow: id => id === MAIN,
    isAppWindow: id => id === MAIN || id === SETTINGS,
    credentialsChanged: () => { announced += 1; },
  });
  const frame = {};
  const invoke = (channel, input, { id = MAIN, senderFrame = frame } = {}) =>
    handlers.get(channel)({ sender: { id, mainFrame: frame }, senderFrame }, input);
  return { handlers, calls, invoke, dispose, announced: () => announced };
}

test('the settings window manages the token, only the main window reads a branch', async t => {
  const { invoke, calls } = setup(t);
  assert.equal((await invoke('forge:host-status', { host: HOST }, { id: SETTINGS })).ok, true);
  assert.equal((await invoke('forge:save-token', { host: HOST, token: 'x' }, { id: SETTINGS })).ok, true);
  assert.equal((await invoke('forge:branch-status', { cwd: 'C:/repo' })).ok, true);
  const before = calls.length;
  const refused = [
    await invoke('forge:branch-status', { cwd: 'C:/repo' }, { id: SETTINGS }),
    await invoke('forge:save-token', { host: HOST, token: 'x' }, { id: 9 }),
    await invoke('forge:host-status', { host: HOST }, { senderFrame: {} }),
  ];
  for (const reply of refused) assert.equal(reply.failure.code, 'forbidden');
  assert.equal(calls.length, before);
});

test('malformed input never reaches the service', async t => {
  const { invoke, calls } = setup(t);
  for (const [channel, input] of [
    ['forge:host-status', undefined], ['forge:host-status', { host: 1 }],
    ['forge:save-token', { host: HOST, token: 'x', extra: true }], ['forge:save-token', { host: HOST, token: 'x'.repeat(5000) }],
    ['forge:branch-status', { cwd: '' }],
  ]) assert.equal((await invoke(channel, input)).ok, false);
  assert.deepEqual(calls, []);
});

test('pull requests are read by the main window only, with a repository name that stays one path segment each', async t => {
  const { invoke, calls } = setup(t);
  const list = { sections: ['mine', 'team'], text: '', state: 'open' };
  const page = { repo: 'octo/demo.js', number: 7, page: 1 };
  assert.equal((await invoke('forge:pull-requests', list)).ok, true);
  assert.equal((await invoke('forge:pull-requests', { ...list, sections: ['mine'], cursor: 'next' })).ok, true);
  assert.equal((await invoke('forge:pull-request', { repo: 'octo/.github', number: 7 })).ok, true);
  assert.equal((await invoke('forge:pull-request-files', page)).ok, true);
  assert.deepEqual(calls.at(-1), ['pullRequestFiles', 'octo/demo.js', 7, 1]);
  const before = calls.length;
  for (const [channel, input] of [
    ['forge:pull-requests', { ...list, sections: [] }], ['forge:pull-requests', { ...list, sections: ['mine', 'mine'] }],
    ['forge:pull-requests', { ...list, cursor: 'next' }], ['forge:pull-requests', { ...list, state: 'all' }],
    ['forge:pull-requests', { ...list, text: 'x'.repeat(201) }],
    ['forge:pull-request', { repo: 'octo/..', number: 7 }], ['forge:pull-request', { repo: '../user', number: 7 }],
    ['forge:pull-request', { repo: 'octo/demo/pulls', number: 7 }], ['forge:pull-request', { repo: 'octo/demo', number: 0 }],
    ['forge:pull-request-files', { ...page, page: 31 }], ['forge:pull-request-files', { ...page, repo: 'octo/a?b' }],
  ]) assert.equal((await invoke(channel, input)).ok, false, JSON.stringify(input));
  for (const [channel, input] of [['forge:pull-requests', list], ['forge:pull-request', { repo: 'octo/demo', number: 7 }], ['forge:pull-request-files', page]]) {
    assert.equal((await invoke(channel, input, { id: SETTINGS })).failure.code, 'forbidden');
  }
  assert.equal(calls.length, before);
});

test('a saved or deleted token is announced, a refused one is not, and replies never carry it', async t => {
  const ok = setup(t);
  const reply = await ok.invoke('forge:save-token', { host: HOST, token: 'secret-value' });
  await ok.invoke('forge:delete-token', { host: HOST });
  assert.equal(ok.announced(), 2);
  assert.doesNotMatch(JSON.stringify(reply), /secret-value/);

  const refused = setup(t, { saveToken: async () => { throw new ForgeError('unauthorized', 'Token 无效'); } });
  assert.deepEqual(await refused.invoke('forge:save-token', { host: HOST, token: 'secret-value' }), {
    ok: false, failure: { code: 'unauthorized', message: 'Token 无效' },
  });
  assert.equal(refused.announced(), 0);
});

test('dispose removes every channel', t => {
  const { handlers, dispose } = setup(t);
  assert.equal(handlers.size, 23);
  dispose();
  assert.equal(handlers.size, 0);
});

const source = readFileSync(new URL('../src/lib/forge-model.ts', import.meta.url), 'utf8');
const model = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText).toString('base64')}`);

test('the bar words state, checks and review without overstating what was read', () => {
  assert.equal(model.pullRequestStateLabel({ state: 'open', draft: true }).label, '草稿');
  assert.equal(model.pullRequestStateLabel({ state: 'merged', draft: true }).label, '已合并');
  const checks = (state, more = {}) => model.checksLabel({ checks: { state, total: 3, failed: 0, pending: 0, ...more } });
  assert.equal(checks('none'), null);
  assert.deepEqual(checks('failing', { failed: 1, pending: 1 }), { label: '1 项检查失败', tone: 'danger' });
  assert.equal(checks('pending', { pending: 2 }).label, '2 项检查运行中');
  assert.equal(checks('passing').label, '3 项检查通过');
  assert.equal(checks('unavailable').label, '无权读取检查');
  const review = (reviewDecision, unresolvedThreads, unresolvedIncomplete = false) =>
    model.reviewLabel({ reviewDecision, unresolvedThreads, unresolvedIncomplete });
  assert.equal(review('changes_requested', 2), '要求修改 · 2 条未解决');
  assert.equal(review(null, 100, true), '100+ 条未解决');
  assert.equal(review(null, 0, true), '可能还有未解决评论');
  assert.equal(review(null, null), '');
});

test('a sign-in problem points at settings, a network problem does not', () => {
  assert.equal(model.solvedInSettings({ code: 'signed_out' }), true);
  assert.equal(model.solvedInSettings({ code: 'offline' }), false);
  assert.match(model.failureText({ code: 'rate_limited', message: 'x', retryAt: Date.now() }), /\d{2}:\d{2} 后恢复/);
});

test('linking and unlinking belong to the main window and take only a conversation or a Workstream', async t => {
  const { invoke, calls } = setup(t);
  assert.deepEqual(await invoke('forge:links', { viewed: 'session:a' }), { ok: true, value: {} });
  assert.equal((await invoke('forge:links', { viewed: null })).ok, true);
  assert.equal((await invoke('forge:link', { owner: 'workstream:w', repo: 'octo/demo', number: 7 })).ok, true);
  assert.equal((await invoke('forge:unlink', { owner: 'session:a' })).ok, true);
  assert.equal((await invoke('forge:places', { repos: ['octo/demo', 'fork/demo'] })).ok, true);
  const expected = [['view', 'session:a'], ['view', null], ['linkByNumber', 'workstream:w', 'octo/demo', 7], ['unlink', 'session:a'], ['places', ['octo/demo', 'fork/demo']]];
  assert.deepEqual(calls, expected);
  for (const [channel, input] of [
    ['forge:links', {}], ['forge:links', { viewed: 'agent:a' }], ['forge:link', { owner: 'session:', repo: 'octo/demo', number: 7 }],
    ['forge:link', { owner: 'session:a', repo: 'octo/..', number: 7 }], ['forge:unlink', { owner: 'token:github.com' }],
    ['forge:places', { repos: [] }], ['forge:places', { repos: ['../user'] }],
  ]) assert.equal((await invoke(channel, input)).ok, false, JSON.stringify(input));
  assert.equal((await invoke('forge:unlink', { owner: 'session:a' }, { id: SETTINGS })).failure.code, 'forbidden');
  assert.deepEqual(calls, expected);
});

test('fixing and pushing are the main window\'s, and a push names the commit the person saw', async t => {
  const { invoke, calls } = setup(t);
  const head = 'a'.repeat(40);
  const push = { owner: 'session:a', repo: 'octo/demo', number: 7, head };
  const fix = { repo: 'octo/demo', number: 7, checks: ['run:1'], comments: ['t1'] };
  assert.equal((await invoke('forge:push-fixes', push)).ok, true);
  assert.deepEqual(calls, [['pushFixes', { cwd: 'session:a' }, 'octo/demo', 7, head], ['nudge']]);
  assert.equal((await invoke('forge:push-state', { owner: 'workstream:w', repo: 'octo/demo', number: 7 })).ok, true);
  assert.equal((await invoke('forge:fix-prompt', fix)).ok, true);
  assert.equal((await invoke('forge:open-checkout', { repo: 'octo/demo', number: 7, folders: ['C:/repo'] })).ok, true);
  assert.deepEqual(calls.at(-1), ['openCheckout', 'summary', ['C:/repo']]);
  const before = calls.length;
  for (const [channel, input] of [
    ['forge:push-fixes', { ...push, head: 'HEAD' }], ['forge:push-fixes', { ...push, force: true }], ['forge:push-fixes', { ...push, owner: 'agent:a' }],
    ['forge:fix-prompt', { ...fix, checks: Array(201).fill('x') }], ['forge:open-checkout', { repo: 'octo/..', number: 7, folders: [] }],
  ]) assert.equal((await invoke(channel, input)).ok, false, JSON.stringify(input));
  for (const [channel, input] of [['forge:push-fixes', push], ['forge:fix-prompt', fix]]) assert.equal((await invoke(channel, input, { id: SETTINGS })).failure.code, 'forbidden');
  assert.equal(calls.length, before);
});

test('issues: validated, for the main window only, and imported one by one', async t => {
  const ref = { repo: 'octo/demo', number: 7 };
  const { invoke, calls } = setup(t);
  assert.equal((await invoke('forge:issues', { sections: ['assigned', 'mine'], text: '', state: 'open', repos: [] })).ok, true);
  assert.deepEqual(await invoke('forge:issue-owners', ref), { ok: true, value: ['session:a'] });
  assert.equal((await invoke('forge:issue-prompt', { ...ref, comments: ['c'], coordinator: true })).value.text, 'notes');
  assert.deepEqual(calls.at(-1).slice(0, 4), ['issuePrompt', ref, ['c'], 'coordinator']);
  assert.equal((await invoke('forge:open-issue-checkout', { ...ref, folders: ['C:/repo'] })).ok, true);
  assert.deepEqual(calls.at(-1), ['openIssueCheckout', { number: 7 }, ['C:/repo']]);
  assert.equal((await invoke('forge:take-issue', { ...ref, owner: 'session:a' })).ok, true);
  assert.deepEqual(calls.at(-1), ['addIssue', 'session:a', ref]);
  assert.equal((await invoke('forge:take-issue', { ...ref, owner: 'session:gone' })).failure.code, 'not_found');
  const before = calls.length;
  for (const [channel, input] of [
    ['forge:issues', { sections: ['repos'], text: '', state: 'open', repos: [] }], ['forge:issues', { sections: ['repos'], text: '', state: 'open', repos: ['octo/a b'] }],
    ['forge:issue', { ...ref, extra: 1 }], ['forge:take-issue', { ...ref, owner: 'agent:a' }], ['forge:import-issues', { workstreamId: 'w', issues: [] }],
    ['forge:import-issues', { workstreamId: 'w', issues: Array(21).fill(ref) }],
  ]) assert.equal((await invoke(channel, input)).ok, false, JSON.stringify(input));
  for (const [channel, input] of [['forge:issue', ref], ['forge:import-issues', { workstreamId: 'w', issues: [ref] }]]) assert.equal((await invoke(channel, input, { id: SETTINGS })).failure.code, 'forbidden');
  assert.equal(calls.length, before);

  const partly = setup(t, { issuePrompt: async ({ number }) => {
    if (number === 8) throw new ForgeError('not_found', '没有 Issue #8');
    return { issue: { number }, prompt: { text: 'notes' } };
  } });
  const issues = [7, 8, 9].map(number => ({ repo: 'octo/demo', number }));
  assert.deepEqual((await partly.invoke('forge:import-issues', { workstreamId: 'w', issues })).value.map(({ number, status }) => [number, status]), [[7, 'created'], [8, 'failed'], [9, 'created']]);
});
