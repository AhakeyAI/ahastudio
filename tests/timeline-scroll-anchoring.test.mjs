// Unit tests for timeline scroll anchoring and retained-tab reveal behavior.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-timeline-scroll-'));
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

const scroll = await import(emit('timeline-scroll-anchoring'));

test('retained reveal scrollTop: pins following-end containers to the new bottom, ignoring stale or zeroed offsets', () => {
  assert.equal(
    scroll.resolveRetainedRevealScrollTop({ followEnd: true, savedTop: 0, scrollHeight: 3200, clientHeight: 700 }),
    2500,
  );
  assert.equal(
    scroll.resolveRetainedRevealScrollTop({ followEnd: true, savedTop: 1200, scrollHeight: 4000, clientHeight: 700 }),
    3300,
  );
  assert.equal(
    scroll.resolveRetainedRevealScrollTop({ followEnd: true, savedTop: 500, scrollHeight: 400, clientHeight: 700 }),
    0,
  );
});

test('retained reveal scrollTop: preserves free-scrolling reader position clamped to valid scroll range', () => {
  assert.equal(
    scroll.resolveRetainedRevealScrollTop({ followEnd: false, savedTop: 840, scrollHeight: 3200, clientHeight: 700 }),
    840,
  );
  assert.equal(
    scroll.resolveRetainedRevealScrollTop({ followEnd: false, savedTop: 5000, scrollHeight: 3200, clientHeight: 700 }),
    2500,
  );
  assert.equal(
    scroll.resolveRetainedRevealScrollTop({ followEnd: false, savedTop: -20, scrollHeight: 3200, clientHeight: 700 }),
    0,
  );
});
