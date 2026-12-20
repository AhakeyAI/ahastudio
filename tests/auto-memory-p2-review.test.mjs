import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js'
import { applyMemoryChange, chainedBelow, memoryAddAnchor, MEMORY_SEED_INTRO } from '../dist-electron/project-brain/memory-lines.js'
import { checkTidyUpOps, memorySnapshot, TIDY_UP_KEEP_SKIP } from '../dist-electron/project-brain/tidy-up-ops.js'
import { tidyUpFormat } from '../dist-electron/project-brain/tidy-up-apply.js'
import { MemoryTurnEnd, readOnlyCommand, turnReaches } from '../dist-electron/project-brain/memory-turn-end.js'
import { MemorySalvage } from '../dist-electron/project-brain/memory-salvage-store.js'
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js'
import { memoryProfile } from './helpers/memory-profile.mjs'

const PROJECT = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

async function until(read, timeout = 5_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await delay(15)
  }
  assert.fail('expected state did not appear')
}

async function fixture(t) {
  const { root, database } = await memoryProfile(t, 'aha-mem-review-')
  const memory = new AutoMemory(root, { database, now: () => Date.parse('2026-12-15T10:00:00') })
  t.after(async () => { await memory.record.historySettled() })
  const file = memory.paths(PROJECT).file
  const seed = async text => {
    await memory.ensure(PROJECT)
    writeFileSync(file, text)
    memory.noteOutside(PROJECT, text)
    return text
  }
  return { memory, file, seed }
}

// 1. The ops stage keeps what the status move kept ------------------------------------------------

test('ops never touch a line the salvage exemption keeps, and the prompt marks it keep', async t => {
  const { memory, file, seed } = await fixture(t)
  const filler = Array.from({ length: 130 }, (_, i) => `- 2026-01-01 Fact: filler ${i}`)
  const decision = '- 2026-03-02 Dana picked TASK-12 path, in_progress'
  const text = await seed(`# MEMORY\n\n${[...filler, '- 2026-03-01 PR #4417 waiting on review round 2', decision].join('\n')}\n`)
  const exempt = line => line.includes('Dana picked')
  const format = tidyUpFormat({ memory: text, files: [], chats: [], today: '2026-12-15', exempt })
  assert.equal(format.mode, 'ops')
  const ref = new RegExp(`(L\\d+#[0-9a-f]{4}) ${decision.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}  \\[keep: the person's own line\\]`).exec(format.prompt)?.[1]
  assert.ok(ref, 'the exempt line is marked keep in the prompt')
  const fillerRef = /(L\d+#[0-9a-f]{4}) - 2026-01-01 Fact: filler 0\n/.exec(format.prompt)[1]
  const paths = memory.paths(PROJECT)
  const outcome = await format.apply({ record: memory.record, fs: memory.fs }, {
    key: PROJECT, folder: paths.folder, file,
    reply: JSON.stringify([{ op: 'retire', line: ref, reason: 'done' }, { op: 'retire', line: fillerRef, reason: 'stale' }]),
  })
  assert.ok(!('error' in outcome), JSON.stringify(outcome))
  assert.equal(outcome.opsFailed, undefined)
  assert.ok(outcome.skipped.some(why => why.endsWith(TIDY_UP_KEEP_SKIP)))
  const after = readFileSync(file, 'utf8')
  assert.ok(after.includes(decision))
  assert.ok(!after.includes('Fact: filler 0\n'))
  assert.ok(!after.includes('PR #4417'))
  // A demote range over it moves the rest and leaves it.
  const small = `# MEMORY\n\n- 2026-01-01 Fact: a\n${decision}\n- 2026-01-02 Fact: b\n`
  const snap = memorySnapshot(small)
  const { plan, skipped } = checkTidyUpOps(small, [{ op: 'demote', range: [snap[0].ref, snap[2].ref], topic: 'old' }], exempt)
  assert.deepEqual(plan.change.removed.map(l => l.line), ['- 2026-01-01 Fact: a', '- 2026-01-02 Fact: b'])
  assert.deepEqual(skipped, [])
  assert.deepEqual(checkTidyUpOps(small, [{ op: 'retire', line: snap[1].ref, reason: 'done' }]).plan.change.removed.length, 1)
})

// 2. The next turn reads memory after the last turn's end -----------------------------------------

function pausedDriver(order) {
  let events
  const driver = {
    provider: 'pi', capabilities: { resume: true, steer: true, policies: ['read-only', 'full-auto'] },
    alive: true, busy: false, closing: false, sessionId: null, latestTurnKey: null,
    async open() { driver.sessionId = 'pi-thread'; return driver.sessionId },
    async startTurn({ turnKey, prompt }) {
      order.push(`start:${prompt.trim()}`)
      setImmediate(() => events.onTurnCompleted(turnKey, { turnId: `t-${order.length}`, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null }))
      return { status: 'accepted' }
    },
    async interrupt() { return false }, async waitForIdle() { return true }, read() { return null },
    redactText: text => text, async close() { driver.alive = false; driver.closing = true },
  }
  return { driver, bind: handlers => { events = handlers } }
}

test('a queued turn waits for the last turn end before it hears memory, and a stuck one only up to the bound', async t => {
  for (const stuck of [false, true]) {
    const order = []
    const { driver, bind } = pausedDriver(order)
    const brainPrompt = Object.assign(async () => '', { correction: () => { order.push('correction'); return undefined } })
    const manager = new AgentSessionManager({
      launch: (_id, _cwd, handlers) => { bind(handlers); return driver },
      brainPrompt,
      turnEndWaitMs: 300,
      onTurnEnded: (_id, turn) => {
        if (turn.prompt !== 'first') return null
        return stuck ? new Promise(() => {}) : delay(80).then(() => { order.push('turn-end done') })
      },
    })
    t.after(() => manager.dispose())
    const session = await manager.create({ cwd: process.cwd(), provider: 'pi', policy: 'read-only' })
    assert.equal((await manager.send(session.id, { text: 'first' })).status, 'accepted')
    await manager.enqueue(session.id, { text: 'second' })
    const started = Date.now()
    await until(() => order.includes('start:second'))
    if (stuck) {
      assert.ok(Date.now() - started >= 250, 'waited for the bound')
      assert.ok(!order.includes('turn-end done'))
    } else {
      assert.ok(order.indexOf('turn-end done') < order.indexOf('correction'), order.join(' > '))
    }
    assert.ok(order.indexOf('correction') < order.indexOf('start:second'))
  }
})

// 3. Lines put back go under the heading, newest-first order kept ---------------------------------

test('salvage restores and import retries land below the heading and intro, above the first fact, in order', async t => {
  assert.equal(memoryAddAnchor('# MEMORY\n\nintro\n\n- 2026-01-01 Fact: a\n'), 'intro')
  assert.equal(memoryAddAnchor('- 2026-01-01 Fact: a\n'), null)
  assert.equal(memoryAddAnchor('# MEMORY\n\nintro\n'), 'intro')
  const merged = applyMemoryChange('# MEMORY\n\nintro\n\n- 2026-01-01 Fact: a\n',
    { added: chainedBelow('# MEMORY\n\nintro\n\n- 2026-01-01 Fact: a\n', ['- one', '- two']), removed: [] })
  assert.deepEqual(merged.split('\n'), ['# MEMORY', '', 'intro', '- one', '- two', '', '- 2026-01-01 Fact: a', ''])

  const { memory, file, seed } = await fixture(t)
  await seed(`# MEMORY\n\n${MEMORY_SEED_INTRO}\n\n- 2026-01-01 Fact: x\n`)
  const salvage = new MemorySalvage({ memory, ownerNames: async () => ['Dana'], now: () => Date.parse('2026-12-15T10:00:00') })
  const moved = ['- 2026-03-01 Dana picked CSV for TASK-12, in_progress', '- 2026-03-02 Dana picked TASK-7 path, waiting']
  await salvage.recordMoved(PROJECT, '2026-12', moved)
  await salvage.tick([PROJECT])
  const view = await salvage.view(PROJECT)
  const answering = salvage.answer(PROJECT, view.id, 'all')
  // A quit waits for an answer in flight.
  await salvage.settled()
  assert.deepEqual(await answering, { kept: 2, already: 0, declined: 0, unrestorable: 0 })
  const lines = readFileSync(file, 'utf8').split('\n')
  assert.deepEqual(lines.slice(0, 5), ['# MEMORY', '', MEMORY_SEED_INTRO, moved[0], moved[1]])
  assert.ok(lines.indexOf('- 2026-01-01 Fact: x') > 4)
})

// 4. Reading the memory file is not reaching it ---------------------------------------------------

test('a turn that only read the memory file does not count as reaching it', async t => {
  const file = `C:\\Users\\me\\AppData\\Roaming\\AhaStudio\\project-brain\\${PROJECT}\\auto\\MEMORY.md`
  const reads = [
    { kind: 'command', command: `cat "${file}"` },
    { kind: 'command', command: `Get-Content -Raw '${file}'` },
    { kind: 'command', command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Get-Content '${file}'"` },
    { kind: 'command', command: `/bin/bash -lc 'rg -n TASK ${file}'` },
    { kind: 'tool_call', tool: 'Read', toolType: 'tool', args: JSON.stringify({ file_path: file }) },
    { kind: 'approval', tool: 'Read', input: file },
  ]
  for (const item of reads) assert.equal(turnReaches([item], [PROJECT]), false, JSON.stringify(item))
  const writes = [
    { kind: 'command', command: `cat note.md > "${file}"` },
    { kind: 'command', command: `sed -i 's/a/b/' ${file}` },
    { kind: 'command', command: `type nul >> ${file}` },
    { kind: 'command', command: `python edit.py "${file}"` },
    { kind: 'command', command: `bash -lc "cat ${file} | tee ${file}.bak"` },
    { kind: 'tool_call', tool: 'Edit', toolType: 'tool', args: JSON.stringify({ file_path: file }) },
    { kind: 'file_change', files: [{ path: file }] },
    { kind: 'approval', tool: 'Bash', input: `echo x >> ${file}` },
  ]
  for (const item of writes) assert.equal(turnReaches([item], [PROJECT]), true, JSON.stringify(item))
  assert.equal(readOnlyCommand('ls'), true)
  assert.equal(readOnlyCommand(''), false)

  // The person's outside edit during a turn that only read the file is left alone.
  const { memory, file: real, seed } = await fixture(t)
  await seed('# MEMORY\n\n- 2026-01-01 Fact: dropped by me\n- 2026-01-02 Fact: b\n')
  writeFileSync(real, '# MEMORY\n\n- 2026-01-02 Fact: b\n')
  const end = new MemoryTurnEnd({ memory, keyOf: () => PROJECT, versionAtStart: () => undefined, selfChanged: () => {}, changed: () => {} })
  assert.equal(end.end('s1', { origin: 'person', prompt: 'look', items: [{ kind: 'command', command: `cat "${real}"` }] }), null)
  assert.doesNotMatch(readFileSync(real, 'utf8'), /dropped by me/)
})
