import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const BS = String.fromCharCode(92);

import {
  applyShellIntegration,
  ensureShellIntegrationFiles,
  resolveDefaultShellIntegrationDir,
} from '../dist-electron/shell-integration/index.js';
import { getBashIntegrationRcfileContent, getZshIntegrationZshenvContent } from '../dist-electron/shell-integration/posix-bootstrap.js';
import { getPowerShellOsc133Bootstrap } from '../dist-electron/shell-integration/powershell-bootstrap.js';

function tempDir(t, prefix = 'aha-shell-contract-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function input(file, args = [], env = {}, extra = {}) {
  return { file, args, env, wrapperBaseDir: extra.wrapperBaseDir, ...(extra.cliId !== undefined ? { cliId: extra.cliId } : {}) };
}

test('explicit AI CLI launches are copied but never integrated', (t) => {
  const dir = tempDir(t);
  for (const cliId of ['codex', 'claude']) {
    for (const file of ['pwsh.exe', 'bash', 'zsh']) {
      const args = ['--flag', 'value'];
      const env = { PATH: 'x', EXTRA: 'y' };
      const result = applyShellIntegration({ file, args, env, cliId, wrapperBaseDir: dir });
      assert.equal(result.integrated, false);
      assert.deepEqual(result.args, args);
      assert.deepEqual(result.env, env);
      assert.notEqual(result.args, args);
      assert.notEqual(result.env, env);
    }
  }
  for (const cliId of ['shell', null]) {
    const result = applyShellIntegration({ file: 'pwsh.exe', args: [], env: {}, cliId, wrapperBaseDir: dir });
    assert.equal(result.integrated, true);
  }
});

test('every non-interactive shell flag bypasses integration without creating wrapper files', (t) => {
  const dir = tempDir(t);
  for (const flag of ['-c', '-Command', '-EncodedCommand', '-e', '-File', '-f', '--noprofile', '--rcfile', '--init-file', '-COMMAND']) {
    for (const file of ['pwsh.exe', 'bash', 'zsh']) {
      const result = applyShellIntegration({ file, args: [flag, 'payload'], env: { A: '1' }, wrapperBaseDir: dir });
      assert.equal(result.integrated, false, `${file} ${flag}`);
      assert.deepEqual(result.args, [flag, 'payload']);
      assert.deepEqual(result.env, { A: '1' });
    }
  }
  assert.equal(existsSync(join(dir, 'bash')), false);
  assert.equal(existsSync(join(dir, 'zsh')), false);
});

test('PowerShell integration is an exact encoded bootstrap and writes no files', (t) => {
  const dir = tempDir(t);
  const fullPowerShellPath = ['C:', 'Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'PowerShell.EXE'].join(BS);
  for (const file of ['pwsh', 'pwsh.exe', 'powershell.exe', fullPowerShellPath]) {
    const result = applyShellIntegration({ file, args: ['-Login'], env: { X: '1' }, wrapperBaseDir: dir });
    assert.equal(result.integrated, true, file);
    assert.equal(result.args.length, 4);
    assert.deepEqual(result.args.slice(0, 3), ['-NoLogo', '-NoExit', '-EncodedCommand']);
    const encoded = result.args[3];
    assert.match(encoded, /^[A-Za-z0-9+/]+=*$/);
    const bytes = Buffer.from(encoded, 'base64');
    assert.equal(bytes.length % 2, 0);
    const decoded = bytes.toString('utf16le');
    assert.equal(decoded, getPowerShellOsc133Bootstrap());
    for (const marker of [']133;A', ']133;B', ']133;C', ']133;D;$exitCode', ']7;$uri']) {
      assert.ok(decoded.includes(marker), marker);
    }
    for (const line of decoded.split(/\r?\n/)) {
      if (line.length > 0) assert.doesNotMatch(line, /^\s/);
      assert.doesNotMatch(line.trimStart(), /^#/);
    }
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('bash integration writes the exact rcfile with private POSIX permissions and rewrites a deleted file', { skip: process.platform === 'win32' }, (t) => {
  const dir = tempDir(t);
  chmodSync(dir, 0o755);
  const result = applyShellIntegration({ file: 'bash', args: ['--login', '-i'], env: {}, wrapperBaseDir: dir });
  assert.equal(result.integrated, true);
  const rcfile = join(dir, 'bash', 'rcfile');
  assert.deepEqual(result.args, ['--rcfile', rcfile, '-i']);
  assert.equal(readFileSync(rcfile, 'utf8'), getBashIntegrationRcfileContent());
  for (const path of [dir, join(dir, 'bash'), join(dir, 'zsh')]) {
    assert.equal(statSync(path).mode & 0o777, 0o700, path);
  }
  assert.equal(statSync(rcfile).mode & 0o777, 0o600);

  const second = applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: dir });
  assert.deepEqual(second.args, result.args);
  rmSync(rcfile);
  const third = applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: dir });
  assert.equal(third.integrated, true);
  assert.equal(readFileSync(rcfile, 'utf8'), getBashIntegrationRcfileContent());
});

test('bash integration keeps the exact rcfile contract on Windows without POSIX mode assertions', { skip: process.platform !== 'win32' }, (t) => {
  const dir = tempDir(t);
  const result = applyShellIntegration({ file: 'bash.exe', args: ['--login', '-i'], env: {}, wrapperBaseDir: dir });
  assert.equal(result.integrated, true);
  const rcfile = join(dir, 'bash', 'rcfile');
  assert.deepEqual(result.args, ['--rcfile', rcfile, '-i']);
  assert.equal(readFileSync(rcfile, 'utf8'), getBashIntegrationRcfileContent());
  rmSync(rcfile);
  assert.equal(applyShellIntegration({ file: 'bash.exe', args: [], env: {}, wrapperBaseDir: dir }).integrated, true);
  assert.equal(readFileSync(rcfile, 'utf8'), getBashIntegrationRcfileContent());
});

test('zsh integration sets ZDOTDIR, preserves the original exactly once and never mutates input env', (t) => {
  const dir = tempDir(t);
  const originalEnv = { ZDOTDIR: '/home/u/.zsh', OTHER: 'x' };
  const result = applyShellIntegration({ file: '/bin/zsh', args: [], env: originalEnv, wrapperBaseDir: dir });
  assert.equal(result.integrated, true);
  assert.deepEqual(result.args, ['-l', '-i']);
  assert.equal(result.env.ZDOTDIR, join(dir, 'zsh'));
  assert.equal(result.env.AHA_ORIG_ZDOTDIR, '/home/u/.zsh');
  assert.deepEqual(originalEnv, { ZDOTDIR: '/home/u/.zsh', OTHER: 'x' });
  assert.equal(readFileSync(join(dir, 'zsh', '.zshenv'), 'utf8'), getZshIntegrationZshenvContent('ahastudio-shell-integration'));

  const withArgs = applyShellIntegration({ file: 'zsh', args: ['-i'], env: {}, wrapperBaseDir: dir });
  assert.deepEqual(withArgs.args, ['-i']);
  assert.equal(withArgs.env.AHA_ORIG_ZDOTDIR, undefined);

  const selfLoopEnv = { ZDOTDIR: join(dir, 'ahastudio-shell-integration', 'zsh'), AHA_ORIG_ZDOTDIR: 'stale' };
  const selfLoop = applyShellIntegration({ file: 'zsh', args: [], env: selfLoopEnv, wrapperBaseDir: dir });
  assert.equal(selfLoop.integrated, true);
  assert.equal(selfLoop.env.AHA_ORIG_ZDOTDIR, undefined);
  assert.deepEqual(selfLoopEnv, { ZDOTDIR: join(dir, 'ahastudio-shell-integration', 'zsh'), AHA_ORIG_ZDOTDIR: 'stale' });

  const lowercase = applyShellIntegration({ file: 'zsh', args: [], env: { zdotdir: '/lower/zsh' }, wrapperBaseDir: dir });
  assert.equal(lowercase.env.AHA_ORIG_ZDOTDIR, '/lower/zsh');
});

test('zsh wrapper marker shell-escapes single quotes', () => {
  const content = getZshIntegrationZshenvContent("a'b");
  assert.ok(content.includes(`*'a'${BS}''b'*`));
});

test('unsafe wrapper path shapes bypass bash and zsh integration without touching the conflicting entry', (t) => {
  const root = tempDir(t);
  const fileBase = join(root, 'file-base');
  writeFileSync(fileBase, 'not a directory');
  for (const shell of ['bash', 'zsh']) {
    const result = applyShellIntegration({ file: shell, args: ['-i'], env: { A: '1' }, wrapperBaseDir: fileBase });
    assert.equal(result.integrated, false);
    assert.deepEqual(result.args, ['-i']);
    assert.deepEqual(result.env, { A: '1' });
  }
  assert.equal(readFileSync(fileBase, 'utf8'), 'not a directory');

  const bashFileBase = join(root, 'bash-file-base');
  mkdirSync(bashFileBase);
  writeFileSync(join(bashFileBase, 'bash'), 'conflict');
  assert.equal(applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: bashFileBase }).integrated, false);
  assert.equal(readFileSync(join(bashFileBase, 'bash'), 'utf8'), 'conflict');

  const rcDirectoryBase = join(root, 'rc-directory-base');
  mkdirSync(join(rcDirectoryBase, 'bash', 'rcfile'), { recursive: true });
  assert.equal(applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: rcDirectoryBase }).integrated, false);
  assert.equal(lstatSync(join(rcDirectoryBase, 'bash', 'rcfile')).isDirectory(), true);
});

test('symlink wrapper entries are refused and their targets are never rewritten', async (t) => {
  const root = tempDir(t);
  const realBase = join(root, 'real-base');
  const linkBase = join(root, 'link-base');
  mkdirSync(realBase);
  try {
    symlinkSync(realBase, linkBase, 'junction');
  } catch (error) {
    if (error?.code === 'EPERM') {
      t.skip('directory symlink creation requires privilege on this Windows machine');
      return;
    }
    throw error;
  }
  assert.throws(() => ensureShellIntegrationFiles(linkBase), /symlink/i);
  assert.equal(applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: linkBase }).integrated, false);
  assert.equal(applyShellIntegration({ file: 'zsh', args: [], env: {}, wrapperBaseDir: linkBase }).integrated, false);

  const base = join(root, 'symlink-rc-base');
  const outside = join(root, 'outside-rcfile');
  writeFileSync(outside, 'outside-original');
  assert.equal(applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: base }).integrated, true);
  rmSync(join(base, 'bash', 'rcfile'));
  try {
    symlinkSync(outside, join(base, 'bash', 'rcfile'), 'file');
  } catch (error) {
    if (error?.code === 'EPERM') {
      t.skip('file symlink creation requires privilege on this Windows machine');
      return;
    }
    throw error;
  }
  assert.equal(applyShellIntegration({ file: 'bash', args: [], env: {}, wrapperBaseDir: base }).integrated, false);
  assert.equal(readFileSync(outside, 'utf8'), 'outside-original');
});

test('default integration dir is private-only on Windows and XDG/home-based on POSIX', (t) => {
  if (process.platform === 'win32') {
    assert.throws(() => resolveDefaultShellIntegrationDir(), /wrapperBaseDir/);
    const result = applyShellIntegration({ file: 'bash.exe', args: [], env: {} });
    assert.equal(result.integrated, false);
    return;
  }

  const dir = tempDir(t, 'aha-shell-xdg-');
  const oldXdg = process.env.XDG_RUNTIME_DIR;
  try {
    process.env.XDG_RUNTIME_DIR = dir;
    assert.equal(resolveDefaultShellIntegrationDir(), join(dir, 'ahastudio-shell-integration'));
    delete process.env.XDG_RUNTIME_DIR;
    assert.equal(resolveDefaultShellIntegrationDir(), join(homedir(), '.cache', 'ahastudio-shell-integration'));
  } finally {
    if (oldXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = oldXdg;
  }
});

test('unknown shells are never integrated', (t) => {
  const dir = tempDir(t);
  for (const file of ['fish', 'cmd.exe']) {
    const result = applyShellIntegration({ file, args: [], env: { A: '1' }, wrapperBaseDir: dir });
    assert.equal(result.integrated, false);
    assert.deepEqual(result.args, []);
    assert.deepEqual(result.env, { A: '1' });
  }
});
