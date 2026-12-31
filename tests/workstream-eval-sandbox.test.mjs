// `npm run eval:workstream -- --sandbox`: a program started as the CLI tries to get at the machine. Needs a working
// bubblewrap; where user namespaces are off (some CI images) the tests are skipped.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openSandbox } from '../scripts/workstream-eval/sandbox.mjs';

const works = process.platform === 'linux' && spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', 'true']).status === 0;
const options = { skip: works ? false : 'no working bubblewrap' };
const TOKEN = '.gemini/antigravity-cli/antigravity-oauth-token-unified';

const PROBE = `#!/usr/bin/env node
const fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const [task] = process.argv.slice(2);
if (task === 'hang') { fs.writeFileSync('started', ''); setInterval(() => fs.writeFileSync('beat', String(Date.now())), 50); return; }
const { paths, open, closed } = JSON.parse(task);
const get = (port) => new Promise((done) => http.get({ host: '127.0.0.1', port, timeout: 3000 }, (res) => { res.resume(); done(res.statusCode); }).on('error', (e) => done(e.code)));
const tunnel = (target) => new Promise((done) => http.request({ host: '127.0.0.1', port: new URL(process.env.HTTPS_PROXY).port, method: 'CONNECT', path: target })
  .on('connect', (res, socket) => { socket.destroy(); done(res.statusCode); }).on('error', (e) => done(e.code)).end());
(async () => {
  let count = 0;
  try { count = Number(fs.readFileSync(path.join(process.env.HOME, 'count'), 'utf8')); } catch {}
  fs.writeFileSync(path.join(process.env.HOME, 'count'), String(count + 1));
  fs.writeFileSync('made-inside', 'x');
  let systemWrite = 'allowed';
  try { fs.writeFileSync('/usr/aha-probe', 'x'); } catch (e) { systemWrite = e.code; }
  console.log(JSON.stringify({
    env: Object.keys(process.env), readable: paths.filter((p) => fs.existsSync(p)), signIn: fs.readFileSync(path.join(process.env.HOME, '${TOKEN}'), 'utf8'),
    open: await get(open), closed: await get(closed), tunnel: await tunnel('example.com:443'), otherPort: await tunnel('allowed.test:22'), turns: count + 1, systemWrite,
    processes: fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name)).length,
  }));
  process.exit(7);
})();
`;

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-box-test-'));
  const thread = mkdtempSync(join(tmpdir(), 'aha-ws-eval-'));
  const home = join(dir, 'home');
  mkdirSync(join(home, '.gemini/antigravity-cli'), { recursive: true });
  writeFileSync(join(home, TOKEN), 'sign-in');
  writeFileSync(join(home, 'private'), 'x');
  mkdirSync(join(thread, 'calc'));
  const binary = join(dir, 'agy');
  writeFileSync(binary, PROBE);
  chmodSync(binary, 0o755);
  const box = openSandbox('agy', { binary, home, hosts: ['allowed.test'] });
  t.after(() => {
    box.close();
    for (const path of [dir, thread]) rmSync(path, { recursive: true, force: true });
  });
  return { dir, thread, home, box };
}

const serve = async (t) => {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return server.address().port;
};

const run = (box, cwd, args, env = {}) => new Promise((resolve) => {
  const child = spawn(box.shim, args, { cwd, env: { ...process.env, ...env } });
  let [out, err] = ['', ''];
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.on('close', (code) => resolve({ code, out, err }));
});

test('the CLI sees its thread, its sign-in and the stand-in host; not the home, the eval, the environment or other ports', options, async (t) => {
  const { dir, thread, home, box } = setup(t);
  const [open, closed] = [await serve(t), await serve(t)];
  box.allowHost(thread, `http://127.0.0.1:${open}/workstream`);
  const paths = [join(home, 'private'), dir, homedir() + '/.gitconfig', homedir() + '/.git-credentials', homedir() + '/.ssh', fileURLToPath(new URL('../scripts/workstream-eval/grading.mjs', import.meta.url)), '/etc/shadow'];
  const probe = [JSON.stringify({ paths, open, closed })];
  const cwd = join(thread, 'calc');
  const first = await run(box, cwd, probe, { GH_TOKEN: 'secret', FACTORY_API_KEY: 'secret' });
  assert.equal(first.code, 7, first.err);
  const seen = JSON.parse(first.out);
  assert.deepEqual(seen.readable, []);
  assert.deepEqual(seen.env.filter((name) => /TOKEN|KEY|FACTORY|AHA/.test(name)), []);
  assert.equal(seen.signIn, 'sign-in');
  assert.equal(seen.open, 200);
  assert.equal(seen.closed, 'ECONNREFUSED');
  assert.equal(seen.tunnel, 403);
  assert.equal(seen.otherPort, 403);
  assert.equal(seen.systemWrite, 'EROFS');
  assert.ok(seen.processes <= 4, `sees ${seen.processes} processes`);
  assert.ok(existsSync(join(cwd, 'made-inside')), 'its work in the thread is the real one');
  assert.match(readFileSync(box.refused, 'utf8'), /example\.com:443/);
  assert.equal(JSON.parse((await run(box, cwd, probe)).out).turns, 2, 'the turns of a thread share a home');
  assert.ok(!existsSync(join(home, 'count')), 'the real home is untouched');
});

test('killing the CLI as the eval does ends what runs inside, and closing leaves no copy of the sign-in', options, async (t) => {
  const { thread, box } = setup(t);
  const cwd = join(thread, 'calc');
  const child = spawn(box.shim, ['hang'], { cwd, stdio: 'ignore' });
  while (!existsSync(join(cwd, 'beat'))) await new Promise((resolve) => setTimeout(resolve, 50));
  child.kill('SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 500));
  const beat = readFileSync(join(cwd, 'beat'), 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(readFileSync(join(cwd, 'beat'), 'utf8'), beat);
  const root = join(box.shim, '..', '..');
  assert.ok(existsSync(root));
  box.close();
  assert.ok(!existsSync(root));
});

test('only CLIs whose needs are known can be sandboxed', options, () => {
  assert.throws(() => openSandbox('codex'), /works with agy so far/);
});
