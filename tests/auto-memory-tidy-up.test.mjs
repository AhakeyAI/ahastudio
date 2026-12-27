import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js'
import { parseMemoryFacts } from '../dist-electron/project-brain/memory-lines.js'
import { MemorySessionSync } from '../dist-electron/project-brain/memory-session-sync.js'
import { checkTidyUpDraft, tidyUpDraft } from '../dist-electron/project-brain/tidy-up-draft.js'
import { checkTidyUpOps, memorySnapshot, parseTidyUpOps, statusMigrationPlan } from '../dist-electron/project-brain/tidy-up-ops.js'
import { tidyUpFormat } from '../dist-electron/project-brain/tidy-up-apply.js'
import { TidyUpRunner } from '../dist-electron/project-brain/tidy-up-runner.js'
import { TIDY_UP_FAILURES } from '../dist-electron/project-brain/tidy-up.js'
import { memoryProfile } from './helpers/memory-profile.mjs'

const PROJECT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DAY = 24 * 60 * 60 * 1000

async function fixture(t, lines) {
  const { root, database } = await memoryProfile(t, 'aha-tidy-')
  let now = Date.parse('2026-12-15T10:00:00')
  const memory = new AutoMemory(root, { database, now: () => now })
  const file = memory.paths(PROJECT).file
  return { root, memory, file, now: () => now, advance: ms => { now += ms },
    seed: async () => { await memory.ensure(PROJECT); writeFileSync(file, `# MEMORY\n\n${lines.join('\n')}\n`) } }
}

const block = (name, lines) => `BEGIN ${name}\n${lines.join('\n')}\nEND ${name}`

test('a draft can never drop undated or the person\'s protected lines, and secret-looking new lines are dropped', () => {
  const before = '# MEMORY\n- Rule: 禁止宿主合并\n- 2026-01-01 Prefers: pnpm\n- 2026-01-02 Fact: a\n- 2026-01-03 Fact: b\n- 2026-01-04 Fact: c\n- 2026-01-05 Fact: d\n'
  const reply = block('MEMORY.md', ['# MEMORY', '- 2026-01-03 Fact: b', '- 2026-01-04 Fact: c', '- 2026-01-05 Fact: d',
    '- 2026-12-15 Fact: token=ghp_abcdefghijklmnopqrstuvwxyz0123', '- 2026-12-15 Lesson: new'])
  const checked = checkTidyUpDraft(before, tidyUpDraft(reply))
  assert.ok('plan' in checked)
  const removed = checked.plan.change.removed.map(l => l.line)
  assert.deepEqual(removed, ['- 2026-01-02 Fact: a'])
  assert.deepEqual(checked.plan.change.added.map(l => l.line), ['- 2026-12-15 Lesson: new'])
})

test('a draft that drops more than a fifth of the lines is refused', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `- 2026-01-0${i % 9 + 1} Fact: f${i}`)
  const before = `# MEMORY\n${lines.join('\n')}\n`
  const checked = checkTidyUpDraft(before, tidyUpDraft(block('MEMORY.md', ['# MEMORY', ...lines.slice(0, 5)])))
  assert.deepEqual(checked, { refused: TIDY_UP_FAILURES.tooManyRemoved })
})

test('a tidy-up writes memory/ first, is one History row, and one Undo restores MEMORY.md exactly', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: release steps one', '- 2026-01-02 Fact: release steps two',
    '- 2026-01-03 Fact: keep me', '- 2026-01-04 Fact: and me', '- 2026-01-05 Fact: and also me', '- Rule: 禁止宿主合并'])
  await seed()
  const before = readFileSync(file, 'utf8')
  const { text } = await memory.read(PROJECT)
  const format = tidyUpFormat({ memory: text, files: [], chats: [{ title: 'c', lines: [{ by: 'person', text: '以后发布前先跑 e2e' }] }], today: '2026-12-15' })
  assert.equal(format.mode, 'draft')
  const reply = [
    block('MEMORY.md', ['# MEMORY', '- 2026-12-15 Lesson: 发布前先跑 e2e', '- 2026-01-01 Release steps: memory/release.md',
      '- 2026-01-03 Fact: keep me', '- 2026-01-04 Fact: and me', '- 2026-01-05 Fact: and also me', '- Rule: 禁止宿主合并']),
    block('memory/release.md', ['# Release', '- 2026-01-01 Fact: release steps one', '- 2026-01-02 Fact: release steps two']),
  ].join('\n')
  const paths = memory.paths(PROJECT)
  const outcome = await format.apply({ record: memory.record, fs: memory.fs }, { key: PROJECT, folder: paths.folder, file: paths.file, reply })
  assert.ok(!('error' in outcome), JSON.stringify(outcome))
  assert.deepEqual(outcome.learned, ['Lesson: 发布前先跑 e2e'])
  assert.match(readFileSync(join(paths.folder, 'memory', 'release.md'), 'utf8'), /release steps two/)
  const rows = (await memory.history(PROJECT)).filter(r => r.by.kind === 'tidy-up')
  assert.equal(rows.length, 1)
  assert.equal(await memory.undo(PROJECT, rows[0].id), true)
  const restored = parseMemoryFacts(readFileSync(file, 'utf8')).map(f => f.text).sort()
  assert.deepEqual(restored, parseMemoryFacts(before).map(f => f.text).sort())
})

test('a line changed in a conversation while the tidy-up ran wins: the tidy-up writes nothing', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: old wording', '- 2026-01-02 Fact: b', '- 2026-01-03 Fact: c', '- 2026-01-04 Fact: d', '- 2026-01-05 Fact: e'])
  await seed()
  const { text } = await memory.read(PROJECT)
  const format = tidyUpFormat({ memory: text, files: [], chats: [], today: '2026-12-15' })
  const [fact] = (await memory.read(PROJECT)).facts
  await memory.edit(PROJECT, fact, 'Fact: corrected wording')
  const after = readFileSync(file, 'utf8')
  const paths = memory.paths(PROJECT)
  const reply = block('MEMORY.md', ['# MEMORY', '- 2026-01-02 Fact: b', '- 2026-01-03 Fact: c', '- 2026-01-04 Fact: d', '- 2026-01-05 Fact: e'])
  const outcome = await format.apply({ record: memory.record, fs: memory.fs }, { key: PROJECT, folder: paths.folder, file: paths.file, reply })
  assert.deepEqual(outcome, { error: TIDY_UP_FAILURES.changed })
  assert.equal(readFileSync(file, 'utf8'), after)
})

test('ops skip protected lines, honour the loss cap, and the status move needs no model', () => {
  const memory = ['# MEMORY', '- Rule: 一律中文', '- 2026-01-01 Decided: 用 zod',
    ...Array.from({ length: 8 }, (_, i) => `- 2026-02-0${i + 1} Fact: note ${i}`),
    '- 2026-03-01 PR #4417 waiting on review round 2', '- 2026-03-02 TASK-12 in_progress blocked'].join('\n')
  const snap = memorySnapshot(memory)
  const ref = text => snap.find(line => line.raw.includes(text)).ref
  const { plan, skipped } = checkTidyUpOps(memory, [
    { op: 'retire', line: ref('Rule: 一律中文'), reason: 'stale' },
    { op: 'retire', line: ref('Decided: 用 zod'), reason: 'stale' },
    { op: 'merge', lines: [ref('note 0'), ref('note 1')], keep: ref('note 1') },
    { op: 'retire', line: ref('note 2'), reason: 'done' },
    { op: 'retire', line: ref('note 3'), reason: 'done' },
    { op: 'retire', line: ref('note 4'), reason: 'done' },
    { op: 'bogus' },
  ])
  assert.deepEqual(plan.change.removed.map(l => l.line), ['- 2026-02-01 Fact: note 0', '- 2026-02-03 Fact: note 2', '- 2026-02-04 Fact: note 3'])
  assert.equal(skipped.length, 4)
  const migration = statusMigrationPlan(memory, '2026-12-15')
  assert.deepEqual(migration.change.removed.map(l => l.line), ['- 2026-03-01 PR #4417 waiting on review round 2', '- 2026-03-02 TASK-12 in_progress blocked'])
  assert.deepEqual([...migration.topics.keys()], ['journal/2026-12'])
  assert.deepEqual(parseTidyUpOps('noise\n```json\n[{"op":"retire"}]\n```'), [{ op: 'retire' }])
  assert.equal(parseTidyUpOps('[1] and [2]'), null)
})

test('the runner: nothing new skips the slot, failures in a row turn the schedule off', async t => {
  const { memory, seed, now, advance } = await fixture(t, ['- 2026-01-01 Fact: x'])
  await seed()
  let chats = []
  let calls = 0
  const runner = new TidyUpRunner({
    memory, projects: () => [PROJECT], setting: () => ({ on: true, every: 'night', at: '03:00' }),
    chats: async () => chats, run: async () => { calls += 1; throw new Error('cli missing') }, awake: () => true, now,
  })
  await runner.tick()
  // tick schedules persistence asynchronously. Wait for the observable state under concurrent test load.
  for (let i = 0; i < 100 && !(await runner.state(PROJECT)).checkedAt; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(calls, 0)
  assert.ok((await runner.state(PROJECT)).checkedAt)
  chats = [{ title: 't', lines: [{ by: 'person', text: 'hi' }] }]
  for (let day = 0; day < 10; day += 1) {
    advance(DAY)
    await runner.tick()
    for (let i = 0; i < 20 && (await runner.view(PROJECT)).running; i += 1) await new Promise(r => setTimeout(r, 20))
  }
  assert.equal(calls, 10)
  const view = await runner.view(PROJECT)
  assert.match(view.turnedOff, /无法启动整理/)
  advance(DAY)
  await runner.tick()
  await new Promise(r => setTimeout(r, 50))
  assert.equal(calls, 10)
  assert.equal(existsSync(join(memory.paths(PROJECT).folder, '..', 'tidy-up-state.json')), false)
  assert.ok((await memory.database.readTidy(PROJECT)).revision > 0)
})

test('session sync: a thread hears MEMORY.md once, then only outside changes, never its own', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: first'])
  await seed()
  const projects = { bind: async () => PROJECT }
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => '/repo' })
  const target = { kind: 'session', id: 's1' }
  const delivery = {}
  const brief = await sync.prompt({ target, budget: { kind: 'first' }, hasQuery: true, delivery })
  assert.match(brief, /Fact: first/)
  assert.match(brief, /MemoryRemember/)
  delivery.begin()(true)
  assert.equal(sync.correction('s1'), undefined)
  const own = await memory.remember(PROJECT, 's1', 'Fact: mine')
  sync.selfChanged('s1', PROJECT, own.change)
  assert.equal(sync.correction('s1'), undefined)
  writeFileSync(file, readFileSync(file, 'utf8') + '- 2026-01-02 Fact: from the editor\n')
  const told = sync.correction('s1')
  assert.match(told.text, /Added:[\s\S]*from the editor/)
  assert.doesNotMatch(told.text, /mine/)
  told.accepted()
  assert.equal(sync.correction('s1'), undefined)
})

test('a run sleep cut short does not take the slot, so the tidy-up is tried again once awake', async () => {
  const { tidyUpDue, tidyUpSlot } = await import('../dist-electron/project-brain/tidy-up.js')
  const setting = { on: true, every: 'night', at: '03:00' }
  const now = Date.parse('2026-12-15T04:00:00')
  const from = tidyUpSlot(now, '03:00')
  assert.equal(tidyUpDue({ runs: [{ startedAt: from + 60_000, endedAt: from + 120_000, error: TIDY_UP_FAILURES.asleep }] }, now, setting), true)
  assert.equal(tidyUpDue({ runs: [{ startedAt: from + 60_000, endedAt: from + 120_000, error: TIDY_UP_FAILURES.noDraft }] }, now, setting), false)
})
