const { app, screen, webContents } = require('electron');
const fs = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { AHA_P0_ROOT:root, AHA_P0_OUTPUT:out, AHA_P0_JOB:job } = process.env;
assert.ok(root && out && ['resize','software','isolation'].includes(job));
app.setPath('userData',root);
const storage = join(root, 'runtime/session-data');
fs.mkdirSync(storage,{recursive:true});
app.setPath('sessionData',storage);
app.on('window-all-closed', () => {});
if (job === 'software') app.disableHardwareAcceleration();
if (job === 'isolation') app.commandLine.appendSwitch('disable-quic');
const report = {job, pid:process.pid, electron:process.versions.electron, crashes:[], failures:[]};
app.on('child-process-gone', (_e,d) => report.crashes.push([d.type,d.reason]));
app.on('render-process-gone', (_e,_wc,d) => report.crashes.push(['renderer',d.reason]));
app.whenReady().then(async () => {
  report.displays = screen.getAllDisplays().length;
  const run = job === 'isolation' ? require('./isolation.cjs') : require('./resize.cjs');
  await run(report);
  report.remaining = webContents.getAllWebContents().length;
  assert.equal(report.remaining,0);
  assert.deepEqual(report.crashes,[]);
}).catch(e => report.failures.push(e.stack)).finally(() => {
  fs.writeFileSync(join(out,job+'.json'),JSON.stringify(report,null,2));
  console.log(job,report.summary,report.failures.slice(0,3));
  app.exit(report.failures.length ? 1 : 0);
});
