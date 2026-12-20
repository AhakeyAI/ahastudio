import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js'
import { MemorySessionSync, readMemoryTopicsSync } from '../dist-electron/project-brain/memory-session-sync.js'
import { MEMORY_READ_NAME } from '../dist-electron/project-brain/memory-topics.js'
import { TidyUpRunner } from '../dist-electron/project-brain/tidy-up-runner.js'
import { TIDY_UP_FAILURES } from '../dist-electron/project-brain/tidy-up.js'
import { memoryProfile } from './helpers/memory-profile.mjs'

const PROJECT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const DAY = 24 * 60 * 60 * 1000
const pause = ms => new Promise(r => setTimeout(r, ms))

async function fixture(t, lines = ['- 2026-01-01 Fact: x']) {
  const { root, database } = await memoryProfile(t, 'aha-mem-p0-')
  let now = Date.parse('2026-12-15T10:00:00')
  const memory = new AutoMemory(root, { database, now: () => now })
  t.after(async () => { await memory.record.historySettled() })
  const file = memory.paths(PROJECT).file
  return { memory, database, file, now: () => now, advance: ms => { now += ms },
    seed: async () => { await memory.ensure(PROJECT); writeFileSync(file, `# MEMORY\n\n${lines.join('\n')}\n`) } }
}

const chats = [{ title: 't', lines: [{ by: 'person', text: 'hi' }] }]
const setting = () => ({ on: true, every: 'night', at: '03:00' })

async function settled(runner) {
  for (let i = 0; i < 100 && (await runner.view(PROJECT)).running; i += 1) await pause(10)
}

test('memory/journal/YYYY-MM.md is listed, readable and searchable, but never writable as a topic', async t => {
  const { memory, seed } = await fixture(t)
  await seed()
  const dir = join(memory.paths(PROJECT).folder, 'memory')
  mkdirSync(join(dir, 'journal'), { recursive: true })
  writeFileSync(join(dir, 'release.md'), '# Release\n- 2026-01-01 Fact: tag then push\n')
  writeFileSync(join(dir, 'archive.md'), '# Archive\n- 2026-01-01 Fact: retired\n')
  writeFileSync(join(dir, 'journal', '2026-11.md'), '# Status\n- 2026-11-03 PR #4417 merged after review\n')
  writeFileSync(join(dir, 'journal', '2026-12.md'), '# Status\n- 2026-12-01 TASK-12 blocked on flaky e2e\n')

  assert.deepEqual((await memory.topics(PROJECT)).map(t => t.topic), ['release', 'journal/2026-12', 'journal/2026-11', 'archive'])
  assert.match(await memory.readTopic(PROJECT, 'journal/2026-11'), /PR #4417 merged/)
  const hits = await memory.search(PROJECT, 'flaky e2e')
  assert.equal(hits[0].file, 'memory/journal/2026-12.md')
  await assert.rejects(memory.readTopic(PROJECT, 'journal/../release'), /memory_topic_invalid/)
  await assert.rejects(memory.remember(PROJECT, 's1', 'Fact: sneaky', 'journal/2026-12'), /memory_topic_invalid/)

  assert.ok(MEMORY_READ_NAME.test('journal/2026-12'))
  assert.ok(MEMORY_READ_NAME.test('release'))
  assert.ok(!MEMORY_READ_NAME.test('journal/../x'))
  assert.ok(!MEMORY_READ_NAME.test('journal/2026-1'))

  // A session hears a journal change like any other memory/ file.
  const before = readMemoryTopicsSync(memory.paths(PROJECT).folder)
  assert.ok(before.has('journal/2026-12.md'))
})

test('a thread rejoined after a restart hears memory changes once prepared', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: first'])
  await seed()
  const sync = new MemorySessionSync(memory, { bind: async () => PROJECT }, { enabled: () => true, cwdOf: () => '/repo' })
  const target = { kind: 'session', id: 'restored' }
  // No prompt() ran in this process: before the fix nothing ever bound the thread's project.
  assert.equal(sync.correction('restored'), undefined)
  await sync.prepare(target)
  const first = sync.correction('restored')
  assert.match(first.text, /Fact: first/)
  first.accepted()
  assert.equal(sync.correction('restored'), undefined)
  writeFileSync(file, readFileSync(file, 'utf8') + '- 2026-01-02 Fact: from the editor\n')
  const told = sync.correction('restored')
  assert.match(told.text, /Added:[\s\S]*from the editor/)
  assert.doesNotMatch(told.text, /Fact: first/)
})

test('prepare fails open when the target cannot be resolved, and tries again later', async t => {
  const { memory, seed } = await fixture(t)
  await seed()
  let resolvable = false
  const sync = new MemorySessionSync(memory, { bind: async () => PROJECT }, {
    enabled: () => true, cwdOf: () => { if (!resolvable) throw new Error('memory_session_unavailable'); return '/repo' },
  })
  await sync.prepare({ kind: 'session', id: 's' })
  assert.equal(sync.cachedKey('s'), undefined)
  resolvable = true
  await sync.prepare({ kind: 'session', id: 's' })
  assert.equal(sync.cachedKey('s'), PROJECT)
})

test('a run a restart cut off is closed as unfinished on the first tick', async t => {
  const { memory, database, seed, now } = await fixture(t)
  await seed()
  const startedAt = now() - 60_000
  await database.saveTidy({ scope: PROJECT, revision: 0, state: { runs: [{ startedAt }], through: now() } })
  const runner = new TidyUpRunner({ memory, projects: () => [PROJECT], setting: () => ({ ...setting(), on: false }),
    chats: async () => [], run: async () => '', awake: () => true, now })
  await runner.tick()
  const state = await runner.state(PROJECT)
  assert.equal(state.runs.length, 1)
  assert.deepEqual({ startedAt: state.runs[0].startedAt, endedAt: state.runs[0].endedAt, error: state.runs[0].error },
    { startedAt, endedAt: now(), error: TIDY_UP_FAILURES.unfinished })
  assert.equal((await runner.view(PROJECT)).error, TIDY_UP_FAILURES.unfinished)
})

test('turning the schedule back on starts a fresh failure streak', async t => {
  const { memory, seed, now, advance } = await fixture(t)
  await seed()
  let calls = 0
  const runner = new TidyUpRunner({ memory, projects: () => [PROJECT], setting, chats: async () => chats,
    run: async () => { calls += 1; throw new Error('cli missing') }, awake: () => true, now })
  for (let day = 0; day < 10; day += 1) { advance(DAY); await runner.tick(); await settled(runner) }
  assert.equal(calls, 10)
  assert.ok((await runner.view(PROJECT)).turnedOff)
  await runner.resume(PROJECT)
  advance(DAY); await runner.tick(); await settled(runner)
  assert.equal(calls, 11)
  assert.equal((await runner.view(PROJECT)).turnedOff, null, 'one failure after resume must not turn it off again')
})

test('a sleep in the middle of a run is recorded as asleep even when awake again by the end', async t => {
  const { memory, seed, now, advance } = await fixture(t)
  await seed()
  let suspendedAt = 0
  const runner = new TidyUpRunner({ memory, projects: () => [PROJECT], setting, chats: async () => chats,
    run: async () => { suspendedAt = now(); advance(60_000); throw new Error('stream reset') },
    awake: () => true, sleptSince: at => suspendedAt >= at, now })
  advance(DAY - 6 * 60 * 60 * 1000) // 2026-12-16 04:00, inside the night's window
  await runner.tick(); await settled(runner)
  const runs = (await runner.state(PROJECT)).runs
  assert.equal(runs.at(-1).error, TIDY_UP_FAILURES.asleep)
})

test('a busy project is skipped by the schedule and refuses tidy now', async t => {
  const { memory, seed, now, advance } = await fixture(t)
  await seed()
  let busy = true
  let calls = 0
  const runner = new TidyUpRunner({ memory, projects: () => [PROJECT], setting, chats: async () => chats,
    run: async () => { calls += 1; return 'MEMORY.md unchanged' }, awake: () => true, busy: () => busy, now })
  advance(DAY - 6 * 60 * 60 * 1000)
  await runner.tick(); await settled(runner)
  assert.equal(calls, 0)
  assert.deepEqual(await runner.tidyNow(PROJECT), { refused: 'busy' })
  busy = false
  await runner.tick(); await settled(runner)
  assert.equal(calls, 1)
})

test('close cuts off the run in flight as unfinished and starts nothing after', async t => {
  const { memory, seed, now } = await fixture(t)
  await seed()
  let calls = 0
  const runner = new TidyUpRunner({ memory, projects: () => [PROJECT], setting, chats: async () => chats,
    run: (_prompt, signal) => { calls += 1; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) },
    awake: () => true, now })
  assert.deepEqual(await runner.tidyNow(PROJECT), { started: true })
  for (let i = 0; i < 100 && calls === 0; i += 1) await pause(10)
  await runner.close()
  const runs = (await runner.state(PROJECT)).runs
  assert.equal(runs.at(-1).error, TIDY_UP_FAILURES.unfinished)
  assert.deepEqual(await runner.tidyNow(PROJECT), { refused: 'closing' })
  await runner.tick()
  assert.equal(calls, 1)
})
