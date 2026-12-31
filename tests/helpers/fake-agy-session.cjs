#!/usr/bin/env node
// Stands in for `agy -p` in tests/workstream-optimizer.test.mjs: checks how it was called, reads a staged file from
// its folder as the real one would, and answers in agy's JSON. FAKE_AGY picks what goes wrong.
const { existsSync, readFileSync } = require('node:fs');

const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const mode = process.env.FAKE_AGY;
if (mode === 'signed-out') {
  console.error('Error: not signed in');
  process.exit(1);
}
if (mode === 'quota') {
  console.log(JSON.stringify({ status: 'ERROR', error: 'RESOURCE_EXHAUSTED: quota' }));
  process.exit(0);
}
if (mode === 'hangs') setTimeout(() => {}, 60_000);
else {
  const schema = JSON.parse(readFileSync(value('--json-schema'), 'utf8'));
  const seen = { note: readFileSync('.autosaddler/note.txt', 'utf8'), outside: existsSync('../../package.json'), prompt: value('-p'), model: value('--model'), effort: value('--effort'), required: schema.required };
  console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(seen), structured_output: seen, duration_seconds: 1.5, usage: { input_tokens: 100, output_tokens: 20 } }));
}
