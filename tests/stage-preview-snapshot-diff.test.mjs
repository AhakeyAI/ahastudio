// Right-panel single-row tab strip + [+] launcher model (transpiled from src/lib/stage-preview.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-rp-tabs-model-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  return pathToFileURL(file).href;
}

const m = await import(emit('stage-preview'));

test('snapshot versions retain distinct identities and legacy stage tabs round trip', () => {
  const target = { kind: 'snapshot-diff', cwd: '/foo', fromSnapshotId: null, toSnapshotId: 'working', path: 'sub/file.txt' };
  const previews = [target, { ...target, fromSnapshotId: 'a'.repeat(64), toSnapshotId: 'b'.repeat(64) },
    { kind: 'file', rootPath: '/foo', relativePath: target.path },
    { kind: 'diff', cwd: '/foo', path: target.path, staged: true, group: 'staged' }].map(target => ({ rootPath: '/foo', target }));
  for (const p of previews) assert.deepEqual(m.decodeStagePreview(m.encodeStagePreview(p)), p);
  assert.equal(new Set(previews.map(m.stagePreviewIdentity)).size, 4);
  for (const patch of [{ path: '../secret' }, { toSnapshotId: 'invalid' }]) {
    assert.equal(m.decodeStagePreview(m.encodeStagePreview({ rootPath: '/foo', target: { ...target, ...patch } })), null);
  }
});
