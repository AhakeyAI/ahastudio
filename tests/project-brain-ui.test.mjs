import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

async function load(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-brain-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = readFileSync(new URL('../src/lib/brain-context-model.ts', import.meta.url), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  const file = join(dir, 'brain-context-model.mjs')
  writeFileSync(file, output, 'utf8')
  return import(pathToFileURL(file).href)
}

test('renderer: the memory chip lists loaded memory files without UUID truncation', async t => {
  const { brainContextView } = await load(t)
  assert.equal(brainContextView(null), null)
  assert.equal(brainContextView({ at: 1, included: [] }), null)
  const view = brainContextView({
    at: 1,
    included: [
      { id: 'MEMORY.md', title: 'MEMORY.md', note: '前 200 行（共 240 行）' },
      { id: 'USER_MEMORY.md', title: 'USER_MEMORY.md', note: '4 行' },
    ],
  })
  assert.equal(view.label, '记忆')
  assert.deepEqual(view.included, [
    { id: 'MEMORY.md', title: 'MEMORY.md', note: '前 200 行（共 240 行）', lines: [] },
    { id: 'USER_MEMORY.md', title: 'USER_MEMORY.md', note: '4 行', lines: [] },
  ])
  assert.match(view.tooltip, /MEMORY\.md（前 200 行（共 240 行））/)
  assert.match(view.tooltip, /USER_MEMORY\.md（4 行）/)
  assert.match(view.tooltip, /仅本地可见/)
})
