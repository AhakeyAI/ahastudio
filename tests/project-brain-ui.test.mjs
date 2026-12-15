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

const item = (n, extra = {}) => ({
  card: {
    id: String(n).repeat(8) + '-0000-4000-8000-000000000000', short: String(n).repeat(8), revision: 1, title: '标题 ' + n,
    body: '正文 ' + n, kind: '决策', status: 'confirmed', statusLabel: '已确认', scope: '全项目', flags: [], tags: [],
    source: '本人提出', refs: [],
  },
  active: false, review: false, actions: [], ...extra,
})

test('renderer: memory panel filters, searches, picks the queue that needs the person and badges it', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const items = [
    item(1, { active: true }),
    item(2, { card: { ...item(2).card, status: 'pending', statusLabel: '待审', tags: ['发布'] } }),
    item(3, { review: true }),
    item(4, { card: { ...item(4).card, status: 'revoked', statusLabel: '已撤销' } }),
  ]
  const ids = list => list.map(entry => entry.card.short[0])
  assert.deepEqual(ids(m.filterBrainItems(items, 'active', '')), ['1'])
  assert.deepEqual(ids(m.filterBrainItems(items, 'pending', '')), ['2'])
  assert.deepEqual(ids(m.filterBrainItems(items, 'review', '')), ['3'])
  assert.deepEqual(ids(m.filterBrainItems(items, 'all', '')), ['1', '2', '3', '4'])
  assert.deepEqual(ids(m.filterBrainItems(items, 'all', '发布')), ['2'])
  assert.deepEqual(ids(m.filterBrainItems(items, 'all', '标题 正文 3')), ['3'])
  assert.deepEqual(ids(m.filterBrainItems(items, 'all', '44444444')), ['4'])
  const counts = (pending, review) => ({ status: 'ready', counts: { active: 1, pending, review, all: 4 }, items })
  assert.equal(m.defaultBrainFilter(null), 'active')
  assert.equal(m.defaultBrainFilter(counts(0, 0)), 'active')
  assert.equal(m.defaultBrainFilter(counts(2, 0)), 'pending')
  assert.equal(m.defaultBrainFilter(counts(2, 1)), 'review')
  assert.equal(m.brainBadge(counts(0, 0)), null)
  assert.deepEqual(m.brainBadge(counts(2, 1)), { count: 3, warn: true })
  assert.match(m.brainBadgeTitle(counts(2, 1)), /1 条生效 · 2 条待审 · 1 条需复核/)
  assert.deepEqual(m.BRAIN_FILTERS.map(f => f.label), ['生效', '待审', '需复核', '久未使用', '全部'])
})

test('renderer: memory panel forms build the same /brain commands a person would type', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  assert.deepEqual(m.proposeCommand('  发布前\n跑 E2E ', ' 防止回归\n第二行 '), { ok: true, command: '/brain propose 发布前 跑 E2E | 防止回归\n第二行' })
  assert.deepEqual(m.proposeCommand('只写标题', ''), { ok: true, command: '/brain propose 只写标题' })
  assert.equal(m.proposeCommand('', 'x').ok, false)
  assert.match(m.proposeCommand('a | b', '').error, /\|/)
  assert.equal(m.proposeCommand('x'.repeat(201), '').ok, false)
  assert.deepEqual(m.retitleCommand('abcdef12@r3', ' 新\n标题 '), { ok: true, command: '/brain retitle abcdef12@r3 新 标题' })
  assert.equal(m.retitleCommand('abcdef12@r3', '  ').ok, false)
  assert.deepEqual(m.editCommand('abcdef12@r3', '多行\n正文 '), { ok: true, command: '/brain edit abcdef12@r3 多行\n正文' })
  assert.equal(m.editCommand('abcdef12@r3', ' ').ok, false)
  assert.deepEqual(m.scopeDraft(undefined), { branch: '', platform: '', task: '' })
  assert.deepEqual(m.scopeDraft({ branch: 'main', task: 'TASK-1' }), { branch: 'main', platform: '', task: 'TASK-1' })
  assert.deepEqual(m.scopeCommand('r', m.scopeDraft(undefined)), { ok: true, command: '/brain scope r project' })
  assert.deepEqual(m.scopeCommand('r', { branch: ' main ', platform: 'win32', task: '' }), { ok: true, command: '/brain scope r branch=main platform=win32' })
  assert.equal(m.scopeCommand('r', { branch: 'a b', platform: '', task: '' }).ok, false)
  assert.deepEqual(m.rankCommand('r', true, false, 80), { ok: true, command: '/brain rank r 1 0 80' })
  for (const bad of [-1, 101, 1.5, Number.NaN]) assert.equal(m.rankCommand('r', false, false, bad).ok, false)
})

test('renderer: the memory tool is a launcher tab, keeps receipts separate and the chip opens it', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const panel = read('components/WorkspaceRightPanel.tsx')
  assert.match(panel, /tab === 'memory'[\s\S]*<BrainMemoryPanel/)
  assert.match(panel, /memory: brainBadgeTitle\(brainState\.overview\)/)
  const memory = read('components/brain/BrainMemoryPanel.tsx')
  // Panel writes go through the same receipt runner as typed commands, with typed preview codes.
  assert.match(memory, /useBrainReceipt\(target, undefined, undefined, undefined, \{ confirmInput: true/)
  assert.doesNotMatch(memory, /brainCommand/)
  const receipt = read('components/agent-session/BrainReceipt.tsx')
  assert.match(receipt, /typed\.trim\(\)\.toUpperCase\(\) !== value\.confirm/)
  const composer = read('components/agent-session/SessionComposer.tsx')
  assert.match(composer, /if \(!openBrainPanel\(id\)\) void brain\.run/)
  const workspace = read('components/LocalTerminalWorkspace.tsx')
  assert.match(workspace, /onOpenBrain\([\s\S]*changeRightTab\('memory'\)/)
  assert.match(workspace, /value === 'memory'/)
})

test('renderer: composer notices announce model candidates and moved evidence until dismissed', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const pending = (n, by) => item(n, { proposedBy: by, card: { ...item(n).card, status: 'pending', statusLabel: '待审' } })
  const overview = items => ({ status: 'ready', counts: { active: 0, pending: 0, review: 0, all: items.length }, items })
  assert.deepEqual(m.brainNotices(null, new Set()), [])
  assert.deepEqual(m.brainNotices({ ...overview([pending(1, 'Orchestrator')]), status: 'new' }, new Set()), [])
  // Person-proposed pending rows are the person's own work, not a nudge.
  assert.deepEqual(m.brainNotices(overview([item(2, { card: { ...item(2).card, status: 'pending' } })]), new Set()), [])
  const one = m.brainNotices(overview([pending(1, 'Orchestrator')]), new Set())
  assert.equal(one.length, 1)
  assert.equal(one[0].kind, 'proposals')
  assert.equal(one[0].title, 'Orchestrator 提议了 1 条项目记忆候选')
  assert.match(one[0].detail, /「标题 1」 · 你批准前不会提供给任何模型/)
  assert.equal(one[0].filter, 'pending')
  assert.equal(one[0].entryId, item(1).card.id)
  const many = m.brainNotices(overview([pending(1, 'Orchestrator'), pending(2, '对话模型'), pending(3, '对话模型'), item(4, { review: true })]), new Set())
  assert.deepEqual(many.map(n => n.kind), ['proposals', 'review'])
  assert.equal(many[0].title, '模型提议了 3 条项目记忆候选')
  assert.match(many[0].detail, /等 3 条/)
  assert.equal(many[0].entryId, undefined)
  assert.equal(many[1].title, '1 条已确认记忆的依据已变化')
  assert.equal(many[1].filter, 'review')
  assert.deepEqual(many[1].keys, [item(4).card.id + '@1'])
  // Dismissed keys hide a notice until a new entry (or a new revision needing review) appears.
  const seen = new Set([...many[0].keys, ...many[1].keys])
  assert.deepEqual(m.brainNotices(overview([pending(1, 'a'), pending(2, 'a'), pending(3, 'a'), item(4, { review: true })]), seen), [])
  assert.equal(m.brainNotices(overview([pending(1, 'a'), pending(5, 'a')]), seen).length, 1)
  const revised = item(4, { review: true, card: { ...item(4).card, revision: 2 } })
  assert.equal(m.brainNotices(overview([revised]), seen)[0].kind, 'review')
})

test('renderer: the composer mounts the notice bar and notices open the right queue', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const composer = read('components/agent-session/SessionComposer.tsx')
  assert.match(composer, /<BrainNoticeBar target=\{brainTargetValue\}/)
  const bar = read('components/agent-session/BrainNotice.tsx')
  assert.match(bar, /openBrainPanel\(notice\.entryId, notice\.filter\)/)
  assert.doesNotMatch(bar, /localStorage|brainCommand/)
  // Quick approve / reject run through the composer's receipt runner, never a private IPC call.
  assert.match(bar, /onRun\(notice\.quick!\.approve\)/)
  assert.match(composer, /onRun=\{\(command\) => \{ void brain\.run\(command\); \}\}/)
  const workspace = read('components/LocalTerminalWorkspace.tsx')
  assert.match(workspace, /onOpenBrain\(\(\{ entryId, filter \}\)/)
  const memory = read('components/brain/BrainMemoryPanel.tsx')
  assert.match(memory, /if \(focus\.filter\)/)
})

test('renderer: memory panel shows how models used an entry, the idle queue and a reject reason', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const item = extra => ({ card: { id: 'i', short: 'i', revision: 2, title: 't', kind: '决策', status: 'confirmed', statusLabel: '已确认', scope: '整个项目', flags: [], tags: [], source: '', refs: [] }, active: true, review: false, actions: [], ...extra })
  const day = 86_400_000
  assert.equal(m.brainUsageText(item({}), 0), null)
  assert.equal(m.brainUsageText(item({ idle: true }), 0), '确认后还没有提供给过模型')
  assert.equal(m.brainUsageText(item({ usage: { shown: 3, read: 1, quoted: 0, dismissed: 2, lastAt: day } }), 6 * day + 5), '提供 3 次 · 模型读取正文 1 次 · 你标记不相关 2 次 · 最近 5 天前')
  assert.equal(m.brainUsageText(item({ usage: { shown: 0, read: 0, quoted: 2, lastAt: day } }), day + 5), '本人引用 2 次 · 最近今天')
  const rows = [item({ idle: true }), item({})]
  assert.equal(m.filterBrainItems(rows, 'idle', '').length, 1)
  assert.deepEqual(m.rejectCommand('abc@r1', '  任务进度，\n不是长期知识 '), { ok: true, command: '/brain reject abc@r1 任务进度， 不是长期知识' })
  assert.deepEqual(m.rejectCommand('abc@r1', ''), { ok: true, command: '/brain reject abc@r1' })
  assert.equal(m.rejectCommand('abc@r1', 'x'.repeat(201)).ok, false)
})

test('renderer: one candidate is settled from the notice, and the panel approves with or without edits', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const card = { id: 'abc', short: 'abc', revision: 1, title: '标题', body: '正文', kind: '决策', status: 'pending', statusLabel: '待审', scope: '整个项目', flags: [], tags: [], source: '', refs: [] }
  const actions = prefix => [{ label: '批准', command: prefix + ' approve abc@r1' }, { label: '驳回', command: prefix + ' reject abc@r1', confirm: '确认驳回' }]
  const overview = items => ({ status: 'ready', counts: { active: 0, pending: items.length, review: 0, idle: 0, all: items.length }, items })
  const row = (extra = {}) => ({ card, active: false, review: false, proposedBy: '对话模型', actions: actions('/brain'), ...extra })
  const [one] = m.brainNotices(overview([row()]), new Set())
  assert.deepEqual([one.quick, one.action], [{ approve: '/brain approve abc@r1', reject: '/brain reject abc@r1' }, '查看全文'])
  const [mine] = m.brainNotices(overview([row({ global: true, actions: actions('/brain me') })]), new Set())
  assert.deepEqual(mine.quick, { approve: '/brain me approve abc@r1', reject: '/brain me reject abc@r1' })
  // Batches and several candidates are reviewed in the panel.
  const [batch] = m.brainNotices(overview([row({ batch: 'b1', actions: [{ label: '打开批次', command: '/brain batch b1' }] })]), new Set())
  assert.deepEqual([batch.quick, batch.action], [undefined, '去审核'])
  const [many] = m.brainNotices(overview([row(), row({ card: { ...card, id: 'def' } })]), new Set())
  assert.equal(many.quick, undefined)

  const original = { title: '标题', body: '正文' }
  const approve = (title, body, prefix = '/brain') => m.approveCommand(prefix, 'abc@r1', original, title, body)
  assert.deepEqual(approve(' 标题 ', '正文\n'), { ok: true, command: '/brain approve abc@r1' })
  assert.deepEqual(approve('新标题', '正文'), { ok: true, command: '/brain approve abc@r1 新标题 |' })
  assert.deepEqual(approve('标题', '新正文\n第二行'), { ok: true, command: '/brain approve abc@r1 | 新正文\n第二行' })
  assert.deepEqual(approve('新标题', '新正文', '/brain me'), { ok: true, command: '/brain me approve abc@r1 新标题 | 新正文' })
  for (const [title, body] of [['', '正文'], ['a|b', '正文'], ['标题', ' '], ['x'.repeat(201), '正文']]) assert.equal(approve(title, body).ok, false)
})

test('renderer: panel groups the person\'s own layer, saves wording as one revision and offers global entries', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const row = (id, global) => ({ card: { id, title: id }, ...(global ? { global: true } : {}) })
  assert.deepEqual(m.groupBrainItems([]), [])
  assert.deepEqual(m.groupBrainItems([row('a'), row('b')]).map(g => [g.heading, g.items.length]), [[null, 2]])
  assert.deepEqual(m.groupBrainItems([row('g', true)]).map(g => g.heading), ['全局偏好 · 所有项目'])
  assert.deepEqual(m.groupBrainItems([row('a'), row('g', true), row('b')]).map(g => [g.heading, g.items.map(i => i.card.id)]),
    [['全局偏好 · 所有项目', ['g']], ['本项目', ['a', 'b']]])

  const original = { title: '标题', body: '正文' }
  assert.deepEqual(m.rewriteCommand('/brain', 'abc@r2', original, '新标题', '新正文'), { ok: true, command: '/brain rewrite abc@r2 新标题 | 新正文' })
  assert.deepEqual(m.rewriteCommand('/brain me', 'abc@r2', original, '标题', '新正文'), { ok: true, command: '/brain me rewrite abc@r2 | 新正文' })
  assert.deepEqual(m.rewriteCommand('/brain', 'abc@r2', original, '新标题', '正文'), { ok: true, command: '/brain rewrite abc@r2 新标题 |' })
  assert.deepEqual(m.rewriteCommand('/brain', 'abc@r2', original, '标题', '正文'), { ok: false, error: '没有改动。' })
  assert.deepEqual(m.proposeCommand('回答用中文', '', true), { ok: true, command: '/brain me propose 回答用中文' })
  assert.deepEqual(m.proposeCommand('回答用中文', '个人习惯', true), { ok: true, command: '/brain me propose 回答用中文 | 个人习惯' })

  const { brainMenu } = await loadModel(t, 'brain-composer-model')
  const labels = draft => brainMenu(draft, [])?.items.map(i => i.label) ?? []
  assert.deepEqual(labels('/brain me').slice(0, 2), ['/brain me', '/brain me 记住：…'])
  assert.ok(labels('/brain 全局').includes('/brain global'))
  assert.ok(labels('/brain rew').includes('/brain rewrite'))
  const picks = [
    { id: 'p1', short: 'p1', revision: 2, title: '项目范围', status: 'confirmed', statusLabel: '已确认', active: true, scope: '整个项目', body: '正文', scopeArgs: 'project' },
    { id: 'p2', short: 'p2', revision: 2, title: '分支范围', status: 'confirmed', statusLabel: '已确认', active: true, scope: '仅 main 分支', scopeArgs: 'branch=main' },
    { id: 'p3', short: 'p3', revision: 1, title: '待审', status: 'pending', statusLabel: '待审', active: false, scope: '整个项目' },
  ]
  assert.deepEqual(brainMenu('/brain global ', picks).items.map(i => i.text), ['/brain global p1'])
  assert.deepEqual(brainMenu('/brain rewrite ', picks).items.map(i => i.text), ['/brain rewrite p1@r2 项目范围 | 正文', '/brain rewrite p2@r2 分支范围 | '])
})

test('renderer: the memory chip lets the person wave away an entry through the receipt runner', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const chip = read('components/agent-session/BrainContextChip.tsx')
  assert.match(chip, /onIrrelevant\(item\.id\)/)
  assert.doesNotMatch(chip, /brainCommand|vibeMeet/)
  assert.match(read('components/agent-session/SessionComposer.tsx'), /onIrrelevant: \(id: string\) => \{ void brain\.run\('\/brain irrelevant ' \+ id\); \}/)
  const hook = read('components/brain/useBrainOverview.ts')
  assert.match(hook, /loadShared\(owner, load\)/)
})

test('renderer: preferences import goes through the same /brain me command a person would type', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  assert.deepEqual(m.importCommand('  {"kind":"ahastudio-preferences"}  '), { ok: true, command: '/brain me import {"kind":"ahastudio-preferences"}' })
  assert.equal(m.importCommand(' ').ok, false)
  assert.equal(m.importCommand('x'.repeat(11001)).ok, false)
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  assert.match(read('components/brain/BrainMemoryPanel.tsx'), /run\('\/brain me export'\)/)
  assert.match(read('components/agent-session/BrainReceipt.tsx'), /navigator\.clipboard\.writeText\(value\.copy!\)/)
})

test('renderer: the panel offers one batch approval for the person\'s own pending preferences only', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const row = extra => ({ card: { id: Math.random().toString(16), status: 'pending' }, global: true, ...extra })
  assert.equal(m.ownPendingPreferences([row({}), row({}), row({ proposedBy: '对话模型' }), row({ global: undefined }),
    row({ card: { id: 'c', status: 'confirmed' } })]), 2)
  const panel = readFileSync(new URL('../src/components/brain/BrainMemoryPanel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /ownPending > 1 &&/)
  assert.match(panel, /run\('\/brain me approve all'\)/)
})

const change = (n, extra = {}) => ({
  id: String(n).repeat(8) + '-1111-4000-8000-000000000000', short: String(n).repeat(8), action: 'update', status: 'pending', statusLabel: '待审', revision: 2,
  target: { id: 'target-' + n, short: 'tttttttt', revision: 2, title: '目标 ' + n, kind: '决策', scope: '全项目', flags: [], refs: [] },
  before: { title: '目标 ' + n, body: '第一行\n第二行' }, after: { title: '目标 ' + n, body: '第一行\n第二行改了' },
  reason: '本人说过', basis: '本人决定', source: '模型提议 · 对话模型', ...extra,
})

test('A4: change proposals join the pending queue and get a notice that only opens the panel', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const rows = [{ change: change(1), actions: [] }, { change: change(2, { after: { title: '目标 2', body: '缓存放在 tmp' } }), actions: [] }]
  assert.deepEqual(m.filterBrainChanges(rows, 'active', ''), [])
  assert.deepEqual(m.filterBrainChanges(rows, 'all', ''), [])
  // A search finds a waiting change under any filter.
  assert.deepEqual(m.filterBrainChanges(rows, 'all', 'tmp').map(r => r.change.short), ['22222222'])
  assert.deepEqual(m.filterBrainChanges(rows, 'active', '目标 1').map(r => r.change.short), ['11111111'])
  assert.deepEqual(m.filterBrainChanges(rows, 'review', '没有这个词'), [])
  assert.deepEqual(m.filterBrainChanges(undefined, 'pending', ''), [])
  assert.equal(m.filterBrainChanges(rows, 'pending', '').length, 2)
  assert.deepEqual(m.filterBrainChanges(rows, 'pending', 'tmp').map(r => r.change.short), ['22222222'])
  assert.deepEqual(m.filterBrainChanges(rows, 'pending', '目标 1').map(r => r.change.short), ['11111111'])
  assert.equal(m.changeProposer(change(1)), '对话模型')
  const overview = changes => ({ status: 'ready', counts: { active: 0, pending: changes.length, review: 0, idle: 0, all: 0 }, items: [], changes })
  const [one] = m.brainNotices(overview([rows[0]]), new Set())
  assert.equal(one.kind, 'changes')
  assert.equal(one.title, '对话模型 建议修改 1 条已确认记忆')
  assert.match(one.detail, /「目标 1」 · 你采纳前原条目保持不变/)
  assert.deepEqual([one.action, one.filter, one.entryId, one.quick], ['查看变更', 'pending', change(1).id, undefined])
  assert.deepEqual(one.keys, [change(1).id + '@r2'])
  const [two] = m.brainNotices(overview(rows), new Set())
  assert.equal(two.entryId, undefined)
  // Dismissing hides it until the change or its target moves; stale changes are not announced.
  assert.deepEqual(m.brainNotices(overview([rows[0]]), new Set(one.keys)), [])
  assert.equal(m.brainNotices(overview([{ change: change(1, { revision: 3 }), actions: [] }]), new Set(one.keys)).length, 1)
  assert.deepEqual(m.brainNotices(overview([{ change: change(1, { status: 'stale' }), actions: [] }]), new Set()), [])
})

test('A4: a change renders as title and body line diffs for the shared diff view', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const rows = m.brainChangeRows({ title: '导出目录', body: 'a\nb\nc' }, { title: '导出路径', body: 'a\nB\nc\nd' })
  assert.deepEqual(rows.map(r => [r.kind, r.text, r.oldLine, r.newLine]), [
    ['hunk', '标题', null, null], ['del', '导出目录', 1, null], ['add', '导出路径', null, 1],
    ['hunk', '正文', null, null], ['context', 'a', 1, 1], ['del', 'b', 2, null], ['add', 'B', null, 2], ['context', 'c', 3, 3], ['add', 'd', null, 4],
  ])
  const same = m.brainChangeRows({ title: 't', body: 'x\r\ny' }, { title: 't', body: 'x\nz\ny' })
  assert.deepEqual(same.map(r => r.kind), ['hunk', 'context', 'hunk', 'context', 'add', 'context'])
  // Huge rewrites fall back to removed-then-added instead of a quadratic alignment.
  const big = n => Array.from({ length: n }, (_, i) => 'line ' + i).join('\n')
  const huge = m.brainChangeRows({ title: 't', body: 'x\n' + big(600) }, { title: 't', body: 'y\n' + big(600).replaceAll('line', 'row') })
  assert.equal(huge.filter(r => r.kind === 'del').length, 601)
  assert.equal(huge.filter(r => r.kind === 'add').length, 601)
})

test('A4: the panel reviews a change in place and receipts draw it with the one diff renderer', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const panel = read('components/brain/BrainMemoryPanel.tsx')
  assert.match(panel, /approveCommand\('\/brain', ref, proposed, title, body\)/)
  assert.match(panel, /rejectCommand\(ref, reason\)/)
  assert.match(panel, /<BrainChangeView change=\{change\} onOpenEntry=\{setSelectedId\} \/>/)
  assert.match(panel, /onClick=\{\(\) => setSelectedId\(change\.target\.id\)\}/)
  const receipt = read('components/agent-session/BrainReceipt.tsx')
  assert.match(receipt, /<UnifiedDiffView rows=\{rows\}/)
  assert.match(receipt, /\{value\.change && <BrainChangeView change=\{value\.change\} \/>\}/)
  // The notice never decides a change: no quick actions exist for it.
  const bar = read('components/agent-session/BrainNotice.tsx')
  assert.match(bar, /notice\.quick && onRun/)
})

const stageC = (extra = {}) => change(5, { ...extra })

test('C-ui: each maintenance proposal reads as what it does, with banners for blocked states', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const added = stageC({ after: { title: '目标 5', body: '第一行\n第二行' }, added: ['src/a.ts · auto · 提交 abc1234'], preview: true })
  const revoke = stageC({ action: 'revoke', after: undefined, preview: true, replacement: { id: 'r', short: 'rrrrrrrr', title: '新规则' } })
  const narrow = stageC({ action: 'rescope', before: undefined, after: undefined, scope: { before: '整个项目', after: '仅 main 分支', widens: false, gained: [], lost: ['不在 main 分支的会话'] } })
  const widen = stageC({ action: 'rescope', before: undefined, after: undefined, preview: true, scope: { before: '仅 main 分支', after: '整个项目', widens: true, gained: ['不在 main 分支的会话'], lost: [] } })
  assert.deepEqual([added, revoke, narrow, stageC()].map(m.changePrefix), ['补充依据：', '撤销：', '调整范围：', '改：'])
  assert.deepEqual([added, revoke, narrow].map(m.changeHeading), ['补充依据建议', '撤销建议', '调整范围建议'])
  assert.equal(m.evidenceOnly({ ...added, after: { title: '目标 5', body: '改了' } }), false)
  assert.deepEqual([added, revoke, narrow, stageC()].map(m.isMaintenanceChange), [true, true, true, false])
  assert.deepEqual([m.adoptLabel(added, false), m.adoptLabel(added, true), m.adoptLabel(narrow, false), m.adoptLabel(stageC(), true)],
    ['预览后采纳', '按修改预览', '采纳', '按修改采纳'])
  const approve = c => ({ change: c, actions: [{ label: '采纳', command: '/brain approve ' + c.id + '@r2' }] })
  assert.match(m.changeHint(approve(added), true).text, /预览码.*再次核验依据/)
  assert.match(m.changeHint(approve(revoke), true).text, /修订历史保留.*恢复为待审候选/)
  assert.match(m.changeHint(approve(narrow), true).text, /只缩小范围，可直接采纳/)
  assert.match(m.changeHint(approve(widen), true).text, /放宽或改变.*预览码/)
  assert.deepEqual(m.changeHint({ change: revoke, actions: [] }, false), { text: '维护功能已关闭：这条建议可以查看或驳回，暂不能采纳。', tone: 'warn' })
  assert.equal(m.changeHint({ change: stageC(), actions: [] }, false).tone, 'plain')
  assert.equal(m.changeHint({ change: stageC({ evidence: { state: 'review', label: '待复核', notes: [] } }), actions: [] }, true).tone, 'review')
  assert.deepEqual(m.changeHint({ change: stageC({ status: 'stale', note: '已过期：目标已修改' }), actions: [] }, true), { text: '已过期：目标已修改', tone: 'review' })
  assert.equal(m.changeAdoptable(approve(revoke)), true)
  assert.equal(m.changeAdoptable({ change: revoke, actions: [{ label: '驳回', command: '/brain reject x@r2' }] }), false)
  // Searching finds a revocation by its replacement and a rescope by its scope.
  const rows = [approve(revoke), approve(widen)]
  assert.deepEqual(m.filterBrainChanges(rows, 'all', '新规则').map(r => r.change.action), ['revoke'])
  assert.deepEqual(m.filterBrainChanges(rows, 'all', 'main').map(r => r.change.action), ['rescope'])
  // The notice says maintenance and only opens the panel.
  const [notice] = m.brainNotices({ status: 'ready', counts: { active: 0, pending: 1, review: 0, idle: 0, all: 0 }, items: [], changes: [approve(revoke)] }, new Set())
  assert.deepEqual([notice.title, notice.action, notice.quick], ['对话模型 建议维护 1 条已确认记忆', '查看变更', undefined])
})

test('C-ui: linking a candidate and restoring a revoked entry build the commands a person would type', async t => {
  const m = await loadModel(t, 'brain-panel-model')
  const review = item(1, { review: true })
  const candidate = (n, extra = {}) => item(n, { proposedBy: '对话模型', card: { ...item(n).card, status: 'pending', statusLabel: '待审', revision: 1, refs: ['src/a.ts · 提交 abc1234'] }, ...extra })
  const bare = item(3, { card: { ...item(3).card, status: 'pending', refs: [] } })
  const batch = candidate(4, { batch: 'b1' })
  const global = candidate(6, { global: true })
  const items = [review, candidate(2), bare, batch, global, item(7)]
  assert.deepEqual(m.linkCandidates(items, review).map(row => row.card.short[0]), ['2'])
  assert.deepEqual(m.linkCommand(review, candidate(2)), { ok: true, command: `/brain link ${review.card.id}@r1 ${candidate(2).card.id}@r1` })
  assert.equal(m.linkCommand(review, undefined).ok, false)
  assert.equal(m.linkCommand(item(7), candidate(2)).ok, false)
  assert.equal(m.linkCommand({ ...review, global: true }, candidate(2)).ok, false)
  // A wider reach or an inherited ranking is shown before the person goes on to a preview code.
  const risky = { ...review, linkRisks: { [candidate(2).card.id]: '范围变宽 · 候选原范围「仅 main 分支」' } }
  assert.equal(m.linkRisk(risky, candidate(2)), '范围变宽 · 候选原范围「仅 main 分支」')
  assert.equal(m.linkRisk(review, candidate(2)), undefined)
  assert.equal(m.linkRisk(risky, undefined), undefined)
  const revoked = item(8, { card: { ...item(8).card, status: 'revoked' }, actions: [{ label: '恢复为待审候选', command: '/brain restore 88888888@r3' }] })
  assert.equal(m.restoreAction(revoked).command, '/brain restore 88888888@r3')
  assert.equal(m.restoreAction({ ...revoked, actions: [{ label: '恢复为待审候选', command: '/brain me restore 88888888@r3' }] }).command, '/brain me restore 88888888@r3')
  assert.equal(m.restoreAction(item(9)), undefined)

  const { brainMenu } = await loadModel(t, 'brain-composer-model')
  const labels = (draft, opts) => brainMenu(draft, [], opts)?.items.map(i => i.label) ?? []
  const on = { maintenance: true }
  assert.ok(labels('/brain lin', on).includes('/brain link'))
  assert.ok(labels('/brain 恢复', on).includes('/brain restore'))
  // Members never get the person-only maintenance commands.
  assert.equal(labels('/brain ', { member: true, maintenance: true }).some(l => /link|restore/.test(l)), false)
  assert.equal(brainMenu('/brain restore ', [pick(1)], { member: true, maintenance: true }), null)
  const picks = [pick(1), pick(2, { status: 'revoked', statusLabel: '已撤销', active: false }), pick(3, { status: 'pending', statusLabel: '待审' })]
  assert.deepEqual(brainMenu('/brain restore ', picks, on).items.map(i => i.text), ['/brain restore 22222222@r2'])
  assert.deepEqual(brainMenu('/brain link ', picks, on).items.map(i => i.text), ['/brain link 11111111@r2 '])
  // With maintenance off (the default) the picker matches the host, which refuses both commands.
  for (const opts of [undefined, { maintenance: false }]) {
    assert.equal(labels('/brain ', opts).some(l => /link|restore/.test(l)), false)
    assert.equal(labels('/brain lin', opts).includes('/brain link'), false)
    assert.equal(brainMenu('/brain restore ', picks, opts), null)
    assert.equal(brainMenu('/brain link ', picks, opts), null)
  }
  assert.ok(labels('/brain ', on).includes('/brain link') && labels('/brain ', on).includes('/brain restore'))
})

test('C-ui: high-impact changes are confirmed only by a typed preview code, and reworded previews are dropped', () => {
  const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
  const panel = read('components/brain/BrainMemoryPanel.tsx')
  const receipt = read('components/agent-session/BrainReceipt.tsx')
  const bar = read('components/agent-session/BrainNotice.tsx')
  // No surface runs /brain confirm except the typed preview form.
  for (const source of [panel, bar]) assert.doesNotMatch(source, /\/brain confirm/)
  assert.equal(receipt.match(/run\('\/brain confirm ' \+ value\.confirm\)/g).length, 1)
  assert.match(receipt, /if \(typed\.trim\(\)\.toUpperCase\(\) === value\.confirm\) void run\('\/brain confirm ' \+ value\.confirm\)/)
  // Approving a preview change asks the host for a preview; editing its wording drops a shown code.
  assert.match(panel, /onWording=\{brain\.clear\}/)
  assert.match(panel, /if \(change\.preview\) onWording\?\.\(\)/)
  assert.match(receipt, /const clear = \(\) => \{ if \(!busy\.current\) setResult\(null\) \}/)
  // Revocations link their replacement; link and restore are person-only panel sections.
  assert.match(receipt, /onOpenEntry\(change\.replacement!\.id\)/)
  assert.match(panel, /maintenance && selected\.review && selected\.card\.status === 'confirmed' && !selected\.global/)
  assert.match(panel, /restoreAction\(selected\)/)
  assert.match(panel, /risk \? '预览后更新' : '用所选候选更新'/)
  assert.match(panel, /范围 · \{row\.card\.scope\}/)
  // The notice never settles a change proposal.
  assert.match(bar, /notice\.quick && onRun/)
})
