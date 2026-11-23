const { appendFileSync } = require('node:fs');
const { join } = require('node:path');

const [directory, terminalId] = process.argv.slice(2);
appendFileSync(join(directory, terminalId + '.launch'), 'started\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', data => appendFileSync(join(directory, terminalId + '.input'), data));
process.stdout.write('Fixture CLI ready\r\n');
