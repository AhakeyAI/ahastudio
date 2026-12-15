// Synthetic snapshots only. Report real cold loads, in-memory ranking, durable writes,
// panel overview refresh near the pending limit (v2), and BrainPropose description byte sizes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrainCommands } from '../dist-electron/project-brain/commands.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { BrainStore, changeFingerprint } from '../dist-electron/project-brain/store.js'
import { MemoryIndex, formatIndex } from '../dist-electron/project-brain/retrieval.js'
import { brainProposeDefinition } from '../dist-electron/project-brain-mcp.js'

function stats(times) {
  times.sort((a, b) => a - b)
  const at = q => Number(times[Math.min(times.length - 1, Math.floor((times.length - 1) * q))].toFixed(2))
  return { p50: at(0.5), p95: at(0.95) }
}

function measure(fn, samples) {
  const times = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    fn(i)
    times.push(performance.now() - start)
  }
  return stats(times)
}

async function measureAsync(fn, samples) {
  const times = []
  for (let i = 0; i < samples; i++) {
    const start = performance.now()
    await fn(i)
    times.push(performance.now() - start)
  }
  return stats(times)
}

function confirmedEntries(count) {
  const entries = []
  const ids = []
  for (let i = 0; i < count; i++) {
    const id = randomUUID()
    ids.push(id)
    const base = {
      id, kind: 'decision', title: '导出方案 TASK-' + i, body: '使用独立目录防止并发覆盖。',
      tags: ['导出', 'TASK-' + i], scope: {}, evidenceRefs: [], sourceType: 'person', sourceId: 'test',
      proposedBy: 'person', hardConstraint: false, alwaysOn: false, priority: 0, createdAt: 1,
    }
    entries.push(
      { ...base, revision: 1, status: 'superseded', revisedAt: 1 },
      { ...base, revision: 2, supersedes: 1, status: 'confirmed', revisedAt: 2, confirmedAt: 2, confirmationRef: randomUUID() },
    )
  }
  return { entries, ids }
}

function benchmarkV1(count) {
  const root = mkdtempSync(join(tmpdir(), 'aha-brain-bench-'))
  const projectId = randomUUID()
  try {
    mkdirSync(join(root, projectId))
    const { entries } = confirmedEntries(count)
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
      assert.ok(text.includes(active[i].id.slice(0, 8)) && Buffer.byteLength(text) <= 1024)
    }, 51)
    const editMs = measure(i => {
      store.change({ origin: 'person', role: 'direct', projectId, sessionId: 'fixture', submittedAt: ++now },
        { action: 'edit', id: active[i].id, revision: 2, body: '修订后的理由' })
    }, 5)
    assert.equal(open().history(active[4].id).at(-1).body, '修订后的理由')
    console.log({ schema: 1, count, pending: 0, bytes: Buffer.byteLength(snapshot), loadMs, buildMs, rankMs, editMs })
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }) }
}

// Stage A/B §10.3: v2 snapshot near the 500-pending cap (240 pending entries + 240 pending change proposals).
async function benchmarkV2NearPendingLimit(count, pendingEntries = 240, pendingChanges = 240) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-brain-bench-v2-'))
  const root = join(dir, 'brain')
  const cwd = join(dir, 'repo')
  mkdirSync(root)
  mkdirSync(cwd)
  try {
    const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim()
    git('init', '-q')
    writeFileSync(join(cwd, 'a.ts'), 'export const ok = true\n')
    git('add', 'a.ts')
    git('-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=.disabled-hooks', 'commit', '-qm', 'init')

    let now = 100
    const projects = new BrainProjects(root, { secrets: () => [], clock: () => ++now, changes: true })
    const registered = await projects.open(cwd)
    const projectId = registered.id

    const { entries, ids } = confirmedEntries(count)
    for (let i = 0; i < pendingEntries; i++) {
      entries.push({
        id: randomUUID(), revision: 1, status: 'pending', kind: 'experience',
        title: '待审候选 CAND-' + i, body: '仅本人审核可见，不得出现在检索索引中。',
        tags: ['待审'], scope: {}, evidenceRefs: [], sourceType: 'agent', sourceId: '对话模型',
        proposedBy: 'agent:bench:' + Math.floor(i / 4), hardConstraint: false, alwaysOn: false, priority: 0,
        createdAt: 5, revisedAt: 5,
      })
    }
    const proposals = []
    for (let i = 0; i < pendingChanges; i++) {
      const targetId = ids[i % ids.length]
      const patch = { body: '按项目和任务同时隔离目录 · 变更建议 ' + i }
      proposals.push({
        proposalId: randomUUID(), action: 'update', targets: [{ id: targetId, revision: 2 }],
        patch, reason: '并发任务互相覆盖临时文件', basis: 'user_decision',
        proposedBy: 'agent:bench-change:' + Math.floor(i / 4), source: '对话模型',
        fingerprint: changeFingerprint('update', targetId, patch), createdAt: 6, status: 'pending',
      })
    }
    const snapshot = JSON.stringify({
      version: 2, projectId, revision: 2 * count + pendingEntries + pendingChanges, isolated: false, entries, proposals,
    })
    mkdirSync(join(root, projectId), { recursive: true })
    writeFileSync(join(root, projectId, 'brain.json'), snapshot)

    const open = () => new BrainStore(root, projectId, { secrets: () => [], clock: () => ++now, changes: true })
    let store, index
    const loadMs = measure(() => {
      store = open()
      assert.equal(store.count, count + pendingEntries)
      assert.equal(store.changes().length, pendingChanges)
    }, 5)
    const active = store.eligible({})
    assert.equal(active.length, count, 'pending entries must stay out of retrieval')
    const buildMs = measure(() => { index = new MemoryIndex(active) }, 5)
    const rankMs = measure(i => {
      const rows = index.rank('导出 TASK-' + i, '', () => true, 'index')
      const text = formatIndex(rows, { kind: 'first' }, true)
      assert.ok(text.includes(active[i].id.slice(0, 8)) && !text.includes('CAND-') && Buffer.byteLength(text) <= 1024)
    }, 51)
    const proposeChangeMs = measure(i => {
      const targetId = ids[(pendingChanges + i) % ids.length]
      store.proposeChange({
        action: 'update', target: { id: targetId, revision: 2 },
        patch: { body: '新增单条修改建议 ' + i }, reason: '用户明确更新规则', basis: 'user_decision',
      }, { key: 'agent:bench-new:' + i, label: '对话模型' }, 5)
    }, 5)

    // Measure real panel refresh (`BrainCommands.overview`) with a fresh Projects handle on the near-limit v2 file.
    const liveProjects = new BrainProjects(root, { secrets: () => [], clock: () => ++now, changes: true })
    const commands = new BrainCommands(liveProjects, { secrets: () => [], clock: () => ++now, changes: true }, async () => [])
    const session = { role: 'direct', sessionId: 'bench-session', cwd }
    const overviewMs = await measureAsync(async () => {
      const ov = await commands.overview(() => session)
      assert.equal(ov.status, 'ready')
      assert.equal(ov.counts.active, count)
      assert.equal(ov.counts.pending, pendingEntries + pendingChanges + 5)
    }, 5)

    console.log({
      schema: 2, count, pending: pendingEntries + pendingChanges, bytes: Buffer.byteLength(snapshot),
      loadMs, buildMs, rankMs, proposeChangeMs, overviewMs,
    })
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 4 }) }
}

function reportToolBytes() {
  const base = Buffer.byteLength(brainProposeDefinition(false, false).description)
  const matrix = [
    { changes: false, distill: false },
    { changes: true, distill: false },
    { changes: false, distill: true },
    { changes: true, distill: true },
    { changes: true, distill: false, maintenance: true },
    { changes: true, distill: true, maintenance: true },
  ].map(({ changes, distill, maintenance = false }) => {
    const def = brainProposeDefinition(changes, distill, maintenance)
    const descriptionBytes = Buffer.byteLength(def.description)
    const totalSchemaBytes = Buffer.byteLength(JSON.stringify(def))
    return { changes, distill, maintenance, descriptionBytes, deltaFromBase: descriptionBytes - base, totalSchemaBytes }
  })
  console.log('BrainPropose tool bytes:', matrix)
}

// Stage C §10.3: v3 snapshot near the 500-pending cap (240 pending entries + 240 mixed maintenance proposals).
async function benchmarkV3NearPendingLimit(count, pendingEntries = 240, pendingChanges = 240) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-brain-bench-v3-'))
  const root = join(dir, 'brain')
  const cwd = join(dir, 'repo')
  mkdirSync(root)
  mkdirSync(cwd)
  try {
    const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim()
    git('init', '-q')
    writeFileSync(join(cwd, 'a.ts'), 'export const ok = true\n')
    git('add', 'a.ts')
    git('-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=.disabled-hooks', 'commit', '-qm', 'init')
    const head = git('rev-parse', 'HEAD')

    let now = 100
    const projects = new BrainProjects(root, { secrets: () => [], clock: () => ++now, changes: true, maintenance: true })
    const registered = await projects.open(cwd)
    const projectId = registered.id

    const { entries, ids } = confirmedEntries(count)
    for (let i = 0; i < pendingEntries; i++) {
      entries.push({
        id: randomUUID(), revision: 1, status: 'pending', kind: 'experience',
        title: '待审候选 CAND-' + i, body: '仅本人审核可见，不得出现在检索索引中。',
        tags: ['待审'], scope: {}, evidenceRefs: [], sourceType: 'agent', sourceId: '对话模型',
        proposedBy: 'agent:bench:' + Math.floor(i / 4), hardConstraint: false, alwaysOn: false, priority: 0,
        createdAt: 5, revisedAt: 5,
      })
    }
    const proposals = []
    for (let i = 0; i < pendingChanges; i++) {
      const targetId = ids[i % ids.length]
      const kind = i % 3
      const action = kind === 0 ? 'update' : kind === 1 ? 'revoke' : 'rescope'
      const patch = kind === 0
        ? { addEvidence: [{ commit: head, path: 'a.ts', symbol: 'ok' }] }
        : kind === 1
          ? { replacementId: ids[(i + 1) % ids.length], replacementRevision: 2 }
          : { scope: { platform: process.platform } }
      proposals.push({
        proposalId: randomUUID(), action, targets: [{ id: targetId, revision: 2 }],
        patch, reason: 'Stage C 维护建议基准 ' + i, basis: 'user_decision',
        proposedBy: 'agent:bench-maint:' + Math.floor(i / 4), source: '对话模型',
        fingerprint: changeFingerprint(action, targetId, patch), createdAt: 6, status: 'pending',
      })
    }
    const snapshot = JSON.stringify({
      version: 3, projectId, revision: 2 * count + pendingEntries + pendingChanges, isolated: false, entries, proposals,
    })
    mkdirSync(join(root, projectId), { recursive: true })
    writeFileSync(join(root, projectId, 'brain.json'), snapshot)

    const open = () => new BrainStore(root, projectId, { secrets: () => [], clock: () => ++now, changes: true, maintenance: true })
    let store, index
    const loadMs = measure(() => {
      store = open()
      assert.equal(store.count, count + pendingEntries)
      assert.equal(store.changes().length, pendingChanges)
    }, 5)
    const active = store.eligible({})
    assert.equal(active.length, count, 'pending entries must stay out of retrieval')
    const buildMs = measure(() => { index = new MemoryIndex(active) }, 5)
    const rankMs = measure(i => {
      const rows = index.rank('导出 TASK-' + i, '', () => true, 'index')
      const text = formatIndex(rows, { kind: 'first' }, true)
      assert.ok(text.includes(active[i].id.slice(0, 8)) && !text.includes('CAND-') && Buffer.byteLength(text) <= 1024)
    }, 51)
    const proposeMaintMs = measure(i => {
      const targetId = ids[(pendingChanges + i) % ids.length]
      store.proposeChange({
        action: 'rescope', target: { id: targetId, revision: 2 },
        patch: { scope: { platform: process.platform } }, reason: '收窄到当前平台 ' + i, basis: 'user_decision',
      }, { key: 'agent:bench-new:' + i, label: '对话模型' }, 5)
    }, 5)

    const liveProjects = new BrainProjects(root, { secrets: () => [], clock: () => ++now, changes: true, maintenance: true })
    const commands = new BrainCommands(liveProjects, { secrets: () => [], clock: () => ++now, changes: true, maintenance: true }, async () => [])
    const session = { role: 'direct', sessionId: 'bench-session', cwd }
    const overviewMs = await measureAsync(async () => {
      const ov = await commands.overview(() => session)
      assert.equal(ov.status, 'ready')
      assert.equal(ov.counts.active, count)
      assert.equal(ov.counts.pending, pendingEntries + pendingChanges + 5)
    }, 5)

    console.log({
      schema: 3, count, pending: pendingEntries + pendingChanges, bytes: Buffer.byteLength(snapshot),
      loadMs, buildMs, rankMs, proposeMaintMs, overviewMs,
    })
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 4 }) }
}

console.log(process.platform, process.version, 'p50/p95 ms (5 loads/builds/writes/overviews, 51 ranked indexes)')
for (const count of [300, 3000]) benchmarkV1(count)
for (const count of [300, 3000]) await benchmarkV2NearPendingLimit(count)
for (const count of [300, 3000]) await benchmarkV3NearPendingLimit(count)
reportToolBytes()
