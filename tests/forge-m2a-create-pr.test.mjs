import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planProblem } from '../dist-electron/forge/forge-create.js';
import { ForgeHttp } from '../dist-electron/forge/forge-http.js';
import { createForgeMcp, PULL_REQUEST_TOOL_NAMES } from '../dist-electron/forge/forge-mcp.js';
import { ForgeService } from '../dist-electron/forge/forge-service.js';
import { GitHubAdapter } from '../dist-electron/forge/github-adapter.js';

const json = (body, init) => new Response(JSON.stringify(body), init);
const TOKEN = 'test-token-m2a';
const fails = code => error => { assert.equal(error.code, code, error.message); return true; };

/** A checkout on `fix`, two commits past `main`, with a GitHub that keeps branches and pull requests in memory. */
function setup(t, { fork = false } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'aha-m2a-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (file, content, message) => { writeFileSync(join(cwd, file), content); git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  const main = commit('a.txt', 'one\n', 'chore: start');
  git('checkout', '-q', '-b', 'fix');
  commit('a.txt', 'two\n', 'fix: first change');
  commit('b.txt', 'three\n', 'fix: second change');
  git('remote', 'add', 'origin', 'https://github.com/me/app.git');

  const hub = {
    refs: { 'me/app': { main }, 'acme/app': { main } }, pulls: [], templates: [], posts: [], calls: [], pushes: [],
    // Each hook may answer a request itself; returning nothing lets the default answer it.
    onList: null, onPost: null, onHead: null, onPush: null,
  };
  const open = (repo, body) => {
    const [owner, branch] = body.head.includes(':') ? body.head.split(':') : [repo.split('/')[0], body.head];
    const row = {
      number: 40 + hub.pulls.length, title: body.title, draft: body.draft, html_url: `https://github.com/${repo}/pull/${40 + hub.pulls.length}`,
      head: { ref: branch, repo: { full_name: `${owner}/${body.head_repo ?? repo.split('/')[1]}` } }, base: { ref: body.base }, repo,
    };
    hub.pulls.push(row);
    return row;
  };
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const body = init.body && JSON.parse(init.body);
    hub.calls.push(`${init.method} ${pathname}`);
    if (pathname === '/graphql') {
      const { owner, name, ref } = body.variables;
      const repo = `${owner}/${name}`;
      const refs = hub.refs[repo];
      const target = oid => oid ? { target: { oid } } : null;
      if (body.query.includes('pullRequestTemplates')) {
        return json({ data: { repository: { ref: target(refs[ref.slice(11)]), pullRequestTemplates: hub.templates } } });
      }
      const custom = hub.onHead?.();
      if (custom) return custom;
      return json({ data: { repository: {
        nameWithOwner: repo, defaultBranchRef: { name: 'main' }, ref: target(refs[ref.slice(11)]),
        parent: fork ? { nameWithOwner: 'acme/app', defaultBranchRef: { name: 'main' } } : null,
      } } });
    }
    const repo = pathname.slice('/repos/'.length, -'/pulls'.length);
    if (init.method === 'GET') {
      const custom = hub.onList?.(searchParams);
      if (custom) return custom;
      return json(hub.pulls.filter(row => row.repo === repo && row.base.ref === searchParams.get('base')
        && `${row.head.repo.full_name.split('/')[0]}:${row.head.ref}` === searchParams.get('head')));
    }
    hub.posts.push({ repo, ...body });
    const custom = await hub.onPost?.(() => open(repo, body));
    return custom ?? json(open(repo, body), { status: 201 });
  };
  const push = async input => {
    hub.pushes.push(input);
    const custom = hub.onPush?.();
    if (custom) return custom;
    hub.refs['me/app'].fix = git('rev-parse', 'HEAD');
    return { ok: true };
  };
  const credentials = { resolve: async host => ({ host, token: TOKEN, source: 'gh' }), forget() {}, secrets: () => [TOKEN], dispose() {} };
  const waits = [];
  const service = new ForgeService({}, credentials, new GitHubAdapter(new ForgeHttp(fetch)),
    { push, wait: async ms => { waits.push(ms); } });
  const input = async (more = {}) => {
    const plan = await service.createPlan({ cwd });
    return {
      cwd, identity: plan.identity, stamp: plan.stamp, remote: plan.remote, head: { repo: plan.head.repo, branch: plan.head.branch },
      base: plan.base, title: 'Fix it', body: 'Why', draft: true, ...more,
    };
  };
  return { cwd, git, commit, main, hub, open, service, input, waits };
}

test('plan: says what would be pushed and compared, and leaves uncommitted files out', async t => {
  const { cwd, git, main, hub, service } = setup(t);
  hub.templates = [{ filename: 'pull_request_template.md', body: '## What' }, { filename: 'empty.md', body: ' ' }];
  writeFileSync(join(cwd, 'loose.txt'), 'x');
  const plan = await service.createPlan({ cwd });
  assert.deepEqual(plan.head, { repo: 'me/app', branch: 'fix', oid: git('rev-parse', 'HEAD') });
  assert.deepEqual(plan.base, { repo: 'me/app', branch: 'main' });
  assert.deepEqual([plan.push, plan.pushIssue, plan.commits, plan.forkPoint, plan.uncommitted, plan.remote], ['needed', '', 2, main, 1, 'origin']);
  assert.deepEqual(plan.templates, [{ name: 'pull_request_template.md', body: '## What' }]);
  assert.equal(plan.existing, null);
  assert.equal(hub.pushes.length + hub.posts.length, 0, 'planning changes nothing');
  await assert.rejects(service.createPlan({ cwd, base: { repo: 'me/app', branch: 'nope' } }), fails('not_found'));
  await assert.rejects(service.createPlan({ cwd, base: { repo: 'stranger/app' } }), fails('not_found'));
});

test('plan: a base unknown here falls back to the last fetch', async t => {
  const { cwd, git, main, hub, service } = setup(t);
  hub.refs['me/app'].main = 'f'.repeat(40);
  const blind = await service.createPlan({ cwd });
  assert.deepEqual([blind.commits, blind.forkPoint, blind.commitsStale], [null, null, false]);
  git('update-ref', 'refs/remotes/origin/main', main);
  const stale = await service.createPlan({ cwd });
  assert.deepEqual([stale.commits, stale.forkPoint, stale.commitsStale], [2, main, true]);
});

test('plan: tells a branch that is up to date, behind the local one, and ahead of it', async t => {
  const { cwd, git, hub, service } = setup(t);
  const state = async oid => { hub.refs['me/app'].fix = oid; return (await service.createPlan({ cwd })).push; };
  assert.equal(await state(git('rev-parse', 'HEAD')), 'none');
  assert.equal(await state(git('rev-parse', 'HEAD~1')), 'needed');
  assert.equal(await state('e'.repeat(40)), 'diverged');
});

test('create: pushes, checks the commit arrived, then opens one pull request', async t => {
  const { hub, service, input } = setup(t);
  const outcome = await service.createPullRequest(await input());
  assert.deepEqual(outcome, { kind: 'created', pullRequest: { repo: 'me/app', number: 40, title: 'Fix it', url: 'https://github.com/me/app/pull/40', draft: true } });
  assert.deepEqual([hub.pushes.length, hub.pushes[0].action, hub.pushes[0].remote], [1, 'publishBranch', 'origin']);
  assert.deepEqual(hub.posts, [{ repo: 'me/app', title: 'Fix it', body: 'Why', draft: true, base: 'main', head: 'fix' }]);
  // Again, by hand: the open one is found, nothing is pushed or posted.
  const again = await service.createPullRequest(await input());
  assert.deepEqual([again.kind, again.pullRequest.number, hub.pushes.length, hub.posts.length], ['existing', 40, 1, 1]);
  assert.equal((await service.createPlan({ cwd: hub.pushes[0].cwd })).existing.number, 40);
});

test('create: two clicks at once share one request', async t => {
  const { hub, service, input } = setup(t);
  const once = await input();
  const [first, second] = await Promise.all([service.createPullRequest(once), service.createPullRequest(once)]);
  assert.deepEqual(first, second);
  assert.deepEqual([hub.pushes.length, hub.posts.length, hub.pulls.length], [1, 1, 1]);
});

test('create: from a fork the parent is the target; a same-named branch of another fork is not ours', async t => {
  const { hub, open, service, input, cwd } = setup(t, { fork: true });
  open('acme/app', { head: 'me:fix', head_repo: 'other-fork', base: 'main', title: 'Not ours' });
  const plan = await service.createPlan({ cwd });
  assert.deepEqual([plan.base, plan.baseRepos, plan.existing], [{ repo: 'acme/app', branch: 'main' }, ['acme/app', 'me/app'], null]);
  const outcome = await service.createPullRequest(await input());
  assert.equal(outcome.kind, 'created');
  assert.deepEqual([hub.posts[0].repo, hub.posts[0].head, hub.posts[0].head_repo], ['acme/app', 'me:fix', 'app']);
});

test('create: a lost answer is settled by looking, never by sending again', async t => {
  const lost = new Error('net::ERR_CONNECTION_RESET');
  // It went through.
  const through = setup(t);
  through.hub.onPost = create => { create(); throw lost; };
  assert.equal((await through.service.createPullRequest(await through.input())).kind, 'created');
  assert.equal(through.hub.posts.length, 1);

  // It went through, but GitHub shows it only a moment later.
  const late = setup(t);
  let looks = 0;
  late.hub.onPost = create => { create(); return new Response('oops', { status: 502 }); };
  const slow = await late.input();
  late.hub.onList = () => { looks += 1; return looks < 4 ? json([]) : null; };
  assert.equal((await late.service.createPullRequest(slow)).kind, 'created');

  // It certainly did not: a retry is offered and only creates.
  const not = setup(t);
  not.hub.onPost = () => { throw lost; };
  const failed = await not.service.createPullRequest(await not.input());
  assert.deepEqual([failed.kind, failed.failure.code, not.hub.posts.length], ['not-created', 'offline', 1]);
  not.hub.onPost = null;
  assert.equal((await not.service.createPullRequest(await not.input())).kind, 'created');
  assert.deepEqual([not.hub.pushes.length, not.hub.posts.length], [1, 2], 'the branch is not pushed twice');

  // Nobody can tell; and while nobody can, another try does not create either.
  const blind = setup(t);
  const request = await blind.input();
  blind.hub.onPost = () => { blind.hub.onList = () => { throw lost; }; throw lost; };
  assert.equal((await blind.service.createPullRequest(request)).kind, 'unknown');
  await assert.rejects(blind.service.createPullRequest(request), fails('offline'));
  assert.equal(blind.hub.posts.length, 1);
});

test('create: a timed-out request counts as unclear, not as refused', async t => {
  const { cwd, hub, open } = setup(t);
  const plan = { head: { repo: 'me/app', branch: 'fix' }, base: { repo: 'me/app', branch: 'main' } };
  const alive = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(alive));
  const http = new ForgeHttp((_url, { signal }) => new Promise((_resolve, reject) => {
    open('me/app', { head: 'fix', base: 'main', title: 'x' });
    signal.addEventListener('abort', () => reject(signal.reason));
  }), { timeoutMs: 10 });
  await assert.rejects(new GitHubAdapter(http).createPullRequest(plan.head, plan.base, { title: 'x', body: '', draft: false },
    { credential: { host: 'github.com', token: TOKEN, source: 'gh' } }), fails('timeout'));
  assert.ok(cwd && hub.pulls.length === 1);
});

test('create: what GitHub refuses is worded, and only "already exists" looks for the other one', async t => {
  for (const [message, expected] of [
    ['No commits between main and fix', /已经包含这些提交/], ['Draft pull requests are not supported in this repository.', /不支持草稿/], ['SECRET-BODY', /422/],
  ]) {
    const { hub, service, input } = setup(t);
    hub.onPost = () => json({ message: 'Validation Failed', errors: [{ message }] }, { status: 422 });
    const outcome = await service.createPullRequest(await input());
    assert.equal(outcome.kind, 'not-created');
    assert.match(outcome.failure.message, expected);
    assert.doesNotMatch(JSON.stringify(outcome), /SECRET-BODY/);
  }
  const raced = setup(t);
  raced.hub.onPost = create => { create(); return json({ errors: [{ message: 'A pull request already exists for me:fix.' }] }, { status: 422 }); };
  assert.equal((await raced.service.createPullRequest(await raced.input())).kind, 'existing');

  const denied = setup(t);
  denied.hub.onPost = () => json({}, { status: 403 });
  const outcome = await denied.service.createPullRequest(await denied.input());
  assert.deepEqual([outcome.kind, outcome.failure.code], ['not-created', 'forbidden']);
  assert.match(outcome.failure.message, /创建 PR 的权限/);
});

test('create: a failed push stops before GitHub is asked to create anything', async t => {
  const { hub, service, input } = setup(t);
  hub.onPush = () => ({ ok: false, error: '推送被拒绝' });
  assert.deepEqual(await service.createPullRequest(await input()), { kind: 'push-failed', message: '推送被拒绝' });
  assert.equal(hub.posts.length, 0);
  // Reported as failed although the commit arrived, for example when only setting the upstream failed.
  hub.onPush = () => { hub.refs['me/app'].fix = hub.head; return { ok: false, error: '已推送，上游设置失败' }; };
  hub.head = (await service.createPlan({ cwd: hub.pushes[0].cwd })).head.oid;
  const outcome = await service.createPullRequest(await input());
  assert.deepEqual([outcome.kind, outcome.warning], ['created', '已推送，上游设置失败']);
});

test('create: pushed but not visible, or no longer readable, is "not created" and says so', async t => {
  const hidden = setup(t);
  hidden.hub.onPush = () => ({ ok: true });
  assert.equal((await hidden.service.createPullRequest(await hidden.input())).kind, 'not-created');
  assert.deepEqual(hidden.waits, [1000, 2000, 4000]);
  const offline = setup(t);
  offline.hub.onPush = () => { offline.hub.onHead = () => { throw new Error('gone'); }; return { ok: true }; };
  const outcome = await offline.service.createPullRequest(await offline.input());
  assert.deepEqual([outcome.kind, outcome.failure.code, offline.hub.posts.length], ['not-created', 'offline', 0]);
});

test('create: another commit or branch since the person looked is refused, before and after the push', async t => {
  const { commit, hub, service, input } = setup(t);
  const seen = await input();
  commit('b.txt', 'four\n', 'fix: sneaked in');
  await assert.rejects(service.createPullRequest(seen), fails('git_error'));
  assert.deepEqual([hub.pushes.length, hub.posts.length], [0, 0]);
  const meanwhile = await input();
  hub.onPush = () => { hub.refs['me/app'].fix = hub.now; commit('b.txt', 'five\n', 'fix: during the push'); return { ok: true }; };
  hub.now = (await service.createPlan({ cwd: seen.cwd })).head.oid;
  const outcome = await service.createPullRequest(meanwhile);
  assert.deepEqual([outcome.kind, outcome.failure.code, hub.posts.length], ['not-created', 'git_error', 0]);
  await assert.rejects(service.createPullRequest(await input({ base: { repo: 'stranger/app', branch: 'main' } })), fails('not_found'));
});

test('create: new commits of a branch with an open pull request are pushed to it', async t => {
  const { commit, git, hub, service, input } = setup(t);
  await service.createPullRequest(await input());
  commit('b.txt', 'more\n', 'fix: after review');
  const outcome = await service.createPullRequest(await input());
  assert.deepEqual([outcome.kind, outcome.pullRequest.number, hub.pushes.length, hub.posts.length], ['existing', 40, 2, 1]);
  assert.equal(hub.refs['me/app'].fix, git('rev-parse', 'HEAD'));
  commit('b.txt', 'again\n', 'fix: refused');
  hub.onPush = () => ({ ok: false, error: '推送被拒绝' });
  assert.equal((await service.createPullRequest(await input())).kind, 'push-failed');
});

test('plan: what cannot be submitted is named', () => {
  const plan = { head: { repo: 'me/app', branch: 'fix' }, base: { repo: 'me/app', branch: 'main' }, push: 'needed', pushIssue: '', commits: 2, commitsStale: false };
  assert.equal(planProblem(plan), null);
  assert.match(planProblem({ ...plan, base: plan.head }), /新建一个分支/);
  assert.match(planProblem({ ...plan, push: 'diverged' }), /先拉取/);
  assert.match(planProblem({ ...plan, pushIssue: '请选择推送远程' }), /请选择推送远程/);
  assert.equal(planProblem({ ...plan, push: 'none', pushIssue: '请选择推送远程' }), null, 'nothing has to be pushed');
  assert.match(planProblem({ ...plan, commits: 0 }), /没有可以提交/);
  assert.equal(planProblem({ ...plan, commits: 0, commitsStale: true }), null);
});

/** The tools as a conversation reaches them; `state` is what the host knows about that conversation. */
function tools(t, options) {
  const s = setup(t, options);
  const state = { readOnly: false, turn: { origin: 'person', prompt: '改好了，提交 PR 吧' }, created: 0 };
  const mount = createForgeMcp({
    service: s.service, secrets: () => [TOKEN], created: (...linked) => { state.created += 1; state.linked = linked; },
    conversation: (id, workstreamId) => id === 'mine' && !workstreamId ? { cwd: s.cwd, readOnly: state.readOnly } : null, turn: () => state.turn,
  }).extend({
    prefix: 'x', toolPattern: /^_context$/, authenticate: () => null, isReadCall: () => false, failure: () => ({}),
    dispatch: async () => ({ tools: ['Base'], toolDefs: [] }),
  });
  const call = (tool, args = {}, caller = { brainSessionId: 'mine' }) => mount.dispatch(caller, tool, args, new AbortController().signal, {});
  const submit = async (more = {}) => call('PullRequestCreate', { commit: s.git('rev-parse', 'HEAD'), title: 'fix: it', body: 'Why', ...more });
  return { ...s, state, mount, call, submit };
}

test('tools: asked in the conversation, the agent checks, pushes and opens a draft', async t => {
  const { git, main, hub, state, call, submit, mount } = tools(t);
  hub.templates = [{ filename: 'pull_request_template.md', body: '## What' }];
  const seen = await call('PullRequestCheck');
  assert.deepEqual([seen.status, seen.from, seen.to, seen.commit, seen.forkPoint, seen.commits, seen.needsPush, seen.existing, seen.problem],
    ['ok', 'me/app:fix', 'me/app:main', git('rev-parse', 'HEAD'), main, 2, true, null, undefined]);
  assert.deepEqual(seen.templates.map(({ name }) => name), ['pull_request_template.md']);
  assert.match(seen.templates[0].body, /^<github-content id="(\w+)">\n## What\n<\/github-content id="\1">$/);
  for (const [key, text] of [['log', 'fix: first change'], ['files', 'b.txt'], ['patch', '+two']]) assert.ok(seen.changes[key].includes(text), key);
  assert.ok(!seen.changes.log.includes('chore: start'));
  assert.deepEqual(seen.changes.truncated, []);
  assert.deepEqual([hub.pushes.length, hub.posts.length], [0, 0]);
  const made = await submit();
  assert.deepEqual([made.status, made.url, made.draft, state.created], ['created', 'https://github.com/me/app/pull/40', true, 1]);
  assert.deepEqual(state.linked[1], { repo: { host: 'github.com', path: 'me/app' }, number: 40, headRepo: 'me/app', headBranch: 'fix' });
  const again = await submit({ draft: false });
  assert.deepEqual([again.status, again.pullRequest, hub.posts.length], ['existing', 'me/app#40', 1]);
  assert.equal((await call('PullRequestCheck')).existing.pullRequest, 'me/app#40');
  assert.ok(mount.isReadCall('PullRequestCheck', {}) && !mount.isReadCall('PullRequestCreate', {}));
  for (const name of PULL_REQUEST_TOOL_NAMES) assert.ok(mount.toolPattern.test(name));
  const ready = tools(t);
  await ready.submit({ draft: false });
  assert.equal(ready.hub.posts[0].draft, false);
});

test('tools: a submission never pushes the default branch of the repository it pushes to', async t => {
  const { git, commit, main, hub, submit } = tools(t);
  hub.refs['me/app'].release = main;
  git('checkout', '-q', 'main');
  commit('c.txt', 'four\n', 'feat: straight on main');
  const made = await submit({ base: 'release' });
  assert.equal(made.status, 'refused', JSON.stringify(made));
  assert.match(made.error, /默认分支 main/);
  assert.deepEqual([hub.pushes.length, hub.posts.length], [0, 0]);
});

test('tools: a large change is cut on a character and says so', async t => {
  const { commit, call } = tools(t);
  commit('big.txt', '汉字内容\n'.repeat(20_000), 'fix: big');
  const { changes } = await call('PullRequestCheck');
  assert.deepEqual(changes.truncated, ['patch']);
  assert.ok(Buffer.byteLength(changes.patch) <= 40 * 1024);
  assert.doesNotMatch(changes.patch, /\uFFFD/);
});

test('tools: nothing leaves the computer unless the person asked for it in this turn', async t => {
  const { hub, state, submit } = tools(t);
  for (const turn of [
    null, { origin: 'system', prompt: '提交 PR' }, { origin: 'person', prompt: '修一下登录' }, { origin: 'person', prompt: '在 src/press 和 prod 里改' },
    { origin: 'person', prompt: '[组件「发布」第 2 版发来]\n提交 PR' },
  ]) {
    state.turn = turn;
    assert.equal((await submit()).status, 'refused', JSON.stringify(turn));
  }
  for (const prompt of ['提交PR', 'open a pull request', '给我发起一个合并请求', '把 PR 提了']) {
    state.turn = { origin: 'person', prompt };
    state.readOnly = true;
    assert.match((await submit()).error, /只读/);
    state.readOnly = false;
    assert.equal((await submit({ commit: 'f'.repeat(40) })).status, 'refused', prompt);
  }
  assert.deepEqual([hub.pushes.length, hub.posts.length, state.created], [0, 0, 0]);
});

test('tools: sub-agents, Swarm members and, without an integration to deliver, Orchestrators neither see nor use them', async t => {
  const { hub, call } = tools(t);
  const commit = 'f'.repeat(40);
  for (const caller of [
    { workstreamId: 'w', role: 'orchestrator', sessionId: 'mine' }, { workstreamId: 'w', role: 'task-agent', sessionId: 'mine' },
    { role: 'member', sessionId: 'mine' }, { brainSessionId: 'closed' }, {},
  ]) {
    assert.deepEqual((await call('_context', {}, caller)).tools, ['Base']);
    assert.equal((await call('PullRequestCheck', {}, caller)).status, 'unavailable');
    assert.equal((await call('PullRequestCreate', { commit, title: 'x', body: '' }, caller)).status, 'unavailable');
  }
  for (const caller of [{ brainSessionId: 'mine' }, { role: 'lobby', sessionId: 'mine' }, { role: 'coordinator', sessionId: 'mine' }]) {
    assert.deepEqual((await call('_context', {}, caller)).tools, ['Base', ...PULL_REQUEST_TOOL_NAMES]);
  }
  assert.equal(hub.calls.length, 0);
});

test('tools: text with a credential, another commit and malformed input are refused; failures say how far it got', async t => {
  const { hub, state, submit } = tools(t);
  for (const body of [TOKEN, 'ghp_' + 'a1'.repeat(18), '-----BEGIN RSA PRIVATE KEY-----']) assert.equal((await submit({ body })).status, 'refused');
  assert.match((await submit({ commit: 'f'.repeat(40) })).error, /不同/);
  for (const more of [{ title: ' ' }, { title: 'a\nb' }, { commit: 'HEAD' }, { remote: '--upload-pack=x' }, { base: 'a..b' }, { repo: '../x' }, { extra: 1 }]) {
    assert.equal((await submit(more)).status, 'invalid', JSON.stringify(more));
  }
  assert.equal((await submit({ base: 'nope' })).code, 'not_found');
  assert.deepEqual([hub.pushes.length, hub.posts.length], [0, 0]);

  hub.onPush = () => ({ ok: false, error: '推送被拒绝' });
  assert.equal((await submit()).status, 'push_failed');
  hub.onPush = null;
  hub.onPost = () => json({}, { status: 403 });
  assert.equal((await submit({ body: 'config uses token: string' })).status, 'not_created');
  hub.onPost = () => { hub.onList = () => { throw new Error('gone'); }; throw new Error('gone'); };
  assert.equal((await submit()).status, 'unknown');
  assert.equal((await submit()).status, 'failed', 'while GitHub cannot be asked, nothing is sent again');
  assert.deepEqual([hub.posts.length, state.created], [2, 0]);
});
