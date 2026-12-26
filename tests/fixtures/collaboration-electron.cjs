const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { createConnection } = require('node:net');
const { createInterface } = require('node:readline');
const { once } = require('node:events');

async function run() {
  const profile = process.argv[2];
  app.setPath('userData', profile);
  app.on('window-all-closed', () => {});
  await app.whenReady();
  const { CollaborationService } = await import('../../dist-electron/collaboration/service.js');
  const { DevicePeerManager } = await import('../../dist-electron/collaboration/device-peer-manager.js');
  const { WebRtcBridgeHost } = await import('../../dist-electron/collaboration/webrtc-bridge-host.js');
  const { RemoteWorkerHost } = await import('../../dist-electron/collaboration/remote-worker-host.js');
  const { RemoteSwarmDispatch } = await import('../../dist-electron/collaboration/remote-swarm-dispatch.js');
  const { controlOutgoingTask, listOutgoingTasks, outgoingLocation } = await import('../../dist-electron/collaboration/remote-task-view.js');
  const { appendFile } = require('node:fs/promises');
  const bridge = new WebRtcBridgeHost();
  let broken = false;
  const open = bridge.open.bind(bridge);
  bridge.open = (...args) => {
    if (broken) throw new Error('Test bridge is disabled');
    return open(...args);
  };
  const peers = new DevicePeerManager(bridge, join(profile, 'collaboration', 'webrtc-debug.log'));
  const incoming = [];
  peers.onControl((id, bytes) => incoming.push({ id, data: Buffer.from(bytes).toString('base64') }));
  let metricsRequests = 0;
  let mailboxWrites = 0;
  const mailboxControls = [];
  let burnedBundles = 0;
  let bundleWrites = 0;
  const { CollaborationStorage } = await import('../../dist-electron/collaboration/storage.js');
  const location = profile + ' 协作';
  await require('node:fs/promises').mkdir(location, { recursive: true });
  const { openProfile } = await import('../../dist-electron/persistence/sqlite/client.js');
  const database = await openProfile(join(profile, 'profiles', 'default'));
  const initial = await CollaborationStorage.openRegistry(profile, database.appState);
  if (initial.active === initial.defaultRoot) initial.select(location);
  await initial.flush();
  const storage = await CollaborationStorage.openRegistry(profile, database.appState);
  const service = new CollaborationService({
    storage,
    db: database.appState,
    allowLoopback: true,
    devicePeers: peers,
    workstreamWorker: true,
    github: async () => { throw new Error('GitHub CLI is disabled in the local fixture'); },
    listAgents: () => [{ agentId: 'codex', backendId: 'codex', available: true, executionModes: ['worker'] }],
    async fetch(url, options) {
      if (String(url).endsWith('/commands') && typeof options?.body === 'string' &&
          JSON.parse(options.body).action === 'device.metrics') metricsRequests++;
      if (String(url).endsWith('/mailbox/send') && options?.method === 'POST') {
        mailboxWrites++;
        const { envelope } = JSON.parse(options.body);
        if (envelope.kind === 'dispatch.control') mailboxControls.push(envelope);
      }
      if (String(url).endsWith('/git-bundles') && options?.method === 'POST') bundleWrites++;
      const response = await fetch(url, options);
      if (/\/git-bundles\/[^/]+\/ack$/.test(String(url)) && response.ok) burnedBundles++;
      return response;
    },
  });
  const dispatch = new RemoteSwarmDispatch(service, join(profile, 'reviews'), () => true, undefined, undefined, async () => true,
    (args, options) => {
      if (!process.env.FIXTURE_FETCH_ORIGIN || !args.includes('origin')) throw new Error('Unexpected fetch target');
      return runNetworkGitCommand(args.map(arg => arg === 'origin' ? process.env.FIXTURE_FETCH_ORIGIN : arg), options);
    });
  let turnGate;
  let ui;
  let launches = 0;
  let failedOid;
  let failTransfers = false;
  let transfers = 0;
  let originalHash;
  const transfer = service.transferGitBundle.bind(service);
  service.transferGitBundle = async (...args) => {
    if (args[2].purpose === 'result') {
      transfers++;
      failedOid = args[2].want;
      if (failTransfers) throw new Error('fixture result failure');
    }
    return transfer(...args);
  };
  const { runNetworkGitCommand } = await import('../../dist-electron/git/git-exec.js');
  const resultGit = (args, options) => {
    const approved = 'https://github.com/fixture/remote-origin';
    if (!process.env.FIXTURE_RESULT_ORIGIN || !args.includes(approved)) throw new Error('Unexpected publication target');
    return runNetworkGitCommand(args.map(arg => arg === approved ? process.env.FIXTURE_RESULT_ORIGIN : arg), options);
  };
  const workers = new RemoteWorkerHost(service, join(profile, 'workers'), cli => cli === 'codex', (_cli, cwd, _permission, events) => {
    launches++;
    let stopped = false;
    return {
      provider: 'codex',
      get alive() { return !stopped; },
      get processExited() { return stopped; },
      async open(options) {
        assert.deepEqual(Object.keys(options).sort(), ['cwd', 'effort', 'executionScope', 'model', 'network', 'permission', 'policy']);
        assert.equal(options.executionScope, 'sandboxed-worker');
        assert.equal(options.network, false);
        return 'fixture-session';
      },
      redactText: value => value,
      async startTurn(input) {
        assert.deepEqual(Object.keys(input).sort(), ['executionScope', 'network', 'permission', 'prompt', 'turnKey']);
        const { turnKey, prompt } = input;
        assert.doesNotMatch(prompt, /private-index|private-preference|MemoryRead|MemoryRemember|MemoryForget/);
        setImmediate(() => void (async () => {
          try {
            if (turnGate) await turnGate.promise;
            if (prompt.startsWith('Second turn')) {
              const blocked = await events.onRequest(turnKey, { kind: 'approval', method: 'item/commandExecution/requestApproval',
                toolInput: 'git merge HEAD', command: 'git merge HEAD', cwd, signal: new AbortController().signal });
              if (blocked.decision !== 'decline') throw new Error('Fixture attempted a host-owned Git action');
              const approval = await events.onRequest(turnKey, { kind: 'approval', method: 'item/commandExecution/requestApproval',
                toolInput: 'git status --short', command: 'git status --short', cwd, signal: new AbortController().signal });
              if (approval.decision !== 'accept') throw new Error('Fixture approval was not accepted');
              const question = await events.onRequest(turnKey, { kind: 'question', method: 'fixture.question', toolInput: '',
                questions: [{ id: 'confirm', header: 'Confirm', prompt: 'Continue?', allowOther: true, options: [] }],
                signal: new AbortController().signal });
              if (question.answers?.confirm?.[0] !== 'yes') throw new Error('Fixture question had no answer');
            }
            await appendFile(join(cwd, 'remote.txt'), prompt + '\n');
            const file = prompt === 'large-recovery' ? 'large.bin' : 'remote.txt';
            if (file === 'large.bin') await appendFile(join(cwd, file), require('node:crypto').randomBytes(5 * 1024 * 1024));
            originalHash = require('node:crypto').createHash('sha256')
              .update(await require('node:fs/promises').readFile(join(cwd, file))).digest('hex');
            events.onTimeline(turnKey, { type: 'item', item: { id: turnKey, kind: 'message', role: 'assistant', status: 'completed', text: prompt } });
            events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: prompt });
          } catch (error) {
            events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'error', error: error.message });
          }
        })());
        return { status: 'accepted' };
      },
      async close() { stopped = true; events.onExit(); },
    };
  }, resultGit);
  let importPause;
  const cases = {
    pauseTurn() { turnGate = Promise.withResolvers(); },
    resumeTurn() { turnGate.resolve(); turnGate = undefined; },
    async mountWorker(port) {
      const { registerRemoteTerminalIpc } = await import('../../dist-electron/ipc/collaboration.js');
      ui = new BrowserWindow({ show: false, width: 980, height: 680, webPreferences: {
        preload: join(__dirname, '../../dist-electron/preload.cjs'), backgroundThrottling: false,
      } });
      registerRemoteTerminalIpc(service, () => ui.webContents.id, id => outgoingLocation(service, id));
      await ui.loadURL(`http://127.0.0.1:${port}/tests/fixtures/remote-worker.html`);
    },
    openWorker: id => ui.webContents.executeJavaScript(`window.openWorker(${JSON.stringify(id)})`),
    async readWorker(preview) {
      if (preview) await ui.webContents.executeJavaScript(`window.preview(...${JSON.stringify(preview)})`);
      return ui.webContents.executeJavaScript('window.readWorker()');
    },
    async captureWorker(name) {
      const dir = process.env.AHA_REMOTE_SCREENSHOTS;
      if (!dir || !/^[a-z0-9-]+$/.test(name)) return;
      await ui.webContents.executeJavaScript(
        'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
      const image = await ui.webContents.capturePage();
      await require('node:fs/promises').writeFile(join(dir, name + '.png'), image.toPNG());
    },
    connect: (...args) => service.connect(...args),
    disconnect: () => service.disconnect(),
    getStatus: () => service.getStatus(),
    webrtcPath: id => service.getPeerPath(id),
    bridgeWindows: () => BrowserWindow.getAllWindows().length,
    sendPeerControl: (id, data) => peers.sendControl(id, Buffer.from(data, 'base64')),
    receivePeerControl: () => incoming.shift(),
    dataSocketOpen: () => service.connection?.relay?.ready === true,
    watch: target => service.deviceMetrics.watch(target),
    latest: id => service.deviceMetrics.latest(id),
    metricsRequests: () => metricsRequests,
    breakBridge() { broken = true; bridge.close(); },
    restoreBridge() { broken = false; },
    changeStorage: path => { storage.select(path); return storage.flush(); },
    storage: () => storage.view(),
    allowOriginApproval: () => {
      const { directory } = service.configuration.getAutoPrepare();
      return service.configuration.configureAutoPrepare({ directory, enabled: true, allowRemotePush: false, allowOriginApproval: true });
    },
    configureDevice: active => service.configuration.configureDevice(active),
    supportsWorker: peer => service.supportsWorkstreamWorker(peer),
    failResult(value = true) { failTransfers = value; },
    recover: (id, attempt, token) => dispatch.recover(id, attempt, token),
    failImport() {
      const original = dispatch.importResult.bind(dispatch);
      dispatch.importResult = async (...args) => {
        dispatch.importResult = original;
        throw new Error('fixture local import failure');
      };
    },
    counters: () => ({ launches, failedOid, transfers, originalHash, ...service.getTransferStats() }),
    listDevices: () => dispatch.listDevices(),
    origin: () => dispatch.origin(),
    dispatch: input => dispatch.dispatch(input),
    task: id => service.getTask(id),
    timeline: id => dispatch.timeline(id),
    runtime: id => service.getPeerWorkerRuntime(id),
    reply: (taskId, attemptId, reply) => service.sendPeerWorkerRuntime(taskId, attemptId, 'worker.runtime.reply', { reply }),
    relayCounts: () => ({ mailboxWrites, burnedBundles }),
    bundleWrites: () => bundleWrites,
    mailboxControls: () => mailboxControls,
    pausePeerDelivery() {
      const current = service.peerContext.bind(service);
      service.peerContext = () => {
        const context = current();
        return context && { ...context, generation: undefined };
      };
    },
    taskOutbox: taskId => service.peerControl.data.peerOutbox.filter(row => row.scope.startsWith('task:' + taskId + ':')),
    projects: () => service.getSnapshot()?.entities.project ?? [],
    createProject: config => service.send('project.create', { config }),
    outgoing: () => listOutgoingTasks(service, id => dispatch.importStatus(id)),
    pauseAfterResultFetch() {
      const original = dispatch.importResult.bind(dispatch);
      const gate = importPause = { reached: false, resume: Promise.withResolvers(), done: Promise.withResolvers() };
      dispatch.importResult = (...args) => {
        dispatch.importResult = original;
        const validate = args[4];
        let checks = 0;
        args[4] = async () => {
          if (++checks === 3) {
            gate.reached = true;
            await gate.resume.promise;
          }
          await validate();
        };
        return original(...args).finally(() => gate.done.resolve());
      };
    },
    resultFetchPaused: () => importPause?.reached,
    async resumeResultFetch() {
      importPause.resume.resolve();
      await importPause.done.promise;
    },
    grant: id => service.configuration.getProjectGrant(id),
    revoke: id => service.configuration.revokeProject(id),
    releaseChecked: (id, attemptId) => controlOutgoingTask(service, id, 'release', undefined, undefined, attemptId),
    authorize: (id, cwd) => service.configuration.authorizeProject(id, cwd, true, true),
    supplement: (id, text) => dispatch.operate(id, 'supplement', undefined, text),
    release: (taskId, attemptId) => service.send('task.control', { taskId, attemptId, operation: 'release' }),
    stop: id => dispatch.operate(id, 'stop'),
  };
  const socket = createConnection(Number(process.argv[3]), '127.0.0.1');
  await once(socket, 'connect');
  const send = value => socket.write(JSON.stringify(value) + '\n');
  send({ ready: true });
  try {
    for await (const line of createInterface({ input: socket })) {
      const { id, method, args } = JSON.parse(line);
      try {
        if (!Object.hasOwn(cases, method)) throw new Error('Unknown fixture operation');
        send({ id, value: await cases[method](...args) });
      } catch (error) {
        send({ id, error: String(error.message), status: error.status, code: error.code });
      }
    }
  } finally {
    ui?.destroy();
    importPause?.resume.resolve();
    await Promise.all([workers.close(), dispatch.close()]);
    await service.close();
    await database.close();
    app.quit();
  }
}
void run().catch(error => { console.error(error); app.exit(1); });
