const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const [directory, terminalId] = process.argv.slice(2);
appendFileSync(join(directory, terminalId + '.launch'), 'started\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let pending = '';
process.stdin.on('data', data => {
  appendFileSync(join(directory, terminalId + '.input'), data);
  pending += String(data);
  const marker = /fixture-edit-and-report:(\d+)\r/.exec(pending);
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
