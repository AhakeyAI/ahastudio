// A Workstream's result submitted as a pull request and merged on GitHub in each of its three ways. Git is real,
// including the pushes: `GIT_SSH_COMMAND` serves git@github.com from a bare repository next door. Only GitHub's API is made up.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ForgeHttp } from '../dist-electron/forge/forge-http.js';
import { createForgeMcp } from '../dist-electron/forge/forge-mcp.js';
import { ForgeService } from '../dist-electron/forge/forge-service.js';
import { GitHubAdapter } from '../dist-electron/forge/github-adapter.js';
import { readGitIntegrationRecord } from '../dist-electron/agent-runtime/git-delivery-tools.js';
import { git, makeRepo, makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

const json = (body, init) => new Response(JSON.stringify(body), init);
const reason = (expected) => (error) => { assert.equal(error.data?.reason, expected, error.message); return true; };
const FULL = { ceiling: 'deliver-target', allowedRemotes: ['origin'], allowedTargetBranches: ['main'], pushApproval: 'never' };

async function setup(t) {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'README.md': '# app\n' });
  const hubDir = join(root, 'hub.git');
  git(root, 'clone', '-q', '--bare', repo, hubDir);
  const ssh = join(root, 'ssh.mjs');
  writeFileSync(ssh, `import { spawn } from 'node:child_process';
const service = /git-(receive|upload)-pack/.exec(process.argv.slice(2).join(' '))[1];
spawn('git', [service + '-pack', ${JSON.stringify(hubDir)}], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
`);
  git(repo, 'remote', 'add', 'origin', 'git@github.com:me/app.git');
  // In the environment, where it wins over whatever the machine running this has set.
  for (const [name, value] of [['GIT_SSH_COMMAND', `node "${ssh.replaceAll('\\', '/')}"`], ['GIT_SSH_VARIANT', 'simple']]) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }

  const hub = { pulls: [], calls: 0, offline: false, parent: null };
  const hubRef = (branch) => { try { return git(root, '--git-dir', hubDir, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`).trim(); } catch { return null; } };
  const node = (oid) => oid ? { target: { oid } } : null;
  const fetch = async (url, init) => {
    hub.calls += 1;
    if (hub.offline) throw new Error('offline');
    const body = init.body && JSON.parse(init.body);
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/graphql') {
      const { number, ref } = body.variables;
      if (number) {
        const pr = hub.pulls.find((row) => row.number === number);
        return json({ data: { repository: { nameWithOwner: 'me/app', pullRequest: {
          title: pr.title, url: pr.html_url, state: pr.state, isDraft: pr.draft, headRefOid: pr.headOid ?? hubRef(pr.head.ref), headRefName: pr.head.ref, body: '', baseRefName: pr.base.ref, reviewDecision: null,
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] }, commits: { nodes: [] },
        } } } });
      }
      return json({ data: { repository: {
        nameWithOwner: 'me/app', defaultBranchRef: { name: hub.defaultBranch ?? 'main' }, parent: hub.parent, ref: node(hubRef(ref.slice(11))), pullRequestTemplates: [],
      } } });
    }
    if (init.method === 'GET') return json(hub.pulls.filter((row) => row.state === 'OPEN' && row.base.ref === searchParams.get('base') && `me:${row.head.ref}` === searchParams.get('head')));
    const row = {
      number: 40 + hub.pulls.length, title: body.title, draft: body.draft, state: 'OPEN', html_url: `https://github.com/me/app/pull/${40 + hub.pulls.length}`,
      head: { ref: body.head.split(':').at(-1), repo: { full_name: 'me/app' } }, base: { ref: body.base },
    };
    hub.pulls.push(row);
    return json(row, { status: 201 });
  };
  const forge = new ForgeService({}, { resolve: async (host) => ({ host, token: 'test-token', source: 'gh' }), forget() {}, secrets: () => [], dispose() {} }, new GitHubAdapter(new ForgeHttp(fetch)));

  const state = { turn: { origin: 'person', prompt: '可以了，提交 PR' }, linked: null };
  const rt = await makeRuntime(t, { root, repo, behaviors: {}, extra: {
    mergedPullRequest: async (id, cwd) => { assert.equal(id, rt.ws.id); return state.linked ? forge.mergedPullRequest(state.linked, cwd) : null; },
  } });
  const { service, store, ws } = rt;
  await service.updateGitDelivery(ws.id, { config: { ceiling: 'local-commit', protectedBranches: ['main'] }, goal: 'local-commit' });
  const orchestrator = service.authenticate(service.orchestratorCredentials(ws.id).token);
  const tool = (name, args) => service.git.run(orchestrator, name, args);
  const head = (ref = 'main') => git(repo, 'rev-parse', ref).trim();
  const record = () => store.getWorkstream(ws.id).gitIntegration;
  /** One more agent whose finished branch is merged into the integration. */
  const integrate = async (name) => {
    const worktree = join(root, `wt-${name}`);
    git(repo, 'worktree', 'add', '-q', '-b', `aha/${name}`, worktree, 'main');
    for (const part of ['one', 'two']) {
      writeFileSync(join(worktree, `${name}-${part}.txt`), `${part}\n`);
      git(worktree, 'add', '-A');
      git(worktree, 'commit', '-q', '-m', `feat: ${name} ${part}`);
    }
    const task = service.tasks.createTask(ws.id, { title: name });
    store.insertAgent(ws.id, {
      role: 'task-agent', title: name, handle: name, cliId: 'codex', cwd: worktree, workspaceMode: 'worktree', worktreePath: worktree,
      branch: `aha/${name}`, ownsBranch: true, repoId: store.getWorkstream(ws.id).primaryRepoId, taskId: task.id,
    });
    assert.equal((await tool('GitMerge', { action: 'prepare' })).ok, true);
    const merged = await tool('GitMerge', { action: 'merge', source: name, expectedSourceOid: head(`aha/${name}`) });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    return task.id;
  };
  const mount = createForgeMcp({
    service: forge, secrets: () => [], turn: () => state.turn,
    conversation: (id, workstreamId) => id === 'orch' && workstreamId === ws.id ? { cwd: repo, readOnly: false } : null,
    delivery: (id) => service.git.pullRequestSource(id),
    created: (owner, ref, { url, title }) => {
      assert.equal(owner, `workstream:${ws.id}`);
      state.linked = ref;
      service.notePullRequest(ws.id, { url, title, state: 'open' }, true);
    },
  }).extend({ prefix: 'x', toolPattern: /^_context$/, authenticate: () => null, isReadCall: () => false, failure: () => ({}), dispatch: async () => ({ tools: ['GitMerge'], toolDefs: [] }) });
  const call = (name, args = {}, role = 'orchestrator') => mount.dispatch({ workstreamId: ws.id, role, sessionId: 'orch' }, name, args, new AbortController().signal, {});
  const submit = (more = {}) => call('PullRequestCreate', { commit: record()?.headOid ?? 'f'.repeat(40), title: 'feat: both parts', body: 'Why', ...more });
  /** What the green button on GitHub does. */
  const mergeOnGitHub = (how, number = hub.pulls.at(-1).number) => {
    const pr = hub.pulls.find((row) => row.number === number);
    const clone = join(root, `merge-${how}-${number}`);
    git(root, 'clone', '-q', hubDir, clone);
    git(clone, 'config', 'user.name', 'GitHub');
    git(clone, 'config', 'user.email', 'noreply@example.invalid');
    const source = `origin/${pr.head.ref}`;
    if (how === 'merge') git(clone, 'merge', '-q', '--no-ff', '-m', 'Merge pull request', source);
    if (how === 'squash') { git(clone, 'merge', '-q', '--squash', source); git(clone, 'commit', '-q', '-m', pr.title); }
    if (how === 'rebase') git(clone, 'cherry-pick', '--no-ff', ...git(clone, 'rev-list', '--reverse', '--no-merges', `main..${source}`).trim().split(/\s+/));
    pr.headOid = hubRef(pr.head.ref);
    git(clone, 'push', '-q', 'origin', 'main');
    pr.state = 'MERGED';
  };
  return { ...rt, repo, hubDir, hub, hubRef, state, tool, head, record, integrate, call, submit, mergeOnGitHub, forge };
}

for (const how of ['merge', 'squash', 'rebase']) {
  test(`${how}: the integration goes to a protected target as a pull request and can then be cleaned up`, { timeout: 300_000 }, async (t) => {
    const w = await setup(t);
    const { service, ws, hub, record, tool, head } = w;
    const taskId = await w.integrate('dev');
    const before = head();
    const headOid = record().headOid;
    assert.equal((await service.git.deliveryReview(ws.id)).review.blockedCode, 'protected');
    const seen = await w.call('PullRequestCheck');
    assert.deepEqual([seen.problem, seen.commit, seen.to, seen.commits], [undefined, headOid, 'me/app:main', 2], JSON.stringify(seen));
    assert.ok(seen.changes.patch.includes('dev-two.txt'));

    const made = await w.submit({ branch: 'feat/readable' });
    assert.deepEqual([made.status, made.from, made.draft], ['created', 'me/app:feat/readable', true], JSON.stringify(made));
    assert.equal(w.hubRef('feat/readable'), headOid);
    assert.deepEqual([record().remoteBranch, record().pendingAction, record().paused], ['feat/readable', null, false]);
    assert.deepEqual(service.tasks.listTasks(ws.id).find((task) => task.id === taskId).links, [{ kind: 'pr', prUrl: made.url, title: 'feat: both parts', state: 'open' }]);
    assert.equal(await service.git.settleMergedPullRequest(ws.id), false, 'it is still open');

    w.mergeOnGitHub(how);
    assert.equal(await service.git.settleMergedPullRequest(ws.id), true);
    assert.deepEqual([record().deliveredByPr.headOid, record().deliveredByPr.number, record().finalizedOid], [headOid, 40, null]);
    assert.deepEqual(readGitIntegrationRecord(JSON.parse(JSON.stringify(record()))), record(), 'it survives a restart');
    const { review, mergedPullRequest } = await service.git.deliveryReview(ws.id);
    assert.deepEqual([review, mergedPullRequest.number, mergedPullRequest.targetBranch, service.attention(ws.id)], [null, 40, 'main', []]);
    assert.equal(head(), before, 'the local target never moves on its own');

    // Not even with the highest level may the coordinator take the merged pull request for a finalized target.
    await service.updateGitDelivery(ws.id, { config: { ...FULL, protectedBranches: [] }, goal: 'deliver-target' });
    service.setNetwork(ws.id, true);
    const target = w.hubRef('main');
    await assert.rejects(tool('GitPush', { sourceOid: headOid, remote: 'origin', targetRef: 'main' }), /finalize/);
    await assert.rejects(tool('GitMerge', { action: 'finalize', verifiedOid: headOid }), reason('delivered_by_pull_request'));
    await assert.rejects(tool('GitMerge', { action: 'merge', source: 'dev', expectedSourceOid: head('aha/dev') }), reason('delivered_by_pull_request'));
    assert.match((await w.submit()).error, /PR #40/);
    assert.deepEqual([w.hubRef('main'), head()], [target, before]);

    const first = record();
    const cleaned = await tool('GitCleanup', { target: 'integration' });
    assert.deepEqual([cleaned.worktreeRemoved, cleaned.branchDeleted, record() ?? null], [true, true, null], JSON.stringify(cleaned));
    await w.integrate('later');
    assert.notEqual(record().id, first.id);
    assert.deepEqual([record().deliveredByPr, record().remoteBranch], [undefined, undefined]);
    assert.equal((await w.submit()).status, 'created');
    assert.deepEqual([hub.pulls.length, hub.pulls[1].head.ref], [2, record().integrationBranch]);
  });
}

test('the default branch and a name someone else has are not pushed to, and a refused name is let go', { timeout: 300_000 }, async (t) => {
  const w = await setup(t);
  await w.integrate('dev');
  git(w.repo, 'push', '-q', 'origin', 'main:refs/heads/theirs', 'main:refs/heads/develop');
  // Not the delivery target and unknown to the clone, which has no `origin/HEAD` here: only GitHub says it.
  w.hub.defaultBranch = 'develop';
  const byDefault = await w.submit({ branch: 'develop' });
  assert.match(byDefault.error, /默认分支 develop/, JSON.stringify(byDefault));
  assert.deepEqual([w.hubRef('develop'), w.record().remoteBranch], [w.head(), undefined]);
  w.hub.defaultBranch = 'main';
  const taken = await w.submit({ branch: 'theirs' });
  assert.equal(taken.status, 'push_failed', JSON.stringify(taken));
  assert.deepEqual([w.record().remoteBranch, w.hub.pulls.length], [undefined, 0]);

  const hook = join(w.hubDir, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.equal((await w.submit({ branch: 'feat/refused' })).status, 'push_failed');
  assert.deepEqual([w.record().remoteBranch, w.record().pendingAction], [undefined, null]);
  rmSync(hook);
  assert.equal((await w.submit({ branch: 'feat/second-try' })).status, 'created');
  assert.equal(w.record().remoteBranch, 'feat/second-try');
});

test('without a cleanup the next delivery still starts a new integration', { timeout: 300_000 }, async (t) => {
  const w = await setup(t);
  await w.integrate('dev');
  const first = w.record().id;
  await w.submit();
  w.mergeOnGitHub('squash');
  assert.equal(await w.service.git.settleMergedPullRequest(w.ws.id), true);
  await w.integrate('later');
  assert.notEqual(w.record().id, first);
  assert.ok((await w.service.git.deliveryReview(w.ws.id)).review);
});

test('work the pull request did not have, or no answer from GitHub, keeps the branch', { timeout: 300_000 }, async (t) => {
  const w = await setup(t);
  const { service, ws, hub, tool, record, state } = w;
  await w.integrate('dev');
  await w.submit();
  w.mergeOnGitHub('squash');
  const { headOid } = record();
  const kept = async (pattern) => {
    const cleaned = await tool('GitCleanup', { target: 'integration' });
    assert.equal(cleaned.branchDeleted, false);
    assert.match(JSON.stringify(cleaned.kept), pattern);
    assert.equal(w.head(record().integrationBranch), headOid);
  };
  // Another repository, another target, a link taken away: none of it proves anything.
  const linked = state.linked;
  assert.equal(await w.forge.mergedPullRequest({ ...linked, headRepo: 'other/app' }, w.repo), null);
  assert.equal(await w.forge.mergedPullRequest({ ...linked, repo: { ...linked.repo, path: 'upstream/app' } }, w.repo), null);
  // Pushing to a second remote too does not make a merge there a delivery to the target.
  git(w.repo, 'remote', 'add', 'other', 'git@github.com:other/app.git');
  assert.equal(await w.forge.mergedPullRequest({ ...linked, repo: { ...linked.repo, path: 'other/app' }, headRepo: 'me/app' }, w.repo), null);
  git(w.repo, 'remote', 'remove', 'other');
  hub.parent = { nameWithOwner: 'upstream/app', defaultBranchRef: { name: 'main' } };
  assert.equal((await w.forge.mergedPullRequest({ ...linked, repo: { ...linked.repo, path: 'upstream/app' } }, w.repo)).number, 40);
  hub.parent = null;
  hub.pulls[0].base.ref = 'release';
  assert.equal(await service.git.settleMergedPullRequest(ws.id), false);
  hub.pulls[0].base.ref = 'main';
  state.linked = null;
  assert.equal(await service.git.settleMergedPullRequest(ws.id), false);
  state.linked = linked;
  hub.offline = true;
  await assert.rejects(service.git.settleMergedPullRequest(ws.id), { code: 'offline' });
  // The clean directory may go, as before; only the branch holds the commits.
  await kept(/未合入交付目标/);
  hub.offline = false;

  const more = await setup(t);
  await more.integrate('dev');
  await more.submit();
  const submitted = more.record().headOid;
  await more.integrate('extra');
  more.mergeOnGitHub('merge');
  assert.notEqual(more.record().headOid, submitted);
  assert.equal(await more.service.git.settleMergedPullRequest(more.ws.id), false);
  const cleaned = await more.tool('GitCleanup', { target: 'integration' });
  assert.equal(cleaned.branchDeleted, false);
  assert.match(JSON.stringify(cleaned.kept), /PR #40 已合入，但分支和合入时的提交不同/);
});

test('new commits of the integration go to the pull request it already has', { timeout: 300_000 }, async (t) => {
  const w = await setup(t);
  await w.integrate('dev');
  assert.equal((await w.submit({ branch: 'feat/x' })).status, 'created');
  await w.integrate('extra');
  const again = await w.submit({ branch: 'feat/other-name' });
  assert.deepEqual([again.status, again.from, again.url], ['existing', 'me/app:feat/x', 'https://github.com/me/app/pull/40'], JSON.stringify(again));
  assert.deepEqual([w.hubRef('feat/x'), w.hubRef('feat/other-name'), w.hub.pulls.length], [w.record().headOid, null, 1]);
});

test('nothing is pushed without the person, onto a branch that matters, or from an unfinished integration', { timeout: 300_000 }, async (t) => {
  const w = await setup(t);
  const { service, store, ws, state, hub, submit, record } = w;
  assert.match((await submit()).error, /没有等待交付的整合结果/);
  await w.integrate('dev');
  for (const turn of [null, { origin: 'system', prompt: '提交 PR' }, { origin: 'person', prompt: '继续' }]) {
    state.turn = turn;
    assert.equal((await submit()).status, 'refused');
  }
  state.turn = { origin: 'person', prompt: '提交 PR' };
  git(w.repo, 'push', '-q', 'origin', 'main:refs/heads/old');
  for (const [branch, pattern] of [['main', /就是目标|分支名|main/], ['old', /已有分支 old/]]) {
    const reply = await submit({ branch });
    assert.ok(['refused', 'push_failed'].includes(reply.status), JSON.stringify(reply));
    assert.match(reply.error, pattern);
  }
  assert.match((await submit({ base: 'release' })).error, /交付目标 main/);
  assert.equal((await submit({ commit: 'f'.repeat(40) })).status, 'refused');
  const { headOid } = record();
  const save = (more) => store.updateWorkstreamGit(ws.id, { gitIntegration: { ...record(), ...more } });
  save({ paused: true, takenOverByPerson: true });
  assert.match((await submit()).error, /接管/);
  save({ paused: false, takenOverByPerson: false, headOid: w.head() });
  assert.match((await submit({ commit: headOid })).error, /不一致/);
  save({ headOid });
  assert.deepEqual([hub.pulls.length, w.hubRef(record().integrationBranch), w.hubRef('old')], [0, null, w.head()]);

  for (const role of ['task-agent', 'listener', 'swarm-member']) {
    assert.equal((await w.call('PullRequestCheck', {}, role)).status, 'unavailable');
    assert.deepEqual((await w.call('_context', {}, role)).tools, ['GitMerge']);
  }
  const catalog = await w.call('_context');
  assert.deepEqual(catalog.tools, ['GitMerge', 'PullRequestCheck', 'PullRequestCreate']);
  assert.ok('branch' in catalog.toolDefs.at(-1).inputSchema.properties && !('base' in catalog.toolDefs.at(-1).inputSchema.properties));

  // Commits on the target after the integration do not stop a pull request; the agent is told.
  git(w.repo, 'commit', '-q', '--allow-empty', '-m', 'chore: meanwhile');
  assert.match((await w.call('PullRequestCheck')).warning, /newer commits/);
  assert.equal((await submit()).status, 'created');
});

for (const ceiling of ['local-commit', 'push-branch']) {
  test(`${ceiling}: the person pushes a fix to the open pull request without changing what agents may do`, { timeout: 300_000 }, async (t) => {
    const w = await setup(t);
    const { service, ws, record, store, forge } = w;
    await w.integrate('dev');
    const made = await w.submit({ branch: 'feat/readable' });
    assert.equal(made.status, 'created', JSON.stringify(made));
    await service.updateGitDelivery(ws.id, { config: { ceiling, protectedBranches: ['main'] }, goal: 'local-commit' });
    const source = () => service.git.pullRequestSource(ws.id);
    const look = async () => forge.pushState(await source(), 'me/app', 40);
    assert.equal((await look()).kind, 'up-to-date');

    await w.integrate('fix');
    const state = await look();
    assert.deepEqual([state.kind, state.head, state.uncommitted], ['ready', record().headOid, 0]);
    const config = JSON.stringify(store.getWorkstream(ws.id).gitDeliveryConfig);
    const paused = { ...record(), paused: true };
    store.updateWorkstreamGit(ws.id, { gitIntegration: paused });
    assert.match((await look()).reason, /暂停/);
    await assert.rejects(source().then((from) => forge.pushFixes(from, 'me/app', 40, state.head)), /暂停/);
    store.updateWorkstreamGit(ws.id, { gitIntegration: { ...paused, paused: false } });

    await forge.pushFixes(await source(), 'me/app', 40, state.head);
    assert.equal(w.hubRef('feat/readable'), state.head);
    assert.deepEqual([record().pendingAction, record().remoteBranch], [null, 'feat/readable']);
    assert.equal((await look()).kind, 'up-to-date');
    assert.equal(JSON.stringify(store.getWorkstream(ws.id).gitDeliveryConfig), config);
  });
}
