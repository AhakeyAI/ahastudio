// A stand-in Codex for UI specs that need a conversation without a real CLI or quota.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './harness.mjs';

/** A `codex` on the isolated PATH that speaks the app-server protocol from the shared mock. */
export function installMockCodex(ctx, { browser = false } = {}) {
  const bin = join(ctx.root, 'bin');
  const entry = join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const trace = join(ctx.root, 'codex-trace.jsonl');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(join(bin, 'node_modules', '@openai', 'codex', 'package.json'), '{"name":"@openai/codex","version":"0.150.0","type":"module"}');
  writeFileSync(trace, '');
  const mock = pathToFileURL(join(REPO_ROOT, 'tests', 'fixtures', 'mock-codex-app-server.mjs')).href;
  writeFileSync(entry, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('codex-cli 0.150.0');
else if (args.includes('app-server')) { process.argv.splice(2, Infinity, ${JSON.stringify(browser ? 'browser' : 'normal')}, ${JSON.stringify(trace)}${browser ? ', ...args' : ''}); await import(${JSON.stringify(mock)}); }
`);
  if (process.platform === 'win32') writeFileSync(join(bin, 'codex.cmd'), '@"node" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  else {
    writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
    chmodSync(join(bin, 'codex'), 0o755);
  }
  const key = process.platform === 'win32' ? 'Path' : 'PATH';
  ctx.env[key] = [bin, dirname(process.execPath), ctx.env[key]].join(delimiter);
  return () => readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
