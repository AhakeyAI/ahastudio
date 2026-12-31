import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ForgeCredentials } from '../dist-electron/forge/forge-credentials.js';
import { ForgeHttp } from '../dist-electron/forge/forge-http.js';
import { parseForgeRemote } from '../dist-electron/forge/forge-remote.js';
import { ForgeService } from '../dist-electron/forge/forge-service.js';
import { ForgeStore } from '../dist-electron/forge/forge-store.js';
import { GitHubAdapter, summarizeChecks } from '../dist-electron/forge/github-adapter.js';

const HOST = 'github.com';
const API = 'https://api.github.com';
const token = name => `test-token-${name}`;
const credential = (name = 'app', source = 'app') => ({ host: HOST, token: token(name), source });
const json = (body, init) => new Response(JSON.stringify(body), init);
const fails = (code, more = {}) => error => {
  assert.equal(error.code, code);
  for (const [key, value] of Object.entries(more)) assert.deepEqual(error.details[key], value);
  return true;
};

const cipher = {
  encrypt: plain => Buffer.from(plain).toString('base64'),
  decrypt: text => Buffer.from(text, 'base64').toString(),
};

function memorySecrets(rows = {}) {
  const map = new Map(Object.entries(rows));
  return {
    map,
    readForgeSecrets: async () => [...map].map(([host, ciphertext]) => ({ host, ciphertext })),
    saveForgeSecret: async ({ host, ciphertext }) => { map.set(host, ciphertext); },
    deleteForgeSecret: async host => { map.delete(host); },
  };
}

/** Records every request; `handler` answers it. */
function recorder(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init, body: init.body && JSON.parse(init.body) });
    return handler(calls.at(-1), calls.length);
  };
  return { calls, fetch };
}

test('remote URLs: every Git form maps to host and repository, credentials are dropped', () => {
  const cases = {
    'https://github.com/AhakeyAI/ahastudio.git': 'github.com AhakeyAI/ahastudio',
    'https://github.com/AhakeyAI/ahastudio/': 'github.com AhakeyAI/ahastudio',
    'https://user:hunter2@GitHub.com/a/b.git?x=1#y': 'github.com a/b',
    'https://***@github.com/a/b.git': 'github.com a/b',
    'git@github.com:a/b.git': 'github.com a/b',
    'github.com:a/b': 'github.com a/b',
    'ssh://git@github.com:22/a/b.git': 'github.com a/b',
    'ssh://git@ssh.github.com:443/a/b.git': 'github.com a/b',
    'git@gitlab.example.com:group/sub/team/app.git': 'gitlab.example.com group/sub/team/app',
    'https://git.example.com:8443/a/b.git': 'git.example.com:8443 a/b',
    // Look-alikes stay hosts of their own.
    'https://github.com.evil.example/a/b': 'github.com.evil.example a/b',
    'https://github.com@evil.example/a/b': 'evil.example a/b',
  };
  for (const [url, expected] of Object.entries(cases)) {
    const parsed = parseForgeRemote(url);
    assert.equal(parsed && `${parsed.host} ${parsed.path}`, expected, url);
  }
  for (const url of ['', 'C:\\repo\\x', 'C:/repo/x', '/srv/git/x.git', '../x', 'file:///srv/x/y.git', 'https://github.com/only', 'https://github.com/a/b/c', 'git@github.com:a/..']) {
    assert.equal(parseForgeRemote(url), null, url);
  }
});

test('credentials: app token, then GH_TOKEN, GITHUB_TOKEN and gh; every one is known to redaction', async () => {
  const secrets = memorySecrets({ [HOST]: cipher.encrypt(token('app')) });
  const env = { GH_TOKEN: token('env1'), GITHUB_TOKEN: token('env2') };
  let ghCalls = 0;
  const credentials = new ForgeCredentials(new ForgeStore(secrets, cipher), { env, readGh: async () => { ghCalls += 1; return token('gh'); } });
  const order = [];
  const step = async () => { const found = await credentials.resolve(HOST); order.push([found.source, found.token]); };
  await step();
  secrets.map.clear(); await step();
  delete env.GH_TOKEN; await step();
  assert.equal(ghCalls, 0);
  delete env.GITHUB_TOKEN; await step(); await step();
  assert.deepEqual(order, [['app', token('app')], ['GH_TOKEN', token('env1')], ['GITHUB_TOKEN', token('env2')], ['gh', token('gh')], ['gh', token('gh')]]);
  assert.equal(ghCalls, 1, 'gh is not started again within a minute');
  assert.deepEqual(credentials.secrets(), ['app', 'env1', 'env2', 'gh'].map(token));
  credentials.protect('a');
  assert.equal(credentials.secrets().length, 4, 'a value that short would mask ordinary text');
});

test('credentials: an unreadable or malformed earlier source stops the search; a gh failure is not remembered', async () => {
  let ghCalls = 0;
  const readGh = async () => { ghCalls += 1; if (ghCalls === 1) throw new Error('boom'); return ghCalls === 2 ? null : token('gh'); };
  const broken = { ...cipher, decrypt() { throw new Error('other computer'); } };
  await assert.rejects(new ForgeCredentials(new ForgeStore(memorySecrets({ [HOST]: 'AAAA' }), broken), { env: { GH_TOKEN: token('env') }, readGh }).resolve(HOST),
    fails('credential_unreadable', { source: 'app' }));
  await assert.rejects(new ForgeCredentials(new ForgeStore(memorySecrets(), cipher), { env: { GH_TOKEN: 'bad\ntoken-value' }, readGh }).resolve(HOST),
    fails('invalid_token', { source: 'GH_TOKEN' }));
  assert.equal(ghCalls, 0);
  const credentials = new ForgeCredentials(new ForgeStore(memorySecrets(), cipher), { env: {}, readGh });
  await assert.rejects(credentials.resolve(HOST), /boom/);
  assert.equal(await credentials.resolve(HOST), null);
  assert.equal((await credentials.resolve(HOST)).source, 'gh');
});

test('store: refuses to save when the system cannot encrypt', async () => {
  const secrets = memorySecrets();
  const store = new ForgeStore(secrets, { ...cipher, encrypt() { throw new Error('no keyring'); } });
  await assert.rejects(store.saveToken(HOST, token('x')), fails('encryption_unavailable'));
  assert.equal(secrets.map.size, 0);
});

test('http: an ETag is reused per account, and a 304 returns the stored body', async () => {
  const { calls, fetch } = recorder(call => call.headers['if-none-match']
    ? new Response(null, { status: 304 }) : json({ n: 1 }, { headers: { etag: '"v1"' } }));
  const http = new ForgeHttp(fetch);
  const url = `${API}/repos/a/b/issues`;
  assert.deepEqual(await http.json({ url, credential: credential() }), { n: 1 });
  assert.deepEqual(await http.json({ url, credential: credential() }), { n: 1 });
  await http.json({ url, credential: credential('someone-else') });
  assert.deepEqual(calls.map(call => call.headers['if-none-match']), [undefined, '"v1"', undefined]);
});

test('http: a redirect to another host never carries the credential, not even on the way back', async () => {
  const hops = { '/logs': 'https://storage.example/x', '/x': `${API}/back`, '/moved': '/new' };
  const { calls, fetch } = recorder(call => {
    const location = hops[new URL(call.url).pathname];
    return location ? new Response(null, { status: 302, headers: { location } }) : json({ ok: true });
  });
  const http = new ForgeHttp(fetch);
  await http.json({ url: `${API}/logs`, credential: credential() });
  await http.json({ url: `${API}/moved`, credential: credential() });
  assert.deepEqual(calls.map(call => [call.url, !!call.headers.authorization]), [
    [`${API}/logs`, true], ['https://storage.example/x', false], [`${API}/back`, false],
    [`${API}/moved`, true], [`${API}/new`, true],
  ]);
  hops['/plain'] = 'http://api.github.com/x';
  hops['/loop'] = '/loop';
  await assert.rejects(http.json({ url: `${API}/plain`, credential: credential() }), fails('bad_response'));
  await assert.rejects(http.json({ url: `${API}/loop`, credential: credential() }), fails('bad_response'));
  await assert.rejects(http.json({ url: `${API}/moved`, method: 'POST', body: {}, credential: credential() }), fails('bad_response'));
});

test('http: rate limits pause requests until the host allows them again', async () => {
  let now = 1_000_000_000_000;
  let reply;
  const { calls, fetch } = recorder(() => reply());
  const http = new ForgeHttp(fetch, { now: () => now });
  const rest = who => http.json({ url: `${API}/user`, credential: credential(who) });
  const graphql = who => http.json({ url: `${API}/graphql`, method: 'POST', body: {}, credential: credential(who) });

  // Retry-After stops the whole account, but not another one.
  reply = () => json({}, { status: 403, headers: { 'retry-after': '30' } });
  await assert.rejects(rest('a'), fails('rate_limited', { retryAt: now + 30_000 }));
  reply = () => json({ ok: 1 });
  await assert.rejects(graphql('a'), fails('rate_limited'));
  assert.equal(calls.length, 1);
  await rest('b');
  now += 30_001;
  await rest('a');

  // A spent quota stops only its own API, even when the last answer was fine.
  reply = () => json({ ok: 1 }, { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 60) } });
  await rest('c');
  reply = () => json({ ok: 1 });
  await assert.rejects(rest('c'), fails('rate_limited'));
  await graphql('c');

  reply = () => json({}, { status: 429 });
  await assert.rejects(rest('d'), fails('rate_limited', { retryAt: now + 60_000 }));

  reply = () => json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403 });
  await assert.rejects(rest('e'), fails('rate_limited', { retryAt: now + 60_000 }));
  reply = () => json({ ok: 1 });
  await assert.rejects(graphql('e'), fails('rate_limited'));

  reply = () => json({}, { status: 429, headers: { 'retry-after': new Date(now + 90_000).toUTCString() } });
  await assert.rejects(rest('f'), fails('rate_limited', { retryAt: Math.floor((now + 90_000) / 1000) * 1000 }));
});

test('http: failures are told apart, and none of them quotes the response or the token', async () => {
  const sso = 'required; url=https://github.com/orgs/acme/sso?authorization_request=abc';
  for (const [status, headers, code, more] of [
    [401, {}, 'unauthorized', { source: 'gh' }],
    [403, {}, 'forbidden', {}],
    [403, { 'x-github-sso': sso }, 'sso_required', { url: 'https://github.com/orgs/acme/sso?authorization_request=abc' }],
    [403, { 'x-github-sso': 'required; url=https://evil.example/x' }, 'sso_required', { url: undefined }],
    [404, {}, 'not_found', {}],
    [502, {}, 'server_error', {}],
  ]) {
    const http = new ForgeHttp(async () => json({ message: 'SECRET-BODY' }, { status, headers }));
    await assert.rejects(http.json({ url: `${API}/user`, credential: credential('x', 'gh') }), error => {
      assert.doesNotMatch(JSON.stringify(error.toFailure()), /SECRET-BODY|test-token/);
      return fails(code, more)(error);
    });
  }
  const broken = new ForgeHttp(async () => { throw new Error('net::ERR_PROXY test-token-x'); });
  await assert.rejects(broken.json({ url: `${API}/user`, credential: credential() }), fails('offline'));
});

test('http: cancelling and timing out are different outcomes, also while the body is read', async () => {
  const waits = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const stalls = async (_url, { signal }) => new Response(new ReadableStream({
    start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason)); },
  }));
  for (const fetch of [waits, stalls]) {
    const controller = new AbortController();
    const pending = new ForgeHttp(fetch).json({ url: `${API}/user`, credential: credential(), signal: controller.signal });
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(pending, fails('cancelled'));
    // Node's AbortSignal.timeout does not keep the process alive.
    const alive = setTimeout(() => {}, 5_000);
    await assert.rejects(new ForgeHttp(fetch, { timeoutMs: 10 }).json({ url: `${API}/user`, credential: credential() }), fails('timeout'));
    clearTimeout(alive);
  }
});

test('checks: any failure wins, unknown states count as unfinished, no checks is not a pass', () => {
  const rollup = (state, runs, statuses = {}) => ({ state, contexts: {
    totalCount: 9,
    checkRunCountsByState: Object.entries(runs).map(([name, count]) => ({ state: name, count })),
    statusContextCountsByState: Object.entries(statuses).map(([name, count]) => ({ state: name, count })),
  } });
  assert.deepEqual(summarizeChecks(null), { state: 'none', total: 0, failed: 0, pending: 0 });
  assert.deepEqual(summarizeChecks(rollup('SUCCESS', { SUCCESS: 7, SKIPPED: 2, FAILURE: 0 })), { state: 'passing', total: 9, failed: 0, pending: 0 });
  assert.deepEqual(summarizeChecks(rollup('PENDING', { FAILURE: 1, IN_PROGRESS: 2 }, { ERROR: 1 })), { state: 'failing', total: 9, failed: 2, pending: 2 });
  assert.equal(summarizeChecks(rollup('SUCCESS', { BRAND_NEW: 1 })).state, 'pending');
  assert.equal(summarizeChecks({ state: 'EXPECTED', contexts: null }).state, 'pending');
});

const candidate = (number, headRefOid, repo) => ({ number, headRefOid, headRepository: repo && { nameWithOwner: repo } });
const repository = (nameWithOwner, open = [], done = [], parent = null) => ({ nameWithOwner, open: { nodes: open }, done: { nodes: done }, parent });
const pullRequest = (extra = {}) => ({
  title: 'Fix it', url: 'https://github.com/me/app/pull/7', state: 'OPEN', isDraft: true, headRefOid: 'x', baseRefName: 'main', reviewDecision: 'CHANGES_REQUESTED',
  reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }, { isResolved: false }] },
  commits: { nodes: [{ commit: { statusCheckRollup: null } }] }, ...extra,
});

test('github: finds the branch in its own repository or the parent, never the same name from another fork', async () => {
  let found;
  const github = new GitHubAdapter(new ForgeHttp(async () => json({ data: { repository: found } })));
  const find = head => github.findPullRequest({ host: HOST, path: 'me/app' }, 'fix', head, { credential: credential() });
  const at = ref => ref && `${ref.repo.path}#${ref.number}`;

  found = repository('me/app', [candidate(9, 'z', 'stranger/app'), candidate(8, 'y', null), candidate(7, 'x', 'me/app')]);
  assert.equal(at(await find('local')), 'me/app#7');
  found = repository('me/app', [], [], repository('acme/app', [candidate(12, 'x', 'me/app')]));
  assert.equal(at(await find('local')), 'acme/app#12');
  // An open one wins over a closed one; a closed one counts only while the branch still is at its head.
  found = repository('me/app', [], [candidate(3, 'local', 'me/app')], repository('acme/app', [candidate(12, 'x', 'me/app')]));
  assert.equal(at(await find('local')), 'acme/app#12');
  found = repository('me/app', [], [candidate(3, 'local', 'me/app')]);
  assert.equal(at(await find('local')), 'me/app#3');
  assert.equal(at(await find('moved-on')), null);
  assert.equal(at(await find(null)), null);
});

test('github: parts the token may not read are reported as such, a missing repository is not an empty result', async () => {
  let reply;
  const github = new GitHubAdapter(new ForgeHttp(async () => json(reply)));
  const ref = { repo: { host: HOST, path: 'me/app' }, number: 7, headRepo: 'me/app', headBranch: 'fix' };
  const read = () => github.pullRequest(ref, { credential: credential() });

  reply = { data: { repository: { pullRequest: pullRequest() } } };
  const full = await read();
  assert.deepEqual([full.state, full.draft, full.checks.state, full.reviewDecision, full.unresolvedThreads, full.unresolvedIncomplete],
    ['open', true, 'none', 'changes_requested', 1, false]);

  reply = {
    data: { repository: { pullRequest: pullRequest({ reviewThreads: null }) } },
    errors: ['reviewThreads', 'commits'].map(field => ({ type: 'FORBIDDEN', path: ['repository', 'pullRequest', field] })),
  };
  const partial = await read();
  assert.deepEqual([partial.title, partial.checks.state, partial.unresolvedThreads], ['Fix it', 'unavailable', null]);

  for (const [errors, code] of [
    [[{ type: 'NOT_FOUND' }], 'not_found'], [[{ type: 'FORBIDDEN', message: 'Resource protected by organization SAML enforcement.' }], 'sso_required'],
    [[{ type: 'FORBIDDEN' }], 'forbidden'], [[{ type: 'RATE_LIMITED' }], 'rate_limited'], [[], 'bad_response'],
  ]) {
    reply = { data: { repository: null }, errors };
    await assert.rejects(github.findPullRequest(ref.repo, 'fix', 'x', { credential: credential() }), fails(code));
  }
});

/** A service on a real Git repository with a fake GitHub behind it. */
function setup(t, { remote, handler, env = {}, readGh = async () => null, secrets = memorySecrets() }) {
  const cwd = mkdtempSync(join(tmpdir(), 'aha-forge-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'fix');
  git('commit', '-q', '--allow-empty', '-m', 'one');
  if (remote) git('remote', 'add', 'origin', remote);
  const { calls, fetch } = recorder(handler ?? (() => json({ data: { viewer: { login: 'octo' } } })));
  const store = new ForgeStore(secrets, cipher);
  const credentials = new ForgeCredentials(store, { env, readGh });
  return { cwd, git, calls, secrets, credentials, service: new ForgeService(store, credentials, new GitHubAdapter(new ForgeHttp(fetch))) };
}

const answers = (state = {}) => call => call.body.query.includes('Candidates')
  ? json({ data: { repository: repository('me/app', state.open ?? [candidate(7, 'x', 'me/app')]) } })
  : json({ data: { repository: { pullRequest: pullRequest() } } });

test('service: the branch checked out in a repository maps to its pull request', async t => {
  const state = {};
  // GitHub answers only once both callers got as far as asking it.
  let arrived = 0;
  let open;
  const both = new Promise(resolve => { open = resolve; });
  const secrets = memorySecrets();
  secrets.readForgeSecrets = async () => { arrived += 1; if (arrived === 2) setImmediate(open); return []; };
  const { cwd, git, calls, service } = setup(t, {
    remote: 'https://github.com/me/app.git', env: { GH_TOKEN: token('env') }, secrets,
    handler: async call => { await both; return answers(state)(call); },
  });
  const [first, second] = await Promise.all([service.branchStatus(cwd), service.branchStatus(cwd)]);
  assert.equal(calls.length, 2, 'two callers share one lookup and one read');
  assert.deepEqual(first, second);
  assert.deepEqual([first.kind, first.branch, first.localHead, first.pullRequest.number], ['pull-request', 'fix', git('rev-parse', 'HEAD'), 7]);
  assert.deepEqual(calls[0].body.variables, { owner: 'me', name: 'app', branch: 'fix' });
  assert.doesNotMatch(JSON.stringify(first), /test-token/);

  state.open = [];
  assert.deepEqual(await service.branchStatus(cwd), { kind: 'no-pull-request', repo: { host: HOST, path: 'me/app' }, branch: 'fix' });

  // Several remotes and nothing pushed yet: origin is where the branch would go.
  git('remote', 'add', 'upstream', 'https://github.com/acme/app.git');
  assert.equal((await service.branchStatus(cwd)).repo.path, 'me/app');
  git('checkout', '-q', '--detach');
  assert.deepEqual(await service.branchStatus(cwd), { kind: 'no-branch' });
});

test('service: another host gets no request and its credentials are not even looked up', async t => {
  let looked = 0;
  const secrets = memorySecrets();
  const read = secrets.readForgeSecrets;
  secrets.readForgeSecrets = () => { looked += 1; return read(); };
  const { cwd, calls, service } = setup(t, {
    remote: 'git@git.example.com:me/app.git', env: { GH_TOKEN: token('env') }, secrets, readGh: async () => { looked += 1; return token('gh'); },
  });
  assert.deepEqual(await service.branchStatus(cwd), { kind: 'unsupported-host', host: 'git.example.com' });
  assert.equal((await service.hostStatus('git.example.com')).failure.code, 'unsupported_host');
  await assert.rejects(service.saveToken('git.example.com', token('x')), fails('unsupported_host'));
  assert.deepEqual([calls.length, looked], [0, 0]);
});

test('service: folders without a usable remote say so; no credential means signed out', async t => {
  const local = setup(t, {});
  assert.deepEqual(await local.service.branchStatus(local.cwd), { kind: 'no-remote' });
  const signedOut = setup(t, { remote: 'https://github.com/me/app.git' });
  assert.equal((await signedOut.service.branchStatus(signedOut.cwd)).failure.code, 'signed_out');
  assert.equal(signedOut.calls.length, 0);
});

test('service: a rejected token is reported with its source and no other account is tried', async t => {
  let ghCalls = 0;
  const { cwd, calls, service, secrets } = setup(t, {
    remote: 'https://github.com/me/app.git', handler: () => json({}, { status: 401 }),
    env: { GH_TOKEN: token('env') }, readGh: async () => { ghCalls += 1; return token('gh'); },
    secrets: memorySecrets({ [HOST]: cipher.encrypt(token('app')) }),
  });
  const status = await service.branchStatus(cwd);
  assert.deepEqual([status.failure.code, status.failure.source], ['unauthorized', 'app']);
  const host = await service.hostStatus(HOST);
  assert.deepEqual([host.source, host.saved, host.account, host.failure.code], ['app', true, null, 'unauthorized']);
  assert.deepEqual([...new Set(calls.map(call => call.headers.authorization))], [`Bearer ${token('app')}`]);
  assert.equal(ghCalls, 0);
  assert.equal(secrets.map.size, 1, 'the saved token stays until the person removes it');
});

test('service: a new gh sign-in is used right after the old one was rejected', async t => {
  let current = token('old');
  const { cwd, service } = setup(t, {
    remote: 'https://github.com/me/app.git', readGh: async () => current,
    handler: call => call.headers.authorization === `Bearer ${token('old')}` ? json({}, { status: 401 }) : answers()(call),
  });
  assert.equal((await service.branchStatus(cwd)).failure.source, 'gh');
  current = token('new');
  assert.equal((await service.branchStatus(cwd)).kind, 'pull-request');
});

test('service: saving a token checks it first and stores it encrypted; deleting it brings gh back', async t => {
  let status = 401;
  const { service, secrets, credentials } = setup(t, {
    readGh: async () => token('gh'),
    handler: call => status === 401 ? json({}, { status }) : json({ data: { viewer: { login: call.headers.authorization.endsWith('gh') ? 'gh-user' : 'octo' } } }),
  });
  await assert.rejects(service.saveToken(HOST, token('new')), fails('unauthorized'));
  assert.equal(secrets.map.size, 0);
  assert.ok(credentials.secrets().includes(token('new')), 'a refused token is kept out of the logs too');
  status = 200;
  assert.deepEqual(await service.saveToken(HOST, `  ${token('new')}\n`), { host: HOST, login: 'octo', source: 'app' });
  assert.equal(secrets.map.get(HOST), cipher.encrypt(token('new')));
  assert.equal((await service.hostStatus(HOST)).account.login, 'octo');
  await service.deleteToken(HOST);
  const after = await service.hostStatus(HOST);
  assert.deepEqual([after.source, after.saved, after.account.login], ['gh', false, 'gh-user']);
});

test('service: closing the app cancels a running lookup', async t => {
  const { cwd, service } = setup(t, {
    remote: 'https://github.com/me/app.git', env: { GH_TOKEN: token('env') },
    handler: ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); service.dispose(); }),
  });
  assert.equal((await service.branchStatus(cwd)).failure.code, 'cancelled');
});
