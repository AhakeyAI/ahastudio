import { copyFileSync, mkdirSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installRoomProviders(ctx) {
  const synthetic = join(ctx.root, 'account-fixture');
  mkdirSync(synthetic, {recursive:true});
  writeFileSync(join(synthetic,'auth.json'),'{}');
  ctx.env.CODEX_HOME = synthetic;
  const cli = join(ctx.root, 'fixture.mjs');
  copyFileSync(new URL('./room-config-cli.mjs', import.meta.url), cli);
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  for (const engine of ['codex', 'pi', 'claude', 'opencode']) {
    writeFileSync(join(ctx.root, engine), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" ' + engine + ' "$@"\n', { mode: 0o755 });
  }
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  const log = join(ctx.root, 'events');
  return () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}
