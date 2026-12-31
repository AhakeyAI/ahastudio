// Run from Node. Only the test profile is reused between Electron processes.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-browser-p0-'));
const base = path.resolve(__dirname, '../../screenshot/browser-p0');
fs.mkdirSync(base, { recursive: true });
const output = fs.mkdtempSync(path.join(base, 'run-'));
const env = { ...process.env, AHA_P0_ROOT: root, AHA_P0_OUTPUT: output };
delete env.ELECTRON_RUN_AS_NODE;
console.log('Evidence:', output);
try {
  const reports = [];
  const phases = [['seed', 1], ['restore', 1.25], ['cleared', 1.5], ['stress', 2]];
  if (process.argv.includes('--compare')) {
    phases.push(['dpi-repeat', 1.5], ['dpi-software', 1.5]);
  }
  for (const [phase, scale] of phases) {
    const child = spawnSync(require('electron'), [path.join(__dirname, 'probe.cjs'), '--user-data-dir=' + root, '--force-device-scale-factor=' + scale], {
      env: { ...env, AHA_P0_PHASE: phase }, stdio: 'inherit', timeout: 90000, windowsHide: true
    });
    if (child.error) throw child.error;
    const report = JSON.parse(fs.readFileSync(path.join(output, phase + '.json'), 'utf8'));
    assert.equal(report.phase, phase);
    if (Math.abs(report.dpr - scale) >= 0.01 || !report.dpr) process.exitCode = 1;
    reports.push(report);
    if (child.status !== 0) process.exitCode = 1;
  }
  assert.equal(new Set(reports.map(r => r.pid)).size, phases.length);
  fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(reports, null, 2));
} finally {
  assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
  assert.ok(path.basename(root).startsWith('aha-browser-p0-'));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
