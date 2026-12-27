// Test-only Electron entry. Keep first-start and tool discovery real, with only
// the isolated home, scripted workspace choice and test programs available.
import { app, dialog } from 'electron';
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
if (process.env.AHA_E2E_CREATE_PROFILE === '1') {
  dialog.showMessageBox = async ({ buttons }) => {
    if (globalThis.__ahaE2eCreatedProfile || buttons?.[0] !== '新建工作区')
      throw Error('Unexpected dialog before the main window');
    globalThis.__ahaE2eCreatedProfile = true;
    return { response: 0 };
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
