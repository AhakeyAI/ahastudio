import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const preloadSource = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');

function loadPreload(options = {}) {
  const invocations = [];
  const sends = [];
  const ons = [];
  const removals = [];
  const exposures = [];
  const mainWorldScripts = [];
  const ipcRenderer = {
    invoke: (...args) => { invocations.push(args); return Promise.resolve({ ok: true }); },
    send: (...args) => { sends.push(args); },
    on: (channel, listener) => { ons.push({ channel, listener }); },
    removeListener: (channel, listener) => { removals.push({ channel, listener }); },
  };
  const contextBridge = {
    exposeInMainWorld: (name, api) => exposures.push({ name, api }),
    executeInMainWorld: ({ func }) => { mainWorldScripts.push(func); },
  };
  const webUtils = {
    getPathForFile: options.getPathForFile ?? ((file) => file?.path ?? ''),
  };
  const requireStub = (name) => {
    if (name === 'electron') return { contextBridge, ipcRenderer, webUtils };
    throw new Error(`unexpected require ${name}`);
  };
  new Function('require', 'process', preloadSource)(requireStub, { platform: process.platform, isMainFrame: options.isMainFrame ?? true });
  return { api: exposures[0]?.api, exposures, mainWorldScripts, invocations, sends, ons, removals };
}

function walkFunctions(value, path = [], out = []) {
  for (const [key, child] of Object.entries(value ?? {})) {
    const childPath = [...path, key];
    if (typeof child === 'function') out.push([childPath, child]);
    else if (child && typeof child === 'object') walkFunctions(child, childPath, out);
  }
  return out;
}

function lastInvocation(harness) {
  return harness.invocations.at(-1);
}

test('preload exposes the bridge exactly once as vibeMeet', () => {
  const harness = loadPreload();
  assert.equal(harness.exposures.length, 1);
  assert.equal(harness.exposures[0].name, 'vibeMeet');
  assert.equal(typeof harness.api, 'object');
});

test('a subframe gets no bridge and only loses WebRTC', () => {
  const harness = loadPreload({ isMainFrame: false });
  assert.deepEqual(harness.exposures, []);
  assert.equal(harness.mainWorldScripts.length, 1);
  assert.match(String(harness.mainWorldScripts[0]), /RTC/);
});

test('preload routes payload-shaping methods with exact positional and object contracts', async () => {
  const harness = loadPreload();
  const { api } = harness;
  const passthrough = { id: 'same', nested: { kept: true } };
  const cases = [
    ['shellPty.input', () => api.shellPty.input('p', 'd'), 'shell-pty:input', [{ ptyId: 'p', data: 'd' }]],
    ['shellPty.resize', () => api.shellPty.resize('p', 24, 80), 'shell-pty:resize', [{ ptyId: 'p', rows: 24, cols: 80 }]],
    ['shellPty.kill', () => api.shellPty.kill('p'), 'shell-pty:kill', [{ ptyId: 'p' }]],
    ['localTools.refresh empty', () => api.localTools.refresh(), 'local-tools:refresh', [{}]],
    ['localTools.refresh ids', () => api.localTools.refresh(['a']), 'local-tools:refresh', [{ ids: ['a'] }]],
    ['localTools.checks whitelist', () => api.localTools.checks({ ids: ['a'], kinds: ['k'], force: true, manual: false, extra: 1 }), 'local-tools:checks', [{ ids: ['a'], kinds: ['k'], force: true }]],
    ['localTools.environment empty', () => api.localTools.environment(), 'local-tools:environment', [{}]],
    ['localTools.environment refresh', () => api.localTools.environment({ refresh: true, junk: 1 }), 'local-tools:environment', [{ refresh: true }]],
    ['localTools.checkUpdates empty', () => api.localTools.checkUpdates(), 'local-tools:check-updates', [{}]],
    ['localTools.checkUpdates shaped', () => api.localTools.checkUpdates({ ids: ['a'], force: true, extra: 1 }), 'local-tools:check-updates', [{ ids: ['a'], force: true }]],
    ['localTools.openTerminal confirmed', () => api.localTools.openTerminal({ id: 'a', action: 'x', confirmed: 1, junk: 2 }), 'local-tools:open-terminal', [{ id: 'a', action: 'x', confirmed: true }]],
    ['localTools.openTerminal unconfirmed', () => api.localTools.openTerminal({ id: 'a', action: 'x', confirmed: 0 }), 'local-tools:open-terminal', [{ id: 'a', action: 'x' }]],
    ['localTools.copy path', () => api.localTools.copy({ id: 'a', what: 'path', index: 4 }), 'local-tools:copy', [{ id: 'a', what: 'path' }]],
    ['localTools.copy index', () => api.localTools.copy({ id: 'a', what: 'command', index: 4 }), 'local-tools:copy', [{ id: 'a', what: 'command', index: 4 }]],
    ['appUpdate.install empty', () => api.appUpdate.install(), 'app-update:install', [{}]],
    ['appUpdate.install force', () => api.appUpdate.install({ force: 1, extra: 2 }), 'app-update:install', [{ force: true }]],
    ['workstream.snapshot empty', () => api.workstream.snapshot(), 'workstream:snapshot', [{}]],
    ['agentSessions.models empty', () => api.agentSessions.models(), 'agent-sessions:models', [{}]],
    ['agentSessions.models id', () => api.agentSessions.models({ id: 'x', junk: 1 }), 'agent-sessions:models', [{ id: 'x' }]],
    ['agentSessions.list', () => api.agentSessions.list(), 'agent-sessions:list', [{}]],
    ['git.status passthrough', () => api.git.status(passthrough), 'git:status', [passthrough]],
    ['workstream.sendToAgent passthrough', () => api.workstream.sendToAgent(passthrough), 'workstream:send-to-agent', [passthrough]],
    ['swarm.post passthrough', () => api.swarm.post(passthrough), 'swarm:post', [passthrough]],
    ['memory.quickAdd passthrough', () => api.memory.quickAdd(passthrough), 'memory:quick-add', [passthrough]],
    ['pickFolder', () => api.pickFolder('C:/x'), 'dialog:pick-folder', [{ defaultPath: 'C:/x' }]],
    ['listDir', () => api.listDir('C:/x', true), 'dialog:list-dir', [{ path: 'C:/x', showHidden: true }]],
    ['profileBackup.resolveReview', () => api.profileBackup.resolveReview('id-1', 'note'), 'delivery:resolve-review', ['id-1', 'note']],
  ];
  for (const [name, call, channel, expectedArgs] of cases) {
    const before = harness.invocations.length;
    const result = call();
    assert.equal(harness.invocations.length, before + 1, name);
    assert.equal(harness.invocations[before][0], channel, name);
    assert.deepEqual(harness.invocations[before].slice(1), expectedArgs, name);
    await assert.doesNotReject(result);
  }

  api.sendAsrStreamFrame(Buffer.from([1]), true);
  assert.deepEqual(harness.sends.at(-1), ['asr:stream-frame', Buffer.from([1]), true]);
  assert.equal(harness.invocations.some((call) => call[0] === 'asr:stream-frame'), false);
});

function kebab(method) {
  return method.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

const routedNamespaces = {
  shellPty: 'shell-pty',
  git: 'git',
  workstream: 'workstream',
  swarm: 'swarm',
  memory: 'memory',
  agentSessions: 'agent-sessions',
  localTools: 'local-tools',
  appUpdate: 'app-update',
  windowControls: 'window',
  diagnostics: 'diagnostics',
  widgets: 'widgets',
};
const channelSuffixOverrides = {
  git: {
    listWorktrees: 'worktree-list',
    addWorktree: 'worktree-add',
    removeWorktree: 'worktree-remove',
  },
  workstream: {
    createWorkstream: 'create',
    renameWorkstream: 'rename',
    archiveWorkstream: 'archive',
    restoreWorkstream: 'restore',
    deleteWorkstream: 'delete',
    respondAgentPermission: 'respond-permission',
    postBoardMessage: 'post-board',
    updateGitDelivery: 'git-delivery-update',
    takeoverIntegration: 'git-integration-takeover',
    resumeIntegration: 'git-integration-resume',
    settlePendingGitAction: 'git-pending-settle',
    respondGitApproval: 'git-approval-respond',
    revokeGitSessionTrust: 'git-session-trust-revoke',
  },
  swarm: {
    updateGitDelivery: 'git-delivery-update',
    takeoverIntegration: 'git-integration-takeover',
    resumeIntegration: 'git-integration-resume',
    settlePendingGitAction: 'git-pending-settle',
    respondGitApproval: 'git-approval-respond',
    revokeGitSessionTrust: 'git-session-trust-revoke',
  },
  agentSessions: {
    revealRuntimeConfig: 'runtime-config',
  },
};

test('every invoke method in the primary namespaces uses its exact stable channel', () => {
  const harness = loadPreload();
  const { api } = harness;
  const checked = [];
  for (const [namespace, prefix] of Object.entries(routedNamespaces)) {
    for (const [method, fn] of Object.entries(api[namespace])) {
      if (typeof fn !== 'function' || method.startsWith('on')) continue;
      const before = harness.invocations.length;
      fn({ id: 'route-id', action: 'route-action', what: 'path', index: 2, junk: 1 });
      assert.equal(harness.invocations.length, before + 1, `${namespace}.${method}`);
      const suffix = channelSuffixOverrides[namespace]?.[method] ?? kebab(method);
      assert.equal(harness.invocations[before][0], `${prefix}:${suffix}`, `${namespace}.${method}`);
      checked.push(`${namespace}.${method}`);
    }
  }
  assert.ok(checked.length > 120, `expected broad namespace coverage, got ${checked.length}`);
});

test('every non-subscription bridge function produces exactly one IPC invoke or send', () => {
  const harness = loadPreload();
  const failures = [];
  let callableCount = 0;
  for (const [path, fn] of walkFunctions(harness.api)) {
    const name = path.at(-1);
    if (name.startsWith('on') || name === 'getPathForFile') continue;
    callableCount++;
    const beforeInvoke = harness.invocations.length;
    const beforeSend = harness.sends.length;
    fn({
      id: 'sentinel', action: 'action', what: 'index', index: 2, force: 1,
      ids: ['a'], kinds: ['kind'], manual: false, refresh: true, confirmed: 1, path: 'p',
    });
    const invokeCount = harness.invocations.length - beforeInvoke;
    const sendCount = harness.sends.length - beforeSend;
    if (invokeCount + sendCount !== 1) {
      failures.push(`${path.join('.')} invoke=${invokeCount} send=${sendCount}`);
    }
  }
  assert.deepEqual(failures, []);
  const ipcCallSites = (preloadSource.match(/ipcRenderer\.invoke\(/g) ?? []).length
    + (preloadSource.match(/ipcRenderer\.send\(/g) ?? []).length;
  assert.equal(callableCount, ipcCallSites);
  assert.ok(callableCount >= 200, `expected at least 200 bridge functions, got ${callableCount}`);
});

test('diagnostics bridge routes report payloads by reference and maps the persistence-fatal listener', () => {
  const harness = loadPreload();
  const { api } = harness;
  const report = { message: 'renderer failed' };
  api.diagnostics.reportRendererError(report);
  assert.deepEqual(lastInvocation(harness), ['diagnostics:report-renderer-error', report]);
  assert.equal(lastInvocation(harness)[1], report);
  api.diagnostics.exportBundle();
  assert.deepEqual(lastInvocation(harness), ['diagnostics:export-bundle']);
  api.diagnostics.openLogsDir();
  assert.deepEqual(lastInvocation(harness), ['diagnostics:open-logs-dir']);
  api.diagnostics.persistenceState();
  assert.deepEqual(lastInvocation(harness), ['diagnostics:persistence-state']);
  const seen = [];
  const unsubscribe = api.diagnostics.onPersistenceFatal((state) => seen.push(state));
  const registration = harness.ons.at(-1);
  assert.equal(registration.channel, 'diagnostics:persistence-fatal');
  registration.listener({}, { fatal: true });
  assert.deepEqual(seen, [{ fatal: true }]);
  unsubscribe();
  assert.deepEqual(harness.removals.at(-1), registration);
});

test('every subscription registers once and unsubscribes the identical listener on the same channel', () => {
  const harness = loadPreload();
  const subscriptions = [];
  for (const [path, fn] of walkFunctions(harness.api)) {
    if (!path.at(-1).startsWith('on')) continue;
    const before = harness.ons.length;
    const unsubscribe = fn(() => {});
    assert.equal(harness.ons.length, before + 1, path.join('.'));
    assert.equal(typeof unsubscribe, 'function', path.join('.'));
    subscriptions.push({ path: path.join('.'), registration: harness.ons[before], unsubscribe });
  }
  const sourceOnCount = (preloadSource.match(/ipcRenderer\.on\(/g) ?? []).length;
  assert.ok(subscriptions.length > 30);
  assert.equal(subscriptions.length, sourceOnCount);

  const live = new Map();
  for (const { registration } of subscriptions) live.set(registration.listener, registration.channel);
  for (const { path, registration, unsubscribe } of subscriptions) {
    const before = harness.removals.length;
    unsubscribe();
    assert.equal(harness.removals.length, before + 1, path);
    const removal = harness.removals.at(-1);
    assert.equal(removal.channel, registration.channel, path);
    assert.equal(removal.listener, registration.listener, path);
    live.delete(registration.listener);
  }
  assert.equal(live.size, 0);
});

test('subscription payload mappers hide the IPC event object and coerce documented payloads', () => {
  const harness = loadPreload();
  const { api } = harness;

  const links = [];
  const off = api.browser.onLink((...args) => links.push(args));
  const registration = harness.ons.at(-1);
  assert.equal(registration.channel, 'browser:link');
  registration.listener({}, 'https://example.org/', '/demo');
  assert.deepEqual(links, [['https://example.org/', '/demo']]);
  off();
  assert.deepEqual(harness.removals.at(-1), registration);

  let maximized;
  api.windowControls.onMaximizedChange((value) => { maximized = value; });
  harness.ons.at(-1).listener({}, 1);
  assert.equal(maximized, true);
  harness.ons.at(-1).listener({}, 0);
  assert.equal(maximized, false);

  let section;
  api.settingsWindow.onFocusSection((value) => { section = value; });
  harness.ons.at(-1).listener({}, { section: 'voice', other: 1 });
  assert.equal(section, 'voice');

  let memoryChange;
  api.memory.onChanged((value) => { memoryChange = value; });
  harness.ons.at(-1).listener({}, undefined);
  assert.deepEqual(memoryChange, {});

  const payload = { ptyId: 'p', data: 'x' };
  let dataPayload;
  api.shellPty.onData((value) => { dataPayload = value; });
  harness.ons.at(-1).listener({ ipcEvent: true }, payload);
  assert.equal(dataPayload, payload);

  let displayArgs = null;
  api.onDisplayChanged(function () { displayArgs = [...arguments]; });
  harness.ons.at(-1).listener({}, 'ignored');
  assert.deepEqual(displayArgs, []);
});

test('getPathForFile returns webUtils paths and converts failure or empty values to null', () => {
  assert.equal(loadPreload({ getPathForFile: () => '/tmp/file.txt' }).api.getPathForFile({}), '/tmp/file.txt');
  assert.equal(loadPreload({ getPathForFile: () => '' }).api.getPathForFile({}), null);
  assert.equal(loadPreload({
    getPathForFile: () => { throw new Error('not a drop file'); },
  }).api.getPathForFile({}), null);
  assert.equal(loadPreload().api.windowControls.platform, process.platform);
});

function collectPreloadChannels() {
  const used = new Map();
  for (const match of preloadSource.matchAll(/ipcRenderer\.invoke\(\s*['`]([^'`]+)/g)) used.set(match[1], 'invoke');
  for (const match of preloadSource.matchAll(/ipcRenderer\.send\(\s*['`]([^'`]+)/g)) used.set(match[1], 'send');
  return used;
}

function collectMainProcessChannels() {
  const invoke = new Set();
  const send = new Set();
  const ipcDir = new URL('../electron/ipc/', import.meta.url);
  for (const file of readdirSync(ipcDir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(new URL(`./${file}`, ipcDir), 'utf8');
    const directPatterns = [
      [/ipcMain\.handle\(\s*['`]([^'`]+)/g, invoke],
      [/ipcMain\.on\(\s*['`]([^'`]+)/g, send],
      [/\bhandleSecure\(\s*['`]([^'`]+)/g, invoke],
      [/\bhandleStateWrite\(\s*['`]([^'`]+)/g, invoke],
      [/\bipc\.handle\(\s*['`]([^'`]+)/g, invoke],
      [/\bipc\.on\(\s*['`]([^'`]+)/g, send],
    ];
    for (const [pattern, target] of directPatterns) {
      for (const match of source.matchAll(pattern)) target.add(match[1]);
    }

    const templateWrapper = source.match(/handleSecure\(\s*`([^`]+):\$\{/);
    if (templateWrapper) {
      for (const match of source.matchAll(/\bsecure\(\s*'([^']+)'/g)) {
        invoke.add(`${templateWrapper[1]}:${match[1]}`);
      }
    }
    for (const match of source.matchAll(/\bhandle\(\s*'((?:memory|forge):[^']+)'/g)) invoke.add(match[1]);
    for (const match of source.matchAll(/\bon\(\s*'(widgets:[^']+)'/g)) invoke.add(match[1]);
    if (file === 'asr.ts') {
      // asr.ts registers through local wrappers delegating to the guard or ipcMain.
      for (const match of source.matchAll(/\bhandle\(\s*'(asr:[^']+)'/g)) invoke.add(match[1]);
      for (const match of source.matchAll(/\bon\(\s*'(asr:[^']+)'/g)) send.add(match[1]);
    }
    if (file === 'profile-search.ts') {
      for (const match of source.matchAll(/'(profile-search:[^']+)'/g)) invoke.add(match[1]);
    }
    if (file === 'profile-backup.ts') {
      for (const match of source.matchAll(/'((?:profile-backup|delivery):[^']+)'/g)) invoke.add(match[1]);
    }
  }
  return { invoke, send };
}

function registrationDiff(used, registered) {
  const missing = [];
  const wrongKind = [];
  for (const [channel, kind] of used) {
    const wanted = kind === 'send' ? registered.send : registered.invoke;
    const other = kind === 'send' ? registered.invoke : registered.send;
    if (!wanted.has(channel)) {
      missing.push(channel);
      if (other.has(channel)) wrongKind.push(channel);
    }
  }
  return { missing, wrongKind };
}

test('every preload invoke/send channel is registered by the main process with the correct transport', () => {
  const used = collectPreloadChannels();
  assert.ok(used.size >= 200, `preload channel extraction rotted: ${used.size}`);
  const registered = collectMainProcessChannels();
  const actual = registrationDiff(used, registered);
  assert.deepEqual(actual, { missing: [], wrongKind: [] });

  const fabricatedUsed = new Map([...used, ['nope:missing', 'invoke']]);
  const fabricated = registrationDiff(fabricatedUsed, registered);
  assert.ok(fabricated.missing.includes('nope:missing'));
});

test('split viewers share one watch until the last release and ignore duplicate cleanup', () => {
  const { api, invocations } = loadPreload();
  const first = api.agentSessions.watchTimeline('swarm:member');
  const second = api.agentSessions.watchTimeline('swarm:member');
  first();
  first();
  assert.equal(invocations.length, 1);
  second();
  assert.deepEqual(invocations, [
    ['agent-sessions:watch-timeline', { id: 'swarm:member', visible: true }],
    ['agent-sessions:watch-timeline', { id: 'swarm:member', visible: false }],
  ]);
});

test('shellPty.watch ref-counts shared terminal viewers and ignores duplicate cleanup', () => {
  const { api, invocations } = loadPreload();
  const first = api.shellPty.watch('local-t1');
  const second = api.shellPty.watch('local-t1');
  first();
  first();
  assert.equal(invocations.length, 1);
  second();
  assert.deepEqual(invocations, [
    ['shell-pty:watch', { ptyId: 'local-t1', visible: true }],
    ['shell-pty:watch', { ptyId: 'local-t1', visible: false }],
  ]);
});
