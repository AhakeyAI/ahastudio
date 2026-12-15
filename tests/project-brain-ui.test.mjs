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

test('renderer: the memory chip lists carried rows, held-back rows and the remainder', async t => {
  const { brainContextView } = await load(t)
  assert.equal(brainContextView(null), null)
  assert.equal(brainContextView({ at: 1, included: [], withheld: [], withheldTotal: 0 }), null)
  const id = n => String(n).repeat(8) + '-0000-4000-8000-000000000000'
  const view = brainContextView({
    at: 1,
    included: [{ id: id(1), title: '决策' }, { id: id(2), title: '引用', quoted: true }],
    withheld: [{ id: id(3), title: '指针', state: 'review' }],
    withheldTotal: 3,
  })
  assert.equal(view.label, '记忆 2 · 3 未附带')
  assert.equal(view.held, true)
  assert.deepEqual(view.included.map(r => r.note), ['11111111', '22222222 · 本人引用'])
  assert.deepEqual(view.withheld, [{ id: id(3), title: '指针', note: '33333333 · 待复核' }])
  assert.equal(view.moreWithheld, 2)
  assert.match(view.tooltip, /仅本地可见/)
  const plain = brainContextView({ at: 1, included: [{ id: id(4), title: 'x' }], withheld: [], withheldTotal: 0 })
  assert.equal(plain.label, '记忆 1')
  assert.equal(plain.held, false)
})

async function loadModel(t, name) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-brain-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = readFileSync(new URL('../src/lib/' + name + '.ts', import.meta.url), 'utf8')
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  const file = join(dir, name + '.mjs')
  writeFileSync(file, output, 'utf8')
  return import(pathToFileURL(file).href)
}

const pick = (n, extra = {}) => ({
  id: String(n).repeat(8) + '-0000-4000-8000-000000000000', short: String(n).repeat(8), revision: 2,
  title: '标题 ' + n, status: 'confirmed', statusLabel: '已确认', active: true, scope: '全项目',
  body: '正文 ' + n, scopeArgs: 'project', rankArgs: '0 0 0', ...extra,
})
