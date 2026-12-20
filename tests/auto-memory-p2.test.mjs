import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { recoverMemory } from '../dist-electron/project-brain/sqlite-memory.js'
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js'
import { TidyUpSlots, TIDY_UP_CONCURRENCY } from '../dist-electron/project-brain/tidy-up-slots.js'
import { TidyUpRunner } from '../dist-electron/project-brain/tidy-up-runner.js'
import { statusMigrationPlan } from '../dist-electron/project-brain/tidy-up-ops.js'
import { MemoryTurnEnd } from '../dist-electron/project-brain/memory-turn-end.js'
import { parseSalvageAnswer, salvageCandidateTest, salvageSupersededBy, SALVAGE } from '../dist-electron/project-brain/memory-salvage.js'
import { MemorySalvage, salvageNextProposal } from '../dist-electron/project-brain/memory-salvage-store.js'
import { ownerNameWords } from '../dist-electron/project-brain/memory-owner-names.js'
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js'
import { memoryProfile } from './helpers/memory-profile.mjs'

const PROJECT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const KEYS = ['e1', 'e2', 'e3', 'e4'].map(p => `${p}eeeeee-eeee-4eee-8eee-eeeeeeeeeeee`)
const DAY = 24 * 60 * 60 * 1000

async function until(read, timeout = 5_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(15)
  }
  assert.fail('expected state did not appear')
}

async function fixture(t, options = {}) {
  const { root, database } = await memoryProfile(t, 'aha-mem-p2-')
  let now = Date.parse('2026-12-15T10:00:00')
  const memory = new AutoMemory(root, { database, now: () => now, ...options })
  t.after(async () => { await memory.record.historySettled() })
  const seed = async (key, lines) => {
    await memory.ensure(key)
    const text = `# MEMORY\n\n${lines.join('\n')}\n`
    writeFileSync(memory.paths(key).file, text)
    memory.noteOutside(key, text)
    return text
  }
  return { root, memory, seed, now: () => now, advance: ms => { now += ms } }
}

// P2-1 slots --------------------------------------------------------------------------------------

test('tidy-up slots: two at once, a waiting 立即整理 goes first, a promoted run goes next, release is idempotent', async () => {
  assert.equal(TIDY_UP_CONCURRENCY, 2)
  const slots = new TidyUpSlots()
  const order = []
  const a = await slots.take('a', { now: false })
  const b = await slots.take('b', { now: false })
  const take = (key, now) => slots.take(key, { now }).then(release => { order.push(key); return release })
  const c = take('c', false)
  const d = take('d', false)
  const e = take('e', true)
  assert.equal(slots.waiting('c'), true)
  assert.equal(slots.waitingNow('c'), false)
  assert.equal(slots.waitingNow('e'), true)
  a()
  a()
  const releaseE = await e
  assert.deepEqual(order, ['e'])
  assert.equal(slots.promote('d'), true)
  assert.equal(slots.promote('zzz'), false)
  b()
  await d
  assert.deepEqual(order, ['e', 'd'])
  releaseE()
  await c
  assert.deepEqual(order, ['e', 'd', 'c'])
})

test('the runner keeps at most two tidy-ups running across projects, and 立即整理 moves a waiting one ahead', async t => {
  const { memory, seed } = await fixture(t)
  for (const key of KEYS) await seed(key, ['- 2026-01-01 Fact: x'])
  const gates = []
  const started = []
  let running = 0
  let most = 0
  const runner = new TidyUpRunner({
    memory, projects: () => KEYS, setting: () => ({ on: true, every: 'night', at: '03:00' }),
    chats: async key => { started.push(key); return [{ title: 't', lines: [{ by: 'person', text: 'hi' }] }] },
    run: () => new Promise(resolve => {
      running += 1
      most = Math.max(most, running)
      gates.push(() => { running -= 1; resolve('MEMORY.md unchanged') })
    }),
    awake: () => true,
  })
  t.after(() => runner.close(1_000))
  await runner.tick()
  await until(() => gates.length === 2)
  // Both took a slot; which reaches chats() first depends on file I/O.
  assert.deepEqual([...started].sort(), KEYS.slice(0, 2).sort())
  // Scheduled runs waiting for a slot are not shown as running; a 立即整理 on one is.
  assert.equal((await runner.view(KEYS[3])).running, false)
  assert.deepEqual(await runner.tidyNow(KEYS[3]), { started: true })
  assert.equal((await runner.view(KEYS[3])).running, true)
  assert.deepEqual(await runner.tidyNow(KEYS[0]), { refused: 'running' })
  gates.shift()()
  await until(() => started.length === 3)
  assert.equal(started[2], KEYS[3])
  while (started.length < 4 || gates.length > 0) {
    await until(() => gates.length > 0)
    gates.shift()()
    await delay(20)
  }
  assert.equal(most, 2)
  assert.deepEqual(new Set(started), new Set(KEYS))
})

// P2-2 timeline receipt ---------------------------------------------------------------------------

test('a turn end receipt lands on the ended turn, merged, with lines put back and kept out', async t => {
  let events
  const driver = {
    provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only', 'full-auto'] },
    alive: true, busy: false, closing: false, sessionId: null, latestTurnKey: null,
    async open() { driver.sessionId = 'pi-thread'; return driver.sessionId },
    async startTurn({ turnKey }) {
      setImmediate(() => events.onTurnCompleted(turnKey, { turnId: 't-1', stopReason: 'completed', finalText: '', diff: null, usage: null, error: null }))
      return { status: 'accepted' }
    },
    async interrupt() { return false }, async waitForIdle() { return true }, read() { return null },
    redactText: text => text, async close() { driver.alive = false; driver.closing = true },
  }
  const ended = []
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, handlers) => { events = handlers; return driver },
    onTurnEnded: (sessionId, turn) => ended.push({ sessionId, turn }),
  })
  t.after(() => manager.dispose())
  const session = await manager.create({ cwd: process.cwd(), provider: 'pi', policy: 'read-only' })
  await manager.send(session.id, { text: 'go' })
  await until(() => ended.length === 1)
  const key = ended[0].turn.key
  assert.ok(key)
  manager.noteMemoryUpdate(session.id, { added: ['- a'], removed: [], topics: [], restored: ['- 2026-01-01 Fact: keep'] }, key)
  manager.noteMemoryUpdate(session.id, { added: [], removed: [], topics: [], restored: ['- 2026-01-01 Fact: keep'], keptOut: ['- old'] }, key)
  const turn = manager.getTimeline(session.id).turns.find(entry => entry.key === key)
  const notices = turn.items.filter(item => item.kind === 'notice' && item.id === `memory:${key}`)
  assert.equal(notices.length, 1)
  assert.deepEqual(notices[0].memory, { added: ['- a'], removed: [], topics: [], restored: ['- 2026-01-01 Fact: keep'], keptOut: ['- old'] })
  assert.equal(notices[0].text, '记忆已更新 · 新增 1 条 / 放回 1 条 / 拦下 1 条')
  // An unknown turn key changes nothing.
  manager.noteMemoryUpdate(session.id, { added: ['- b'], removed: [], topics: [] }, 'no-such-turn')
  assert.equal(manager.getTimeline(session.id).turns.flatMap(entry => entry.items).filter(item => item.kind === 'notice').length, 1)
})

test('the turn end reports its receipt with the turn key, secrets hidden', async t => {
  const { memory, seed } = await fixture(t)
  await seed(PROJECT, ['- 2026-01-01 Fact: keep me', '- 2026-01-02 Fact: other'])
  const file = memory.paths(PROJECT).file
  writeFileSync(file, '# MEMORY\n\n- 2026-01-02 Fact: other\n- 2026-12-15 Fact: uses sk-test-SECRETVALUE123\n')
  const notes = []
  const end = new MemoryTurnEnd({
    memory, keyOf: () => PROJECT, versionAtStart: () => undefined, selfChanged: () => {}, changed: () => {},
    noted: (sessionId, turnKey, note) => notes.push({ sessionId, turnKey, note }),
    secrets: () => ['sk-test-SECRETVALUE123'], now: () => Date.parse('2026-12-15T10:00:00'),
  })
  await end.end('s1', { key: 'turn-7', origin: 'person', prompt: 'x', items: [{ kind: 'command', command: `edit "${file}"`, output: '' }] })
  assert.equal(notes.length, 1)
  assert.equal(notes[0].turnKey, 'turn-7')
  assert.deepEqual(notes[0].note.restored, ['- 2026-01-01 Fact: keep me'])
  assert.deepEqual(notes[0].note.added, ['内容已隐藏'])
})

// P2-3 salvage rules ------------------------------------------------------------------------------

test('salvage candidates: the person deciding, in English and Chinese; anyone deciding or a role is not', () => {
  const test = salvageCandidateTest(['Dana', '张三'])
  for (const line of [
    'Dana picked CSV first for TASK-12', 'approved by the owner: ship #4417 after round 2', 'per the user, TASK-9 waits',
    "owner: 'CSV first'", 'Dana: CSV first', "Dana's call: keep PR #12 open",
    '用户决定 TASK-12 先等设计', '按老板的要求 PR #88 延后', '我选了 pnpm，TASK-3 进行中', '张三拍板 TASK-5 延后', '张三：先做 CSV', '本人：「先发 CSV」',
  ]) assert.equal(test(line), true, line)
  for (const line of [
    'decided to use zod for TASK-1', 'the code owner picked reviewers', 'end user wants dark mode', 'no owner rule yet',
    '我们决定用 zod', '已决定 TASK-2 改用 zod', 'owner: ctx_ab12cd34', 'reviewer: PR #7 waiting',
  ]) assert.equal(test(line), false, line)
  assert.equal(salvageCandidateTest([])('Dana picked CSV'), false)
})

test('owner names keep words and Han runs, without generic words', () => {
  assert.deepEqual(ownerNameWords('Dana Smith 张三 Al admin 王'), ['Dana', 'Smith', '张三'])
  assert.deepEqual(ownerNameWords('  '), [])
})

test('a salvage answer is read only in its exact forms', () => {
  assert.deepEqual(parseSalvageAnswer('all', 3), [1, 2, 3])
  assert.deepEqual(parseSalvageAnswer(' 全部 ', 2), [1, 2])
  assert.deepEqual(parseSalvageAnswer('none', 3), [])
  assert.deepEqual(parseSalvageAnswer('都不要', 3), [])
  assert.deepEqual(parseSalvageAnswer('3 1', 3), [1, 3])
  assert.deepEqual(parseSalvageAnswer('1，3、2', 3), [1, 2, 3])
  assert.deepEqual(parseSalvageAnswer('1 和 3', 3), [1, 3])
  assert.deepEqual(parseSalvageAnswer('1 and 2.', 3), [1, 2])
  assert.equal(parseSalvageAnswer('4', 3), null)
  assert.equal(parseSalvageAnswer('0', 3), null)
  assert.equal(parseSalvageAnswer('keep all except 3', 3), null)
  assert.equal(parseSalvageAnswer('yes', 3), null)
})

test('a later journal line on the same work is named as possibly replacing a candidate', () => {
  const candidate = { line: '- 2026-03-01 Dana picked CSV export for TASK-12', date: '2026-03-01' }
  const journal = [
    { line: '- 2026-03-01 TASK-12 dropped CSV export', date: '2026-03-01' },
    { line: '- 2026-04-01 TASK-12 dropped CSV, went with JSON', date: '2026-04-01' },
    { line: '- 2026-05-01 TASK-12 reverted to CSV again', date: '2026-05-01' },
    { line: '- 2026-06-01 Unrelated deploy notes', date: '2026-06-01' },
  ]
  assert.equal(salvageSupersededBy(candidate, journal), '- 2026-05-01 TASK-12 reverted to CSV again')
  assert.equal(salvageSupersededBy(candidate, journal.slice(0, 1)), null)
  assert.equal(salvageSupersededBy({ ...candidate, date: null }, journal), null)
})

test('the next proposal lists unanswered candidates first, oldest first, at most 20', () => {
  const sources = {}
  for (let i = 0; i < 25; i += 1) sources[`c${i}`] = { month: '2026-12', line: `- 2026-01-${String(i + 1).padStart(2, '0')} x`, movedAt: 0, state: 'candidate', expiries: 0 }
  sources.e = { month: '2026-12', line: '- 2026-06-01 y', movedAt: 0, state: 'expired', expiries: 1 }
  sources.f = { month: '2026-12', line: '- 2026-06-01 z', movedAt: 0, state: 'expired', expiries: SALVAGE.expiriesFinal }
  const next = salvageNextProposal(sources)
  assert.equal(next.length, SALVAGE.perProposal)
  assert.equal(next[0], 'e')
  assert.equal(next[1], 'c0')
  assert.ok(!next.includes('f'))
})

test('the status move leaves exempt lines in MEMORY.md', () => {
  const memory = ['# MEMORY', '- 2026-03-01 PR #4417 waiting on review round 2', '- 2026-03-02 Dana picked TASK-12 path, in_progress'].join('\n')
  assert.equal(statusMigrationPlan(memory, '2026-12-15').change.removed.length, 2)
  const plan = statusMigrationPlan(memory, '2026-12-15', salvageCandidateTest(['Dana']))
  assert.deepEqual(plan.change.removed.map(l => l.line), ['- 2026-03-01 PR #4417 waiting on review round 2'])
})

// P2-3 salvage store ------------------------------------------------------------------------------

async function salvageFixture(t, options = {}) {
  const base = await fixture(t)
  const changed = []
  const salvage = new MemorySalvage({ memory: base.memory, ownerNames: async () => ['Dana'], now: base.now,
    changed: key => changed.push(key), ...options })
  const record = async () => (await base.memory.database.readSalvage(PROJECT)).document
  return { ...base, salvage, changed, record }
}

test('salvage: moved decisions are proposed, answered by number, restored word for word with an undoable History row', async t => {
  const { memory, seed, salvage, changed, record, advance } = await salvageFixture(t)
  await seed(PROJECT, ['- 2026-01-01 Fact: x', '- 2026-03-03 Dana picked TASK-7 path, waiting'])
  const moved = ['- 2026-03-01 Dana picked CSV for TASK-12, in_progress', '- 2026-03-02 PR #4417 waiting on review round 2',
    '- 2026-03-03 Dana picked TASK-7 path, waiting', '- 2026-03-04 the owner approved PR #99 waiting']
  await salvage.recordMoved(PROJECT, '2026-12', moved)
  await salvage.recordMoved(PROJECT, '2026-12', moved.slice(0, 1))
  assert.equal(Object.keys((await record()).sources).length, 4)
  assert.equal((await memory.database.readSalvage(KEYS[0])).document, null, 'each project keeps its own salvage record')
  assert.equal(await salvage.view(PROJECT), null)
  await salvage.tick([PROJECT])
  const view = await salvage.view(PROJECT)
  assert.deepEqual(view.lines.map(l => l.line), [moved[0], moved[3]])
  assert.equal(view.expiresAt - view.at, SALVAGE.expiresMs)
  const states = Object.values((await record()).sources).map(s => s.state).sort()
  assert.deepEqual(states, ['kept-already-present', 'non-candidate', 'proposed', 'proposed'])
  assert.deepEqual(changed, [PROJECT])
  // A second tick inside the week does nothing new.
  await salvage.tick([PROJECT])
  assert.equal((await salvage.view(PROJECT)).id, view.id)
  assert.deepEqual(await salvage.answer(PROJECT, 'other-id', '1'), { gone: true })
  assert.deepEqual(await salvage.answer(PROJECT, view.id, 'keep all except 2'), { unreadable: true })
  assert.equal((await salvage.view(PROJECT)).id, view.id)
  assert.deepEqual(await salvage.answer(PROJECT, view.id, '1'), { kept: 1, already: 0, declined: 1, unrestorable: 0 })
  assert.equal(await salvage.view(PROJECT), null)
  const text = readFileSync(memory.paths(PROJECT).file, 'utf8')
  assert.ok(text.includes(`${moved[0]}\n`))
  assert.ok(!text.includes('the owner approved'))
  await memory.record.historySettled()
  const row = (await memory.history(PROJECT)).find(r => r.by.kind === 'person' && r.change.added.some(l => l.line === moved[0]))
  assert.ok(row?.undoable)
  // A kept line is exempt from later status moves, even when it no longer reads as a decision.
  const { exempt } = await salvage.prepareTidy(PROJECT)
  assert.equal(exempt('Dana picked CSV for TASK-12, in_progress'), true)
  assert.equal(exempt('PR #4417 waiting on review round 2'), false)
  // Declined lines are never offered again.
  advance(8 * DAY)
  await salvage.tick([PROJECT])
  assert.equal(await salvage.view(PROJECT), null)
})

test('salvage: interruption after publishing an answer recovers the decision and one receipt', async t => {
  const { memory, root, seed, salvage, record } = await salvageFixture(t)
  const line = '- 2026-03-01 Dana picked CSV for TASK-12, in_progress'
  await seed(PROJECT, ['- 2026-01-01 Fact: x'])
  await salvage.recordMoved(PROJECT, '2026-12', [line])
  await salvage.tick([PROJECT])
  const proposal = await salvage.view(PROJECT)
  const db = memory.database
  const finish = db.finishFile
  db.finishFile = async () => { throw new Error('interrupted before SQL commit') }
  try {
    await assert.rejects(salvage.answer(PROJECT, proposal.id, 'all'), /interrupted/)
  } finally { db.finishFile = finish }
  assert.ok(readFileSync(memory.paths(PROJECT).file, 'utf8').includes(line))
  assert.equal((await record()).proposal.id, proposal.id)
  assert.equal((await memory.history(PROJECT)).length, 0)
  await recoverMemory(db, root)
  await recoverMemory(db, root)
  assert.equal((await record()).proposal, null)
  assert.equal(Object.values((await record()).sources)[0].state, 'kept')
  assert.deepEqual((await memory.history(PROJECT)).map(row => row.by.kind), ['person'])
  assert.deepEqual(await db.pendingFiles(), [])
})

test('salvage: an unanswered proposal expires after 14 days, is offered once more, then settles', async t => {
  const { seed, salvage, record, advance } = await salvageFixture(t)
  await seed(PROJECT, ['- 2026-01-01 Fact: x'])
  await salvage.recordMoved(PROJECT, '2026-12', ['- 2026-03-01 Dana picked CSV for TASK-12, in_progress'])
  await salvage.tick([PROJECT])
  const first = await salvage.view(PROJECT)
  advance(SALVAGE.expiresMs - 1)
  await salvage.tick([PROJECT])
  assert.equal((await salvage.view(PROJECT)).id, first.id)
  advance(1)
  await salvage.tick([PROJECT])
  const second = await salvage.view(PROJECT)
  assert.notEqual(second.id, first.id)
  assert.equal(Object.values((await record()).sources)[0].expiries, 1)
  advance(SALVAGE.expiresMs)
  await salvage.tick([PROJECT])
  assert.equal(await salvage.view(PROJECT), null)
  assert.deepEqual(Object.values((await record()).sources).map(s => [s.state, s.expiries]), [['expired', 2]])
  advance(30 * DAY)
  await salvage.tick([PROJECT])
  assert.equal(await salvage.view(PROJECT), null)
})

test('salvage: lines older versions moved are read once from under the status heading, close lines aside', async t => {
  const { memory, seed, salvage } = await salvageFixture(t)
  await seed(PROJECT, ['- 2026-01-01 Fact: x'])
  const journal = join(memory.paths(PROJECT).folder, 'memory', 'journal')
  mkdirSync(journal, { recursive: true })
  writeFileSync(join(journal, '2026-11.md'), ['# Journal 2026-11', '- 2026-11-01 Dana picked written by hand, TASK-1 waiting',
    '# Status moved out of MEMORY.md, 2026-11', '- 2026-10-01 Dana picked CSV for TASK-12, in_progress',
    '- 2026-11-02 | ws_a/TASK-3 | done | Dana picked closing', '- 2026-10-02 PR #4417 waiting on review round 2', ''].join('\n'))
  await salvage.tick([PROJECT])
  assert.deepEqual((await salvage.view(PROJECT)).lines.map(l => l.line), ['- 2026-10-01 Dana picked CSV for TASK-12, in_progress'])
})

test('salvage: an unreadable record is left alone; secret lines are hidden and never restored', async t => {
  const { memory, seed, salvage, record } = await salvageFixture(t, { secrets: () => ['sk-test-SECRETVALUE123'] })
  await seed(PROJECT, ['- 2026-01-01 Fact: x'])
  const broken = { sources: 'not a record' }
  await memory.database.appendHistory({ scope: KEYS[0], row: null, salvage: { revision: 0, document: broken } })
  await assert.rejects(salvage.recordMoved(KEYS[0], '2026-12', ['- 2026-03-01 Dana picked CSV for TASK-12, in_progress']))
  await assert.rejects(salvage.prepareTidy(KEYS[0]))
  assert.deepEqual((await memory.database.readSalvage(KEYS[0])).document, broken)
  await salvage.recordMoved(PROJECT, '2026-12', ['- 2026-03-01 Dana picked key sk-test-SECRETVALUE123 for TASK-12, waiting'])
  await salvage.tick([PROJECT])
  const view = await salvage.view(PROJECT)
  assert.deepEqual(view.lines.map(l => l.line), ['内容已隐藏'])
  assert.deepEqual(await salvage.answer(PROJECT, view.id, 'all'), { kept: 0, already: 0, declined: 0, unrestorable: 1 })
  assert.ok(!readFileSync(memory.paths(PROJECT).file, 'utf8').includes('SECRETVALUE'))
  assert.equal(Object.values((await record()).sources)[0].state, 'unrestorable')
})

test('a tidy-up status move keeps the person\'s decisions and records the lines it moved for salvage', async t => {
  const { memory, seed, salvage, record } = await salvageFixture(t)
  const filler = Array.from({ length: 130 }, (_, i) => `- 2026-01-01 Fact: filler ${i}`)
  await seed(PROJECT, [...filler, '- 2026-03-01 PR #4417 waiting on review round 2', '- 2026-03-02 Dana picked TASK-12 path, in_progress'])
  const runner = new TidyUpRunner({
    memory, projects: () => [PROJECT], setting: () => ({ on: true, every: 'night', at: '03:00' }),
    chats: async () => [], run: async () => '[]', awake: () => true,
    salvage,
  })
  t.after(() => runner.close(1_000))
  assert.deepEqual(await runner.tidyNow(PROJECT), { started: true })
  await until(async () => (await runner.view(PROJECT)).last)
  await until(async () => !(await runner.view(PROJECT)).running)
  const text = readFileSync(memory.paths(PROJECT).file, 'utf8')
  assert.ok(!text.includes('PR #4417'))
  assert.ok(text.includes('Dana picked TASK-12 path'))
  assert.deepEqual(Object.values((await record()).sources).map(s => [s.line, s.state, s.month]),
    [['- 2026-03-01 PR #4417 waiting on review round 2', 'moved', '2026-12']])
})

// P2-3 salvage IPC --------------------------------------------------------------------------------

test('IPC: the overview carries the open proposal and only the main window answers it, in exact forms', async t => {
  const electron = (await import('electron')).default
  const { registerBrainIpc } = await import('../dist-electron/ipc/project-brain.js')
  const handlers = new Map()
  const original = { handle: electron.ipcMain.handle, removeHandler: electron.ipcMain.removeHandler }
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn)
  electron.ipcMain.removeHandler = channel => handlers.delete(channel)
  t.after(() => Object.assign(electron.ipcMain, original))
  const { memory, seed, salvage } = await salvageFixture(t)
  await seed(PROJECT, ['- 2026-01-01 Fact: x'])
  await salvage.recordMoved(PROJECT, '2026-12', ['- 2026-03-01 Dana picked CSV for TASK-12, in_progress', '- 2026-03-02 the owner approved PR #99 waiting'])
  await salvage.tick([PROJECT])
  const changed = []
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } }
  const dispose = registerBrainIpc({ liveWindow: () => win, getCurrentCwd: () => undefined }, {
    root: '/unused', sessions: { list: () => [{ id: 's1', status: 'idle', cwd: '/repo' }] }, swarm: {}, secrets: () => [],
    memory, projects: { bind: async () => PROJECT }, tidyUp: { view: async () => null }, salvage, enabled: () => true,
    changed: key => changed.push(key),
  })
  const target = { kind: 'session', id: 's1' }
  const invoke = (channel, payload, sender = 7) => handlers.get(channel)({ sender: { id: sender } }, payload)
  const { overview } = await invoke('memory:overview', { target })
  assert.deepEqual(overview.salvage.lines.map(l => l.n), [1, 2])
  const id = overview.salvage.id
  assert.deepEqual(await invoke('memory:salvage-answer', { target, id, text: 'maybe' }),
    { ok: false, error: '没看懂这个回复：请回复 all、none，或要放回的编号（如 1 3 5）。' })
  assert.equal((await invoke('memory:salvage-answer', { target, id: 'stale', text: 'all' })).ok, false)
  assert.deepEqual(await invoke('memory:salvage-answer', { target, id, text: 'all' }, 99), { ok: false, error: 'Unauthorized IPC sender' })
  assert.deepEqual(await invoke('memory:salvage-answer', { target, id, text: 'all', extra: 1 }), { ok: false, error: 'Invalid IPC payload' })
  assert.deepEqual(changed, [])
  assert.deepEqual(await invoke('memory:salvage-answer', { target, id, text: '2' }),
    { ok: true, answered: { kept: 1, already: 0, declined: 1, unrestorable: 0 } })
  assert.deepEqual(changed, [PROJECT])
  assert.equal((await invoke('memory:overview', { target })).overview.salvage, null)
  assert.match(readFileSync(memory.paths(PROJECT).file, 'utf8'), /the owner approved PR #99 waiting/)
  dispose()
  assert.equal(handlers.has('memory:salvage-answer'), false)
})
