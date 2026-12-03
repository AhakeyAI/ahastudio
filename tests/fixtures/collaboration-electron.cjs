const { app } = require('electron');
const { createInterface } = require('node:readline');
const { createConnection } = require('node:net');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { appendFile, mkdir, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');

async function main() {
  app.setPath('userData', process.argv[2]);
  await app.whenReady();
  const { RemoteTerminalOutput } = await import('../../dist-electron/collaboration/dispatch-stream.js');
  const { RemoteTerminalViewer } = await import('../../dist-electron/collaboration/remote-terminal-view.js');
  const { TerminalClient } = await import('../../dist-electron/terminal-daemon/client.js');
  const { CollaborationService } = await import('../../dist-electron/collaboration/service.js');
  const { cloneRepository } = await import('../../dist-electron/collaboration/repository-preparation.js');
  const { OrchestrationService } = await import('../../dist-electron/orchestration/orchestration-service.js');
  const { OrchestrationStore } = await import('../../dist-electron/orchestration/orchestration-store.js');
  const { buildAgentRoster, selectAgentForTask } = await import('../../dist-electron/orchestration/agent-roster.js');
  const { AgentStatusStore } = await import('../../dist-electron/agent/agent-status-store.js');
  const { TerminalRuntimeTracker } = await import('../../dist-electron/terminal-runtime-tracker.js');
  const { AgentHookServer } = await import('../../dist-electron/agent/agent-hook-server.js');
  const { dispatchOrchestrationHttpAction } = await import('../../dist-electron/orchestration/orchestration-http-router.js');
  const { RemoteWorkerService } = await import('../../dist-electron/orchestration/remote-worker.js');
  const { DaemonTerminalSessions, toDaemonUuid } = await import('../../dist-electron/daemon-terminal-sessions.js');
  const { ensureTerminalDaemon } = await import('../../dist-electron/terminal-daemon/launcher.js');
  const credentials = await import('../../dist-electron/collaboration/device-credential.js');
  let dropAction;
  let githubFixture = {};
  const githubCalls = [];
  let releaseGitHubRepository;
  let holdRepositoryClone;
  const repositoryClones = [];
  let holdIdentity = false;
  let delayDispatch = false;
  let holdSnapshot;
  let snapshotHeld = false;
  let releaseSnapshot;
  let blocked = false;
  const posts = new Map();
  const dispatchPosts = [];
  const eventCursors = [];
  const terminalViewers = new Map();
  const terminalOperations = new Map();
  const publishedTerminalFrames = [];
  const terminalSampleTimes = new Map();
  let nextTerminalViewer = 0;
  let legacyStreamRequests = 0;
  let remoteOutput;
  if (process.env.AHA_TEST_TERMINAL_VIEW) {
    const { HubWsRelayConnection } = await import('../../dist-electron/collaboration/hub-ws-relay-channel.js');
    const { FrameType } = await import('../../dist-electron/collaboration/peer-data-channel.js');
    const send = HubWsRelayConnection.prototype.send;
    HubWsRelayConnection.prototype.send = function(channel, frame) {
      if (frame.frameType === FrameType.OUTPUT || frame.frameType === FrameType.SNAPSHOT) {
        const body = Buffer.from(frame.payload).subarray(frame.frameType === FrameType.SNAPSHOT ? 5 : 0);
        publishedTerminalFrames.push({ data: body.toString('base64') });
      }
      return send.call(this, channel, frame);
    };
  }
  let orchestration;
  let store;
  let agentStatusStore;
  let terminalTracker;
  let hookServer;
  let orchestrationCwd;
  let workers;
  let daemon;
  let daemonDir;
  let proofDir;
  let pausePhase;
  let rejectInputContaining;
  let clockOffset = 0;
  let localPanes = 0;
  const live = new Set();
  const never = () => new Promise(() => {});
  let confirmProject = true;
  let confirmRepository = true;
  let confirmRepositoryPush = true;
  const operations = new Map();
  async function github(args, signal) {
    githubCalls.push(args);
    if (!githubFixture.login) throw new Error('Fixture GitHub authentication is missing');
    if (args[0] === 'auth') return '';
    if (args[0] === 'repo' && githubFixture.allowRepositoryChanges) return '';
    if (args[0] === 'api') {
      const resource = args[3];
      if (resource === 'user') return JSON.stringify({ login: githubFixture.login, type: 'User' });
      if (githubFixture.timeoutRepository === resource) {
        delete githubFixture.timeoutRepository;
        throw Object.assign(new Error('Fixture GitHub command stopped'), { killed: true });
      }
      if (githubFixture.holdRepository === resource) {
        await new Promise((resolve, reject) => {
          releaseGitHubRepository = resolve;
          if (signal?.aborted) reject(signal.reason);
          else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      if (githubFixture.repositories?.[resource]) return JSON.stringify(githubFixture.repositories[resource]);
    }
    throw new Error('Unexpected fixture GitHub request');
  }
  const workerApi = createServer(async (request, response) => {
    try {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { ptyId, summary } = JSON.parse(body);
      await orchestration.workerDoneByPane(ptyId, { outcome: 'completed', summary });
      response.writeHead(204).end();
    } catch (error) {
      response.writeHead(409).end(error.message);
    }
  });
  workerApi.listen(0, '127.0.0.1');
  await once(workerApi, 'listening');
  const service = new CollaborationService({
    userData: app.getPath('userData'), allowLoopback: true,
    listAgents: () => ['fixture', 'claude'].map(agentId => ({
      agentId, backendId: agentId, available: true, executionModes: ['worker'],
    })),
    async repositoryClone(url, checkout, cwd, signal) {
      repositoryClones.push({ url, checkout });
      if (holdRepositoryClone) {
        await new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return cloneRepository(url, checkout, cwd, signal);
    },
    github,
    async fetch(url, init) {
      if (blocked) throw new Error('Fixture network unavailable');
      if (holdIdentity && url.endsWith('/v2/identity')) await never();
      const body = init?.body && JSON.parse(init.body);
      if (url.endsWith('/dispatch-streams')) legacyStreamRequests++;
      const action = body?.action;
      if (action && url.endsWith('/commands')) posts.set(action, (posts.get(action) ?? 0) + 1);
      if (url.endsWith('/v2/auth/register')) posts.set('auth.register', (posts.get('auth.register') ?? 0) + 1);
      if (action === 'dispatch.create' && url.endsWith('/commands')) dispatchPosts.push(JSON.parse(init.body));
      if (url.includes('/events?after=')) eventCursors.push(Number(new URL(url).searchParams.get('after')));
      const response = await fetch(url, init);
      if (delayDispatch && action === 'dispatch.create') {
        await response.body?.cancel();
        await delay(20_000, undefined, { signal: init.signal });
        throw new Error('Fixture delayed dispatch response');
      }
      if (holdSnapshot && (url.endsWith('/snapshot') || url.includes('/events?after=')) && response.ok) {
        const wait = holdSnapshot;
        holdSnapshot = undefined;
        const body = await response.text();
        snapshotHeld = true;
        await wait;
        return new Response(body);
      }
      if (action && action === dropAction && url.endsWith('/commands') && response.ok) {
        dropAction = undefined;
        await response.body?.cancel();
        throw new Error('Fixture lost a committed response');
      }
      return response;
    },
  });
  const channel = createConnection(Number(process.argv[3]), '127.0.0.1');
  await once(channel, 'connect');
  const send = value => channel.write(JSON.stringify(value) + '\n');
  send({ ready: true });
  for await (const line of createInterface({ input: channel })) {
    const { id, method, args = [] } = JSON.parse(line);
    try {
      let value;
      if (method === 'dropResponse') dropAction = args[0];
      else if (method === 'holdIdentity') holdIdentity = true;
      else if (method === 'startConnect') void service.connect(...args).catch(() => {});
      else if (method === 'delayDispatch') delayDispatch = args[0];
      else if (method === 'eventCursors') value = eventCursors;
      else if (method === 'blockRequests') {
        blocked = args[0];
        if (blocked) service.connection?.socket?.terminate();
      }
      else if (method === 'holdSnapshot') holdSnapshot = new Promise(resolve => { releaseSnapshot = resolve; });
      else if (method === 'snapshotHeld') value = snapshotHeld;
      else if (method === 'releaseSnapshot') releaseSnapshot?.();
      else if (method === 'posts') value = posts.get(args[0]) ?? 0;
      else if (method === 'dispatchPosts') value = dispatchPosts;
      else if (method === 'setConfirmProject') confirmProject = args[0];
      else if (method === 'setConfirmRepository') [confirmRepository, confirmRepositoryPush] = args;
      else if (method === 'advanceClock') clockOffset += args[0];
      else if (method === 'setFixtureGitHub') githubFixture = args[0];
      else if (method === 'fixtureGitHubCalls') value = githubCalls;
      else if (method === 'holdRepositoryClone') holdRepositoryClone = args[0];
      else if (method === 'repositoryClones') value = repositoryClones;
      else if (method === 'releaseFixtureGitHub') {
        githubFixture.holdRepository = undefined;
        releaseGitHubRepository?.();
      }
      else if (method === 'sweepStaleDispatches') orchestration.reconcileStaleDispatches();
      else if (method === 'workerHookState') value = agentStatusStore.ingestHookEvent({
        ptyId: args[0], agentId: 'claude', state: args[1],
      });
      else if (method === 'holdWorkerApproval') {
        const [key, ptyId] = args;
        const job = orchestration.handlePermissionHookRequest({
          ptyId, providerHint: 'claude', eventName: 'PermissionRequest', rawPayload: {},
          toolName: 'Shell', signal: new AbortController().signal,
        });
        void job.catch(() => {});
        operations.set(key, job);
      }
      else if (method === 'rejectInputContaining') rejectInputContaining = args[0];
      else if (method === 'openTerminalViewer') {
        const id = String(++nextTerminalViewer) + ':' + args[0];
        const next = { status: { state: 'waiting' }, frames: [] };
        next.viewer = new RemoteTerminalViewer(service, store.getDispatchContext(args[0]), page => {
          if (page.frames?.length) {
            next.frames.push(page);
            for (const frame of page.frames) {
              const sample = /Output (90\d{2}) <redacted>/.exec(Buffer.from(frame.data ?? '', 'base64').toString());
              if (sample) terminalSampleTimes.set(sample[1], Date.now());
              next.viewer.acknowledge(page.streamId, frame.sequence);
            }
          }
          next.status = { ...page, ...(page.frames ? { frames: [] } : {}) };
        });
        terminalViewers.set(id, next);
        value = id;
      }
      else if (method === 'readTerminalViewer') {
        const entry = terminalViewers.get(args[0]);
        value = entry.frames.shift() ?? entry.status;
      }
      else if (method === 'closeTerminalViewer') {
        await terminalViewers.get(args[0]).viewer.close();
        terminalViewers.delete(args[0]);
      }
      else if (method === 'terminalOperations') value = terminalOperations.get(toDaemonUuid(args[0])) ?? {};
      else if (method === 'publishedTerminalFrames') value = publishedTerminalFrames;
      else if (method === 'terminalSampleTimes') value = Object.fromEntries(terminalSampleTimes);
      else if (method === 'streamCommand') value = await service.streamCommand(...args);
      else if (method === 'legacyStreamRequests') value = legacyStreamRequests;
      else if (method === 'dataSocketOpen') value = service.connection?.relay?.ready === true;
      else if (method === 'dropTerminalDataSocket') service.connection?.relay?.socket?.terminate();
      else if (method === 'dropControlSocket') service.connection?.socket?.terminate();
      else if (method === 'resizeTerminal') {
        const [ptyId, cols, rows] = args;
        value = await remoteOutput.duringResize(ptyId, () => daemon.resize(ptyId, rows, cols));
      }
      else if (method === 'workerStopExact') value = await workers.workerStopExact(args[0]);
      else if (method === 'setTakeover') value = await workers.setTakeover(...args);
      else if (method === 'beginTranscript') value = workers.beginTranscript(...args);
      else if (method === 'finishTranscript') workers.finishTranscript(args[0]);
      else if (method === 'manualInput') value = await orchestration.manualPtyInput(args[0], args[1],
        (id, data) => id.startsWith('fixture-local-') ? { ok: true, written: data } : daemon.input(id, data));
      else if (method === 'captureAutomaticInput') operations.set('automatic-writer', orchestration.guardAutomaticPtyWriter(args[0]));
      else if (method === 'useCapturedInput') value = await operations.get('automatic-writer')(...args);
      else if (method === 'retryPublication') value = await workers.retryPublication(...args);
      else if (method === 'reportFromWorker') value = await daemon.input(args[0], 'fixture-edit-and-report:' + args[1] + '\r');
      else if (method === 'startOrchestration') {
        const cwd = args[0];
        const options = args[2] ?? {};
        orchestrationCwd = cwd;
        store = OrchestrationStore.forUserDataDir(() => app.getPath('userData'));
        agentStatusStore = new AgentStatusStore();
        terminalTracker = process.env.AHA_TEST_TERMINAL_VIEW ? new TerminalRuntimeTracker() : undefined;
        orchestration = new OrchestrationService({
          store, agentStatusStore, terminalTracker, now: () => Date.now() + clockOffset,
          isPtyAlive: ptyId => live.has(ptyId),
          closeWorkerPty: ptyId => {
            if (ptyId.startsWith('fixture-local-')) { live.delete(ptyId); return { ok: true }; }
            return daemon?.close(ptyId);
          },
          writePty: async (ptyId, data) => {
            if (!daemon) return { ok: true };
            if (rejectInputContaining && data.includes(rejectInputContaining)) return { ok: false, error: 'lost PTY acceptance' };
            const result = await daemon.input(ptyId, data);
            if (result.ok && data === '\r' && !options.suppressTurnStart) {
              agentStatusStore.ingestHookEvent({ ptyId, agentId: 'claude', state: 'working' });
            }
            if (result.ok && pausePhase === 'possible' && data.includes('b-worker-cue-possible')) {
              await appendFile(join(proofDir, 'paused'), 'possible\n');
              await never();
            }
            return result;
          },
          spawnWorkerPty: async ({ cliId, cwd, launchKey }) => {
            if (!launchKey) {
              const ptyId = 'fixture-local-' + ++localPanes;
              live.add(ptyId);
              agentStatusStore.registerPane(ptyId, { agentId: cliId });
              return { ptyId, cwd };
            }
            if (!daemon) throw new Error('No fake Worker is configured');
            const ptyId = 'local-' + launchKey.terminalId;
            const client = await ensureTerminalDaemon({ dataDir: daemonDir, runtimePath: process.execPath });
            try {
              await client.spawn(launchKey.spawnRequestId, {
                terminalId: toDaemonUuid(ptyId), file: process.env.AHA_TEST_WORKER_RUNTIME ?? process.execPath,
                args: [join(__dirname, 'collaboration-worker-cli.cjs'), proofDir, launchKey.terminalId],
                cwd, cols: 100, rows: 25, label: cliId,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AHA_FIXTURE_PTY_ID: ptyId },
              });
            } finally { client.disconnect(); }
            for (let retry = 0; retry < 100; retry++) {
              if (await stat(join(proofDir, launchKey.terminalId + '.launch')).catch(() => null)) break;
              await delay(25);
            }
            if (pausePhase === 'launching-partial') {
              await appendFile(join(proofDir, 'paused'), 'launching-partial\n');
              await never();
            }
            live.add(ptyId);
            agentStatusStore.registerPane(ptyId, { agentId: cliId });
            return { ptyId, cwd };
          },
          getConfirmMode: () => options.confirmMode ?? 'auto', getDefaultCwd: () => cwd,
          ...(options.localAgent ? {
            listCodingAgents: () => buildAgentRoster({ inventory: [{
              id: options.localAgent, label: options.localAgent, command: options.localAgent,
              binaryPath: 'fixture', installed: true,
            }] }),
            selectAgentForTask,
          } : {}),
          remoteDispatch: { collaboration: service, github, confirmProjectCreation: async () => confirmProject,
            confirmRepositoryCreation: async () => confirmRepository,
            confirmRepositoryPush: async () => confirmRepositoryPush },
          staleSweepIntervalMs: 0, turnStartObserveTimeoutMs: 30, settleDelayMs: 10,
          remoteProposalHoldTimeoutMs: args[1],
          maxActiveWorkers: options.maxActiveWorkers,
        });
      } else if (method === 'enableRemoteWorkers') {
        [proofDir, pausePhase] = args;
        await mkdir(proofDir, { recursive: true });
        await writeFile(join(proofDir, 'worker-api'), 'http://127.0.0.1:' + workerApi.address().port);
        daemonDir = join(app.getPath('userData'), 'terminal-daemon');
        const output = remoteOutput = process.env.AHA_TEST_TERMINAL_VIEW
          ? new RemoteTerminalOutput(data => store.redactDispatchCredentials(data)) : undefined;
        if (output) {
          for (const operation of ['attach', 'detach', 'input', 'resize', 'terminate']) {
            const invoke = TerminalClient.prototype[operation];
            TerminalClient.prototype[operation] = function(terminalId, ...params) {
              const counts = terminalOperations.get(terminalId) ?? {};
              const operationName = operation === 'attach' && params[0] === false ? 'readOnlyAttach' : operation;
              counts[operationName] = (counts[operationName] ?? 0) + 1;
              terminalOperations.set(terminalId, counts);
              return invoke.call(this, terminalId, ...params);
            };
          }
        }
        daemon = new DaemonTerminalSessions({ dataDir: daemonDir, runtimePath: process.execPath }, {
          attached(snapshot) { output?.attached(snapshot); },
          data(event) {
            const utf8 = Buffer.from(event.data, 'base64').toString('utf8');
            terminalTracker?.ingestUtf8Data(event.ptyId, utf8);
            if (output) {
              const sample = /Output (90\d{2}) /.exec(utf8);
              if (sample) terminalSampleTimes.set(sample[1], Date.now());
              output.data(event, utf8);
            }
          },
          exit(event) { output?.exit(event.ptyId); live.delete(event.ptyId); },
        }, () => undefined);
        output?.setSnapshotReader(ptyId => daemon.readRemoteSnapshot(ptyId));
        workers = new RemoteWorkerService({
          collaboration: service, orchestration, userData: app.getPath('userData'), terminalOutput: output,
          async recoverPty(terminalId, _cwd, cliId) {
            const result = await daemon.recoverRemoteTerminal(terminalId);
            if (result.snapshot) {
              live.add(result.snapshot.ptyId);
              if (!agentStatusStore.get(result.snapshot.ptyId)) {
                agentStatusStore.registerPane(result.snapshot.ptyId, { agentId: cliId });
              }
            }
            return result.state;
          },
          async checkpoint(row) {
            if (row.phase !== pausePhase || pausePhase === 'possible') return;
            await appendFile(join(proofDir, 'paused'), row.phase + '\n');
            await never();
          },
        });
      } else if (method === 'startMcpCall') {
        const [key, name, toolArgs] = args;
        if (!hookServer) {
          hookServer = new AgentHookServer(agentStatusStore);
          hookServer.setOrchestrationHandler((action, payload, context) =>
            dispatchOrchestrationHttpAction(orchestration, action, payload, context));
          await hookServer.start();
          live.add('fixture-coordinator');
          agentStatusStore.registerPane('fixture-coordinator', { agentId: 'claude' });
        }
        const child = spawn(process.execPath, [join(__dirname, '../../dist-electron/orchestration/aha-mcp-server.cjs')], {
          cwd: orchestrationCwd,
          env: { ...process.env, ...hookServer.envForPane('fixture-coordinator'), ELECTRON_RUN_AS_NODE: '1' },
          windowsHide: true,
        });
        const lines = createInterface({ input: child.stdout });
        const job = Promise.race([
          once(lines, 'line').then(([line]) => JSON.parse(line).result),
          once(child, 'exit').then(([code]) => { throw new Error('Fixture MCP process exited: ' + code); }),
        ]).finally(() => { lines.close(); child.kill(); });
        void job.catch(() => {});
        operations.set(key, job);
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0', id: 1, ...(name ? { method: 'tools/call', params: { name, arguments: toolArgs } } : { method: 'tools/list' }),
        }) + '\n');
      } else if (method === 'startOrchestrationCall') {
        const [key, operation, ...params] = args;
        const job = Promise.resolve().then(() => orchestration[operation](...params));
        void job.catch(() => {});
        operations.set(key, job);
      } else if (method === 'orchestrationResult') {
        value = await operations.get(args[0]);
      } else if (method.startsWith('orchestration.')) {
        value = await orchestration[method.split('.')[1]](...args);
      } else if (method.startsWith('store.')) {
        value = await store[method.split('.')[1]](...args);
      }
      else if (method === 'decrypt') {
        const [cipher, binding, metadata] = args;
        await credentials.decryptDeviceCredential(cipher, binding, metadata);
        value = true;
      } else if (method.startsWith('configuration.')) {
        value = await service.configuration[method.split('.')[1]](...args);
      } else value = await service[method](...args);
      send({ id, value });
    } catch (error) {
      send({ id, error: error.message, status: error.status, code: error.code });
    }
  }
  await workers?.close();
  orchestration?.dispose();
  await hookServer?.stop();
  await service.close();
  workerApi.close();
  app.quit();
}
main().catch(error => { process.stderr.write(String(error) + '\n'); app.exit(1); });
