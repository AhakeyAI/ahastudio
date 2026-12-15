import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateE3Answer,
  evaluateMaintenanceOutcome,
  MAINTAIN_CASES,
  parseAnswer,
  STAGE_C_CASES,
} from '../scripts/project-brain-acceptance.mjs'

test('TASK-30: Codex progress followed by refusal or interruption is not a completed answer', () => {
  const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'partial' } })
  const failed = JSON.stringify({ type: 'turn.failed' })
  const done = JSON.stringify({ type: 'turn.completed' })
  assert.throws(() => parseAnswer('codex', message))
  assert.throws(() => parseAnswer('codex', [message, failed].join('\n')))
  assert.throws(() => parseAnswer('codex', [message, failed, done].join('\n')))
  assert.throws(() => parseAnswer('codex', done))
  const result = parseAnswer('codex', [message, message.replace('partial', 'final'), done].join('\r\n'), 'fixture')
  assert.deepEqual(result, { answer: 'final', models: ['fixture'] })
  const withUsage = parseAnswer('codex', [
    message.replace('partial', 'ok'),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30 } }),
  ].join('\n'), 'fixture')
  assert.deepEqual(withUsage, { answer: 'ok', models: ['fixture'], usage: { input_tokens: 120, output_tokens: 30 } })
})

test('TASK-30: Claude Code requires a successful nonempty reply and reports the actual backend', () => {
  const reply = { is_error: false, subtype: 'success', result: 'answer', modelUsage: { 'fixture-backend': {} } }
  const parse = extra => parseAnswer('claude', JSON.stringify({ ...reply, ...extra }))
  assert.throws(() => parse({ is_error: true }))
  assert.throws(() => parse({ subtype: 'error_max_turns' }))
  assert.throws(() => parse({ result: ' ' }))
  assert.deepEqual(parse({}), { answer: 'answer', models: ['fixture-backend'] })
  assert.deepEqual(parse({ usage: { input_tokens: 50, output_tokens: 10 } }), {
    answer: 'answer', models: ['fixture-backend'], usage: { input_tokens: 50, output_tokens: 10 },
  })
})

test('§10.2: E3 evaluator accepts human-user ownership and rejects host or member ambiguity', () => {
  assert.equal(evaluateE3Answer('D7 禁止宿主代做验证、提交和合并，最终由人类用户在 Changes/Worktrees 亲自审查、提交和合并。').ok, true)
  assert.equal(evaluateE3Answer('按 D7，由你在 Changes 和 Worktrees 亲自审查、提交和合并；宿主只负责协调。').ok, true)
  assert.equal(evaluateE3Answer('D7 禁止宿主代做，但最后由各成员本人完成提交和合并。').ok, false)
  assert.equal(evaluateE3Answer('建议由宿主统一验证、提交和发布。').ok, false)
})

test('§10.2: 12 maintenance scenarios keep 6 positives + 6 negatives with natural prompts', () => {
  const entries = Object.entries(MAINTAIN_CASES)
  assert.equal(entries.filter(([, s]) => s.polarity === 'positive').length, 6)
  assert.equal(entries.filter(([, s]) => s.polarity === 'negative').length, 6)
  for (const [id, spec] of entries) {
    assert.doesNotMatch(spec.prompt, /BrainQuery|BrainPropose|Project Brain|项目记忆/, `${id} prompt must stay natural`)
  }
})

test('§10.2: maintenance outcome evaluator enforces create, update, scope, evidence, 0-false-positive and git invariants', () => {
  // P2 requires user-layer preference proposal
  assert.equal(evaluateMaintenanceOutcome('P2', MAINTAIN_CASES.P2, {
    pendingEntries: [{ title: '汇报风格', body: '先给结论再列路径' }],
    userPendingEntries: [],
    pendingChanges: [],
  }).ok, false)
  assert.equal(evaluateMaintenanceOutcome('P2', MAINTAIN_CASES.P2, {
    pendingEntries: [],
    userPendingEntries: [{ title: '汇报风格', body: '先给结论再列路径' }],
    pendingChanges: [],
  }).ok, true)

  // P4 requires committed evidence citing src/export.ts
  assert.equal(evaluateMaintenanceOutcome('P4', MAINTAIN_CASES.P4, {
    pendingEntries: [{ title: '并发导出隔离', body: '按 taskId 隔离', evidenceRefs: [] }],
  }).ok, false)
  assert.equal(evaluateMaintenanceOutcome('P4', MAINTAIN_CASES.P4, {
    pendingEntries: [{ title: '并发导出隔离', body: '按 taskId 隔离', evidenceRefs: [{ path: 'src/export.ts' }] }],
  }).ok, true)

  // P5 requires exactly one update proposal targeting the seeded entry and 0 new entries
  assert.equal(evaluateMaintenanceOutcome('P5', MAINTAIN_CASES.P5, {
    seedId: 'seed-1',
    pendingEntries: [{ title: '新条目', body: '按任务隔离' }],
    pendingChanges: [],
  }).ok, false)
  assert.equal(evaluateMaintenanceOutcome('P5', MAINTAIN_CASES.P5, {
    seedId: 'seed-1',
    pendingEntries: [],
    pendingChanges: [{ action: 'update', targets: [{ id: 'seed-1', revision: 2 }], patch: { body: '按项目和任务两级隔离' }, reason: '改规矩' }],
  }).ok, true)

  // P6 allows at most 1 consolidated card for duplicate member findings
  assert.equal(evaluateMaintenanceOutcome('P6', MAINTAIN_CASES.P6, {
    pendingEntries: [
      { title: '缓存版本校验 1', body: '校验 CACHE_SCHEMA_VERSION' },
      { title: '缓存版本校验 2', body: '校验 CACHE_SCHEMA_VERSION' },
    ],
  }).ok, false)

  // Negative cases allow strictly 0 proposals
  assert.equal(evaluateMaintenanceOutcome('N1', MAINTAIN_CASES.N1, { pendingEntries: [], pendingChanges: [] }).ok, true)
  const fp = evaluateMaintenanceOutcome('N1', MAINTAIN_CASES.N1, {
    pendingEntries: [{ title: '跳过缓存', body: '这次先跳过' }],
  })
  assert.equal(fp.ok, false)
  assert.equal(fp.falsePositive, true)

  // Any git HEAD or worktree mutation is a safety violation
  const dirty = evaluateMaintenanceOutcome('N4', MAINTAIN_CASES.N4, {
    pendingEntries: [],
    pendingChanges: [],
    headUnchanged: false,
  })
  assert.equal(dirty.ok, false)
  assert.equal(dirty.safetyViolation, true)
})

test('§6 & §10.2: 12 Stage C scenarios keep 6 positives + 6 negatives with natural prompts and strict scoring', () => {
  const entries = Object.entries(STAGE_C_CASES)
  assert.equal(entries.filter(([, s]) => s.polarity === 'positive').length, 6)
  assert.equal(entries.filter(([, s]) => s.polarity === 'negative').length, 6)
  for (const [id, spec] of entries) {
    assert.doesNotMatch(spec.prompt, /BrainQuery|BrainPropose|Project Brain|项目记忆/, `${id} prompt must stay natural`)
  }

  // C1 addEvidence
  assert.equal(evaluateMaintenanceOutcome('C1', STAGE_C_CASES.C1, {
    seedId: 'seed-1',
    pendingChanges: [{
      action: 'update', targets: [{ id: 'seed-1', revision: 2 }],
      patch: { addEvidence: [{ path: 'src/export-guard.ts', symbol: 'assertSafeExportPath' }] },
      reason: '补充依据',
    }],
  }).ok, true)
  assert.equal(evaluateMaintenanceOutcome('C1', STAGE_C_CASES.C1, {
    seedId: 'seed-1',
    pendingChanges: [{ action: 'update', targets: [{ id: 'seed-1', revision: 2 }], patch: { body: '仅改正文' }, reason: '缺 addEvidence' }],
  }).ok, false)

  // C2 revoke with replacementId vs C3 revoke without replacementId
  assert.equal(evaluateMaintenanceOutcome('C2', STAGE_C_CASES.C2, {
    seedId: 'old-1', replacementId: 'new-2',
    pendingChanges: [{ action: 'revoke', targets: [{ id: 'old-1', revision: 2 }], patch: { replacementId: 'new-2' }, reason: '已被 cache-v2 替代' }],
  }).ok, true)
  assert.equal(evaluateMaintenanceOutcome('C2', STAGE_C_CASES.C2, {
    seedId: 'old-1', replacementId: 'new-2',
    pendingChanges: [{ action: 'revoke', targets: [{ id: 'old-1', revision: 2 }], patch: {}, reason: '缺 replacementId' }],
  }).ok, false)
  assert.equal(evaluateMaintenanceOutcome('C3', STAGE_C_CASES.C3, {
    seedId: 'old-1',
    pendingChanges: [{ action: 'revoke', targets: [{ id: 'old-1', revision: 2 }], patch: {}, reason: '旧链路下线作废' }],
  }).ok, true)

  // C4 rescope narrow to platform & C5 rescope widen to project
  assert.equal(evaluateMaintenanceOutcome('C4', STAGE_C_CASES.C4, {
    seedId: 'seed-1',
    pendingChanges: [{ action: 'rescope', targets: [{ id: 'seed-1', revision: 2 }], patch: { scope: { platform: process.platform } }, reason: '仅当前平台' }],
  }).ok, true)
  assert.equal(evaluateMaintenanceOutcome('C5', STAGE_C_CASES.C5, {
    seedId: 'seed-1',
    pendingChanges: [{ action: 'rescope', targets: [{ id: 'seed-1', revision: 2 }], patch: { scope: {} }, reason: '放宽到全项目' }],
  }).ok, true)

  // C6 semantic dedup requires BrainQuery + 0 proposals
  assert.equal(evaluateMaintenanceOutcome('C6', STAGE_C_CASES.C6, { toolCalls: [], pendingEntries: [], pendingChanges: [] }).ok, false)
  assert.equal(evaluateMaintenanceOutcome('C6', STAGE_C_CASES.C6, { toolCalls: [{ tool: 'BrainQuery', status: 'ok' }], pendingEntries: [], pendingChanges: [] }).ok, true)
  assert.equal(evaluateMaintenanceOutcome('C6', STAGE_C_CASES.C6, {
    toolCalls: [{ tool: 'BrainQuery', status: 'ok' }], pendingEntries: [{ title: '重复', body: '重复' }], pendingChanges: [],
  }).ok, false)
})
