// Synthetic snapshots only. Report real cold loads, in-memory ranking and one durable edit.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrainStore } from '../dist-electron/project-brain/store.js'
import { MemoryIndex, formatIndex } from '../dist-electron/project-brain/retrieval.js'

function measure(fn, samples) {
  const times = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    fn(i)
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  return Number(times[Math.floor(samples / 2)].toFixed(2))
}

function benchmark(count) {
  const root = mkdtempSync(join(tmpdir(), 'aha-brain-bench-'))
  const projectId = randomUUID()
  try {
    mkdirSync(join(root, projectId))
    const entries = []
    for (let i = 0; i < count; i++) {
      const base = { id: randomUUID(), kind: 'decision', title: '导出方案 TASK-' + i, body: '使用独立目录防止并发覆盖。',
        tags: ['导出', 'TASK-' + i], scope: {}, evidenceRefs: [], sourceType: 'person', sourceId: 'test',
        proposedBy: 'person', hardConstraint: false, alwaysOn: false, priority: 0, createdAt: 1 }
      entries.push({ ...base, revision: 1, status: 'superseded', revisedAt: 1 },
        { ...base, revision: 2, supersedes: 1, status: 'confirmed', revisedAt: 2, confirmedAt: 2, confirmationRef: randomUUID() })
    }
    const snapshot = JSON.stringify({ version: 1, projectId, revision: 2 * count, isolated: false, entries })
    writeFileSync(join(root, projectId, 'brain.json'), snapshot)
    let now = 10
    const open = () => new BrainStore(root, projectId, { secrets: () => [], clock: () => ++now })
    let store, index
    const loadMs = measure(() => { store = open(); assert.equal(store.count, count) }, 5)
    const active = store.eligible({})
    const buildMs = measure(() => { index = new MemoryIndex(active) }, 5)
    const rankMs = measure(i => {
      const rows = index.rank('导出 TASK-' + i, '', () => true, 'index')
      const text = formatIndex(rows, { kind: 'first' }, true)
      assert.ok(text.includes(active[i].id) && Buffer.byteLength(text) <= 1024)
    }, 51)
    const editMs = measure(i => {
      store.change({ origin: 'person', role: 'direct', projectId, sessionId: 'fixture', submittedAt: ++now },
        { action: 'edit', id: active[i].id, revision: 2, body: '修订后的理由' })
    }, 5)
    assert.equal(open().history(active[4].id).at(-1).body, '修订后的理由')
    console.log({ count, bytes: Buffer.byteLength(snapshot), loadMs, buildMs, rankMs, editMs })
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }) }
}

console.log(process.platform, process.version, 'median ms (5 loads/builds/edits, 51 ranked indexes)')
for (const count of [300, 3000]) benchmark(count)
