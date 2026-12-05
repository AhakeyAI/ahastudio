// Swarm 2.0 panel view model (renderer, transpiled from src/lib directly).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-swarm-view-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name, rewrite = (s) => s) {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, rewrite(output), 'utf8');
  return pathToFileURL(file).href;
}

const vm = await import(emit('swarm-view-model'));
emit('swarm-transport');
const client = await import(emit('swarm-client', (s) => s.replace("'./swarm-transport'", "'./swarm-transport.mjs'")));
emit('search-ranking');
const slash = await import(emit('composer-slash-commands', (s) => s.replace("'./search-ranking'", "'./search-ranking.mjs'")));

const at = '2026-12-05T10:00:00.000Z';
const member = (name, extra = {}) => ({
  id: `m-${name}`, name, roleKind: 'member', state: 'waiting', cliId: 'codex', model: null, effort: null, readOnly: false,
  workspaceMode: 'worktree', cwd: `/w/${name}`, worktreePath: `/w/${name}`, branch: `aha/${name}`, channels: [], brief: `Build ${name}`,
  pendingConflicts: [], pendingWakes: 0, lastOutcomeUnknown: false, lastError: null, lastTurnText: null, turnCount: 0,
  timelineHandle: `swarm:m-${name}`, createdAt: at, updatedAt: at, killedAt: null, ...extra,
});
const post = (seq, from, text, extra = {}) => ({
  seq, swarmId: 'sw_1', channel: 'main', from, text, mentions: [...text.matchAll(/@([a-z][a-z0-9-]*)/g)].map((m) => m[1]),
  channelMentions: [], refs: [], isDone: /^\s*(?:@\S+\s+)*\[done\]/i.test(text), createdAt: at, ...extra,
});
const session = (extra = {}) => ({
  id: 'sw_1', mode: 'swarm', phase: 'executing', title: 'Demo', objective: 'Ship it', repoRootPath: '/repo', targetBranch: 'main',
  integrationBranch: null, integrationWorktreePath: null, integrationBaseCommit: null, channels: [{ name: 'main' }], authorCliHistory: [],
  landingGate: {
    status: 'idle', headCommit: null, verificationId: null, blindReviewRequired: true, blindReviewMemberId: null, blindReviewStatus: 'none',
    blindReviewCliId: null, blindReviewSingleCli: false, blindReviewFindings: [], blindReviewSummary: null, skipBlindReviewReason: null,
    publishSummary: null, publishedCommit: null, publishedAt: null,
  },
  budget: { maxTurnsWarning: 200, totalTurns: 0, startedAt: at, warnedAt: null }, nextSeq: 1, lastSeq: 0, plan: null,
  createdAt: at, updatedAt: at, ...extra,
});

test('tasks and Threads come from the plan, then channels, then one group; blind reviewers stay out', () => {
  const members = [member('api'), member('ui', { channels: ['web'] }), member('gate-review-1', { roleKind: 'blind-reviewer' }), member('old', { state: 'killed' })];
  const posts = [post(1, 'api', '@verifier working on it'), post(2, 'api', '@coordinator [done] API landed\nmore'), post(3, 'ui', 'wip')];
  const tasks = vm.deriveTasks(members, posts);
  assert.deepEqual(tasks.map((t) => [t.member.name, t.done, t.summary]), [['api', true, 'API landed'], ['ui', false, 'wip'], ['old', false, '已退场']]);

  const planned = vm.deriveThreads(session({ plan: { threads: [{ title: 'Backend', members: ['api'] }, { title: 'Empty', members: [] }] } }), tasks);
  assert.deepEqual(planned.map((g) => [g.title, g.rows.map((r) => r.member.name), g.done]), [['Backend', ['api'], 1], ['Empty', [], 0], ['其他', ['ui', 'old'], 0]]);
  const byChannel = vm.deriveThreads(session(), tasks);
  assert.deepEqual(byChannel.map((g) => g.title), ['#main', '#web']);
  assert.deepEqual(vm.deriveThreads(session(), tasks.filter((t) => t.member.name !== 'ui')).map((g) => g.title), ['任务']);
});

test('activity, host events, filters and post parsing', () => {
  assert.equal(vm.memberActivity(member('a', { state: 'working' })), 'working');
  assert.equal(vm.memberActivity(member('a', { lastOutcomeUnknown: true })), 'attention');
  assert.equal(vm.memberActivity(member('a', { state: 'killed' })), 'retired');
  assert.equal(vm.memberActivity(member('a', { state: 'stopped' })), 'stopped');

  assert.deepEqual(vm.hostEvent(post(1, 'host', '[landed] @api → aha/run/x')), { kind: 'landed', label: '[landed]', tone: 'ok' });
  assert.equal(vm.hostEvent(post(2, 'host', '@api @coordinator [sync conflict] files')).kind, 'sync');
  assert.equal(vm.hostEvent(post(3, 'host', '@coordinator [verify] 集成分支 abc 宿主验证未通过')).tone, 'bad');
  assert.deepEqual(vm.hostEvent(post(4, 'gate-review-1', '@coordinator [blind review PASS] ok', { blindScopeMemberId: 'm-g' })), { kind: 'blind', label: '[blind review PASS]', tone: 'ok' });
  assert.equal(vm.hostEvent(post(5, 'api', '[landed] fake from a member')), null, 'members cannot forge host events');

  const posts = [post(1, 'api', 'hello @ui'), post(2, 'ui', 'secret', { blindScopeMemberId: 'm-g' }), post(3, 'ui', 'other', { channel: 'web' })];
  const f = { query: '', channel: null, member: null, blind: 'all' };
  assert.deepEqual(vm.filterPosts(posts, { ...f, member: 'ui' }).map((p) => p.seq), [1, 2, 3]);
  assert.deepEqual(vm.filterPosts(posts, { ...f, blind: 'only' }).map((p) => p.seq), [2]);
  assert.deepEqual(vm.filterPosts(posts, { ...f, blind: 'exclude', channel: 'web' }).map((p) => p.seq), [3]);
  assert.deepEqual(vm.filterPosts(posts, { ...f, query: '#2' }).map((p) => p.seq), [2]);

  const blocks = vm.parsePostBlocks('Fixed `a.ts` per #12 for @api, mail x@y.com and &#39;\n\n```ts\nconst a = 1;\n```\ntail');
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0].segments.filter((s) => s.kind !== 'text'), [{ kind: 'code', text: 'a.ts' }, { kind: 'ref', seq: 12 }, { kind: 'mention', name: 'api' }]);
  assert.deepEqual(blocks[1], { kind: 'fence', text: 'const a = 1;' });
  assert.equal(vm.postHeadline('@coordinator @api [done] Landed the fix\nsecond line'), 'Landed the fix');
});

test('mention graph counts directed @ up to the replay cursor; @all draws only when expanded', () => {
  const names = new Set(['coordinator', 'api', 'ui']);
  const posts = [post(1, 'coordinator', '@api @ui go'), post(2, 'api', '@ui ping'), post(3, 'api', '@ui ping again'), post(4, 'coordinator', '@all wrap up'), post(5, 'ui', 'no mention')];
  const atThree = vm.mentionEdges(posts, 3, names, false);
  assert.deepEqual(atThree.edges.map((e) => [e.from, e.to, e.count]).sort(), [['api', 'ui', 2], ['coordinator', 'api', 1], ['coordinator', 'ui', 1]]);
  const all = vm.mentionEdges(posts, 5, names, true);
  assert.equal(all.allPosts, 1);
  assert.equal(all.edges.filter((e) => e.viaAll).length, 2);
  assert.ok(all.silent.has('ui'));
  assert.equal(vm.mentionEdges(posts, 5, names, false).edges.some((e) => e.viaAll), false);

  const ring = vm.ringLayout(['api', 'coordinator', 'ui'], 400, 400);
  assert.ok(ring.get('coordinator').y < ring.get('api').y, 'the coordinator sits on top');
  const cells = vm.hiveLayout([{ title: 'A', names: ['a1', 'a2'] }, { title: 'B', names: Array.from({ length: 9 }, (_, i) => `b${i}`) }], 30, 0, 0);
  assert.equal(cells.length, 12);
  assert.equal(new Set(cells.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)).size, 12, 'every cell has its own slot');
  assert.equal(vm.hexRing(2).length, 12);
});

test('Landing Gate view separates P0/P1 blockers from P2 advice and confirms only a bound head', () => {
  const verification = { id: 'v1', scope: 'run', snapshotOid: 'abc1234', status: 'passed', results: [] };
  const s = session({
    integrationBranch: 'aha/run/sw_1',
    landingGate: {
      ...session().landingGate, status: 'awaiting_confirmation', headCommit: 'abc1234', verificationId: 'v1', blindReviewStatus: 'passed',
      blindReviewFindings: [{ severity: 'P2', location: 'a.ts:1', title: 'nit', evidence: 'e' }, { severity: 'P1', location: 'b.ts:2', title: 'bug', evidence: 'e' }],
    },
  });
  const gate = vm.deriveGate(s, [verification], [post(1, 'host', '[landed] @api → x'), post(2, 'api', '[landed] not host')]);
  assert.equal(gate.canConfirm, true);
  assert.equal(gate.verification.status, 'passed');
  assert.equal(gate.integration.landed, 1);
  assert.deepEqual(gate.blind.blocking.map((f) => f.severity), ['P1']);
  assert.deepEqual(gate.blind.advisory.map((f) => f.severity), ['P2']);
  assert.equal(vm.deriveGate(session(), [], []).canConfirm, false);
});

test('snapshot pages merge by #seq and a lower host head starts over', () => {
  const page = (since, seqs, lastSeq = seqs.at(-1) ?? 0) => ({
    session: session({ lastSeq }), members: [], verifications: [], readOnly: false, since,
    posts: seqs.map((seq) => post(seq, 'api', `p${seq}`)),
  });
  let detail = client.mergeSwarmDetail(undefined, page(0, [1, 2]));
  detail = client.mergeSwarmDetail(detail, page(2, [3]));
  detail = client.mergeSwarmDetail(detail, page(2, [3]));
  assert.deepEqual(detail.posts.map((p) => p.seq), [1, 2, 3]);
  detail = client.mergeSwarmDetail(detail, page(3, [], 1));
  assert.deepEqual(detail.posts.map((p) => p.seq), [], 'a reset store drops the stale board');
});

test('/swarm and /teamwork parse locally and appear only for sessions that can coordinate', () => {
  assert.deepEqual(slash.parseSwarmCommand('/swarm  build the parser\nwith tests'), { mode: 'swarm', objective: 'build the parser\nwith tests' });
  assert.deepEqual(slash.parseSwarmCommand('/TeamWork'), { mode: 'teamwork', objective: '' });
  assert.equal(slash.parseSwarmCommand('/swarmy x'), null);
  const base = { isAtPromptStart: true, hasTurns: false, canCompact: false, hasUsageLimits: false, canHistory: false, canRename: false, canOrchestration: false, orchestrationOn: false, skills: [] };
  assert.equal(slash.buildSlashCommandItems(base).some((i) => i.label === '/swarm'), false);
  assert.deepEqual(slash.buildSlashCommandItems({ ...base, canSwarm: true }).filter((i) => i.type === 'builtin' && /swarm|teamwork/.test(i.command)).map((i) => i.label), ['/swarm', '/teamwork']);
  assert.equal(slash.runsSlashCommandLocally({ text: '/swarm go', holdsOnlyText: true, hasTurns: false, hasUsageLimits: false, canHistory: false, canRename: false, canOrchestration: false, canSwarm: true }), true);
  assert.equal(slash.runsSlashCommandLocally({ text: '/swarm go', holdsOnlyText: true, hasTurns: false, hasUsageLimits: false, canHistory: false, canRename: false, canOrchestration: false }), false);
});
