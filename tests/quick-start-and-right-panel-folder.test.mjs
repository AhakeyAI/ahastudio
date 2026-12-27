import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
const dir = mkdtempSync(join(tmpdir(), 'aha-quick-start-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const emitted = new Map();
function emit(name) {
  if (emitted.has(name)) return emitted.get(name);
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  let output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  output = output.replace(/from '\.\/([\w-]+)'/g, (_, dep) => `from './${dep}.mjs'`);
  for (const [, dep] of source.matchAll(/^import (?!type )[^;]*from '\.\/([\w-]+)'/gm)) emit(dep);
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  const href = pathToFileURL(file).href;
  emitted.set(name, href);
  return href;
}

const qs = await import(emit('quick-start-model'));
const tabs = await import(emit('right-panel-tabs-model'));

test('folder and unborn allow orchestration without Git, errors remain actionable', () => {
  const gate = project => qs.workstreamGate({ available: true, readOnly: false, project,
    environment: [{ id: 'git', state: 'missing' }], orchestrators: [{ id: 'codex', readiness: 'ready', surface: 'desktop', orchestrationReady: true }] });
  for (const [kind, gitState] of [['folder', 'none'], ['git', 'unborn'], ['git', 'ready']]) {
    const project = qs.projectFromInspect('/foo', { ok: true, kind, gitState, rootPath: '/foo' });
    assert.equal(gate(project).ok, true);
    assert.equal(project.gitState, gitState);
    const opts = { workspaceKind: kind, gitState };
    const ready = gitState === 'ready';
    assert.deepEqual(tabs.pinnedToolsForMode('project', opts), [ready ? 'changes' : 'snapshots', 'files', 'memory']);
    assert.deepEqual(tabs.pinnedToolsForMode('workstream', opts), ['agents', 'tasks', 'graph', 'settings']);
    for (const mode of ['project', 'workstream']) {
      const ids = tabs.launcherItems([], { ...opts, mode, gitAvailable: ready }).map(item => item.id);
      assert.ok(ids.includes('snapshots'));
      assert.equal(ids.includes('worktrees'), ready);
      assert.equal(ids.includes('changes'), ready);
    }
  }
  for (const code of ['dubious-ownership', 'permission-denied', 'restricted-path']) {
    const project = qs.projectFromInspect('/foo', { ok: false, code, error: 'diagnostic ' + code });
    assert.equal(project.errorCode, code);
    assert.deepEqual(gate(project), { ok: false, reason: 'diagnostic ' + code });
  }
  assert.equal(gate(qs.projectFromInspect('/foo', null)).ok, false);
});
