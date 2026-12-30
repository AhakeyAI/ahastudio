import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { ForgeHttp } from '../dist-electron/forge/forge-http.js';
import { findPlaces } from '../dist-electron/forge/forge-places.js';
import { GitHubAdapter } from '../dist-electron/forge/github-adapter.js';

const source = readFileSync(new URL('../src/lib/code-review-model.ts', import.meta.url), 'utf8');
const model = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText).toString('base64')}`);

const call = { credential: { host: 'github.com', token: 'test-token', source: 'app' } };
function adapter(reply) {
  const requests = [];
  const github = new GitHubAdapter(new ForgeHttp(async (url, init) => {
    requests.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify(reply));
  }));
  return { github, requests };
}

const listNode = (number, more = {}) => ({
  number, title: `PR ${number}`, url: `https://github.com/octo/demo/pull/${number}`, state: 'OPEN', isDraft: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', author: { login: 'octo' },
  repository: { nameWithOwner: 'octo/demo' }, commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }, ...more,
});
const page = (nodes, endCursor = null) => ({ issueCount: 40, pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes });

test('lists: one request holds every section, team requests leave out the personal ones', async () => {
  const { github, requests } = adapter({ data: {
    mine: page([listNode(1), listNode(2, { state: 'MERGED', author: null, commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }), null, {}], 'next'),
    requested: page([]), team: null,
  }, errors: [{ type: 'FORBIDDEN', path: ['team'] }] });
  const lists = await github.list({ sections: ['mine', 'requested', 'team'], text: ' fix\n  login ', state: 'open' }, call);
  assert.equal(requests.length, 1);
  const { variables } = requests[0].body;
  assert.equal(variables.mine, 'is:pr is:open archived:false author:@me sort:updated-desc fix login');
  assert.match(variables.team, / review-requested:@me -user-review-requested:@me /);
  assert.match(variables.requested, / user-review-requested:@me /);
  assert.deepEqual(lists.sections.mine.items.map(({ number, state, author, checks }) => [number, state, author, checks]),
    [[1, 'open', 'octo', 'failing'], [2, 'merged', 'ghost', 'none']]);
  assert.equal(lists.sections.mine.cursor, 'next');
  assert.equal(lists.sections.requested.cursor, null);
  assert.equal(lists.incomplete, true);
});

test('lists: the next page asks for one section; an answer without any section is a failure', async () => {
  const { github, requests } = adapter({ data: { mine: page([listNode(3)]) } });
  await github.list({ sections: ['mine'], text: '', state: 'closed', cursor: 'next' }, call);
  assert.equal(requests[0].body.variables.cursor, 'next');
  assert.match(requests[0].body.variables.mine, /is:closed/);
  assert.doesNotMatch(requests[0].body.query, /team/);
  const refused = adapter({ data: { mine: null }, errors: [{ type: 'FORBIDDEN' }] });
  await assert.rejects(refused.github.list({ sections: ['mine'], text: '', state: 'open' }, call), { code: 'forbidden' });
});

const at = minute => `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
const comment = (id, minute, more = {}) => ({ id, body: `body ${id}`, createdAt: at(minute), url: `https://github.com/c/${id}`, author: { login: 'octo' }, ...more });
const detailNode = (more = {}) => ({
  title: 'T', url: 'https://github.com/octo/demo/pull/7', state: 'OPEN', isDraft: false, headRefOid: 'a'.repeat(40), baseRefName: 'main',
  reviewDecision: null, body: 'text', createdAt: at(1), updatedAt: at(9), additions: 3, deletions: 1, changedFiles: 1, mergeable: 'CONFLICTING',
  headRefName: 'feat', author: { login: 'octo' }, headRepository: { nameWithOwner: 'fork/demo' },
  labels: { nodes: [{ name: 'bug', color: 'ff0000' }, { name: 'odd', color: 'red;}' }] },
  reviewRequests: { nodes: [{ requestedReviewer: { login: 'ann' } }, { requestedReviewer: { name: 'Core team' } }, { requestedReviewer: null }] },
  latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'ann' } }, { state: 'CHANGES_REQUESTED', author: { login: 'bob' } }, { state: 'PENDING', author: { login: 'me' } }] },
  reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [
    { id: 't1', isResolved: false, isOutdated: true, path: 'a.ts', line: null, comments: { totalCount: 5, nodes: [comment('c1', 4, { authorAssociation: 'MEMBER' }), comment('c2', 6, { viewerDidAuthor: true, authorAssociation: 'OWNER' })] } },
  ] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: {
    totalCount: 4, checkRunCountsByState: [{ state: 'SUCCESS', count: 1 }, { state: 'FAILURE', count: 1 }], statusContextCountsByState: [{ state: 'PENDING', count: 1 }],
    nodes: [
      { __typename: 'CheckRun', databaseId: 120, name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ci.example/1', checkSuite: { workflowRun: { workflow: { name: 'CI' } } } },
      { __typename: 'CheckRun', databaseId: 121, name: 'lint', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'file:///C:/evil.exe', checkSuite: null },
      { __typename: 'StatusContext', context: 'deploy', state: 'ERROR', targetUrl: 'javascript:alert(1)' },
    ],
  } } } }] },
  timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [
    { __typename: 'PullRequestCommit', id: 'k1', commit: { oid: 'b'.repeat(40), messageHeadline: 'one', committedDate: at(0), author: { name: 'O', user: null } } },
    { __typename: 'IssueComment', ...comment('i1', 5) },
    { __typename: 'PullRequestReview', ...comment('r1', 7, { body: '' }), reviewState: 'COMMENTED' },
    { __typename: 'PullRequestReview', ...comment('r2', 8, { body: '' }), reviewState: 'APPROVED' },
    { __typename: 'PullRequestReview', ...comment('r3', 8), reviewState: 'PENDING' },
    { __typename: 'ClosedEvent', id: 'e1', createdAt: at(9), actor: null },
    { __typename: 'SomethingNew', id: 'e2' },
  ] },
  ...more,
});
const detailOf = (node, errors) => adapter({ data: { repository: { nameWithOwner: 'octo/demo', pullRequest: node } }, errors }).github.detail('octo/demo', 7, call);

test('detail: reviewers, checks and activity are told apart, and only web links survive', async () => {
  const detail = await detailOf(detailNode());
  assert.equal(detail.summary.headRepo, 'fork/demo');
  assert.equal(detail.conflicting, true);
  assert.deepEqual(detail.labels, [{ name: 'bug', color: '#ff0000' }, { name: 'odd', color: null }]);
  assert.deepEqual(detail.reviewers.map(({ name, state }) => `${name}:${state}`),
    ['ann:requested', 'Core team:requested', '无权查看的审查者:requested', 'bob:changes_requested']);
  assert.deepEqual(detail.checkRuns, [
    { id: 'run:120', name: 'unit', group: 'CI', state: 'passed', url: 'https://ci.example/1' },
    { id: 'run:121', name: 'lint', group: null, state: 'pending', url: null },
    { id: 'status:deploy', name: 'deploy', group: null, state: 'failed', url: null },
  ]);
  assert.equal(detail.checkRunsOmitted, 1);
  // Oldest first; empty comment-only reviews, unsent drafts and unknown entries are left out.
  assert.deepEqual(detail.activity.map(({ id }) => id), ['k1', 'opened', 't1', 'i1', 'r2', 'e1']);
  const thread = detail.activity.find(({ kind }) => kind === 'thread');
  assert.deepEqual([thread.omitted, thread.outdated, thread.resolved, thread.line], [3, true, false, null]);
  assert.deepEqual(thread.comments.map(({ relation }) => relation), ['member', 'self']);
  assert.equal(detail.activity.find(({ id }) => id === 'i1').relation, 'outside');
  assert.deepEqual([detail.summary.failedChecks, detail.summary.openThreads], [['deploy'], ['t1']]);
  assert.equal(detail.activityIncomplete, false);
});

test('detail: missing parts do not fail the page but are not passed off as empty', async () => {
  const detail = await detailOf(detailNode({ timelineItems: null, reviewThreads: null, commits: null, headRepository: null }), [
    { type: 'FORBIDDEN', path: ['repository', 'pullRequest', 'timelineItems'] }, { type: 'FORBIDDEN', path: ['repository', 'pullRequest', 'commits'] },
  ]);
  assert.equal(detail.activityIncomplete, true);
  assert.equal(detail.summary.checks.state, 'unavailable');
  assert.equal(detail.summary.headRepo, 'octo/demo');
  await assert.rejects(detailOf(null, [{ type: 'NOT_FOUND' }]), { code: 'not_found' });
});

test('files: pages of a hundred, patches GitHub leaves out stay null', async () => {
  const row = { filename: 'b.ts', previous_filename: 'a.ts', status: 'renamed', additions: 0, deletions: 0 };
  const { github, requests } = adapter(Array.from({ length: 100 }, () => row));
  const files = await github.files('octo/demo', 7, 2, call);
  assert.equal(requests[0].url, 'https://api.github.com/repos/octo/demo/pulls/7/files?per_page=100&page=2');
  assert.equal(files.more, true);
  assert.deepEqual(files.files[0], { path: 'b.ts', previousPath: 'a.ts', status: 'renamed', additions: 0, deletions: 0, patch: null });
  const last = await adapter([{ ...row, status: 'copied', patch: '@@ -1 +1 @@' }]).github.files('octo/demo', 7, 1, call);
  assert.deepEqual([last.more, last.files[0].status, last.files[0].patch], [false, 'modified', '@@ -1 +1 @@']);
  await assert.rejects(adapter({ message: 'x' }).github.files('octo/demo', 7, 1, call), { code: 'bad_response' });
});

test('a pasted link opens its pull request or issue; owner/repo#12 keeps the current kind', () => {
  const ref = { repo: 'octo/demo.js', number: 12 };
  for (const text of ['https://github.com/octo/demo.js/pull/12', ' github.com/octo/demo.js/pull/12/files?w=1#diff ']) {
    assert.deepEqual(model.parseReviewRef(text), { kind: 'pulls', ref }, text);
  }
  for (const text of ['https://github.com/octo/demo.js/issues/12', ' github.com/octo/demo.js/issues/12#issuecomment-1 ']) {
    assert.deepEqual(model.parseReviewRef(text), { kind: 'issues', ref }, text);
  }
  assert.deepEqual(model.parseReviewRef('octo/demo.js#12'), { kind: null, ref });
  for (const text of ['', 'fix login', '#12', 'octo/demo', 'https://evil.example/github.com/octo/demo/pull/12',
    'https://github.com.evil.example/octo/demo/pull/12', 'octo/demo#0']) assert.equal(model.parseReviewRef(text), null, text);
});

test('commits in a row by one person become one entry; failed checks come first', () => {
  const commit = (id, author) => ({ kind: 'commit', id, oid: id, title: id, author, at: at(1) });
  const rows = model.groupActivity([commit('a', 'x'), commit('b', 'x'), commit('c', 'x'), commit('d', 'y'), { kind: 'event', id: 'e', event: 'closed', author: 'y', at: at(2) }, commit('f', 'y')]);
  assert.deepEqual(rows.map(row => (row.kind === 'commits' ? row.commits.map(({ id }) => id).join('') : row.id)), ['abc', 'd', 'e', 'f']);
  const checks = ['passed', 'pending', 'failed', 'passed'].map((state, index) => ({ name: String(index), group: null, state, url: null }));
  assert.deepEqual(model.sortChecks(checks).map(({ name }) => name), ['2', '1', '0', '3']);
  assert.deepEqual(model.checkCounts(checks), [{ state: 'failed', count: 1 }, { state: 'pending', count: 1 }, { state: 'passed', count: 2 }]);
});

test('times and missing patches read plainly', () => {
  const now = Date.parse('2026-06-01T00:00:00Z');
  const ago = minutes => model.timeAgo(new Date(now - minutes * 60_000).toISOString(), now);
  assert.deepEqual([ago(0), ago(-5), ago(59), ago(60), ago(24 * 60), ago(40 * 24 * 60), ago(800 * 24 * 60)],
    ['刚刚', '刚刚', '59 分钟前', '1 小时前', '1 天前', '1 个月前', '2 年前']);
  assert.equal(model.timeAgo('nonsense', now), '');
  const file = { path: 'a', previousPath: null, status: 'modified', additions: 0, deletions: 0, patch: null };
  assert.equal(model.missingPatchReason({ ...file, patch: '@@' }), null);
  assert.match(model.missingPatchReason({ ...file, status: 'renamed' }), /只改了文件名/);
  assert.match(model.missingPatchReason(file), /二进制/);
});

const scratch = mkdtempSync(join(tmpdir(), 'aha-forge-owners-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
function emit(name) {
  const text = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [, dep] of output.matchAll(/from '\.\/([\w-]+)'/g)) emit(dep);
  const file = join(scratch, `${name}.mjs`);
  writeFileSync(file, output.replace(/from '\.\/([\w-]+)'/g, "from './$1.mjs'"));
  return pathToFileURL(file).href;
}

test('owners: who a pull request belongs to, and who works in its repository', async () => {
  const { linkOwners, splitLinkOwners } = await import(emit('link-owners-model'));
  const session = (id, more = {}) => ({ id, title: id, cwd: `C:\\work\\${id}`, status: 'idle', createdAt: 1, turnCount: 1, items: [{ kind: 'text' }], provider: 'codex', ...more });
  const link = (number, explicit = true) => ({ repo: 'octo/demo', number, explicit, pullRequest: null, failure: null });
  const owners = linkOwners({
    sessions: [session('old'), session('new', { createdAt: 9 }), session('mine'), session('gone', { status: 'closed' }), session('boss', { sessionRole: 'orchestrator' })],
    workstreams: [{ id: 'w', title: 'Ship it', status: 'active' }, { id: 'x', title: 'Done', status: 'archived' }],
    links: { 'session:mine': link(7, false), 'session:old': link(8) },
    places: [{ owner: 'session:old', cwd: 'C:\\work\\old', branch: 'feat/a' }],
    titleOf: ({ id }) => `“${id}”`,
  });
  assert.deepEqual(owners.map(({ owner }) => owner), ['workstream:w', 'session:new', 'session:old', 'session:mine']);
  const { linked, here, elsewhere } = splitLinkOwners(owners, 'Octo/Demo', 7);
  assert.deepEqual(linked.map(({ title }) => title), ['“mine”']);
  assert.deepEqual(here.map(({ owner, link: own, folder }) => [owner, own.number, folder]), [['session:old', 8, 'old']]);
  assert.deepEqual(elsewhere.map(({ owner }) => owner), ['workstream:w', 'session:new']);
});

test('places: a checkout counts by any of its remotes, and each folder is read once', async () => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const [repo, other] = ['repo', 'other'].map((name) => mkdtempSync(join(scratch, name)));
  git(repo, 'init', '-b', 'feat/x');
  git(repo, 'remote', 'add', 'origin', 'git@github.com:me/Demo.git');
  git(repo, 'remote', 'add', 'upstream', 'https://github.com/octo/demo.git');
  git(other, 'init', '-b', 'main');
  const candidates = [
    { owner: 'session:a', cwds: [repo] }, { owner: 'session:b', cwds: [other] },
    { owner: 'session:c', cwds: [scratch, join(scratch, 'missing')] }, { owner: 'workstream:w', cwds: [other, repo] },
  ];
  assert.deepEqual(await findPlaces(['OCTO/demo'], candidates), [
    { owner: 'session:a', cwd: repo, branch: 'feat/x' }, { owner: 'workstream:w', cwd: repo, branch: 'feat/x' },
  ]);
  const read = [];
  await findPlaces(['octo/demo'], candidates, async (cwd) => { read.push(cwd); throw new Error('unreadable'); });
  assert.equal(read.length, 4);
});
