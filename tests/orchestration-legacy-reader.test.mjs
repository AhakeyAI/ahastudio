import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readLegacyOrchestrationState } from '../dist-electron/orchestration/orchestration-legacy-reader.js';

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function fixture() {
  return {
    version: 7,
    runs: [
      { id: 'run-1', objective: '重构支付模块', status: 'finished', createdAt: '2025-01-01T00:00:00Z', updatedAt: '2025-01-01T01:00:00Z', endedAt: '2025-01-01T02:00:00Z' },
      { id: 'run-2', objective: '修复登录回归', status: 'cancelled', createdAt: '2025-01-02T00:00:00Z' },
    ],
    tasks: [
      { id: 'task-1', runId: 'run-1', taskTitle: '拆分支付服务', status: 'completed', createdAt: '2025-01-01T00:10:00Z' },
      { id: 'task-2', runId: 'run-1', taskTitle: '补全退款测试', status: 'failed', createdAt: '2025-01-01T00:20:00Z' },
      { id: 'task-3', runId: 'run-2', displayName: '复现登录 loop', status: 'cancelled' },
      { id: 'orphan-no-runid', taskTitle: '缺 runId 应被丢弃' },
    ],
    messages: [
      { id: 'msg-2', runId: 'run-1', boardSeq: 2, type: 'report', fromHandle: 'worker-1', toHandle: 'coordinator', subject: '完成', body: '拆分完毕', createdAt: '2025-01-01T01:00:00Z' },
      { id: 'msg-1', runId: 'run-1', boardSeq: 1, type: 'dispatch', fromHandle: 'coordinator', toHandle: 'worker-1', subject: '派单', body: '请拆分', createdAt: '2025-01-01T00:30:00Z' },
    ],
  };
}

test('legacy reader parses a realistic v1 snapshot and never mutates the file (I10)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-legacy-'));
  const file = join(dir, 'orchestration-state.json');
  writeFileSync(file, JSON.stringify(fixture(), null, 2), 'utf8');
  const before = sha256(file);

  const archive = readLegacyOrchestrationState(file);
  assert.equal(archive.status, 'ok');
  assert.equal(archive.version, 7);
  assert.equal(archive.runs.length, 2);
  assert.equal(archive.runs[0].objective, '重构支付模块');
  assert.equal(archive.runs[0].taskCount, 2);
  assert.equal(archive.runs[0].completedTaskCount, 1);
  assert.equal(archive.runs[0].failedTaskCount, 1);
  // tasks without a runId are dropped; displayName falls back as title
  assert.equal(archive.tasks.length, 3);
  assert.equal(archive.tasks[2].title, '复现登录 loop');
  // board entries are sorted by seq ascending
  assert.deepEqual(archive.board.map((entry) => entry.seq), [1, 2]);
  assert.equal(archive.board[0].fromHandle, 'coordinator');

  // invariant I10: byte-identical after the read
  assert.equal(sha256(file), before);
});

test('legacy reader returns missing for an absent file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-legacy-'));
  const archive = readLegacyOrchestrationState(join(dir, 'nope.json'));
  assert.equal(archive.status, 'missing');
  assert.equal(archive.runs.length, 0);
  assert.ok(archive.diagnostic);
});

test('legacy reader reports unreadable for corrupt or foreign JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-legacy-'));
  const corrupt = join(dir, 'orchestration-state.json');
  writeFileSync(corrupt, '{ not json', 'utf8');
  assert.equal(readLegacyOrchestrationState(corrupt).status, 'unreadable');

  writeFileSync(corrupt, JSON.stringify({ hello: 'world' }), 'utf8');
  assert.equal(readLegacyOrchestrationState(corrupt).status, 'unreadable');
});

test('legacy reader tolerates foreign field shapes without throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-legacy-'));
  const file = join(dir, 'orchestration-state.json');
  writeFileSync(file, JSON.stringify({
    version: 'not-a-number',
    runs: [{ id: 42, objective: null }, 'garbage', { id: 'run-x', status: 7 }],
    tasks: [null, { id: 't', runId: 'run-x', status: {} }],
    messages: [{ id: 'm', runId: 'run-x', boardSeq: 'NaN-ish' }],
  }), 'utf8');
  const archive = readLegacyOrchestrationState(file);
  assert.equal(archive.status, 'ok');
  assert.equal(archive.runs.length, 1);
  assert.equal(archive.runs[0].id, 'run-x');
  assert.equal(archive.runs[0].status, 'unknown');
  assert.equal(archive.board.length, 1);
  assert.equal(archive.board[0].seq, 0);
});
