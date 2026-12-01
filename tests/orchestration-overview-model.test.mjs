import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-overview-model-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name, rewrite = (s) => s) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, rewrite(output), 'utf8');
  return pathToFileURL(file).href;
}

emit('git-panel-model');
emit('orchestration-view');
emit('orchestration-crew-model', (s) =>
  s.replace("'./git-panel-model'", "'./git-panel-model.mjs'").replace("'./orchestration-view'", "'./orchestration-view.mjs'"),
);
const cursorLib = await import(emit('board-cursor'));
const model = await import(emit('orchestration-overview-model', (s) => s.replace("'./orchestration-crew-model'", "'./orchestration-crew-model.mjs'")));

const post = (seq, runId = 'r1') => ({
  id: `${runId}-m${seq}`, runId, boardSeq: seq, type: 'status', priority: 'normal', fromHandle: 'h', toHandle: `run:${runId}`,
  subject: `s${seq}`, body: `b${seq}`, payload: null, threadId: null, deliveredAt: null, createdAt: '2026-01-01T00:00:00.000Z',
  lifecycleRejectedReason: null,
});

test('applyBoardPage appends pages once, keeps held posts by identity, and restarts after a reset', () => {
  const { applyBoardPage, boardCursorTail, EMPTY_BOARD_CURSOR, MAX_BOARD_CURSOR_POSTS } = cursorLib;
  const first = applyBoardPage(EMPTY_BOARD_CURSOR, 'r1', { headSeq: 3, posts: [post(1), post(2), post(3)] });
  assert.deepEqual(first.posts.map((p) => p.boardSeq), [1, 2, 3]);
  assert.equal(first.posts[0].seq, 1);
  assert.equal(first.posts[0].read, true);
  assert.equal(boardCursorTail(first), 3);

  assert.equal(applyBoardPage(first, 'r1', { headSeq: 3, posts: [post(3)] }), first, 'an empty or repeated page changes nothing');
  const second = applyBoardPage(first, 'r1', { headSeq: 5, posts: [post(5), post(4), post(3)] });
  assert.deepEqual(second.posts.map((p) => p.boardSeq), [1, 2, 3, 4, 5]);
  assert.equal(second.posts[0], first.posts[0], 'held posts keep their identity');

  const reset = applyBoardPage(second, 'r1', { headSeq: 1, posts: [] });
  assert.deepEqual([reset.headSeq, reset.posts.length, boardCursorTail(reset)], [1, 0, 0]);
  const otherRun = applyBoardPage(second, 'r2', { headSeq: 9, posts: [post(9, 'r2')] });
  assert.deepEqual(otherRun.posts.map((p) => p.id), ['r2-m9']);

  const many = Array.from({ length: MAX_BOARD_CURSOR_POSTS + 5 }, (_, i) => post(i + 1));
  const capped = applyBoardPage(EMPTY_BOARD_CURSOR, 'r1', { headSeq: many.length, posts: many });
  assert.equal(capped.posts.length, MAX_BOARD_CURSOR_POSTS);
  assert.equal(capped.posts[0].boardSeq, 6, 'the oldest posts fall off first');
});

test('backfillBoardMessages only adds the cursor run posts the snapshot dropped', () => {
  const { applyBoardPage, backfillBoardMessages, EMPTY_BOARD_CURSOR } = cursorLib;
  const cursor = applyBoardPage(EMPTY_BOARD_CURSOR, 'r1', { headSeq: 3, posts: [post(1), post(2), post(3)] });
  const live = { ...post(3), seq: 42, read: false, receipts: { coordinator: 'replied' } };
  const messages = [post(7, 'r2'), live];
  const merged = backfillBoardMessages(messages, cursor);
  assert.deepEqual(merged.map((m) => m.id), ['r1-m1', 'r1-m2', 'r2-m7', 'r1-m3']);
  assert.equal(merged.at(-1), live, 'the snapshot copy wins');
  const complete = [post(1), post(2), live];
  assert.equal(backfillBoardMessages(complete, cursor), complete, 'nothing missing keeps the same array');
  assert.equal(backfillBoardMessages(messages, EMPTY_BOARD_CURSOR), messages);
});

test('memberLifecycleDetail names how a standby member can be reached', () => {
  const member = (extra) => ({ lifecycle: 'standby', standby: 'offline', stage: null, resident: false, failed: false, ...extra });
  assert.equal(model.memberLifecycleDetail(member({ standby: 'dormant' })), '休眠待命 · 可热唤醒');
  assert.equal(model.memberLifecycleDetail(member({ standby: 'process', resident: true })), '待命 · 进程在线 · 常驻（已合入，等待下一波）');
  assert.equal(model.memberLifecycleDetail(member({ standby: 'terminal', failed: true })), '失败 · 待命 · 终端在线');
  assert.equal(model.memberLifecycleDetail(member({ lifecycle: 'working', stage: 'waiting_permission' })), '待授权');
  assert.equal(model.memberLifecycleDetail(member({ lifecycle: 'retired' })), '已退休');
  assert.deepEqual(model.screenshotLabels(2), ['之前', '之后']);
  assert.deepEqual(model.screenshotLabels(3), ['1/3', '2/3', '3/3']);
  assert.deepEqual(model.screenshotLabels(1), ['']);
});

test('review decision chips distinguish a person from the Coordinator and preserve a rejected verdict', () => {
  const thread = { skipReviewReason: '已核对接口', reviewStatus: 'none', taskStatus: 'completed',
    integrationStatus: 'merged', blockers: { approvals: 0, questions: 0, gates: 0 } };
  const labels = patch => model.threadChips({ ...thread, ...patch }).map(chip => chip.label);
  assert.ok(labels({ reviewDecisionActor: 'person' }).includes('未评审（人工确认：已核对接口）'));
  assert.ok(labels({ reviewDecisionActor: 'coordinator' }).includes('未评审（协调者判断：已核对接口）'));
  assert.ok(labels({ reviewDecisionActor: 'person', reviewStatus: 'rejected' }).includes('人工放行（已核对接口）'));
});
