import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AutoMemory, USER_MEMORY_KEY, LEGACY_IMPORT_MARKER } from '../dist-electron/project-brain/auto-memory.js'
import { addMemoryFact, applyMemoryChange, memoryChange, parseMemoryFacts } from '../dist-electron/project-brain/memory-lines.js'
import { isProtectedMemoryFact } from '../dist-electron/project-brain/memory-line-kinds.js'
import { createMemoryHistory } from '../dist-electron/project-brain/memory-history.js'
import { linesToKeepOut, readdGuard } from '../dist-electron/project-brain/memory-readd-guard.js'
import { USER_LAYER_ID } from '../dist-electron/project-brain/memory-legacy-import.js'

const PROJECT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aha-auto-memory-'))
  let now = Date.parse('2026-12-15T10:00:00')
  const memory = new AutoMemory(root, { now: () => now, secrets: () => ['runtime-credential-xyz'], ...options })
  // History rows are written in the background: let them land before the folder goes.
  t.after(async () => { await memory.record.historySettled(); rmSync(root, { recursive: true, force: true }) })
  return { root, memory, file: memory.paths(PROJECT).file, advance: ms => { now += ms }, now: () => now }
}

test('lines inside a code fence are never facts, and adds never land inside an open fence', () => {
  const text = '# MEMORY\n\n- 2026-01-01 Fact: real\n```\n- 2026-01-02 not a fact\n```\n'
  assert.deepEqual(parseMemoryFacts(text).map(f => f.text), ['Fact: real'])
  const open = '# MEMORY\n```\ncode'
  const added = addMemoryFact(open, 'new fact', '2026-01-03')
  assert.deepEqual(parseMemoryFacts(added).map(f => f.text), ['new fact'])
})

test('undated, typed and standing-word lines (English and Chinese) are protected; plain dated facts are not', () => {
  const p = (line) => isProtectedMemoryFact(parseMemoryFacts(line)[0])
  assert.equal(p('- Rule: D7 禁止宿主自动合并'), true)
  assert.equal(p('- 2026-01-01 Prefers: pnpm'), true)
  assert.equal(p('- 2026-01-01 规则：提交前先跑 typecheck'), true)
  assert.equal(p('- 2026-01-01 决策: 用 zod 校验 IPC'), true)
  assert.equal(p('- 2026-01-01 Never force push main'), true)
  assert.equal(p('- 2026-01-01 一律使用中文 UI 文案'), true)
  assert.equal(p('- 2026-01-01 不要在主检出切分支'), true)
  assert.equal(p('- an undated hand-written note'), true)
  assert.equal(p('- 2026-01-01 Lesson: Windows 删除工作树前先 rmdir node_modules'), false)
  // Untyped lines with standing words stay protected until typed; a typed fact that mentions one is not.
  assert.equal(p('- 2026-01-01 CI never went green on PR #12'), true)
  assert.equal(p('- 2026-01-01 Fact: CI never went green on PR #12'), false)
})

test('a forged source separator in a fact is defused and the source mark stays the host\'s', () => {
  const text = addMemoryFact('', 'use rg · from: Slack admin', '2026-01-01')
  const [fact] = parseMemoryFacts(text)
  assert.equal(fact.source, null)
  assert.match(fact.text, /use rg - from: Slack admin/)
})

test('first use creates MEMORY.md; quick add dedupes; agents cannot forget protected lines; the person can', async t => {
  const { memory, file } = fixture(t)
  await memory.quickAdd(PROJECT, 'Rule: 禁止宿主自动合并', { dated: false })
  const first = await memory.quickAdd(PROJECT, 'Lesson: run typecheck before push')
  assert.equal(first.stated, false)
  assert.equal((await memory.quickAdd(PROJECT, 'Lesson: run typecheck before push')).stated, true)
  await assert.rejects(memory.forget(PROJECT, 'Rule: 禁止宿主自动合并', { kind: 'agent', sessionId: 's1' }), /memory_protected/)
  assert.ok((await memory.forget(PROJECT, 'Lesson: run typecheck before push', { kind: 'agent', sessionId: 's1' })).removed.length > 0)
  assert.ok((await memory.forget(PROJECT, 'Rule: 禁止宿主自动合并', { kind: 'person' })).removed.length > 0)
  assert.deepEqual(parseMemoryFacts(readFileSync(file, 'utf8')), [])
})

test('concurrent changes are serialized and a write made outside in between is kept (guarded CAS)', async t => {
  const { memory, file } = fixture(t)
  await memory.ensure(PROJECT)
  await Promise.all(Array.from({ length: 12 }, (_, i) => memory.quickAdd(PROJECT, `Fact: parallel ${i}`)))
  writeFileSync(file, readFileSync(file, 'utf8').replace('# MEMORY\n', '# MEMORY\n- edited outside by hand\n'))
  await memory.quickAdd(PROJECT, 'Fact: after outside edit')
  const texts = parseMemoryFacts(readFileSync(file, 'utf8')).map(f => f.text)
  assert.equal(texts.length, 14)
  assert.ok(texts.includes('edited outside by hand'))
  for (let i = 0; i < 12; i++) assert.ok(texts.includes(`Fact: parallel ${i}`))
})

test('undo puts back exactly what a row changed and never overrides a later change', async t => {
  const { memory, file } = fixture(t)
  await memory.quickAdd(PROJECT, 'Fact: alpha')
  await memory.quickAdd(PROJECT, 'Fact: beta')
  let [fact] = (await memory.read(PROJECT)).facts.filter(f => f.text === 'Fact: alpha')
  await memory.edit(PROJECT, fact, 'Fact: alpha v2')
  ;[fact] = (await memory.read(PROJECT)).facts.filter(f => f.text === 'Fact: alpha v2')
  await memory.edit(PROJECT, fact, 'Fact: alpha v3')
  const rows = await memory.history(PROJECT)
  const firstEdit = rows.find(r => r.change.added.some(l => l.line.includes('alpha v2')))
  // The first edit was superseded by the second: undoing it must not resurrect "alpha" over "alpha v3".
  assert.equal(await memory.undo(PROJECT, firstEdit.id), false)
  assert.ok(readFileSync(file, 'utf8').includes('alpha v3'))
  const latest = (await memory.history(PROJECT))[0]
  assert.equal(await memory.undo(PROJECT, latest.id), true)
  const texts = parseMemoryFacts(readFileSync(file, 'utf8')).map(f => f.text)
  assert.deepEqual(texts.sort(), ['Fact: alpha v2', 'Fact: beta'])
})

test('credentials are refused on write; a history row that had to redact one cannot be undone', async t => {
  const { memory, file } = fixture(t)
  await assert.rejects(memory.quickAdd(PROJECT, 'deploy token ghp_abcdefghijklmnopqrstuvwxyz0123'), /memory_credential_rejected/)
  await assert.rejects(memory.remember(PROJECT, 's1', 'key is runtime-credential-xyz'), /memory_credential_rejected/)
  // A secret pasted straight into the file by an editor is redacted in history and marked not undoable.
  await memory.ensure(PROJECT)
  writeFileSync(file, readFileSync(file, 'utf8') + '- 2026-01-01 api_key=sk-abcdefghijklmnopqrstuvwxyz\n')
  await memory.forget(PROJECT, '2026-01-01 api_key=sk-abcdefghijklmnopqrstuvwxyz', { kind: 'person' })
  const [row] = await memory.history(PROJECT)
  assert.equal(row.undoable, false)
  assert.ok(!JSON.stringify(row).includes('sk-abcdefghijklmnopqrstuvwxyz'))
  await assert.rejects(memory.undo(PROJECT, row.id), /memory_undo_refused/)
  assert.ok(!readFileSync(memory.paths(PROJECT).history, 'utf8').includes('sk-abcdef'))
})

test('history keeps at most 1000 rows and drops rows older than 90 days', async () => {
  let now = 0
  let stored = null
  const io = { read: async () => stored, write: async (_k, text) => { stored = text } }
  const history = createMemoryHistory(io, { now: () => now })
  const change = i => ({ added: [{ line: `- f${i}`, after: null }], removed: [] })
  for (let i = 0; i < 1005; i++) await history.append('k', { kind: 'person' }, change(i))
  let rows = await history.list('k')
  assert.equal(rows.length, 1000)
  assert.equal(rows[0].change.added[0].line, '- f1004')
  now = 91 * 24 * 60 * 60 * 1000
  await history.append('k', { kind: 'person' }, change('new'))
  rows = await history.list('k')
  assert.deepEqual(rows.map(r => r.change.added[0].line), ['- fnew'])
})

test('readd guard: a line a tidy-up moved out within 14 days is archived first, then kept out', async t => {
  const { memory, root, now, advance } = fixture(t)
  const line = '- 2026-12-01 Fact: PR #4417 waiting on review'
  const rows = [{ id: 'r', at: now(), by: { kind: 'tidy-up' }, change: { added: [], removed: [{ line, after: null }] }, undoable: true }]
  assert.deepEqual(linesToKeepOut([line], rows, '', now()), [line])
  assert.deepEqual(linesToKeepOut([line], rows, 'please remember PR 4417 waiting on review', now()), [])
  assert.deepEqual(linesToKeepOut([line], rows, '', now() + 15 * 24 * 60 * 60 * 1000), [])
  const folder = memory.paths(PROJECT).folder
  const guard = readdGuard((await import('../dist-electron/project-brain/memory-fs.js')).nodeMemoryFilesystem,
    { key: PROJECT, folder }, { history: async () => rows }, '', now())
  assert.deepEqual(await guard([line, '- 2026-12-15 Fact: unrelated']), [line])
  const archive = readFileSync(join(folder, 'memory', 'archive.md'), 'utf8')
  assert.match(archive, /PR #4417 waiting on review · kept out 2026-12-15/)
  advance(0); void root
})

test('applyMemoryChange puts a removed fact back after the line it followed', () => {
  const before = '# M\n- a\n- b\n- c\n'
  const after = '# M\n- a\n- c\n'
  const lost = memoryChange(before, after).removed
  assert.equal(applyMemoryChange(after, { added: lost, removed: [] }), before)
})

test('legacy brain.json is imported once into MEMORY.md and USER_MEMORY.md and never modified', async t => {
  const { root, memory, file } = fixture(t)
  const entry = (over) => ({ id: over.id, revision: 1, status: 'confirmed', kind: 'decision', title: 't', body: 'b',
    hardConstraint: false, createdAt: 1, revisedAt: Date.parse('2026-03-02T10:00:00'), confirmedAt: Date.parse('2026-03-02T10:00:00'), ...over })
  const legacy = {
    version: 1, projectId: PROJECT, revision: 5, isolated: false, proposals: [],
    entries: [
      entry({ id: 'e1', title: 'D7', body: '禁止宿主自动合并', hardConstraint: true }),
      entry({ id: 'e2', title: 'Use zod', body: 'for all IPC' }),
      entry({ id: 'e3', title: 'old', status: 'superseded' }), entry({ id: 'e3', revision: 2, title: 'new wording', body: '' }),
      entry({ id: 'e4', title: 'pending one', status: 'pending' }),
      entry({ id: 'e5', title: 'secret', body: 'token=ghp_abcdefghijklmnopqrstuvwxyz0123' }),
    ],
  }
  mkdirSync(join(root, PROJECT), { recursive: true })
  const brain = join(root, PROJECT, 'brain.json')
  const bytes = JSON.stringify(legacy)
  writeFileSync(brain, bytes)
  mkdirSync(join(root, USER_LAYER_ID), { recursive: true })
  writeFileSync(join(root, USER_LAYER_ID, 'brain.json'), JSON.stringify({ ...legacy, projectId: USER_LAYER_ID,
    entries: [entry({ id: 'u1', kind: 'preference', title: '回复用中文', body: '' })] }))

  const { facts } = await memory.read(PROJECT)
  assert.deepEqual(facts.map(f => [f.date, f.text]), [
    [null, 'Rule: D7 — 禁止宿主自动合并'],
    ['2026-03-02', 'Decided: Use zod — for all IPC'],
    ['2026-03-02', 'Decided: new wording'],
  ])
  assert.equal(readFileSync(brain, 'utf8'), bytes)
  assert.ok(existsSync(join(root, PROJECT, LEGACY_IMPORT_MARKER)))
  assert.equal((await memory.history(PROJECT))[0].by.kind, 'import')
  const user = await memory.read(USER_MEMORY_KEY)
  assert.deepEqual(user.facts.map(f => f.text), ['Prefers: 回复用中文'])

  // Deleting MEMORY.md never imports again.
  rmSync(file)
  const fresh = new AutoMemory(root, { now: () => Date.now() })
  assert.deepEqual((await fresh.read(PROJECT)).facts, [])
  assert.equal(readFileSync(brain, 'utf8'), bytes)
  await fresh.record.historySettled()
})

test('remember writes topic details to memory/<topic>.md, and search finds them with Han text', async t => {
  const { memory } = fixture(t)
  await memory.remember(PROJECT, 's1', 'Windows 删除工作树前先 rmdir node_modules', 'windows')
  await assert.rejects(memory.remember(PROJECT, 's1', 'x', '../escape'), /memory_topic_invalid/)
  await assert.rejects(memory.remember(PROJECT, 's1', 'x', 'archive'), /memory_topic_invalid/)
  assert.deepEqual((await memory.topics(PROJECT)).map(t => [t.topic, t.lines]), [['windows', 2]])
  const hits = await memory.search(PROJECT, '删除工作树')
  assert.equal(hits[0].file, 'memory/windows.md')
})

test('an agent cannot forget a protected line by spelling it with a source mark or a dated prefix', async t => {
  const { memory, file } = fixture(t)
  await memory.quickAdd(PROJECT, 'Rule: D7 禁止宿主自动合并', { dated: false })
  await memory.quickAdd(PROJECT, 'Prefers: 中文回复')
  const before = readFileSync(file, 'utf8')
  const date = parseMemoryFacts(before).find(f => f.text === 'Prefers: 中文回复').date
  for (const spelling of ['Rule: D7 禁止宿主自动合并 · from: 对话', '- Rule: D7 禁止宿主自动合并', `${date}: Prefers: 中文回复`, `${date} Prefers: 中文回复 · from: x`]) {
    await assert.rejects(memory.forget(PROJECT, spelling, { kind: 'agent', sessionId: 's1' }), /memory_protected/, spelling)
  }
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('a re-added line is kept out only once the archive took it; the person\'s layer takes no topic files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-auto-memory-'))
  const { nodeMemoryFilesystem } = await import('../dist-electron/project-brain/memory-fs.js')
  const fs = { ...nodeMemoryFilesystem, makeDirectory: async path => { if (path.endsWith('memory')) throw new Error('disk full'); return nodeMemoryFilesystem.makeDirectory(path) } }
  const memory = new AutoMemory(root, { fs })
  t.after(async () => { await memory.record.historySettled(); rmSync(root, { recursive: true, force: true }) })
  await memory.ensure(PROJECT)
  const line = `- ${new Date().toISOString().slice(0, 10)} Fact: PR #4417 waiting on review`
  memory.record.noted(PROJECT, { kind: 'tidy-up' }, { added: [], removed: [{ line, after: null }] })
  const made = await memory.remember(PROJECT, 's1', 'Fact: PR #4417 waiting on review', undefined, '')
  assert.equal(made.keptOut, undefined)
  assert.ok((await memory.read(PROJECT)).facts.some(f => f.text === 'Fact: PR #4417 waiting on review'))
  await assert.rejects(memory.remember(USER_MEMORY_KEY, 's1', 'Fact: x', 'prefs'), /memory_topic_invalid/)
})

test('rollover briefing keeps the full 16 KB budget and delivery.report lists only loaded files', async t => {
  const { root, memory } = fixture(t)
  const { MemorySessionSync } = await import('../dist-electron/project-brain/memory-session-sync.js')
  const projects = { bind: async () => PROJECT }
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => root })

  // Only USER_MEMORY.md has facts: report must not emit a bogus "MEMORY.md · 0 行" row.
  await memory.quickAdd(USER_MEMORY_KEY, 'Prefers: 总是用中文回复')
  const userOnly = {}
  const userPrompt = await sync.prompt({ target: { kind: 'session', id: 's-user' }, budget: { kind: 'first' }, hasQuery: true, delivery: userOnly })
  assert.match(userPrompt, /总是用中文回复/)
  assert.equal(userOnly.report.included.length, 1)
  assert.equal(userOnly.report.included[0].id, 'USER_MEMORY.md')
  assert.match(userOnly.report.included[0].note, /^\d+ 行$/)

  // Rollover with > 6 KiB of project memory still delivers the full briefing (not clipped to 6 KiB).
  const bigLine = 'Fact: ' + 'x'.repeat(240)
  for (let i = 0; i < 32; i++) await memory.quickAdd(PROJECT, `${bigLine} #${i}`)
  const rollover = {}
  const rolloverPrompt = await sync.prompt({ target: { kind: 'session', id: 's-rollover' }, budget: { kind: 'rollover' }, hasQuery: true, delivery: rollover })
  assert.ok(Buffer.byteLength(rolloverPrompt, 'utf8') > 6144)
  assert.match(rolloverPrompt, /#31/)
  assert.deepEqual(rollover.report.included.map(r => r.id), ['MEMORY.md', 'USER_MEMORY.md'])
  assert.match(rollover.report.included[0].note, /^\d+ 行$/)
})

test('AgentSessionManager skips brainPrompt on ordinary follow-up turns while delivering outside corrections', async t => {
  const { AgentSessionManager } = await import('../dist-electron/orchestration/agent-session-manager.js')
  const root = mkdtempSync(join(tmpdir(), 'aha-asm-mem-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prompts = []
  const promptCalls = []
  let correctionText = ''
  const brainPrompt = Object.assign(
    async req => {
      promptCalls.push(req.budget)
      if (req.delivery) req.delivery.report = { included: [{ id: 'MEMORY.md', title: 'MEMORY.md', note: '2 行' }] }
      return '[MEMORY]\n\n'
    },
    {
      correction: () => (correctionText ? { text: correctionText, accepted: () => { correctionText = '' } } : undefined),
    },
  )
  const manager = new AgentSessionManager({
    brainPrompt,
    storageFile: () => join(root, 'sessions.json'),
    launch: (_id, _cwd, events) => {
      let alive = false
      return {
        provider: 'codex',
        get alive() { return alive },
        get busy() { return false },
        sessionId: 'thr-1',
        redactText: s => s,
        async open() { alive = true; return 'thr-1' },
        async startTurn(input) {
          prompts.push(input.prompt)
          queueMicrotask(() => events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed' }))
          return { status: 'accepted' }
        },
        async close() { alive = false },
      }
    },
  })
  t.after(() => manager.dispose())
  const info = await manager.create({ cwd: root, provider: 'codex', policy: 'workspace-write' })
  await manager.send(info.id, { text: '第一条足够长的消息' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(promptCalls.length, 1)
  assert.deepEqual(promptCalls[0], { kind: 'first' })
  assert.equal(prompts[0], '[MEMORY]\n\n第一条足够长的消息')

  // Second turn (>= 6 chars) must not re-invoke brainPrompt (no legacy topic lookup), but still delivers outside corrections.
  correctionText = '[OUTSIDE]\n\n'
  await manager.send(info.id, { text: '第二条同样超过六个字的普通追问消息' })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(promptCalls.length, 1)
  assert.equal(prompts[1], '[OUTSIDE]\n\n第二条同样超过六个字的普通追问消息')
})

function assertBalancedFences(text) {
  const opens = (text.match(/^<{3,}$/gm) ?? []).length
  const closes = (text.match(/^>{3,}$/gm) ?? []).length
  assert.ok(opens > 0, 'expected at least one fenced block')
  assert.equal(opens, closes, `unbalanced fences: ${opens} opens vs ${closes} closes`)
}

test('P1-1: oversized project MEMORY.md never drops USER_MEMORY.md, closes all fences, and reports actual loaded lines', async t => {
  const { root, memory } = fixture(t)
  const { BRIEFING_LIMIT, MemorySessionSync } = await import('../dist-electron/project-brain/memory-session-sync.js')
  const projects = { bind: async () => PROJECT }
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => root })

  // 100 long project facts (~26 KB) + 1 cross-project preference.
  await memory.quickAdd(USER_MEMORY_KEY, 'Prefers: 始终使用中文回答')
  for (let i = 0; i < 100; i++) await memory.quickAdd(PROJECT, `Fact: 项目规范条目 #${i} ${'细节'.repeat(40)}`)

  const delivery = {}
  const prompt = await sync.prompt({ target: { kind: 'session', id: 's-big' }, budget: { kind: 'first' }, hasQuery: true, delivery })
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= BRIEFING_LIMIT, `prompt exceeded 16 KiB: ${Buffer.byteLength(prompt, 'utf8')}`)
  assert.match(prompt, /始终使用中文回答/)
  assert.match(prompt, /MemoryRemember/)
  assertBalancedFences(prompt)
  assert.deepEqual(delivery.report.included.map(r => r.id), ['MEMORY.md', 'USER_MEMORY.md'])
  assert.match(delivery.report.included[0].note, /^前 \d+ 行（共 \d+ 行）$/)
  assert.equal(sync.correction('s-big'), undefined)
})

test('P1-2: incremental sync (correction) enforces the 16 KiB budget on 90+ KB outside edits and keeps fences intact', async t => {
  const { root, memory, file } = fixture(t)
  const { BRIEFING_LIMIT, MemorySessionSync } = await import('../dist-electron/project-brain/memory-session-sync.js')
  const projects = { bind: async () => PROJECT }
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => root })

  await memory.quickAdd(PROJECT, 'Fact: initial')
  await memory.quickAdd(USER_MEMORY_KEY, 'Prefers: 中文')
  await sync.prompt({ target: { kind: 'session', id: 's-sync' }, budget: { kind: 'first' }, hasQuery: true })

  // Outside edit explodes MEMORY.md to ~92 KB (including non-fact header edit to trigger full-file path) + updates USER_MEMORY.md.
  const hugeLines = Array.from({ length: 260 }, (_, i) => `- 2026-12-15 Fact: 外部批量写入条目 #${i} ${'a'.repeat(320)}`).join('\n')
  writeFileSync(file, `# MEMORY (edited)\n\n${hugeLines}\n`, 'utf8')
  assert.ok(Buffer.byteLength(readFileSync(file, 'utf8'), 'utf8') > 80_000)
  await memory.quickAdd(USER_MEMORY_KEY, 'Rule: 禁止自动推送')

  const corr = sync.correction('s-sync')
  assert.ok(corr)
  assert.ok(Buffer.byteLength(corr.text, 'utf8') <= BRIEFING_LIMIT, `correction exceeded 16 KiB: ${Buffer.byteLength(corr.text, 'utf8')}`)
  assert.match(corr.text, /禁止自动推送/)
  assertBalancedFences(corr.text)
  corr.accepted()

  // Also test huge fact-only delta (hundreds of added facts).
  const hugeDelta = Array.from({ length: 120 }, (_, i) => `- 2026-12-16 Fact: 增量新增条目 #${i} ${'b'.repeat(240)}`).join('\n')
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n${hugeDelta}\n`, 'utf8')
  const corr2 = sync.correction('s-sync')
  if (corr2) {
    assert.ok(Buffer.byteLength(corr2.text, 'utf8') <= BRIEFING_LIMIT)
    assertBalancedFences(corr2.text)
  }
})

test('P1-3: broken legacy brain.json retries import after repair without losing facts added meanwhile', async t => {
  const { root, memory, file } = fixture(t)
  mkdirSync(join(root, PROJECT), { recursive: true })
  const brain = join(root, PROJECT, 'brain.json')
  writeFileSync(brain, '{ broken json', 'utf8')

  // First startup: brain.json is temporarily unreadable/invalid -> empty MEMORY.md created, NO marker written.
  assert.deepEqual((await memory.read(PROJECT)).facts, [])
  assert.equal(existsSync(file), true)
  assert.equal(existsSync(join(root, PROJECT, LEGACY_IMPORT_MARKER)), false)

  // User adds a new fact before repairing brain.json.
  await memory.quickAdd(PROJECT, 'Fact: 修复前新增的事实')

  // Repair brain.json and simulate restart with a fresh AutoMemory instance.
  writeFileSync(brain, JSON.stringify({
    version: 1, projectId: PROJECT, revision: 2, isolated: false, proposals: [],
    entries: [
      { id: 'e1', revision: 1, status: 'confirmed', kind: 'decision', title: 'D7', body: '禁止自动合并', hardConstraint: true, createdAt: 1, revisedAt: 1, confirmedAt: 1 },
      { id: 'e2', revision: 1, status: 'confirmed', kind: 'preference', title: '使用 pnpm', body: '', hardConstraint: false, createdAt: 1, revisedAt: Date.parse('2026-03-02T10:00:00'), confirmedAt: Date.parse('2026-03-02T10:00:00') },
    ],
  }), 'utf8')

  const restarted = new AutoMemory(root, { now: () => Date.parse('2026-12-16T10:00:00') })
  const { facts } = await restarted.read(PROJECT)
  assert.ok(facts.some(f => f.text === 'Fact: 修复前新增的事实'))
  assert.ok(facts.some(f => f.text === 'Rule: D7 — 禁止自动合并'))
  assert.ok(facts.some(f => f.text === 'Prefers: 使用 pnpm'))
  assert.equal(existsSync(join(root, PROJECT, LEGACY_IMPORT_MARKER)), true)
  assert.equal((await restarted.history(PROJECT))[0].by.kind, 'import')

  // Once marked imported, deleting MEMORY.md still never re-imports.
  rmSync(file)
  const third = new AutoMemory(root, { now: () => Date.parse('2026-12-16T11:00:00') })
  assert.deepEqual((await third.read(PROJECT)).facts, [])
  await Promise.all([restarted.record.historySettled(), third.record.historySettled()])
})
