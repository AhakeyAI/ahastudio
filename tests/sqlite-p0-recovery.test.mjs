import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-sqlite-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, dir: join(root, 'profiles', 'default') };
}

test('profile startup never probes legacy paths, including stat and swallowed errors', async t => {
  const { root, dir } = fixture(t);
  const legacy = ['orchestration-state.json', 'settings.json', 'agent-sessions.json', 'swarm-state.json',
    'project-brain', 'workstreams', 'workspace-state.json'].map(name => join(root, name));
  for (const path of legacy) writeFileSync(path, '{"authorized":true}');
  const worker = new Worker(`
    const { parentPort, workerData: { legacy, dir, url } } = require('node:worker_threads');
    const fs = require('node:fs');
    const { sep, resolve } = require('node:path');
    const touches = [];
    for (const obj of [fs, fs.promises]) {
      for (const name of Object.keys(obj)) {
        if (!/^(access|exists|open|readFile|writeFile|readdir|stat|lstat|rename|rm|unlink)(Sync)?$/.test(name)) continue;
        const original = obj[name];
        obj[name] = function(path, ...args) {
          if (typeof path === 'string' && legacy.some(p => resolve(path) === p || resolve(path).startsWith(p + sep))) {
            touches.push(name + ':' + path);
            throw new Error('legacy path accessed');
          }
          return original.call(this, path, ...args);
        };
      }
    }
    require('node:module').syncBuiltinESMExports();
    import(url).then(async ({ Profile }) => {
      for (let i = 0; i < 2; i++) {
        const p = new Profile();
        try { await p.open(dir); } finally { p.close(); }
      }
      parentPort.postMessage(touches);
    });`, { eval: true, workerData: { legacy, dir, url: new URL('../dist-electron/persistence/sqlite/profile.js', import.meta.url).href } });
  t.after(() => worker.terminate());
  const [touches] = await once(worker, 'message');
  assert.deepEqual(touches, []);
});

test('OS releases the profile lock when a writer process dies without close', { timeout: 20000 }, async t => {
  const { dir } = fixture(t);
  const url = new URL('../dist-electron/persistence/sqlite/client.js', import.meta.url).href;
  const child = spawn(process.execPath, ['-e', `import(${JSON.stringify(url)}).then(async ({openProfile}) => {
    const p = await openProfile(${JSON.stringify(dir)});
    global.db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(join(dir, 'runtime.db'))});
    global.db.exec("PRAGMA wal_autocheckpoint=0; UPDATE workstreams SET title='committed-before-kill'");
    process.send(p.profileId);
  })`], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  const exit = once(child, 'exit');
  const [id] = await Promise.race([once(child, 'message'), exit.then(() => { throw new Error('writer exited before open'); })]);
  await assert.rejects(openProfile(dir), /busy|locked/i);
  child.kill('SIGKILL');
  await exit;
  assert.ok(statSync(join(dir, 'runtime.db-wal')).size > 32);
  assert.equal(readFileSync(join(dir, 'runtime.db')).includes('committed-before-kill'), false);
  const reopened = await openProfile(dir);
  try { assert.equal(reopened.profileId, id); } finally { await reopened.close(); }
  const db = new DatabaseSync(join(dir, 'runtime.db'));
  try { assert.equal(db.prepare('SELECT title FROM workstreams').get().title, 'committed-before-kill'); }
  finally { db.close(); }
});
