import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { dialog, ipcMain, safeStorage } from 'electron';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { HubConnection, HubHttpError } from '../dist-electron/collaboration/connection.js';
import { initializeLocalCollaborationRepository } from '../dist-electron/collaboration/repository-creation.js';
import { RepositoryPreparer } from '../dist-electron/collaboration/repository-preparer.js';
import { CollaborationConfiguration } from '../dist-electron/collaboration/configuration.js';
import { CollaborationService } from '../dist-electron/collaboration/service.js';
import { discoverProject } from '../dist-electron/collaboration/project-identity.js';
import { CollaborationState } from '../dist-electron/collaboration/state.js';
import { registerPrivateRepositoryIpc } from '../dist-electron/ipc/collaboration.js';
import { runGitCommand } from '../dist-electron/git/git-exec.js';

for (const [action, status, code, rejection] of [
  ['peer.signal', 403, 'STREAM_FORBIDDEN', null],
  ['stream.unsubscribe', 403, 'STREAM_FORBIDDEN', 'identity-rejected'],
  ['peer.signal', 401, 'STREAM_FORBIDDEN', 'identity-rejected'],
  ['peer.signal', 403, undefined, 'identity-rejected'],
  ['peer.signal', 403, 'OTHER_FORBIDDEN', 'identity-rejected'],
  ['peer.signal', 400, 'AUTH_INVALID', 'identity-rejected'],
  ['peer.signal', 426, 'STREAM_FORBIDDEN', 'upgrade-required'],
]) test(`${action} HTTP ${status} ${code} -> ${rejection ?? 'peer only'}`, { timeout: 8000 }, async t => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  wss.on('connection', socket => socket.send(JSON.stringify({ protocol: 2, type: 'ready', generation: 1 })));
  const ready = Promise.withResolvers();
  const rejected = [];
  const connection = new HubConnection({
    url: 'http://127.0.0.1:' + wss.address().port, token: 'fixture', deviceId: 'B',
    async fetch(_url, { body }) {
      const { toDeviceId } = JSON.parse(body).payload;
      return toDeviceId === 'C' ? Response.json({ ok: true }) : Response.json({ detail: { code } }, { status });
    },
    async onReady() {},
    async onChanged() {},
    onStatus(online, _generation, reason) {
      if (online) ready.resolve();
      if (reason) rejected.push(reason);
    },
  });
  t.after(async () => {
    connection.stop();
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
  });
  connection.start();
  await ready.promise;
  const link = connection.connectedLink;
  const signal = toDeviceId => ({ protocol: 2, requestId: 'signal-' + toDeviceId, action: 'peer.signal',
    payload: { sessionId: 'link-' + 'a'.repeat(32), toDeviceId, providerId: 'fixture', signal: 'YQ==' } });
  const command = action === 'peer.signal' ? signal('A') :
    { protocol: 2, requestId: 'unsubscribe', action, payload: { subscriptionId: 'a'.repeat(32) } };
  await assert.rejects(connection.command(command), error =>
    error instanceof HubHttpError && error.status === status && error.code === code);
  assert.deepEqual(rejected, rejection ? [rejection] : []);
  assert.equal(link.signal.aborted, Boolean(rejection));
  assert.equal(connection.connectedLink, rejection ? undefined : link);
  if (!rejection) {
    assert.deepEqual(await connection.command(signal('C')), { ok: true });
    const revoked = once(link.signal, 'abort');
    for (const socket of wss.clients) socket.close(4401);
    await revoked;
    assert.deepEqual(rejected, ['identity-rejected']);
    assert.equal(connection.connectedLink, undefined);
  }
});

for (const route of ['peer.signal', 'mailbox/ack', 'bundleChunk']) test(route + ' generation conflict discards the stale station', { timeout: 8000 }, async t => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  let generation = 0;
  wss.on('connection', socket => socket.send(JSON.stringify({
    protocol: 2, type: 'ready', generation: ++generation, capabilities: ['p2p-control-v1', 'git-bundle-v1'],
  })));
  const links = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const requests = [];
  let unrelated = route === 'bundleChunk';
  const late = Promise.withResolvers();
  let delayConflict = false;
  const connection = new HubConnection({
    url: 'http://127.0.0.1:' + wss.address().port, token: 'fixture', deviceId: 'A', peerControl: true,
    async fetch(_url, { headers }) {
      const g = new Headers(headers).get('x-station-generation');
      requests.push(g);
      if (unrelated) return Response.json({ detail: { code: 'ANOTHER_CONFLICT' } }, { status: 409 });
      if (delayConflict) { delayConflict = false; await late.promise; }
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
  const request = () => route === 'peer.signal' ? connection.command(signal) : route === 'mailbox/ack'
    ? connection.acknowledgeMailbox(connection.connectedLink, [1])
    : connection.bundleChunk(connection.connectedLink, 'a'.repeat(32), 0);
  let stale;
  if (route === 'bundleChunk') {
    await assert.rejects(request(), err => err instanceof HubHttpError && err.code === 'GIT_BUNDLE_CHUNK_FAILED');
    assert.equal(connection.connectedLink.generation, 1);
    unrelated = false;
    delayConflict = true;
    stale = assert.rejects(request(), err => err.code === 'CONNECTION_GENERATION_CHANGED');
  }
  await assert.rejects(request(), err =>
    err instanceof HubHttpError && err.code === 'CONNECTION_GENERATION_CHANGED');
  await second.promise;
  assert.equal(links[0].signal.aborted, true);
  assert.equal(connection.connectedLink.generation, 2);
  late.resolve();
  await stale;
  await request();
  assert.equal(connection.connectedLink.generation, 2);
  assert.deepEqual(requests, route === 'bundleChunk' ? ['1', '1', '1', '2'] : ['1', '2']);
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
  const nested = join(container, 'level-one', 'nested');
  await mkdir(nested, { recursive: true });
  await initializeLocalCollaborationRepository(nested);
  await assert.rejects(initializeLocalCollaborationRepository(container));
  await assert.rejects(initializeLocalCollaborationRepository(homedir()));
  await assert.rejects(initializeLocalCollaborationRepository(tmpdir()));
});

test('accepting device auto-authorizes a managed bundle mount without cloning', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'aha-auto-local-'));
  const database = await openProfile(join(tmp, 'profile'));
  t.after(async () => {
    await database.close();
    await rm(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const state = new CollaborationState(database.appState);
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
  assert.equal(grant.allowOriginApproval, settings.allowOriginApproval);
  assert.equal(grant.allowRemotePush, false);
  assert.equal(grant.mount.path, join(tmp, 'local-' + projectId));
  assert.ok(reports.some(command => command.action === 'binding.report'));
});

for (const timing of ['offline and restart', 'waiting for a receipt']) {
  test('legacy Hub supplement stays retired after reauthorization: ' + timing, { timeout: 20_000 }, async t => {
    const storage = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async value => safeStorage.encryptString(value),
      decryptStringAsync: async value => ({ result: safeStorage.decryptString(value) }),
    };
    Object.assign(safeStorage, storage);
    t.after(() => { for (const key of Object.keys(storage)) delete safeStorage[key]; });
    const profile = await mkdtemp(join(tmpdir(), 'aha-legacy-supplement-'));
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    const account = { hubUrl: 'http://127.0.0.1:' + wss.address().port, ownerId: 'owner' };
    let service;
    const enteredReceipt = Promise.withResolvers();
    const reply = Promise.withResolvers();
    t.after(async () => {
      reply.resolve();
      await service?.close();
      await database.close();
      for (const socket of wss.clients) socket.terminate();
      await new Promise(resolve => wss.close(resolve));
      await rm(profile, { recursive: true, force: true, maxRetries: 4 });
    });
    const first = join(profile, 'first');
    const second = join(profile, 'second');
    await Promise.all([mkdir(first), mkdir(second)]);
    await Promise.all([initializeLocalCollaborationRepository(first), initializeLocalCollaborationRepository(second)]);
    const projects = await Promise.all([first, second].map(async (cwd, index) => ({
      id: 'project-' + index, revision: 1, name: 'Project ' + index,
      repositoryIdentity: (await discoverProject(cwd)).repositoryIdentity,
    })));
    let deviceId;
    let generation = 0;
    let online = true;
    wss.on('connection', socket => {
      if (online) socket.send(JSON.stringify({ protocol: 2, type: 'ready', generation: ++generation }));
    });
    const sent = [];
    const receipts = [];
    const oldText = 'Retired follow-up must never be resent';
    let refuseInitialDelivery = timing === 'waiting for a receipt';
    let refuseOtherDelivery = refuseInitialDelivery;
    let otherDelivered = false;
    const tasks = () => projects.map((project, index) => ({
      id: 'task-' + index, revision: 1, title: 'Fixture', objective: 'Fixture', projectId: project.id,
      sourceDeviceId: deviceId, targetDeviceId: 'B', agentId: 'codex', resource: 'repository',
      dependencies: [], inputs: [], attemptId: 'attempt-' + index, status: 'running',
      stopRequested: false, continueAllowed: false, pendingFollowups: [], evidence: [],
    }));
    const fakeHub = async (url, init) => {
      const route = new URL(url).pathname.split('/').at(-1);
      const body = init.body && JSON.parse(init.body);
      if (route === 'identity') return Response.json({ ownerId: account.ownerId, deviceId });
      if (route === 'events') return Response.json({ protocol: 2, cursor: 0, events: [] });
      if (route === 'snapshot') return Response.json({ protocol: 2, cursor: 0, entities: {
        device: [], project: projects, binding: [], meeting: [], message: [], task: tasks(),
        approval: [], native: [], history: [], nativecontrol: [],
      } });
      if (route === 'task-command-receipts') {
        receipts.push(body);
        if (body.requestId === 'retired') {
          enteredReceipt.resolve();
          await reply.promise;
        }
        return Response.json({ protocol: 2, requestId: body.requestId, found: false });
      }
      assert.equal(route, 'commands');
      if (body.action === 'device.register') {
        deviceId = body.payload.deviceId;
        return Response.json({ value: { deviceToken: 'fixture-token', device: { id: deviceId } } });
      }
      if (body.action === 'binding.report') return Response.json({});
      assert.equal(body.action, 'task.control');
      sent.push(body);
      if (body.requestId === 'retired' && refuseInitialDelivery) {
        refuseInitialDelivery = false;
        return Response.json({}, { status: 503 });
      }
      if (body.requestId === 'other') {
        if (refuseOtherDelivery) {
          refuseOtherDelivery = false;
          return Response.json({}, { status: 503 });
        }
        otherDelivered = true;
      }
      return Response.json({ value: tasks().find(task => task.id === body.payload.taskId) });
    };
    const wait = async predicate => {
      for (let n = 0; n < 300; n++) {
        if (await predicate()) return;
        await delay(25);
      }
      assert.fail('Timed out waiting for legacy Hub fixture');
    };
    const database = await openProfile(join(profile, 'profiles', 'default'));
    const db = database.appState;
    const connect = async () => {
      service = new CollaborationService({ db, allowLoopback: true, fetch: fakeHub });
      await service.connect(account, 'fixture-control');
      await wait(() => service.getStatus().connected);
    };
    const readOutbox = async () => {
      const state = (await db.readCollaboration('devices')).document;
      return state.devices[JSON.stringify([account.hubUrl, account.ownerId])].outbox;
    };
    const control = (index, operation, requestId, text) => service.send('task.control', {
      taskId: 'task-' + index, attemptId: 'attempt-' + index, operation, ...(text ? { text } : {}),
    }, requestId);

    await connect();
    await service.configuration.authorizeProject(projects[0].id, first);
    await service.configuration.authorizeProject(projects[1].id, second);
    const oldOutboxEntry = { protocol: 2, action: 'task.control', requestId: 'old-format', payload: {
      taskId: 'task-0', attemptId: 'attempt-0', operation: 'supplement', text: 'Loaded from the old outbox format',
    } };
    if (timing === 'offline and restart') {
      online = false;
      for (const socket of wss.clients) socket.terminate();
      await wait(() => !service.getStatus().connected);
    }
    assert.equal((await control(0, 'supplement', 'retired', oldText)).status, 'queued');
    assert.ok((await readOutbox()).some(({ command }) => command.payload.text === oldText));
    if (timing === 'waiting for a receipt') await enteredReceipt.promise;
    await control(1, 'supplement', 'other', 'Other project follow-up');
    const sendsBeforeRevoke = sent.filter(command => command.payload.text === oldText).length;
    const receiptsBeforeRevoke = receipts.filter(command => command.payload.text === oldText).length;
    await service.configuration.revokeProject(projects[0].id);
    await service.configuration.authorizeProject(projects[0].id, first);

    if (timing === 'offline and restart') {
      assert.equal(sendsBeforeRevoke, 0);
      await service.close();
      const { document: state, revision } = await db.readCollaboration('devices');
      state.devices[JSON.stringify([account.hubUrl, account.ownerId])].outbox.push({
        command: oldOutboxEntry, attempted: false,
      });
      await db.saveCollaboration('devices', revision, state);
      service = new CollaborationService({ db, allowLoopback: true, fetch: fakeHub });
      await service.connect(account, 'fixture-control');
      await service.configuration.revokeProject(projects[0].id);
      assert.ok(!(await readOutbox()).some(({ command }) => command.requestId === oldOutboxEntry.requestId),
        'the persisted pre-upgrade entry must be removed even without a live station');
      // Restore the grant when the real service has a fresh snapshot again.
      online = true;
      for (const socket of wss.clients) socket.terminate();
      await wait(() => service.getStatus().connected);
      await service.configuration.authorizeProject(projects[0].id, first);
    } else reply.resolve();

    await wait(async () => !(await readOutbox()).some(({ command }) => command.requestId === 'retired'));
    await wait(() => otherDelivered);
    assert.equal(sent.filter(command => command.payload.text === oldText).length, sendsBeforeRevoke,
      'retired supplement was sent after reauthorization');
    assert.equal(receipts.filter(command => command.payload.text === oldText).length, receiptsBeforeRevoke,
      'retired supplement was included in a new receipt request');
    assert.equal((await control(0, 'supplement', 'fresh', 'Fresh follow-up')).status, 'sent');
  });
}

test('GitHub publication IPC validates the frame and directory and confirms create and push separately', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'aha-private-repo-'));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (name, handler) => handlers.set(name, handler));
  const sender = Object.assign(new EventEmitter(), { id: 42, mainFrame: {} });
  const owner = { webContents: sender, isDestroyed: () => false };
  const main = { sender, senderFrame: sender.mainFrame };
  const invoke = (channel, payload, event = main) => handlers.get('collaboration:' + channel)(event, payload);
  const commands = [];
  const networkCalls = [];
  let networkTarget;
  let betweenAttempts;
  let beforeFirstPush;
  let routeApprovedUrl;
  registerPrivateRepositoryIpc(() => owner, async args => {
    commands.push(args);
    if (args[0] === 'api') return JSON.stringify({ login: 'fixture', type: 'User' });
    if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ isPrivate: true, url: 'https://github.com/fixture/fixture-private' });
    return '';
  }, async (args, options) => {
    // Stub only network execution. Git resolves origin and its rewrites normally for the guard.
    assert.ok(networkTarget);
    if (beforeFirstPush && args[0] === 'push') await beforeFirstPush(options.cwd);
    const localArgs = routeApprovedUrl
      ? ['-c', 'url.' + pathToFileURL(networkTarget).href + '.insteadOf=' + routeApprovedUrl, ...args]
      : args.map(arg => arg === 'origin' || arg.startsWith('https://github.com/')
        ? pathToFileURL(networkTarget).href : arg);
    networkCalls.push(args);
    if (betweenAttempts && args[0] === 'push') {
      const failure = await runGitCommand(localArgs, options);
      assert.notEqual(failure.exitCode, 0);
      await betweenAttempts(options.cwd);
      await options.beforeRetry();
      networkCalls.push(args);
    }
    return runGitCommand(localArgs, options);
  });
  const create = (cwd, event) => invoke('create-private-repository', { cwd, name: 'fixture-private' }, event);
  const git = async (cwd, ...args) => {
    const result = await runGitCommand(args, { cwd });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  const confirmations = [];
  let onConfirm = () => 1;
  t.mock.method(dialog, 'showMessageBox', async (window, options) => {
    assert.equal(window, owner);
    confirmations.push(options);
    return { response: await onConfirm(options.message) };
  });

  await invoke('repository-directory', tmp);
  assert.match((await create(tmp, { sender, senderFrame: {} })).error, /Unauthorized/);
  assert.match((await invoke('create-private-repository', { cwd: tmp, name: '../unsafe' })).error, /Invalid IPC payload/);
  assert.match((await create(join(tmp, 'other'))).error, /项目目录已变化/);
  assert.equal(commands.length, 0);
  assert.equal((await invoke('repository-setup', tmp)).suggestedName.startsWith('aha-private-repo-'), true);
  assert.deepEqual(await create(tmp), { ok: true, status: 'cancelled' });
  assert.ok(!commands.some(args => args[0] === 'repo'));
  assert.equal((await runGitCommand(['rev-parse', '--git-dir'], { cwd: tmp })).exitCode !== 0, true);

  onConfirm = async () => {
    await invoke('repository-directory', null);
    return 0;
  };
  assert.match((await create(tmp)).error, /项目目录已变化/);
  assert.ok(!commands.some(args => args[0] === 'repo'));
  await invoke('repository-directory', tmp);
  onConfirm = async () => {
    await git(tmp, 'init', '-b', 'main');
    return 0;
  };
  assert.match((await create(tmp)).error, /仓库状态已变化/);
  assert.ok(!commands.some(args => args[0] === 'repo'));

  onConfirm = message => message.includes('首次推送') ? 1 : 0;
  assert.deepEqual(await create(tmp), { ok: true, status: 'created', url: 'https://github.com/fixture/fixture-private' });
  assert.match(confirmations.at(-2).message, /创建私有/);
  assert.match(confirmations.at(-1).message, /首次推送/);
  assert.ok(confirmations.at(-1).detail.includes(await git(tmp, 'rev-parse', 'HEAD')));
  assert.deepEqual(commands.filter(args => args[0] === 'repo'), [['repo', 'create', 'fixture/fixture-private', '--private']]);
  assert.equal(await git(tmp, 'remote'), '');
  assert.equal((await invoke('repository-setup', tmp)).publication.stage, 'created');

  const sibling = await mkdtemp(join(tmpdir(), 'aha-private-repo-race-'));
  t.after(() => rm(sibling, { recursive: true, force: true, maxRetries: 4 }));
  await invoke('repository-directory', sibling);
  onConfirm = async message => {
    if (message.includes('首次推送')) await git(sibling, 'branch', '-m', 'changed');
    return 0;
  };
  const raced = await invoke('create-private-repository', { cwd: sibling, name: 'fixture-race' });
  assert.match(raced.error, /仓库已创建，尚未推送[\s\S]*本机分支或远端设置已变化/);
  assert.equal(await git(sibling, 'remote'), '');

  const url = 'https://github.com/fixture/fixture-private';
  const remote = join(sibling, 'publication.git');
  const originalProtocol = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  t.after(() => {
    if (originalProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = originalProtocol;
  });
  networkTarget = remote;
  await invoke('repository-directory', tmp);
  const resume = (event = main) => invoke('create-private-repository', { cwd: tmp, resume: true }, event);
  assert.match((await resume({ sender, senderFrame: {} })).error, /Unauthorized/);
  onConfirm = () => 0;
  assert.match((await resume()).error, /首次推送失败/);
  assert.equal(await git(tmp, 'config', 'remote.origin.url'), url);
  assert.equal((await invoke('repository-setup', tmp)).publication.stage, 'created');

  await git(tmp, 'remote', 'set-url', 'origin', 'https://github.com/fixture/other');
  assert.match((await resume()).error, /origin 地址.*不一致/);
  assert.equal(await git(tmp, 'config', 'remote.origin.url'), 'https://github.com/fixture/other');
  await git(tmp, 'remote', 'set-url', 'origin', url);
  const rewritten = 'url.https://github.com/another-owner/other';
  for (const kind of ['insteadOf', 'pushInsteadOf']) {
    await git(tmp, 'config', rewritten + '.' + kind, url);
    const before = networkCalls.length;
    assert.match((await resume()).error, /实际解析的 origin 地址.*不一致/);
    assert.equal(networkCalls.length, before);
    assert.equal((await invoke('repository-setup', tmp)).publication.stage, 'created');
    await git(tmp, 'config', '--unset-all', rewritten + '.' + kind);
  }
  const ssh = 'git@github.com:fixture/fixture-private.git';
  await git(tmp, 'config', '--add', 'remote.origin.pushurl', url);
  await git(tmp, 'config', '--add', 'remote.origin.pushurl', ssh);
  await git(tmp, 'config', rewritten + '.insteadOf', ssh);
  let before = networkCalls.length;
  assert.match((await resume()).error, /实际解析的 origin 地址.*不一致/);
  assert.equal(networkCalls.length, before);
  assert.equal((await invoke('repository-setup', tmp)).publication.stage, 'created');
  await git(tmp, 'config', '--unset-all', 'remote.origin.pushurl');
  await git(tmp, 'config', '--unset-all', rewritten + '.insteadOf');
  await git(tmp, 'config', '--add', 'remote.origin.pushurl', ssh);
  await git(tmp, 'config', rewritten + '.insteadOf', url);
  before = networkCalls.length;
  assert.match((await resume()).error, /实际解析的 origin 地址.*不一致/);
  assert.equal(networkCalls.length, before);
  await git(tmp, 'config', '--unset-all', 'remote.origin.pushurl');
  await git(tmp, 'config', '--unset-all', rewritten + '.insteadOf');

  betweenAttempts = cwd => git(cwd, 'config', rewritten + '.pushInsteadOf', url);
  before = networkCalls.length;
  assert.match((await resume()).error, /实际解析的 origin 地址.*不一致/);
  assert.deepEqual(networkCalls.slice(before).map(args => args[0]), ['push']);
  assert.equal((await invoke('repository-setup', tmp)).publication.stage, 'created');
  betweenAttempts = undefined;
  await git(tmp, 'config', '--unset-all', rewritten + '.pushInsteadOf');

  await git(sibling, 'init', '--bare', remote);
  onConfirm = async () => {
    await invoke('repository-directory', sibling);
    return 0;
  };
  assert.match((await resume()).error, /项目目录已变化/);
  await invoke('repository-directory', tmp);
  assert.equal((await invoke('repository-setup', tmp)).publication.stage, 'created');
  onConfirm = () => 0;
  assert.deepEqual(await resume(), { ok: true, status: 'pushed', url });
  assert.equal(await git(remote, 'rev-parse', 'refs/heads/main'), await git(tmp, 'rev-parse', 'HEAD'));
  assert.equal(await invoke('repository-setup', tmp), null);
  assert.equal(commands.filter(args => args[0] === 'repo' && args[1] === 'create' && args[2] === 'fixture/fixture-private').length, 1);

  const lateTarget = join(sibling, 'late-target.git');
  await git(sibling, 'init', '--bare', lateTarget);
  beforeFirstPush = cwd => git(cwd, 'config', 'url.' + pathToFileURL(lateTarget).href + '.pushInsteadOf', routeApprovedUrl);
  const initial = await mkdtemp(join(tmpdir(), 'aha-private-repo-first-push-'));
  t.after(() => rm(initial, { recursive: true, force: true, maxRetries: 4 }));
  networkTarget = join(sibling, 'first-push.git');
  await git(sibling, 'init', '--bare', networkTarget);
  await invoke('repository-directory', initial);
  routeApprovedUrl = 'https://github.com/fixture/fixture-first-push';
  before = networkCalls.length;
  const first = await invoke('create-private-repository', { cwd: initial, name: 'fixture-first-push' });
  const unexpected = await runGitCommand(['rev-parse', '--verify', 'refs/heads/main'], { cwd: lateTarget });
  assert.notEqual(unexpected.exitCode, 0, 'first push reached the URL configured after verification');
  assert.deepEqual(first, { ok: true, status: 'pushed', url: routeApprovedUrl });
  assert.deepEqual(networkCalls.slice(before).map(args => [args[0], args.at(-2)]), [
    ['push', routeApprovedUrl], ['ls-remote', routeApprovedUrl],
  ]);
  assert.equal(await git(networkTarget, 'rev-parse', 'refs/heads/main'), await git(initial, 'rev-parse', 'HEAD'));
});
