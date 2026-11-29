import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import {
  parseBoardAssetId,
  parseBoardScreenshots,
  readBoardScreenshot,
  MAX_BOARD_ASSET_BYTES,
} from '../dist-electron/orchestration/board-assets.js';
import { buildRunOverview } from '../dist-electron/orchestration/run-overview.js';
import { OrchestrationService } from '../dist-electron/orchestration/orchestration-service.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4f50000000049454e44ae426082', 'hex');

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-overview-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'repo');
  const outside = join(dir, 'outside');
  mkdirSync(join(root, 'shots'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'shots', 'after.png'), PNG);
  writeFileSync(join(outside, 'secret.png'), PNG);
  writeFileSync(join(root, 'notes.txt'), 'not an image');
  return { dir, root, outside };
}

const ref = (path) => ({ assetId: '1.0', path, caption: '' });

test('parseBoardScreenshots reads bullets, backticks and captions, and caps each post', () => {
  const body = [
    'Done.',
    'Screenshot: shots/before.png | 首页 | 旧版',
    '- screenshot: `shots/after.png`',
    'Not a Screenshot: line',
    ...Array.from({ length: 10 }, (_, i) => `Screenshot: s${i}.png`),
  ].join('\n');
  const shots = parseBoardScreenshots(7, body);
  assert.equal(shots.length, 8);
  assert.deepEqual(shots[0], { assetId: '7.0', path: 'shots/before.png', caption: '首页 | 旧版' });
  assert.deepEqual(shots[1], { assetId: '7.1', path: 'shots/after.png', caption: '' });
  assert.deepEqual(parseBoardAssetId('7.1'), { boardSeq: 7, index: 1 });
  for (const bad of ['7', '7.1.2', '../7.1', '7.a', '']) assert.equal(parseBoardAssetId(bad), null);
});

test('readBoardScreenshot only serves images inside the run workspaces', async (t) => {
  const { root, outside } = workspace(t);
  const ok = await readBoardScreenshot({ ref: ref('shots/after.png'), baseDir: root, roots: [root] });
  assert.equal(ok.mime, 'image/png');
  assert.equal(ok.bytes, PNG.length);
  assert.ok(ok.dataUrl.startsWith('data:image/png;base64,'));

  const rejects = async (path, pattern, roots = [root]) =>
    assert.rejects(readBoardScreenshot({ ref: ref(path), baseDir: root, roots }), pattern);
  await rejects('../outside/secret.png', /不在本 Run 的工作区内/);
  await rejects(join(outside, 'secret.png'), /不在本 Run 的工作区内/);
  await rejects('notes.txt', /只支持/);
  await rejects('missing.png', /不存在/);
  await rejects('.git/x.png', /\.git/);
  await rejects('\\\\attacker\\share\\x.png', /不受支持/);
  await rejects('//attacker/share/x.png', /不受支持/);
  await rejects('file:///etc/x.png', /不受支持/);
  await assert.rejects(readBoardScreenshot({ ref: ref('shots/after.png'), baseDir: null, roots: [root] }), /相对路径/);

  writeFileSync(join(root, 'big.png'), Buffer.alloc(MAX_BOARD_ASSET_BYTES + 1));
  await rejects('big.png', /8 MB/);

  if (process.platform === 'win32') {
    const upper = await readBoardScreenshot({ ref: ref(join(root, 'SHOTS', 'AFTER.PNG')), baseDir: root, roots: [root.toUpperCase()] });
    assert.equal(upper.mime, 'image/png');
  }
});

test('readBoardScreenshot refuses links that leave the workspace', async (t) => {
  const { root, outside } = workspace(t);
  symlinkSync(outside, join(root, 'escape'), 'junction');
  await assert.rejects(readBoardScreenshot({ ref: ref('escape/secret.png'), baseDir: root, roots: [root] }), /不在本 Run 的工作区内/);
  try {
    symlinkSync(join(outside, 'secret.png'), join(root, 'shots', 'link.png'), 'file');
    symlinkSync(join(root, 'notes.txt'), join(root, 'shots', 'fake.png'), 'file');
  } catch {
    return; // File symlinks need Developer Mode on Windows; the junction above covers the escape.
  }
  await assert.rejects(readBoardScreenshot({ ref: ref('shots/link.png'), baseDir: root, roots: [root] }), /不在本 Run 的工作区内/);
  await assert.rejects(readBoardScreenshot({ ref: ref('shots/fake.png'), baseDir: root, roots: [root] }), /类型不一致/);
});

const iso = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
function dispatch(id, extra = {}) {
  return {
    id, runId: 'r1', taskId: `t-${id}`, assigneeHandle: `h-${id}`, assigneePaneId: null, status: 'completed',
    createdAt: iso(1), updatedAt: iso(1), ...extra,
  };
}

test('buildRunOverview derives member lifecycle, delivery threads, visuals and alerts', () => {
  const dispatches = [
    dispatch('busy', { executionMode: 'codex-app-server', headlessLive: { alive: true, busy: true, dormant: false } }),
    dispatch('active', { status: 'dispatched' }),
    dispatch('dormant', { executionMode: 'codex-app-server', headlessLive: { alive: false, busy: false, dormant: true },
      residentAfterIntegration: { targetBranch: 'main', integratedBranchOid: null, integratedSnapshotOid: 'abc' } }),
    dispatch('idle', { executionMode: 'codex-app-server', headlessLive: { alive: true, busy: false, dormant: false } }),
    dispatch('pty', { assigneePaneId: 'pane-live' }),
    dispatch('gone', { status: 'failed' }),
    dispatch('old', { releasedAt: iso(5) }),
    dispatch('first', { taskId: 't-wave' }),
    dispatch('second', { taskId: 't-wave', followUpOfDispatchId: 'first', createdAt: iso(3), reviewStatus: 'rejected', reviewRound: 2 }),
    dispatch('rev', { taskId: 't-rev', reviewOfDispatchId: 'second' }),
  ];
  const task = (id, extra = {}) => ({ id, runId: 'r1', spec: `spec ${id}\nmore`, taskTitle: '', displayName: '', deps: [], priority: 'normal', status: 'completed', worktreePath: null, createdAt: iso(0), updatedAt: iso(0), ...extra });
  const snapshot = {
    runs: [{ id: 'r1', objective: 'Ship it', status: 'active', coordinatorHandle: 'c', coordinatorPaneId: null, consumerGeneration: 1, createdAt: iso(0), updatedAt: iso(0), endedAt: null }],
    tasks: [task('t-wave', { status: 'dispatched', taskTitle: 'Wave task' }), task('t-rev'), task('t-busy', { status: 'dispatched' })],
    dispatches,
    gates: [{ id: 'g', taskId: 't-busy', runId: 'r1', status: 'pending' }],
    messages: [],
    questions: [{ messageId: 'q', runId: 'r1', dispatchId: 'second', status: 'pending' }],
    openApprovals: [{ runId: 'r1', dispatchId: 'first', status: 'pending' }],
    openNativeQuestions: [],
    cleanupAttention: [{ id: 'c1', runId: 'r1' }, { id: 'c2', runId: 'other' }],
    coordinatorRuns: [], activeCoordinatorRun: null, currentRunByConsumer: {},
  };
  const posts = [
    { boardSeq: 4, fromHandle: 'h-second', fromRole: 'builder', subject: 'UI', createdAt: iso(4), body: 'Screenshot: a.png | 之前\nScreenshot: b.png | 之后' },
    { boardSeq: 2, fromHandle: 'h-pty', fromRole: 'pty', subject: 'hi', createdAt: iso(2), body: 'no shots' },
  ];
  const overview = buildRunOverview({
    runId: 'r1', snapshot, posts, now: iso(9),
    handoffs: [{ id: 'h1', runId: 'r1', status: 'needs_attention', sourceDispatchId: 'x', fromCli: 'codex', toCli: 'claude', cwd: '/w', reason: 'stopped', updatedAt: iso(6) }],
    facts: [{ seq: 1, runId: 'r1', dispatchId: 'dormant', workerId: null, kind: 'dormant', at: iso(7), data: {} }, { seq: 2, runId: 'r2', dispatchId: null, workerId: null, kind: 'resumed', at: iso(8), data: {} }],
    roleOf: (d) => (d.id === 'second' || d.id === 'first' ? 'builder' : d.id),
    isPaneAlive: (pane) => pane === 'pane-live',
  });
  const byId = Object.fromEntries(overview.members.map((m) => [m.dispatchId, m]));
  assert.equal(byId.first, undefined, 'superseded wave is collapsed into its follow-up');
  assert.deepEqual(
    Object.fromEntries(Object.entries(byId).map(([id, m]) => [id, [m.lifecycle, m.standby]])),
    {
      busy: ['working', null], active: ['working', null], dormant: ['standby', 'dormant'], idle: ['standby', 'process'],
      pty: ['standby', 'terminal'], gone: ['standby', 'offline'], old: ['retired', null], second: ['standby', 'offline'], rev: ['standby', 'offline'],
    },
  );
  assert.deepEqual([byId.dormant.canRetire, byId.dormant.canRelease], [true, false]);
  assert.deepEqual([byId.idle.canRetire, byId.idle.canRelease], [false, true]);
  assert.deepEqual([byId.busy.canRelease, byId.old.canRelease], [false, false]);
  assert.equal(byId.gone.failed, true);
  assert.equal(byId.rev.reviewer, true);
  assert.deepEqual(overview.counts, { working: 2, standby: 6, retired: 1 });

  assert.deepEqual(overview.threads.map((t) => t.taskId), ['t-wave', 't-busy'], 'blocked threads first; review-only tasks are not deliveries');
  const wave = overview.threads[0];
  assert.equal(wave.title, 'Wave task');
  assert.equal(wave.dispatchId, 'second');
  assert.deepEqual(wave.blockers, { approvals: 1, questions: 1, gates: 0 });
  assert.deepEqual([wave.reviewStatus, wave.reviewRound, wave.reviewerRoles], ['rejected', 2, ['rev']]);
  assert.equal(wave.screenshots, 2);
  assert.equal(wave.lastPostSeq, 4);
  assert.deepEqual(overview.threads[1].blockers, { approvals: 0, questions: 0, gates: 1 });

  assert.deepEqual(overview.visuals.map((v) => [v.boardSeq, v.shots.map((s) => s.assetId)]), [[4, ['4.0', '4.1']]]);
  assert.equal(overview.headSeq, 4);
  assert.deepEqual(overview.cleanupAttention.map((c) => c.id), ['c1']);
  assert.deepEqual(overview.handoffAttention.map((h) => h.id), ['h1']);
  assert.deepEqual(overview.facts.map((f) => [f.seq, f.role]), [[1, 'dormant']]);
});

test('the service serves screenshots by asset id from the run board and never by caller path', async (t) => {
  const { dir, root, outside } = workspace(t);
  const store = new OrchestrationStore({ resolveFile: () => join(dir, 'state.json') });
  const service = new OrchestrationService({ store, agentStatusStore: new AgentStatusStore() });
  t.after(async () => { service.dispose(); await store.flushDurable(); store.close(); });
  const runId = store.createRun({ id: 'shots', objective: 'Look', coordinatorHandle: 'coord' }).id;
  store.updateRunIntegrationState(runId, { integrationRepoRootPath: root });
  service.boardPost({
    runId, from: 'user', isUser: true, subject: 'UI pass',
    text: `Screenshot: ${join(root, 'shots', 'after.png')} | 新版\nScreenshot: ${join(outside, 'secret.png')} | 越界`,
  });

  const overview = service.getRunOverview(runId);
  assert.deepEqual(overview.visuals[0].shots.map((s) => s.assetId), ['1.0', '1.1']);
  const { asset } = await service.readBoardAsset({ runId, assetId: '1.0' });
  assert.equal(asset.mime, 'image/png');
  assert.equal(asset.caption, '新版');
  await assert.rejects(service.readBoardAsset({ runId, assetId: '1.1' }), /不在本 Run 的工作区内/);
  await assert.rejects(service.readBoardAsset({ runId, assetId: '1.2' }), /找不到这张截图/);
  await assert.rejects(service.readBoardAsset({ runId, assetId: '../1.0' }), /找不到这张截图/);
});
