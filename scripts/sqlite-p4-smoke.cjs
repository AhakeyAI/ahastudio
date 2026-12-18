// Run with node. Three real Electron main processes share only a temporary Profile:
// write (then SIGKILL itself mid-delivery) -> recover (replay, reconcile, arm a restore) -> restored.
const { join } = require('node:path');
if (process.versions.electron) {
  const { app } = require('electron');
  const [root, phase] = process.argv.slice(-2);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  app.whenReady().then(async () => {
    const { smoke, record } = await import('../tests/helpers/p4-smoke.mjs');
    const result = await smoke(root, phase);
    record(root, phase, result);
    // A real crash: no shutdown, no checkpoint, no settle of the in-flight intent.
    if (result.crash) process.kill(process.pid, 'SIGKILL');
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
} else {
  const { mkdtempSync, rmSync, readFileSync, readdirSync } = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const root = mkdtempSync(join(require('node:os').tmpdir(), 'aha-p4-smoke-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    for (const phase of ['write', 'recover', 'restored']) {
      const run = spawnSync(require('electron'), [__filename, root, phase], { env, stdio: 'inherit', timeout: 60000 });
      const expectedCrash = phase === 'write';
      if (expectedCrash ? run.status === 0 : run.status !== 0) throw new Error(`${phase} exited with ${run.status} ${run.signal ?? ''}`);
      console.log(phase, expectedCrash ? `(killed: ${run.status ?? run.signal})` : '', readFileSync(join(root, phase), 'utf8'));
    }
    console.log('profiles:', readdirSync(join(root, 'profiles')).join(', '));
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10 }); }
}
