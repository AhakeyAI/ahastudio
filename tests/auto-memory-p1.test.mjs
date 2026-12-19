import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { AutoMemory, USER_MEMORY_KEY } from '../dist-electron/project-brain/auto-memory.js'
import { appendJournalLines, journalLines, MemoryJournal, JOURNAL_FIRST_LOOKBACK_MS } from '../dist-electron/project-brain/memory-journal.js'
import { MemoryWatcher } from '../dist-electron/project-brain/memory-watcher.js'
import { MemoryTurnEnd, SYSTEM_TURN_SOURCE, turnReaches } from '../dist-electron/project-brain/memory-turn-end.js'
import { nodeMemoryFilesystem } from '../dist-electron/project-brain/memory-fs.js'
import { swarmSessionClose, workstreamTaskClose } from '../dist-electron/memory-journal-host.js'
import { availableToollessCli, toollessPiArgs, TOOLLESS_CLIS } from '../dist-electron/shared/toolless-cli.js'
import { normalizeMemoryTidyUp } from '../dist-electron/orchestration/orchestration-settings.js'
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js'
import { memoryProfile } from './helpers/memory-profile.mjs'

const PROJECT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const DAY = 24 * 60 * 60 * 1000

async function until(read, timeout = 5_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(25)
  }
  assert.fail('expected state did not appear')
}

async function waitForDarwinWatch(folder, events) {
  if (process.platform !== 'darwin') return
  const probe = join(folder, '.watch-ready')
  const before = events.length
  const deadline = Date.now() + 5_000
  while (events.length === before && Date.now() < deadline) {
    writeFileSync(probe, String(Date.now()))
    await delay(50)
  }
  assert.ok(events.length > before, 'watcher did not become ready')
  await delay(150)
}

async function fixture(t, lines, options = {}) {
  const { root, database } = await memoryProfile(t, 'aha-mem-p1-')
  const memory = new AutoMemory(root, { database, now: () => Date.parse('2026-12-15T10:00:00'), ...options })
  t.after(async () => { await memory.record.historySettled() })
  const file = memory.paths(PROJECT).file
  const seed = async () => {
    await memory.ensure(PROJECT)
    const text = `# MEMORY\n\n${lines.join('\n')}\n`
    writeFileSync(file, text)
    // What a launch read: the record now knows the file.
    memory.noteOutside(PROJECT, text)
    return text
  }
  return { root, memory, file, seed }
}

// P1-1 journal ------------------------------------------------------------------------------------

test('journal lines name the close by date and ref, with PRs by number and no field-splitting text', () => {
  const closedAt = Date.parse('2026-12-03T09:00:00')
  assert.deepEqual(journalLines({ ref: 'ws_a/TASK-3', title: 'Fix | the\nlogin', status: 'done', closedAt, cwd: '/r' }),
    ['- 2026-12-03 | ws_a/TASK-3 | done | Fix / the login'])
  assert.deepEqual(journalLines({
    ref: 'ws_a/TASK-4', title: 'Ship', status: 'done', closedAt, cwd: '/r', where: 'Release',
    prs: ['https://github.com/o/a/pull/7', 'https://github.com/o/b/pull/7', 'https://github.com/o/a/pull/9', 'https://example.com/x'],
  }), [
    '- 2026-12-03 | ws_a/TASK-4 | done | PR o/a#7 | Ship | Release',
    '- 2026-12-03 | ws_a/TASK-4 | done | PR o/b#7 | Ship | Release',
    '- 2026-12-03 | ws_a/TASK-4 | done | PR #9 | Ship | Release',
  ])
})

test('a close is journaled once per date, a reopened close again, and a once-close only once', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'aha-journal-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const close = { ref: 'ws_a/TASK-1', title: 'A', status: 'done', closedAt: Date.parse('2026-12-03T09:00:00'), cwd: '/r' }
  assert.equal(await appendJournalLines(nodeMemoryFilesystem, folder, journalLines(close)), 1)
  assert.equal(await appendJournalLines(nodeMemoryFilesystem, folder, journalLines({ ...close, title: 'A renamed' })), 0)
  assert.equal(await appendJournalLines(nodeMemoryFilesystem, folder, journalLines({ ...close, closedAt: close.closedAt + DAY })), 1)
  const swarm = { ref: 'swarm sw_1', title: 'S', status: 'completed', closedAt: close.closedAt, cwd: '/r', once: true }
  assert.equal(await appendJournalLines(nodeMemoryFilesystem, folder, journalLines(swarm), true), 1)
  assert.equal(await appendJournalLines(nodeMemoryFilesystem, folder, journalLines({ ...swarm, closedAt: close.closedAt + DAY }), true), 0)
  const text = readFileSync(join(folder, 'memory', 'journal', '2026-12.md'), 'utf8')
  assert.equal(text, '# Journal 2026-12\n- 2026-12-03 | ws_a/TASK-1 | done | A\n- 2026-12-04 | ws_a/TASK-1 | done | A\n- 2026-12-03 | swarm sw_1 | completed | S\n')
})

test('the journal runtime writes into the bound memory, once per close, and catches up from its watermark', async t => {
  const { root, database } = await memoryProfile(t, 'aha-journal-rt-')
  let now = Date.parse('2026-12-15T10:00:00')
  const changed = []
  const make = () => new MemoryJournal({
    fs: nodeMemoryFilesystem,
    memoryOf: async cwd => (cwd === '/repo' ? { key: PROJECT, folder: join(root, 'auto') } : null),
    changed: key => changed.push(key),
    database,
    now: () => now,
  })
  const journal = make()
  const file = join(root, 'auto', 'memory', 'journal', '2026-12.md')
  const close = (n, at, cwd = '/repo') => ({ ref: `ws_a/TASK-${n}`, title: `T${n}`, status: 'done', closedAt: at, cwd })
  // First pass: a day back only.
  await journal.catchUp([close(1, now - JOURNAL_FIRST_LOOKBACK_MS - 1), close(2, now - 1000), close(3, now - 500, '/not-git')])
  assert.deepEqual(readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith('- ')), ['- 2026-12-15 | ws_a/TASK-2 | done | T2'])
  assert.deepEqual(changed, [PROJECT])
  await journal.note(close(2, now - 1000))
  assert.equal(changed.length, 1)
  now += 60_000
  await journal.note(close(4, now))
  assert.equal(await database.readJournal(), now)
  assert.equal(existsSync(join(root, 'journal-state.json')), false)
  // A restart sees only what closed after the last finished write.
  now += 60_000
  await make().catchUp([close(4, now - 60_000), close(5, now - 10)])
  assert.deepEqual(readFileSync(file, 'utf8').split('\n').filter(l => l.startsWith('- ')).map(l => l.split(' | ')[1]),
    ['ws_a/TASK-2', 'ws_a/TASK-4', 'ws_a/TASK-5'])
})

test('a failed catch-up read prevents later notes from advancing the journal past an unseen close', async t => {
  const { root, database } = await memoryProfile(t, 'aha-journal-retry-')
  const now = Date.parse('2026-12-15T10:00:00')
  const close = n => ({ ref: `ws_a/TASK-${n}`, title: 'done', status: 'done', closedAt: now - 3000 + n, cwd: '/repo' })
  await database.saveJournal(now - 4000)
  const journal = new MemoryJournal({
    fs: nodeMemoryFilesystem, database,
    memoryOf: async () => ({ key: PROJECT, folder: root }), changed: () => {}, now: () => now,
  })
  const read = database.readJournal
  database.readJournal = async () => { throw new Error('simulated unavailable watermark') }
  try { await journal.catchUp([close(1)]) } finally { database.readJournal = read }
  await journal.note(close(2))
  assert.equal(await read(), now - 4000)
  await journal.catchUp([close(1), close(2)])
  assert.equal(await read(), now)
  const file = readFileSync(join(root, 'memory', 'journal', '2026-12.md'), 'utf8')
  assert.deepEqual(file.match(/TASK-\d/g).sort(), ['TASK-1', 'TASK-2'])
})

test('task and Swarm closes map to their repository checkout', () => {
  const ws = { id: 'ws_1', title: 'Billing', isDefault: false, primaryRepoId: 'r1',
    repos: [{ repoId: 'r1', rootPath: '/repo1' }, { repoId: 'r2', rootPath: '/repo2' }] }
  const task = { id: 'TASK-2', title: 'Pay', status: 'done', completedAt: '2026-12-03T09:00:00.000Z', repoId: 'r2', deletedAt: null,
    links: [{ kind: 'pr', prUrl: 'https://github.com/o/r/pull/12' }, { kind: 'url', url: 'https://x' }] }
  assert.deepEqual(workstreamTaskClose(ws, task), {
    ref: 'ws_1/TASK-2', title: 'Pay', status: 'done', closedAt: Date.parse(task.completedAt), prs: ['https://github.com/o/r/pull/12'], where: 'Billing', cwd: '/repo2',
  })
  assert.equal(workstreamTaskClose(ws, { ...task, repoId: null }).cwd, '/repo1')
  assert.equal(workstreamTaskClose(ws, { ...task, status: 'in_review', completedAt: null }), null)
  assert.equal(workstreamTaskClose(ws, { ...task, deletedAt: '2026-12-04T00:00:00.000Z' }), null)
  assert.equal(workstreamTaskClose({ ...ws, primaryRepoId: null }, { ...task, repoId: null }), null)
  assert.equal('where' in workstreamTaskClose({ ...ws, isDefault: true }, task), false)
  const swarm = { id: 'sw_1', title: 'Team', phase: 'completed', repoRootPath: '/repo1', updatedAt: '2026-12-05T00:00:00.000Z' }
  assert.equal(swarmSessionClose(swarm).once, true)
  assert.equal(swarmSessionClose({ ...swarm, phase: 'executing' }), null)
})

// P1-2 outside edits ------------------------------------------------------------------------------

test('an edit made outside lands in History as the person\'s and refreshes the panel', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: first'])
  const text = await seed()
  const changed = []
  const watcher = new MemoryWatcher({ memory, userKey: USER_MEMORY_KEY, keys: () => [PROJECT], changed: key => changed.push(key), debounceMs: 30 })
  t.after(() => watcher.close())
  watcher.refresh()
  assert.deepEqual(watcher.watching(), [PROJECT])
  await waitForDarwinWatch(memory.paths(PROJECT).folder, changed)
  const before = changed.length
  writeFileSync(file, `${text}- 2026-12-15 Fact: from my editor\n`)
  const rows = await until(async () => {
    const list = await memory.history(PROJECT)
    return list.some(row => row.by.kind === 'person' && row.change.added.some(l => l.line.includes('from my editor'))) && list
  })
  assert.equal(rows.filter(row => row.by.kind === 'person').length, 1)
  await until(() => changed.length >= before + 2)
  // memory/ files refresh the panel too.
  mkdirSync(join(memory.paths(PROJECT).folder, 'memory'), { recursive: true })
  const seen = changed.length
  writeFileSync(join(memory.paths(PROJECT).folder, 'memory', 'deploy.md'), '# deploy\n- 2026-12-15 Fact: x\n')
  await until(() => changed.length > seen)
})

test('an outside change made during a running turn waits for it; one made before the turn does not', async t => {
  let turnAt = null
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: first'], { turnSince: () => turnAt })
  const text = await seed()
  const changed = []
  const watcher = new MemoryWatcher({ memory, userKey: USER_MEMORY_KEY, keys: () => [PROJECT], changed: key => changed.push(key), debounceMs: 20, retryMs: 40 })
  t.after(() => watcher.close())
  watcher.refresh()
  await waitForDarwinWatch(memory.paths(PROJECT).folder, changed)
  turnAt = Date.now() - 50
  writeFileSync(file, `${text}- 2026-12-15 Fact: during the turn\n`)
  await delay(400)
  assert.equal((await memory.history(PROJECT)).length, 0)
  turnAt = null
  await until(async () => (await memory.history(PROJECT)).some(row => row.by.kind === 'person'))

  // Changed while the app was closed, before any turn: recorded at once although a turn now runs.
  const later = readFileSync(file, 'utf8') + '- 2026-12-15 Fact: while closed\n'
  writeFileSync(file, later)
  const past = new Date(Date.now() - 60_000)
  utimesSync(file, past, past)
  turnAt = Date.now()
  const made = memory.noteOutside(PROJECT, later)
  assert.notEqual(made, false)
  await made
  await memory.record.historySettled()
  assert.ok((await memory.history(PROJECT)).some(row => row.change.added.some(l => l.line.includes('while closed'))))
})

test('the user layer is watched as one file in the memory root', async t => {
  const { memory } = await fixture(t, [])
  await memory.ensure(USER_MEMORY_KEY)
  const changed = []
  const watcher = new MemoryWatcher({ memory, userKey: USER_MEMORY_KEY, keys: () => [USER_MEMORY_KEY], changed: key => changed.push(key), debounceMs: 20 })
  t.after(() => watcher.close())
  watcher.refresh()
  // macOS FSEvents may still report ensure()'s write from just before the watch began.
  await delay(250)
  const settled = changed.length
  writeFileSync(join(memory.paths(USER_MEMORY_KEY).folder, '..', 'projects.json'), '{}')
  await delay(250)
  assert.equal(changed.length, settled)
  writeFileSync(memory.paths(USER_MEMORY_KEY).file, '# USER_MEMORY\n\n- Prefers: short answers\n')
  await until(() => changed.includes(USER_MEMORY_KEY))
})

// P1-4 turn end -----------------------------------------------------------------------------------

function turnEnd(memory, { versionAtStart } = {}) {
  const changed = []
  const self = []
  const end = new MemoryTurnEnd({
    memory,
    keyOf: () => PROJECT,
    versionAtStart: (_id, key) => versionAtStart?.(key),
    selfChanged: (id, key, change) => self.push({ id, key, change }),
    changed: key => changed.push(key),
    now: () => Date.parse('2026-12-15T10:00:00'),
  })
  return { end, changed, self }
}

const editTurn = (memory, origin = 'person', prompt = 'tidy the notes') => ({
  origin, prompt, items: [{ kind: 'message', text: 'ok' }, { kind: 'command', command: `python edit.py "${memory.paths(PROJECT).file}"`, output: '' }],
})

test('a turn that rewrote MEMORY.md itself gets lost facts put back and its own lines attributed to it', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: keep me', '- 2026-01-02 Fact: other'])
  await seed()
  writeFileSync(file, '# MEMORY\n\n- 2026-01-02 Fact: other\n- 2026-12-15 Fact: new by agent\n')
  const { end, changed, self } = turnEnd(memory)
  await end.end('s1', editTurn(memory))
  const text = readFileSync(file, 'utf8')
  assert.match(text, /Fact: keep me/)
  assert.match(text, /- 2026-12-15 Fact: new by agent\n/)
  await memory.record.historySettled()
  const rows = await memory.history(PROJECT)
  const chat = rows.find(row => row.by.kind === 'chat')
  assert.deepEqual(chat.by, { kind: 'chat', sessionId: 's1', source: null })
  assert.deepEqual(chat.change.added.map(l => l.line), ['- 2026-12-15 Fact: new by agent'])
  const kept = rows.find(row => row.by.kind === 'kept')
  assert.deepEqual(kept.change.added.map(l => l.line), ['- 2026-01-01 Fact: keep me'])
  assert.equal(memory.record.text(PROJECT), text)
  assert.deepEqual(changed, [PROJECT])
  // Facts put back are news to it, so its next turn is told them.
  assert.equal(self.length, 0)
})

test('a system turn\'s new lines carry their source', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: a'])
  const text = await seed()
  writeFileSync(file, `${text}- 2026-12-15 Fact: from a wake\n`)
  const { end, self } = turnEnd(memory)
  await end.end('s1', editTurn(memory, 'system', 'members reported'))
  assert.match(readFileSync(file, 'utf8'), new RegExp(`Fact: from a wake · from: ${SYSTEM_TURN_SOURCE}`))
  await memory.record.historySettled()
  assert.equal((await memory.history(PROJECT)).find(row => row.by.kind === 'chat').by.source, SYSTEM_TURN_SOURCE)
  assert.equal(self.length, 1)
})

test('a turn that never reached the file leaves the person\'s outside edit alone', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: dropped by me', '- 2026-01-02 Fact: b'])
  await seed()
  writeFileSync(file, '# MEMORY\n\n- 2026-01-02 Fact: b\n')
  const { end, changed } = turnEnd(memory)
  await end.end('s1', { origin: 'person', prompt: 'hi', items: [{ kind: 'message', text: memory.paths(PROJECT).file }, { kind: 'command', command: 'npm test' }] })
  assert.doesNotMatch(readFileSync(file, 'utf8'), /dropped by me/)
  assert.equal((await memory.history(PROJECT)).length, 0)
  assert.deepEqual(changed, [])
  assert.equal(turnReaches([{ kind: 'tool_call', args: `{"path":"C:\\\\x\\\\${PROJECT.toUpperCase()}\\\\auto"}` }], [PROJECT]), true)
})

test('a line taken out since the turn began, or moved out by a tidy-up, stays out when the turn rewrites it back', async t => {
  const { memory, file, seed } = await fixture(t, ['- 2026-01-01 Fact: a', '- 2026-01-02 Fact: removed by me', '- 2026-01-03 Fact: old status'])
  const stale = await seed()
  await memory.record.change(PROJECT, file, { kind: 'tidy-up' }, current => ({ added: [], removed: [{ line: '- 2026-01-03 Fact: old status', after: null }] }))
  const start = memory.record.version(PROJECT)
  await memory.forget(PROJECT, 'Fact: removed by me', { kind: 'person' })
  // The agent writes back its copy from before both changes, plus one line of its own.
  writeFileSync(file, `${stale}- 2026-12-15 Fact: mine\n`)
  const { end } = turnEnd(memory, { versionAtStart: () => start })
  await end.end('s1', editTurn(memory))
  const text = readFileSync(file, 'utf8')
  assert.doesNotMatch(text, /removed by me/)
  assert.doesNotMatch(text, /old status/)
  assert.match(text, /Fact: mine/)
  assert.match(readFileSync(join(memory.paths(PROJECT).folder, 'memory', 'archive.md'), 'utf8'), /Fact: old status · kept out/)
})

test('the session manager reports each ended turn with its items before the next queued message starts', async t => {
  const order = []
  let events
  const driver = {
    provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only', 'full-auto'] },
    alive: true, busy: false, closing: false, sessionId: null, latestTurnKey: null,
    async open() { driver.sessionId = 'pi-thread'; return driver.sessionId },
    async startTurn({ turnKey, prompt }) {
      order.push(`start:${prompt}`)
      setImmediate(() => {
        events.onTimeline(turnKey, { type: 'item', item: { id: `c-${order.length}`, kind: 'command', status: 'completed', command: `edit ${PROJECT}`, output: '' } })
        events.onTurnCompleted(turnKey, { turnId: `t-${order.length}`, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null })
      })
      return { status: 'accepted' }
    },
    async interrupt() { return false }, async waitForIdle() { return true }, read() { return null },
    redactText: text => text, async close() { driver.alive = false; driver.closing = true },
  }
  const ended = []
  const manager = new AgentSessionManager({
    launch: (_id, _cwd, handlers) => { events = handlers; return driver },
    onTurnEnded: (sessionId, turn) => { order.push(`end:${turn.prompt}`); ended.push({ sessionId, turn }) },
  })
  t.after(() => manager.dispose())
  const session = await manager.create({ cwd: process.cwd(), provider: 'pi', policy: 'read-only' })
  assert.equal((await manager.send(session.id, { text: 'first' })).status, 'accepted')
  await manager.enqueue(session.id, { text: 'second' })
  await until(() => ended.length === 2)
  assert.deepEqual(order.filter(step => /first|second/.test(step)).map(step => step.split(':')[0]), ['start', 'end', 'start', 'end'])
  assert.equal(ended[0].sessionId, session.id)
  assert.equal(ended[0].turn.origin, 'person')
  assert.ok(turnReaches(ended[0].turn.items, [PROJECT]))
})

// P1-3 tool-less CLIs -----------------------------------------------------------------------------

test('Pi joins the tool-less CLIs with every tool and discovered instruction source turned off', () => {
  assert.deepEqual(TOOLLESS_CLIS, ['codex', 'claude', 'pi'])
  const args = toollessPiArgs()
  for (const flag of ['-p', '--no-tools', '--no-mcp', '--no-extensions', '--no-skills', '--no-context-files', '--no-session']) assert.ok(args.includes(flag), flag)
  assert.ok(!args.some(arg => /^(--tools|-t|--approve|-a)$/.test(arg)))
  assert.equal(normalizeMemoryTidyUp({ cli: 'pi' }).cli, 'pi')
  assert.equal(normalizeMemoryTidyUp({ cli: 'grok' }).cli, undefined)
  const found = availableToollessCli('pi')
  assert.ok(found === null || TOOLLESS_CLIS.includes(found))
})
