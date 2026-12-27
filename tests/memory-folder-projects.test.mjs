import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { MemoryProjects } from '../dist-electron/project-brain/memory-projects.js';
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js';

test('folder memory keeps project ID and content after git init', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-memory-folder-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'project'); mkdirSync(folder); mkdirSync(join(folder, 'src'));
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const projects = await MemoryProjects.open(profile.appState);
  await projects.registerRoots([folder]);
  const id = await projects.bind(join(folder, 'src'));
  assert.equal(await projects.bindRegisteredRoot(folder), id);
  assert.equal(await projects.bindRegisteredRoot(root), null);
  assert.ok(id);
  assert.equal(await projects.bindRegisteredRoot(realpathSync(folder)), id);
  assert.equal(await projects.bindRegisteredRoot(join(folder, 'src')), null);
  if (process.platform !== 'win32') {
    const alias = join(root, 'alias');
    symlinkSync(folder, alias);
    assert.equal(await projects.bindRegisteredRoot(alias), null);
  }
  assert.equal(await projects.bind(join(folder, 'src')), id);
  const memory = new AutoMemory(join(root, 'profile', 'memory'), { database: profile.appState });
  await memory.quickAdd(id, 'Use TypeScript for this project', { dated: false });
  const before = (await memory.read(id)).text;
  execFileSync('git', ['init', '-q', folder]);
  assert.equal(await projects.bindRegisteredRoot(folder), id);
  assert.equal(await projects.bindRegisteredRoot(root), null);
  assert.equal((await memory.read(id)).text, before);
  assert.equal((await profile.appState.projects())[0].kind, 'git');
  // A sidebar selection can be a Git subdirectory. Only that selection is authorized.
  await projects.registerRoots([join(folder, 'src')]);
  assert.equal(await projects.bindRegisteredRoot(folder), null);
  assert.equal(await projects.bindRegisteredRoot(join(folder, 'src')), id);
});
