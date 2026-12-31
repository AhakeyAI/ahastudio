// What the host does for Workstream templates: finding a skill in the person's CLI folders, and keeping which
// template a Workstream was created from until it is deleted.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';

import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { cliSkillStatus } from '../dist-electron/local-tools/cli-skills.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { makeRepo, makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

const skill = (folder, front) => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), front);
};

test('skill lookup: the front matter name decides, in the folders of that CLI only', async (t) => {
  const home = tmpDir(t, 'aha-skills-');
  const status = (cli, env = {}) => cliSkillStatus(cli, 'autoresearch', { home, env });
  assert.equal(await status('codex'), 'missing', 'no skill folder at all');
  assert.equal(await status('grok'), 'unknown');

  skill(join(home, '.codex', 'skills', 'autoresearch'), '---\nname: other\n---\nname: autoresearch\n');
  mkdirSync(join(home, '.claude', 'skills', 'autoresearch'), { recursive: true });
  writeFileSync(join(home, '.claude', 'skills', 'notes.txt'), 'x');
  assert.equal(await status('codex'), 'missing', 'another skill in a folder of that name');
  assert.equal(await status('claude'), 'missing', 'a folder without SKILL.md');

  skill(join(home, '.agents', 'skills', 'autoresearch-1.0.0'), '\uFEFF---\r\nname: "autoresearch"\r\ndescription: x\r\n---\r\n');
  assert.equal(await status('codex'), 'installed');
  assert.equal(await status('claude'), 'missing', 'Claude does not read ~/.agents');

  skill(join(home, 'custom', 'skills', 'a'), '---\ndescription: x\nname: autoresearch\n---\n');
  assert.equal(await status('claude', { CLAUDE_CONFIG_DIR: join(home, 'custom') }), 'installed');

  mkdirSync(join(home, '.claude', 'skills', 'broken', 'SKILL.md'), { recursive: true });
  assert.equal(await status('claude'), 'unknown', 'an unreadable skill is not reported as missing');
});

test('template origin: stored with the Workstream, removed with it, and never in the way', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-template-'));
  const profile = await openProfile(join(dir, 'profile'));
  let closed = false;
  t.after(async () => { if (!closed) await profile.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  let fail = false;
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, {
    root, repo, behaviors: {},
    extra: { saveTemplate: (input) => (fail ? Promise.reject(new Error('disk full')) : profile.appState.saveWorkstreamTemplate(input)) },
  });
  const handlers = new Map();
  const { handle, removeHandler } = electron.ipcMain;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  electron.ipcMain.removeHandler = (channel) => handlers.delete(channel);
  t.after(() => Object.assign(electron.ipcMain, { handle, removeHandler }));
  const registration = registerWorkstreamIpc({ liveWindow: () => ({ isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } }), send: () => {} }, {
    service: rt.service, orchestratorSessionId: () => null, ensureOrchestratorSession: async () => 's', sendToOrchestrator: async () => ({ accepted: true }),
    resolveRepo: async (path) => ({ rootPath: path, defaultBranch: 'main' }),
    skillStatus: async (cliId) => (cliId === 'codex' ? 'installed' : 'missing'),
  });
  t.after(() => registration.dispose());
  const invoke = (channel, payload, sender = 7) => handlers.get(`workstream:${channel}`)({ sender: { id: sender } }, payload);

  const input = { title: 'T', goal: '构建时间', repoPaths: [repo] };
  const invalid = { ok: false, error: 'Invalid IPC payload' };
  for (const template of [{ id: '../x', version: 1 }, { id: 'general-research', version: 0 }, { id: 'general-research', version: 1, x: 1 }]) {
    assert.deepEqual(await invoke('create', { ...input, template }), invalid);
  }
  const create = async (template) => {
    const res = await invoke('create', { ...input, ...(template ? { template } : {}) });
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.workstream;
  };
  const kept = await create({ id: 'engineering-experiments', version: 2 });
  assert.equal(kept.goal, '构建时间');
  const gone = await create({ id: 'general-research', version: 2 });
  await create(null);
  assert.equal((await invoke('delete', { workstreamId: gone.id })).ok, true);
  fail = true;
  t.mock.method(console, 'warn', () => {});
  await create({ id: 'general-research', version: 2 });

  assert.deepEqual(await invoke('skill-status', { skill: 'autoresearch', cliIds: ['codex', 'claude'] }), { ok: true, status: { codex: 'installed', claude: 'missing' } });
  assert.deepEqual(await invoke('skill-status', { skill: '../x', cliIds: ['codex'] }), invalid);
  assert.equal((await invoke('skill-status', { skill: 'autoresearch', cliIds: ['codex'] }, 9)).ok, false);

  await profile.close();
  closed = true;
  const db = new DatabaseSync(join(dir, 'profile', 'app-state.db'), { readOnly: true });
  try {
    const rows = db.prepare("SELECT domain,payload FROM state_documents WHERE domain LIKE 'workstream-template:%'").all();
    assert.deepEqual(rows.map((row) => [row.domain, JSON.parse(row.payload)]), [[`workstream-template:${kept.id}`, { id: 'engineering-experiments', version: 2 }]]);
  } finally { db.close(); }
});
