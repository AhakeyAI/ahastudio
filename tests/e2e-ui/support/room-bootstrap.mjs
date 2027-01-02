// Test-only Electron entry. Keep first-start and tool discovery real, with only
// the isolated home and test programs available.
import { app, dialog } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { localTools } from '../../../dist-electron/local-tools/service.js';

const userData = app.commandLine.getSwitchValue('user-data-dir');
const root = dirname(userData);
if (app.isPackaged || process.env.AHA_E2E_HIDE_WINDOW !== '1' || !basename(root).startsWith('aha-e2e-ui-')
  || userData !== join(root, 'userData') || process.env.HOME !== join(root, 'home'))
  throw Error('An isolated Electron test root and hidden window are required');

app.setPath('home', process.env.HOME);
app.setPath('appData', process.env.HOME);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1');
if (process.env.AHA_E2E_CAPTURE_TERMINAL === '1') {
  // Intercept the OS boundary, after the production terminal command was built.
  const { default: child } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const original = child.spawn;
  const { ipcMain } = await import('electron');
  const handle = ipcMain.handle.bind(ipcMain);
  globalThis.__ahaReads = [];
  ipcMain.handle = (channel, listener) => handle(channel, channel !== 'agent-sessions:provider-models' ? listener :
    (event, input) => {
      if (input?.scope) globalThis.__ahaReads.push([Object.keys(input.scope)[0], input.provider]);
      const result = listener(event, input);
      // Hold only the delivery of an actual cached response, after the host's identity checks.
      if (globalThis.__holdAgy && input?.provider === 'antigravity' && input?.discover) {
        globalThis.__holdAgy = false;
        return Promise.resolve(result).then(value => new Promise(resolve => {
          globalThis.__heldRows = value.models.length;
          globalThis.__releaseAgy = () => resolve(value);
        }));
      }
      return result;
    });
  globalThis.__ahaLaunches = [];
  globalThis.__accountPlans = [];
  child.spawn = (file, args, options) => {
    if (basename(file) !== 'open') return original(file, args, options);
    if (args[0] !== '-a' || args[1] !== 'Terminal' || !args[2].startsWith(root + '/'))
      throw Error('Unexpected external launch');
    const command = readFileSync(args[2], 'utf8').split('\n').find(s => s.startsWith("'" + root + "/"));
    globalThis.__ahaLaunches.push(command?.replace(root, '<fixture>'));
    if (command?.includes('/codex')) {
      const text = readFileSync(args[2], 'utf8');
      const home = options.env.CODEX_HOME;
      const safe = home?.startsWith(root + '/') && text.split('\n').includes("export CODEX_HOME='" + home.replace(/'/g, "'\\''") + "'");
      globalThis.__accountPlans.push({safe:!!safe, selected:home?.includes('selected profile'),
        secret:/SYNTHETIC_PRIVATE|API_KEY|ACCESS_TOKEN/.test(text+JSON.stringify(args)),action:command.endsWith(' logout')?'logout':'login'});
    }
    return original('/usr/bin/true', [], options);
  };
  syncBuiltinESMExports();
}
if (process.env.AHA_E2E_CODEX_VERSION === '1') {
  // Observe the production scheduler without scheduling a check or supplying a finding.
  const { ToolChecksService } = await import('../../../dist-electron/local-tools/cli-checks.js');
  const request = ToolChecksService.prototype.request;
  const log = globalThis.__codexChecks = [];
  ToolChecksService.prototype.request = function(ids, kinds, options) {
    const result = request.call(this, ids, kinds, options);
    if (ids.includes('codex') && kinds.includes('auth')) {
      const snapshot = () => {
        const {programId,version,auth} = this.snapshot(['codex'])[0];
        return {programId,version:version.version,phase:auth.phase,state:auth.finding?.state,
          checkedAt:auth.checkedAt,generation:this.codexRoomAuth(programId).generation};
      };
      globalThis.__codexSnapshot = snapshot;
      log.push({discovered:localTools.get('codex').verifiedVersion?.version,...snapshot()});
    }
    return result;
  };
}
if (process.env.AHA_E2E_DELAY_VERSION === '1') {
  // Let the real version check and its cancel IPC finish first. A later delivery
  // of the paired invalidation must not cancel the replacement lookup.
  app.on('web-contents-created', (_event, wc) => {
    const send = wc.send.bind(wc);
    wc.send = (channel, ...args) => {
      if (channel !== 'agent-sessions:room-catalog-invalidated' || args[0] !== 'antigravity')
        return send(channel, ...args);
      setTimeout(() => { if (!wc.isDestroyed()) send(channel, ...args); }, 70);
    };
  });
}
localTools.systemLocations = false;
localTools.npmProbe = 'done';
// Let Playwright finish booting before the real 3.5s/5s probe deadlines start.
// Only the two late-PATH cases opt in, using the isolated profile and programs.
if (process.env.AHA_E2E_LATE_PATH === 'npm') {
  if (process.env.PATH.split(':')[0] !== root || !readFileSync(join(root, 'npm'), 'utf8').startsWith('#!/bin/sh\n# fixture npm\n'))
    throw Error('Expected the isolated prefix probe');
  globalThis.__ahaBeginPathProbe = () => {
    localTools.npmProbe = 'idle';
    localTools.pathIdentity();
  };
} else if (process.env.AHA_E2E_LATE_PATH === 'shell') {
  const { hydrateShellPath } = await import('../../../dist-electron/local-tools/shell-path.js');
  const ready = new Promise(resolve => { globalThis.__ahaBeginPathProbe = resolve; });
  localTools.shellPath = async (...args) => { await ready; return hydrateShellPath(...args); };
}
// Capture dialogs before Playwright can connect. Never answer a recovery prompt automatically.
globalThis.__ahaStartupDialogs = [];
for (const method of ['showMessageBox', 'showOpenDialog', 'showErrorBox']) {
  dialog[method] = (...args) => {
    globalThis.__ahaStartupDialogs.push({ method, options: args.at(-1) });
    return new Promise(resolve => { globalThis.__ahaResolveStartup = resolve; });
  };
}

// Exercise Electron's real relaunch without inheriting the Playwright inspector and debug ports.
if (app.commandLine.hasSwitch('aha-test-restored')) {
  const report = join(root, 'restarted.json');
  app.once('browser-window-created', (_, win) => {
    win.webContents.once('did-finish-load', async () => {
      const result = await win.webContents.executeJavaScript(`(async () => {
        while (!document.querySelector('.room-shell')) await new Promise(resolve => setTimeout(resolve, 50));
        const initial = await window.vibeMeet.onboarding.get();
        return { initial, guide: !!document.querySelector('.room-onboarding') };
      })()`);
      app.once('will-quit', () => writeFileSync(report, JSON.stringify({ ...result, dialogs: globalThis.__ahaStartupDialogs })));
      app.quit();
    });
  });
} else if (process.env.AHA_E2E_RESTORE === '1') {
  const relaunch = app.relaunch.bind(app);
  app.relaunch = () => {
    const profiles = join(userData, 'profiles');
    const json = name => JSON.parse(readFileSync(join(profiles, name), 'utf8'));
    const record = { live: json('default/profile.json').profileId, pending: json('restore-pending.json'), ...globalThis.__ahaE2eDialogs };
    writeFileSync(join(root, 'scheduled.json'), JSON.stringify(record), { flag: 'wx' });
    relaunch({ args: [fileURLToPath(import.meta.url), `--user-data-dir=${userData}`, '--aha-test-restored'] });
  };
}
// R4 exercises a policy source that the current settings schema cannot
// represent. Install the double exclusively in this isolated test process.
if (process.env.AHA_E2E_ROOM_PERMISSIONS === '1') {
  const { RoomHost } = await import('../../../dist-electron/artifact-host/room-host.js');
  const toggle = RoomHost.prototype.toggle;
  RoomHost.prototype.toggle = function (...args) {
    const original = this.driverReadOnly;
    const blocked = new Set();
    this.driverReadOnly = (id) => blocked.has(id) || original(id);
    globalThis.__ahaE2eRoomPermissions = (drivers) => {
      blocked.clear();
      for (const id of drivers) blocked.add(id);
      this.refreshPermissions();
    };
    RoomHost.prototype.toggle = toggle;
    return toggle.apply(this, args);
  };
}
// Count actual cache hand-offs, forwarding each call unchanged in this isolated app.
if (process.env.AHA_E2E_CATALOG_AUDIT === '1') {
  const { AgentSessionManager } = await import('../../../dist-electron/orchestration/agent-session-manager.js');
  if (process.env.AHA_E2E_TOOL_RELOAD === '1') {
    // Only the idle driver and quota are synthetic. Keep the real session manager,
    // reloadTools transition, window notifications and independent catalog pilot.
    const { CodexCatalog } = await import('../../../dist-electron/orchestration/codex-catalog.js');
    CodexCatalog.prototype.readRateLimits = async () => null;
    const create = AgentSessionManager.prototype.createReady;
    AgentSessionManager.prototype.createReady = function (args) {
      this.deps.launch = () => ({
        provider: 'codex', alive: true, busy: false,
        open: async () => 'virtual-thread',
        reloadTools: () => new Promise(resolve => { globalThis.__finishToolReload = resolve; }),
        close: async function () { this.alive = false; },
        redactText: text => text,
      });
      return create.call(this, args);
    };
  }
  const remember = AgentSessionManager.prototype.rememberModels;
  globalThis.__ahaCodexWrites = [];
  AgentSessionManager.prototype.rememberModels = function (...args) {
    if (args[0] === 'codex') globalThis.__ahaCodexWrites.push(args[1].map(row => row.id));
    return remember.apply(this, args);
  };
}
await import('../../../dist-electron/main.js');
