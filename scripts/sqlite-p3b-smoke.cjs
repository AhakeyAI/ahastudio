// Run with node. Two real Electron main processes share only a temporary SQLite profile.
const { join } = require('node:path');
if (process.versions.electron) {
  const { app } = require('electron');
  const [root, phase] = process.argv.slice(-2);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const { smoke } = await import('../tests/helpers/p3b-smoke.mjs');
    await smoke(root, phase);
    require('node:fs').writeFileSync(join(root, phase), `${process.pid} ${process.versions.electron} ${process.versions.node}`);
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
} else {
  const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
  const root = mkdtempSync(join(require('node:os').tmpdir(), 'aha-p3b-smoke-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    for (const phase of ['create', 'read']) {
      require('node:child_process').execFileSync(require('electron'), [__filename, root, phase], { env, stdio: 'inherit', timeout: 45000 });
      console.log(phase, readFileSync(join(root, phase), 'utf8'));
    }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); }
}
