import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { HubConnection, HubHttpError } from '../dist-electron/collaboration/connection.js';
import { initializeLocalCollaborationRepository } from '../dist-electron/collaboration/repository-creation.js';
import { RepositoryPreparer } from '../dist-electron/collaboration/repository-preparer.js';
import { CollaborationConfiguration } from '../dist-electron/collaboration/configuration.js';
import { CollaborationState } from '../dist-electron/collaboration/state.js';
import { runGitCommand } from '../dist-electron/git/git-exec.js';

for (const route of ['peer.signal', 'mailbox/ack']) test(route + ' generation conflict discards the stale station', { timeout: 8000 }, async t => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  let generation = 0;
  wss.on('connection', socket => socket.send(JSON.stringify({ protocol: 2, type: 'ready', generation: ++generation })));
  const links = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const requests = [];
  const connection = new HubConnection({
    url: 'http://127.0.0.1:' + wss.address().port, token: 'fixture', deviceId: 'A',
    async fetch(_url, { headers }) {
      const g = new Headers(headers).get('x-station-generation');
      requests.push(g);
      return g === '1'
        ? Response.json({ detail: { code: 'CONNECTION_GENERATION_CHANGED' } }, { status: 409 })
        : Response.json({ ok: true });
    },
    async onReady(link) { links.push(link); },
    async onChanged() {},
    onStatus(online, g) {
      if (online) (g === 1 ? first : second).resolve();
    },
  });
  t.after(async () => {
    connection.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  const signal = { protocol: 2, requestId: 'signal', action: 'peer.signal',
    payload: { sessionId: 'link-' + 'a'.repeat(32), toDeviceId: 'B', providerId: 'fixture', signal: 'YQ==' } };
  connection.start();
  await first.promise;
  const request = () => route === 'peer.signal' ? connection.command(signal) : connection.acknowledgeMailbox(connection.connectedLink, [1]);
  await assert.rejects(request(), err =>
    err instanceof HubHttpError && err.code === 'CONNECTION_GENERATION_CHANGED');
  await second.promise;
  assert.equal(links[0].signal.aborted, true);
  assert.equal(connection.connectedLink.generation, 2);
  await request();
  assert.deepEqual(requests, ['1', '2']);
});

test('local directory bootstrap preserves staged files and refuses nested repositories', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'aha-local-boot-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const create = async name => { const path = join(tmp, name); await mkdir(path); return path; };
  const ordinary = await create('ordinary');
  const first = await initializeLocalCollaborationRepository(ordinary);
  assert.equal(first.branch, 'main');
  assert.equal((await initializeLocalCollaborationRepository(ordinary)).commit, first.commit);
  const empty = await create('empty');
  const git = async args => {
    const result = await runGitCommand(args, { cwd: empty });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  await git(['init', '-b', 'main']);
  await writeFile(join(empty, 'staged.txt'), 'untouched');
  await git(['add', 'staged.txt']);
  await initializeLocalCollaborationRepository(empty);
  assert.equal(await git(['diff', '--cached', '--name-only']), 'staged.txt');
  assert.equal(await git(['ls-tree', '--name-only', 'HEAD']), '');
  const container = await create('container');
  const nested = join(container, 'nested');
  await mkdir(nested);
  await initializeLocalCollaborationRepository(nested);
  await assert.rejects(initializeLocalCollaborationRepository(container));
});

test('accepting device auto-authorizes a managed bundle mount without cloning', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'aha-auto-local-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const state = new CollaborationState(join(tmp, 'state.json'));
  const projectId = 'prj_11111111-1111-1111-1111-111111111111';
  const project = { id: projectId, revision: 1, repositoryIdentity: {
    provider: 'none', objectFormat: 'sha1', initialCommit: 'a'.repeat(40),
  } };
  const snapshot = { entities: { project: [project], device: [], binding: [] } };
  const settings = { enabled: true, directory: tmp, allowRemotePush: true, allowOriginApproval: false, revision: 1 };
  await state.updateDevice('account', () => ({
    deviceId: 'B', registrationRequestId: 'register', config: { acceptingTasks: true }, autoPrepare: settings,
  }));
  const reports = [];
  const configuration = new CollaborationConfiguration(state, () => ({
    key: 'account', snapshot, link: { gitBundle: true, current: () => true },
    connection: { async command(command) { reports.push(command); return { id: projectId, revision: 5 }; } },
  }), () => [], () => {}, async () => '', tmp);
  const prep = new RepositoryPreparer(state, configuration,
    () => ({ key: 'account', snapshot, connected: true, generation: 1, canReceiveBundle: () => true }),
    async () => { throw new Error('unexpected GitHub request'); },
    async () => { throw new Error('unexpected clone'); });
  t.after(() => prep.close());
  prep.synchronize();
  let grant;
  for (let i = 0; i < 100; i++) {
    grant = configuration.getProjectGrant(projectId);
    if (grant) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(grant?.authorized && grant.managed);
  assert.equal(grant.allowOriginApproval, true);
  assert.equal(grant.allowRemotePush, false);
  assert.equal(grant.mount.path, join(tmp, 'local-' + projectId));
  assert.ok(reports.some(command => command.action === 'binding.report'));
});
