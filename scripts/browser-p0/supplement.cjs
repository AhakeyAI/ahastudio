// Isolated runners for the P0 follow-up. Never use the installed application's profile.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const jobs = { resize: 'resize', software: 'resize', isolation: 'isolation' };
const names = process.argv.slice(2);
const base = path.resolve(__dirname, '../../screenshot/browser-p0');
fs.mkdirSync(base, {recursive:true});
const output = fs.mkdtempSync(path.join(base, 'verify-'));
console.log('Evidence:', output);
for (const job of names.length ? names : ['resize','software','isolation']) {
  assert.ok(Object.hasOwn(jobs,job));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aha-p0-verify-'));
  const env = { ...process.env, AHA_P0_ROOT:root, AHA_P0_OUTPUT:output, AHA_P0_JOB:job };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const child = spawnSync(require('electron'), [
      path.join(__dirname, 'verify.cjs'), '--user-data-dir=' + root, '--force-device-scale-factor=1.5'
    ], { env, stdio:'inherit', windowsHide:true, timeout:120000 });
    if (child.error) throw child.error;
    if (child.status !== 0) process.exitCode = 1;
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('aha-p0-verify-'));
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:300});
  }
}
