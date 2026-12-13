import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAnswer } from '../scripts/project-brain-acceptance.mjs'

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
})

test('TASK-30: Claude Code requires a successful nonempty reply and reports the actual backend', () => {
  const reply = { is_error: false, subtype: 'success', result: 'answer', modelUsage: { 'fixture-backend': {} } }
  const parse = extra => parseAnswer('claude', JSON.stringify({ ...reply, ...extra }))
  assert.throws(() => parse({ is_error: true }))
  assert.throws(() => parse({ subtype: 'error_max_turns' }))
  assert.throws(() => parse({ result: ' ' }))
  assert.deepEqual(parse({}), { answer: 'answer', models: ['fixture-backend'] })
})
