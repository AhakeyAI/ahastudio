const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const [directory, terminalId] = process.argv.slice(2);
appendFileSync(join(directory, terminalId + '.launch'), 'started\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let pending = '';
let autoReported = false;
process.stdin.on('data', data => {
  appendFileSync(join(directory, terminalId + '.input'), data);
  pending += String(data);
  const output = /fixture-stream-output:(\d+)\r/.exec(pending);
  if (output && process.env.AHA_TEST_TERMINAL_VIEW) {
    pending = '';
    process.stdout.write('Output ' + output[1] + ' aha_dispatch_11111111-2222-4333-8444-555555555555\x1b[5n\r\n');
    return;
  }
  let marker = /fixture-edit-and-report:(\d+)\r/.exec(pending);
  if (process.env.AHA_TEST_AUTO_REPORT && !autoReported && pending.includes('prepare-fixture-one-click')) {
    autoReported = true;
    marker = [null, '1'];
  }
  if (!marker) { pending = pending.slice(-128); return; }
  pending = '';
  const revision = Number(marker[1]);
  writeFileSync('code.ts', Array.from({ length: 24 }, (_, index) => 'export const item' + index + ' = ' + revision + ';').join('\n') + '\n');
  void fetch(readFileSync(join(directory, 'worker-api'), 'utf8'), {
    method: 'POST',
    body: JSON.stringify({ ptyId: process.env.AHA_FIXTURE_PTY_ID, summary: 'Fixture report ' + revision }),
  }).then(async response => {
    if (!response.ok) appendFileSync(join(directory, terminalId + '.report-error'), await response.text());
  }).catch(error => appendFileSync(join(directory, terminalId + '.report-error'), error.message));
});
process.stdout.write('Fixture CLI ready\r\n');
if (process.env.AHA_TEST_TERMINAL_VIEW) {
  process.stdout.write('Initial aha_dispatch_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee\r\n');
}
