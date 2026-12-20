// Run after build:electron with ELECTRON_RUN_AS_NODE unset. Never open the user's profile.
import { app } from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

const root = mkdtempSync(join(tmpdir(), 'aha-sqlite-electron-'));
app.setPath('userData', root);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const profile = await openProfile(join(root, 'probe'));
  try {
    const result = await profile.probe();
    await profile.snapshot(join(root, 'backup'));
    console.log(JSON.stringify({ electron: process.versions.electron, mainNode: process.versions.node, worker: result }));
  } finally { await profile.close(); }
  const restored = await openProfile(join(root, 'restored'), join(root, 'backup'));
  await restored.close();
}).then(() => app.exit(0), err => { console.error(err); app.exit(1); });
app.on('quit', () => {
  try { rmSync(root, { recursive: true, force: true }); } catch { console.warn(`Temporary probe data: ${root}`); }
});
