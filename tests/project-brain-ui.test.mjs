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

test('renderer: /brain completion lists subcommands, natural phrases and searches without syntax', async t => {
  const { brainMenu } = await loadModel(t, 'brain-composer-model')
  assert.equal(brainMenu('/brain', null), null)
  assert.equal(brainMenu('hello /brain ', null), null)
  const all = brainMenu('/brain ', null)
  assert.equal(all.stage, 'action')
  assert.equal(all.enterPicks, false)
  assert.ok(all.items.some(i => i.text === '/brain 记住：'))
  assert.ok(all.items.find(i => i.text === '/brain list').run)
  const approve = brainMenu('/brain 批准', null)
  assert.equal(approve.items[0].text, '/brain approve ')
  assert.ok(approve.items.some(i => i.icon === 'search' && i.text === '/brain search 批准'))
  const topic = brainMenu('/brain 缓存', null)
  assert.equal(topic.items[0].label, '搜索「缓存」')
  assert.equal(topic.items[0].run, true)
  assert.equal(topic.items[1].text, '/brain 记住：缓存')
  assert.equal(topic.enterPicks, true)
  // A finished runnable subcommand is sent as typed; one that needs an entry opens the picker.
  assert.equal(brainMenu('/brain list', null).enterPicks, false)
  assert.equal(brainMenu('/brain show', null).enterPicks, true)
  assert.equal(brainMenu('/brain 记住：用 pnpm', null), null)
  assert.deepEqual(brainMenu('/brain list p', null).items.map(i => i.text), ['/brain list pending'])
  const member = brainMenu('/brain ', null, { member: true })
  assert.deepEqual(member.items.map(i => i.text), ['/brain list', '/brain show ', '/brain help'])
})

test('renderer: /brain entry picker filters by status and prefills current values', async t => {
  const { brainMenu } = await loadModel(t, 'brain-composer-model')
  assert.equal(brainMenu('/brain show ', null).loading, true)
  const picks = [
    pick(1),
    pick(2, { status: 'pending', statusLabel: '待审', body: undefined }),
    pick(3, { status: 'pending', statusLabel: '待审', batch: 'bbbbbbbb', body: undefined }),
    pick(4, { active: false, scopeArgs: 'branch=main platform=win32', rankArgs: '1 0 80', scope: '仅 main 分支' }),
  ]
  const show = brainMenu('/brain show ', picks)
  assert.equal(show.items.length, 4)
  assert.ok(show.items.every(i => i.run))
  assert.equal(show.items[0].text, '/brain show 11111111')
  assert.deepEqual(brainMenu('/brain approve ', picks).items.map(i => i.text), ['/brain approve 22222222@r2', '/brain batch bbbbbbbb'])
  assert.equal(brainMenu('/brain approve ', picks).items[0].run, undefined)
  assert.deepEqual(brainMenu('/brain revoke ', picks).items.map(i => i.hint), ['11111111', '44444444'])
  assert.deepEqual(brainMenu('/brain quote ', picks).items.map(i => i.hint), ['11111111'])
  assert.equal(brainMenu('/brain edit 4', picks).items[0].text, '/brain edit 44444444@r2 正文 4')
  assert.equal(brainMenu('/brain scope 标题 4', picks), null)
  assert.equal(brainMenu('/brain scope 4', picks).items[0].text, '/brain scope 44444444@r2 branch=main platform=win32')
  assert.equal(brainMenu('/brain rank ', picks).items[1].text, '/brain rank 44444444@r2 1 0 80')
  assert.match(brainMenu('/brain revoke ', picks).items[1].badge, /不适用本会话/)
  assert.deepEqual(brainMenu('/brain show 标题 2'.replace(' 2', ''), picks).items.length, 4)
  assert.equal(brainMenu('/brain batch ', picks).items[0].text, '/brain batch bbbbbbbb')
  // Once the entry is chosen the menu steps aside so Enter sends the command.
  assert.equal(brainMenu('/brain approve 22222222@r2', picks), null)
  assert.equal(brainMenu('/brain show 11111111', picks), null)
  assert.match(brainMenu('/brain approve zz', picks).empty, /没有匹配/)
})
