const { app } = require('electron');
const { createInterface } = require('node:readline');
const { createConnection } = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

async function main() {
  app.setPath('userData', process.argv[2]);
  await app.whenReady();
  const { CollaborationService } = await import('../../dist-electron/collaboration/service.js');
  const { OrchestrationService } = await import('../../dist-electron/orchestration/orchestration-service.js');
  const { OrchestrationStore } = await import('../../dist-electron/orchestration/orchestration-store.js');
  const { AgentStatusStore } = await import('../../dist-electron/agent/agent-status-store.js');
  const credentials = await import('../../dist-electron/collaboration/device-credential.js');
  let dropAction;
  let delayDispatch = false;
  let holdSnapshot;
  let snapshotHeld = false;
  let releaseSnapshot;
  let blocked = false;
  const posts = new Map();
  const dispatchPosts = [];
  const eventCursors = [];
  let orchestration;
  let store;
  let confirmProject = true;
  const operations = new Map();
  const service = new CollaborationService({
    userData: app.getPath('userData'), allowLoopback: true,
    listAgents: () => ['fixture', 'claude'].map(agentId => ({
      agentId, backendId: agentId, available: true, executionModes: ['worker'],
    })),
    async fetch(url, init) {
      if (blocked) throw new Error('Fixture network unavailable');
      const action = init?.body && JSON.parse(init.body).action;
      if (action && url.endsWith('/commands')) posts.set(action, (posts.get(action) ?? 0) + 1);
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
      else if (method === 'startOrchestration') {
        const cwd = args[0];
        store = OrchestrationStore.forUserDataDir(() => app.getPath('userData'));
        orchestration = new OrchestrationService({
          store, agentStatusStore: new AgentStatusStore(), writePty: () => {},
          getConfirmMode: () => 'auto', getDefaultCwd: () => cwd,
          remoteDispatch: { collaboration: service, confirmProjectCreation: async () => confirmProject },
          staleSweepIntervalMs: 0,
        });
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
  orchestration?.dispose();
  await service.close();
  app.quit();
}
main().catch(error => { process.stderr.write(String(error) + '\n'); app.exit(1); });
