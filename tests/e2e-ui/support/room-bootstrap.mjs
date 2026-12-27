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
localTools.systemLocations = false;
localTools.npmProbe = 'done';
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
await import('../../../dist-electron/main.js');
