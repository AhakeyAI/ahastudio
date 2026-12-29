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
      pullRequest: record('pullRequest', {}),
      pullRequestFiles: record('pullRequestFiles', { files: [], more: false }),
      createPlan: record('createPlan', {}),
      draftPullRequest: record('draftPullRequest', { title: 'T', body: '' }),
      cancelDraft: record('cancelDraft'),
      createPullRequest: record('createPullRequest', { kind: 'unknown' }),
      ...overrides,
    },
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

test('a pull request is created only from the main window and only with complete, well-formed input', async t => {
  const { invoke, calls } = setup(t);
  const place = { repo: 'octo/demo', branch: 'fix/one' };
  const create = {
    cwd: 'C:/repo', identity: 'a'.repeat(64), stamp: 'b'.repeat(64), remote: 'origin', head: place, base: { repo: 'octo/demo', branch: 'main' },
    title: ' Fix it ', body: '', draft: false,
  };
  const draft = { cwd: 'C:/repo', identity: 'a'.repeat(64), forkPoint: 'c'.repeat(40), template: '', cli: 'codex', requestId: crypto.randomUUID() };
  assert.equal((await invoke('forge:create-plan', { cwd: 'C:/repo' })).ok, true);
  assert.equal((await invoke('forge:create-plan', { cwd: 'C:/repo', remote: 'origin', base: { repo: 'octo/demo' } })).ok, true);
  assert.equal((await invoke('forge:draft-pull-request', draft)).ok, true);
  assert.equal((await invoke('forge:cancel-draft', { requestId: draft.requestId })).ok, true);
  assert.equal((await invoke('forge:create-pull-request', create)).ok, true);
  assert.equal(calls.at(-1)[1].title, 'Fix it');
  const before = calls.length;
  for (const [channel, input] of [
    ['forge:create-pull-request', { ...create, title: '  ' }], ['forge:create-pull-request', { ...create, title: 'x'.repeat(257) }],
    ['forge:create-pull-request', { ...create, identity: 'x' }], ['forge:create-pull-request', { ...create, remote: '--upload-pack=x' }],
    ['forge:create-pull-request', { ...create, base: { repo: 'octo/..', branch: 'main' } }], ['forge:create-pull-request', { ...create, head: { ...place, branch: 'a..b' } }],
    ['forge:create-pull-request', { ...create, extra: 1 }], ['forge:draft-pull-request', { ...draft, cli: 'pi' }],
    ['forge:draft-pull-request', { ...draft, forkPoint: '--output=x' }], ['forge:create-plan', { cwd: 'C:/repo', base: { repo: 'x' } }],
  ]) assert.equal((await invoke(channel, input)).ok, false, JSON.stringify(input));
  for (const [channel, input] of [['forge:create-pull-request', create], ['forge:draft-pull-request', draft]]) {
    assert.equal((await invoke(channel, input, { id: SETTINGS })).failure.code, 'forbidden');
    assert.equal((await invoke(channel, input, { senderFrame: {} })).failure.code, 'forbidden');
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
  assert.equal(handlers.size, 11);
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
