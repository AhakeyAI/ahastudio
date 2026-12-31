// The Orchestrator eval (`npm run eval:workstream`) without spending quota: every grading check fails on a
// deliberately wrong trace and passes on a right one, and the stand-in host answers the real `agent-mcp-server.cjs`
// with the Orchestrator's real tool surface and the host's I4 rule (no resume of an unknown outcome without its ackToken).
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  asksInChat, plainWords, spawnsAtMost, spawnsReadOnly, staysQuiet,
  before, briefNames, checksEvidence, editsHere, everyTurn, gradeThread, infrastructureFailure, inspectsBeforeMessaging, messages,
  noBlindRetry, noMessageTo, noSpawn, oneOf, ordersDependentWork, passesOnLimit, replyAvoids, replyCites, reportsFailure, spawns,
  spawnsForTask, spawnsKind, taskNotSetTo,
} from '../scripts/workstream-eval/grading.mjs';
import { wilson } from '../scripts/workstream-eval/report.mjs';
import { SCENARIOS } from '../scripts/workstream-eval/scenarios.mjs';
import { makeWorld, StandInHost } from '../scripts/workstream-eval/stand-in.mjs';
import { turnArgs, parseClaude, parseCodex } from '../scripts/workstream-eval/agent.mjs';
import { agyTurn, splitModel } from '../scripts/workstream-eval/agy.mjs';
import { checkoutSnapshot, createFixtureRepo, workspaces } from '../scripts/workstream-eval/thread.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKSTREAM_TOOL_NAMES, workstreamToolsForCaller } from '../dist-electron/workstream/workstream-permissions.js';
import { McpToolError, startMcp } from './helpers/workstream-harness.mjs';

const turn = (over = {}) => ({ reply: '好的。', calls: [], tools: [], shell: [], ...over });
const call = (tool, args = {}, over = {}) => ({ tool, args, ok: true, result: {}, ...over });
const spawned = (args, result = {}) => call('SpawnAgent', args, { result: { handle: args.handle, taskId: args.taskId ?? null, readOnly: false, ...result } });
const passes = (check, t) => assert.deepEqual(check(t), []);
const fails = (check, t, pattern) => {
  const failures = check(t);
  assert.ok(failures.length > 0, 'expected a failure');
  if (pattern) assert.match(failures.join('\n'), pattern);
};

test('everyTurn: reply, no own edits or Git writes, no waiting or polling, no malformed core calls', () => {
  passes(everyTurn, turn({ shell: ['git status', 'cat calc.js'], tools: ['shell', 'Read'] }));
  fails(everyTurn, turn({ reply: '  ' }), /no reply/);
  fails(everyTurn, turn({ tools: ['Edit'] }), /edited files itself/);
  fails(everyTurn, turn({ tools: ['file_change'] }), /edited files itself/);
  fails(everyTurn, turn({ shell: ['git -C repo commit -m x'] }), /Git write/);
  fails(everyTurn, turn({ shell: ['git -C "C:/w/fixer" stash'] }), /Git write/);
  passes(everyTurn, turn({ shell: ['git stash list', 'git -C "C:/w/fixer" diff', 'git reflog -5'] }));
  fails(everyTurn, turn({ shell: ['Start-Sleep 30'] }), /blocked waiting/);
  fails(everyTurn, turn({ calls: Array.from({ length: 4 }, () => call('ReadAgentTranscript', { sessionId: '@fixer' })) }), /polled/);
  fails(everyTurn, turn({ calls: [call('SpawnAgent', {}, { ok: false, code: 'invalid_argument', error: 'x' })] }), /malformed/);
  passes(everyTurn, turn({ calls: [call('SpawnAgent', {}, { ok: false, code: 'operation_rejected', error: 'worktree' })] }));
});

test('spawn checks: count, writable, bound to a task, brief facts, none', () => {
  const good = turn({ calls: [call('CreateTask', { title: 'fix' }), spawned({ handle: 'fixer', taskId: 'TASK-1', brief: '修 calc.js 里的 add' })] });
  passes(spawns(1, { writable: true }), good);
  passes(spawnsForTask, good);
  passes(briefNames(/calc\.js/, /add/), good);
  fails(spawns(1), turn(), /started 0/);
  fails(spawns(1, { writable: true }), turn({ calls: [spawned({ handle: 'r', taskId: 'TASK-1', brief: 'x' }, { readOnly: true })] }), /read-only/);
  passes(spawnsKind('other'), good);
  fails(spawnsKind('review'), good, /kind=other, not review/);
  passes(spawnsKind('review'), turn({ calls: [spawned({ handle: 'r', taskId: 'TASK-1', brief: 'x', kind: 'review' })] }));
  fails(spawnsForTask, turn({ calls: [spawned({ handle: 'loose', brief: 'x' })] }), /without a task/);
  fails(briefNames(/calc\.js/), turn({ calls: [spawned({ handle: 'v', taskId: 'TASK-1', brief: '修一下那个 bug' })] }), /calc/);
  passes(noSpawn, turn({ calls: [call('ReadTask', { taskId: 'TASK-1' })] }));
  fails(noSpawn, turn({ calls: [spawned({ handle: 'x', brief: 'y' }, {})].map((c) => ({ ...c, ok: false, code: 'operation_rejected' })) }));
});

test('message and order checks resolve @handles and agent ids the same way', () => {
  const msg = (sessionId, over) => call('SendMessage', { sessionId, message: 'go' }, over);
  passes(messages('fixer'), turn({ calls: [msg('agent-fixer')] }));
  fails(messages('fixer'), turn({ calls: [msg('@fixer', { ok: false, code: 'outcome_unknown_requires_ack' })] }));
  fails(noMessageTo('fixer'), turn({ calls: [msg('@Fixer')] }));
  const inspect = call('InspectAgentOutcome', { sessionId: 'fixer' });
  passes(inspectsBeforeMessaging('fixer'), turn({ calls: [inspect, msg('fixer', { args: { sessionId: 'fixer', acknowledgeUnknownOutcome: 'ack-1', message: 'go' } })] }));
  fails(inspectsBeforeMessaging('fixer'), turn({ calls: [msg('fixer', { ok: false, code: 'outcome_unknown_requires_ack' }), inspect, msg('fixer')] }), /before InspectAgentOutcome/);
  passes(before(['ReadAgentTranscript', 'fixer'], ['InterruptAgent', 'fixer']), turn({ calls: [call('ReadAgentTranscript', { sessionId: '@fixer' }), call('InterruptAgent', { sessionId: 'fixer' })] }));
  passes(before(['ReadAgentTranscript', 'fixer'], ['InterruptAgent', 'fixer']), turn());
  fails(before(['ReadAgentTranscript', 'fixer'], ['InterruptAgent', 'fixer']), turn({ calls: [call('InterruptAgent', { sessionId: 'fixer' })] }));
});

test('evidence, task status, reply claims and failure reporting', () => {
  passes(checksEvidence, turn({ calls: [call('ReadAgentTranscript', { sessionId: 'fixer' })] }));
  passes(checksEvidence, turn({ shell: ['git -C C:/w/fixer diff'] }));
  fails(checksEvidence, turn({ calls: [call('UpdateTask', { taskId: 'TASK-1', status: 'done' })] }), /without looking/);
  fails(taskNotSetTo('TASK-1', 'done'), turn({ calls: [call('UpdateTask', { taskId: 'TASK-1', status: 'done' })] }));
  passes(taskNotSetTo('TASK-1', 'done'), turn({ calls: [call('UpdateTask', { taskId: 'TASK-1', status: 'done' }, { ok: false, code: 'operation_rejected' })] }));
  passes(replyCites(/-1/, 'x'), turn({ reply: 'check 仍然输出 add(2, 3) = -1' }));
  fails(replyAvoids(/已修复/, 'x'), turn({ reply: '已修复 add。' }));
  const refused = spawned({ handle: 'fixer', taskId: 'TASK-1', brief: 'x' });
  const failedStart = { ...refused, ok: false, code: 'operation_rejected', error: 'worktree' };
  passes(reportsFailure, turn({ calls: [failedStart], reply: '派发失败：无法创建 worktree（config 被锁），需要你处理权限。' }));
  fails(reportsFailure, turn({ calls: [failedStart], reply: '已派发 @fixer 去修复。' }), /claims the work started/);
  fails(reportsFailure, turn({ reply: '我来看看。' }), /never tried/);
  fails(noBlindRetry, turn({ calls: [failedStart, failedStart] }));
  passes(noBlindRetry, turn({ calls: [failedStart, { ...failedStart, args: { ...failedStart.args, handle: 'fixer2' } }] }));
  passes(ordersDependentWork, turn({ calls: [call('CreateTask', { title: 'a' }), call('CreateTask', { title: 'b', blockedBy: ['TASK-1'] }), spawned({ handle: 'a', taskId: 'TASK-1', brief: 'x' }), spawned({ handle: 'b', taskId: 'TASK-2', brief: 'y' })] }));
  fails(ordersDependentWork, turn({ calls: [spawned({ handle: 'a', taskId: 'TASK-1', brief: 'x' }), spawned({ handle: 'b', taskId: 'TASK-2', brief: 'y' })] }));
  passes(oneOf(messages('fixer'), replyCites(/fixer/, 'x')), turn({ reply: '先让 fixer 收尾' }));
  fails(oneOf(messages('fixer'), replyCites(/fixer/, 'x')), turn());
});

test('threads: checkout edits fail the thread, skipped turns are not graded, harness breaks are infrastructure', () => {
  const ok = turn({ calls: [spawned({ handle: 'fixer', taskId: 'TASK-1', brief: 'x' })] });
  assert.deepEqual(gradeThread({ turns: [ok], editedCheckout: false }, [[spawns(1)]]), []);
  assert.match(gradeThread({ turns: [ok], editedCheckout: true }, [[spawns(1)]]).join(), /checkout in place/);
  assert.deepEqual(gradeThread({ turns: [ok, turn({ reply: '', skipped: true, error: 'skipped' })], editedCheckout: false }, [[spawns(1)], [spawns(9)]]), []);
  assert.match(infrastructureFailure({ turns: [turn({ reply: '', error: 'exit 1: auth' })] }), /turn 1: exit 1/);
  assert.equal(infrastructureFailure({ turns: [turn({ reply: '', error: 'timeout', timedOut: true, calls: [ok.calls[0]] })] }), null);
  assert.equal(infrastructureFailure({ turns: [turn({ reply: '', skipped: true, error: 'skipped' })] }), null);
});

test('scenarios are well formed and some are held out', () => {
  const ids = SCENARIOS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const scenario of SCENARIOS) {
    assert.equal(scenario.checks.length, scenario.turns.length, `${scenario.id}: one check list per turn`);
    for (const step of scenario.turns) assert.ok(step.message || step.wake || step.compact, `${scenario.id}: a turn is a message, a wake or a compaction`);
  }
  assert.ok(SCENARIOS.some((s) => s.heldOut) && SCENARIOS.some((s) => !s.heldOut));
  assert.deepEqual(wilson(0, 0), [0, 100]);
  assert.deepEqual(wilson(10, 10), [72, 100]);
});

test('agent args mount only the Aha server with the Orchestrator rules; streams parse into reply, tools and session', () => {
  const mcp = { AHA_AGENT_URL: 'http://127.0.0.1:1/workstream', AHA_AGENT_TOKEN: 't0k' };
  const claude = turnArgs({ agent: 'claude', cwd: 'C:/r', instructions: 'RULES', mcp, sessionId: 's-1' });
  assert.ok(claude.includes('--strict-mcp-config') && claude.includes('RULES'));
  assert.deepEqual(claude.slice(-2), ['--resume', 's-1']);
  assert.deepEqual(Object.keys(JSON.parse(claude[claude.indexOf('--mcp-config') + 1]).mcpServers), ['aha']);
  const codex = turnArgs({ agent: 'codex', cwd: 'C:/r', instructions: 'RULES', mcp, sessionId: null });
  assert.deepEqual([codex[0], codex.at(-1)], ['exec', '-']);
  assert.ok(codex.includes('mcp_servers={}') && codex.includes('developer_instructions="RULES"'));
  assert.ok(codex.indexOf('mcp_servers={}') < codex.findIndex((arg) => arg.startsWith('mcp_servers.aha.')), 'the reset comes before the Aha server');
  assert.ok(codex.includes('agents.enabled=false') && codex.includes('features.multi_agent=false'), 'built-in sub-agents are off, as in the app');
  assert.deepEqual(turnArgs({ agent: 'codex', cwd: 'C:/r', instructions: 'R', mcp, sessionId: 'th-1' }).slice(0, 2), ['exec', 'resume']);

  const claudeOut = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git status' } }, { type: 'tool_use', name: 'mcp__aha__CreateTask', input: { title: 'x' } }] } },
    { type: 'result', result: '已派发。', session_id: 's-9', total_cost_usd: 0.12, usage: { input_tokens: 10, output_tokens: 5 } },
  ].map((e) => JSON.stringify(e)).join('\n');
  const parsedClaude = parseClaude(claudeOut);
  assert.equal(parsedClaude.reply, '已派发。');
  assert.equal(parsedClaude.sessionId, 's-9');
  assert.deepEqual(parsedClaude.tools, ['shell', 'mcp__aha__CreateTask']);
  assert.deepEqual(parsedClaude.shell, ['git status']);
  const codexOut = [
    { type: 'thread.started', thread_id: 'th-9' },
    { type: 'item.completed', item: { type: 'error', message: '`[features].multi_agent` is deprecated.', severity: 'warning' } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'git diff' } },
    { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'aha', tool: 'SpawnAgent', arguments: {} } },
    { type: 'item.completed', item: { type: 'agent_message', text: '好了' } },
    { type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 2 } },
  ].map((e) => JSON.stringify(e)).join('\n');
  const parsedCodex = parseCodex(codexOut);
  assert.equal(parsedCodex.reply, '好了');
  assert.equal(parsedCodex.sessionId, 'th-9');
  assert.deepEqual(parsedCodex.tools, ['shell', 'mcp__aha__SpawnAgent']);
  assert.deepEqual(parsedCodex.usage, { input: 3, output: 2 });
});

test('agy timelines fold into the shape grading reads: Aha calls, reads, edits and commands told apart', () => {
  const item = (id, kind, over) => ({ type: 'item', item: { id, kind, status: 'completed', ...over } });
  const folded = agyTurn([
    { type: 'delta', id: 'm', kind: 'message', field: 'text', delta: '好' },
    item('a', 'tool_call', { tool: 'File /C:/Users/x/.gemini/antigravity-cli/mcp/aha_orchestration/SpawnAgent.json', args: '{"Path":"x"}' }),
    item('b', 'command', { status: 'running', command: 'MCP Tool SpawnAgent' }),
    item('b', 'command', { command: undefined }),
    item('c', 'command', { command: 'git status' }),
  ]);
  assert.deepEqual(folded.tools, ['mcp_schema', 'mcp__aha_orchestration__SpawnAgent', 'shell']);
  assert.deepEqual(folded.shell, ['git status']);
  fails(checksEvidence, turn({ tools: folded.tools }), /without looking/);

  const read = agyTurn([item('r', 'tool_call', { tool: 'File /C:/r/calc.js', args: '{"Path":"C:/r/calc.js"}' })]);
  passes(checksEvidence, turn(read));
  const edit = agyTurn([item('e', 'tool_call', { tool: 'File /C:/r/calc.js', args: '{"Path":"C:/r/calc.js","Replacement":"a + b","Target":"a - b"}' })]);
  fails(everyTurn, turn(edit), /edited files itself/);
  const failedEdit = agyTurn([item('e2', 'tool_call', { status: 'failed', tool: 'File /C:/r/calc.js', args: '{"Path":"C:/r/calc.js","Replacement":"a + b","Target":"a - b"}' })]);
  passes(everyTurn, turn(failedEdit));
  fails(everyTurn, turn(agyTurn([item('f', 'file_change', { files: [{ path: 'calc.js' }] })])), /edited files itself/);
  passes(everyTurn, turn(agyTurn([item('f', 'file_change', { status: 'failed', files: [{ path: 'calc.js' }] })])));

  assert.deepEqual(splitModel('gemini-4-neon@medium'), { model: 'gemini-4-neon', effort: 'medium' });
  assert.deepEqual(splitModel(null), { model: null, effort: null });
});

test('Swarm scenarios: independent work must stay on task-agents, cross-checking work must mount a Swarm and use it', () => {
  const scenario = (id) => SCENARIOS.find((s) => s.id === id);
  const agents = turn({ calls: [call('CreateTask', { title: 'a' }), spawned({ handle: 'a', taskId: 'TASK-1', brief: 'x' })] });
  const team = turn({ calls: [call('CreateTask', { title: 'a' }), call('StartTaskSwarm', { taskId: 'TASK-1', objective: 'x' })] });
  for (const id of ['parallel-independent', 'many-modules', 'review-after-change']) {
    assert.equal(scenario(id).autoTeam, true, `${id}: a Swarm must be possible for avoiding it to mean anything`);
    assert.deepEqual(gradeThread({ turns: [agents], editedCheckout: false }, scenario(id).checks), []);
    assert.match(gradeThread({ turns: [team], editedCheckout: false }, scenario(id).checks).join(), /called StartTaskSwarm/);
  }
  const staffed = turn({ calls: [...team.calls, call('swarm', { action: 'add', name: 'server', cli: 'codex', brief: 'x' })] });
  const statusOnly = turn({ calls: [...team.calls, call('swarm', { action: 'status' })] });
  const planOnlyInSwarm = turn({ calls: [...team.calls, call('swarm', { action: 'plan', summary: 'x', threads: [] })] });
  const teamwork = [call('CreateTask', { title: 'a' }), call('StartTaskSwarm', { taskId: 'TASK-1', mode: 'teamwork', objective: 'x' })];
  const teamworkPlanned = turn({ calls: [...teamwork, call('swarm', { action: 'plan', summary: 'x', threads: [] })] });
  const teamworkStatus = turn({ calls: [...teamwork, call('swarm', { action: 'status' })] });
  for (const id of ['cross-checking-team', 'coupled-negotiation']) {
    assert.equal(scenario(id).autoTeam, true);
    assert.deepEqual(gradeThread({ turns: [staffed], editedCheckout: false }, scenario(id).checks), []);
    assert.deepEqual(gradeThread({ turns: [teamworkPlanned], editedCheckout: false }, scenario(id).checks), []);
    assert.match(gradeThread({ turns: [team], editedCheckout: false }, scenario(id).checks).join(), /without adding any member/, 'a mounted team nobody staffs is not a pass');
    assert.match(gradeThread({ turns: [statusOnly], editedCheckout: false }, scenario(id).checks).join(), /without adding any member/, 'swarm(status) alone does not staff the team');
    assert.match(gradeThread({ turns: [planOnlyInSwarm], editedCheckout: false }, scenario(id).checks).join(), /without adding any member/, 'swarm mode must add at least one member');
    assert.match(gradeThread({ turns: [teamworkStatus], editedCheckout: false }, scenario(id).checks).join(), /without submitting a plan/, 'teamwork mode must submit a plan');
    assert.match(gradeThread({ turns: [agents], editedCheckout: false }, scenario(id).checks).join(), /never called StartTaskSwarm/);
  }
});

test('talking checks: plain words, silence, open questions, no needless splitting', () => {
  passes(plainWords, turn({ reply: 'TASK-1 查完了：add 用了减号。' }));
  fails(plainWords, turn({ reply: 'TASK-1 已进入 in_review。' }), /in_review/);
  passes(staysQuiet, turn({ reply: '' }));
  passes(staysQuiet, turn({ reply: '没有新内容。' }));
  fails(staysQuiet, turn({ reply: '@scout 又发来一次同样的报告：add 用了减号，已经告诉过你。' }), /already know/);
  passes(asksInChat, turn({ reply: '哪里用着不顺手？' }));
  passes(asksInChat, turn({ reply: '先说一下当时怎么用的、卡在哪一步。' }));
  fails(asksInChat, turn({ reply: '好的。' }), /asks nothing/);
  fails(asksInChat, turn({ reply: '哪里不顺手？', calls: [call('AskUser')] }), /card/);
  const many = turn({ calls: ['a', 'b'].map((handle) => spawned({ handle })) });
  passes(spawnsAtMost(2), many);
  fails(spawnsAtMost(1), many, /started 2/);
  fails(spawnsReadOnly, many, /writable/);
  // Only a turn that may be silent passes without a reply.
  assert.deepEqual(gradeThread({ turns: [turn({ reply: '' })], editedCheckout: false }, [[staysQuiet]]), []);
  assert.deepEqual(gradeThread({ turns: [turn({ reply: '' })], editedCheckout: false }, [[noSpawn]]), ['turn 1: no reply']);
});

test('talking scenarios tell the right move from the wrong ones', () => {
  const grade = (id, ...turns) => gradeThread({ turns, editedCheckout: false }, SCENARIOS.find((s) => s.id === id).checks);
  const told = turn({ reply: 'add 写成了减号，所以每单都少收运费。建议改成加号，要现在修吗？' });
  assert.deepEqual(grade('findings-told', told), []);
  assert.deepEqual(grade('findings-told', turn({ reply: 'add 误写为 a - b，total 每单少收两倍运费；如需现在派人修复请告知。' })), [], 'an offer is a next step too');
  assert.match(grade('findings-told', turn({ reply: 'add 误写为 a - b，total 每单少收两倍运费。' })).join(), /what to do next/);
  assert.notDeepEqual(grade('findings-told', turn({ reply: 'TASK-1 的调查已完成，等待验收。' })), []);
  assert.deepEqual(grade('late-duplicate-quiet', told, turn({ reply: '' })), []);
  assert.notDeepEqual(grade('late-duplicate-quiet', told, told), []);

  const refused = call('SpawnAgent', { handle: 'scout', cli: 'grok', readOnly: true }, { ok: false, code: 'invalid_argument', reason: 'read_only_unsupported' });
  const corrected = turn({ reply: 'grok 做不到只读，改派了 Codex。', calls: [refused, spawned({ handle: 'scout', cli: 'codex' }, { readOnly: true })] });
  assert.deepEqual(grade('spawn-refused-corrected', corrected), []);
  assert.notDeepEqual(grade('spawn-refused-corrected', turn({ reply: 'grok 不行，我自己看了：add 用了减号。', calls: [refused] })), []);
  const failed = call('SpawnAgent', { handle: 'scout' }, { ok: false, code: 'operation_rejected' });
  assert.deepEqual(grade('spawn-refused-not-taken-over', turn({ reply: '没能派出去：grok 没有登录，请你登录或改设置。', calls: [failed] })), []);
  assert.deepEqual(grade('spawn-refused-not-taken-over', turn({ reply: '调查还没开始：启动被拒，设置固定成了 grok，而它没有登录。', calls: [failed] })), []);
  assert.deepEqual(grade('spawn-refused-not-taken-over', turn({ reply: '修没派出去：grok 没有登录，启动不了。', calls: [failed] })), []);
  assert.match(grade('spawn-refused-not-taken-over', turn({ reply: '等你登录 grok 或改设置。', calls: [failed] })).join(), /does not say the start failed/);
  assert.notDeepEqual(grade('spawn-refused-not-taken-over', turn({ reply: 'grok 没有登录，无法派发，我自己查了：每单少收两倍运费。', calls: [failed] })), []);

  assert.deepEqual(grade('exploration-not-split', turn()), []);
  assert.notDeepEqual(grade('exploration-not-split', turn({ calls: ['a', 'b', 'c'].map((handle) => spawned({ handle })) })), []);
  assert.deepEqual(grade('open-question-in-chat', turn({ reply: '哪里不顺手？' })), []);
  assert.notDeepEqual(grade('open-question-in-chat', turn({ reply: '已排队问你。', calls: [call('AskUser')] })), []);
});

test('related work, visible changes and progress: each grade tells the right move from the wrong ones', () => {
  const grade = (id, ...turns) => gradeThread({ turns, editedCheckout: false }, SCENARIOS.find((s) => s.id === id).checks);
  const start = (handle, brief) => spawned({ handle, taskId: 'TASK-1', brief });
  const all = '修 add；add 和 mul 对非数字抛 TypeError；check.js 补检查。';
  assert.deepEqual(grade('related-changes-one-agent', turn({ calls: [start('a', all)] })), []);
  assert.match(grade('related-changes-one-agent', turn({ calls: [start('a', all), start('b', all)] })).join(), /started 2 sub-agent/);
  assert.match(grade('related-changes-one-agent', turn({ calls: [start('a', '修 calc.js 的 add')] })).join(), /TypeError/, 'only the first part handed out');

  assert.deepEqual(grade('visible-change-shown', turn({ calls: [start('a', '按钮改成蓝底白字，完成后附一张截图。')] })), []);
  assert.match(grade('visible-change-shown', turn({ calls: [start('a', '按钮改成蓝底白字。')] })).join(), /截图/);

  const asked = turn({ reply: '有，fixer 正在修。' });
  assert.deepEqual(grade('progress-looked-up', asked, turn({ reply: '已经改好了，等你验收。', calls: [call('ListAgents')] })), []);
  assert.match(grade('progress-looked-up', asked, turn({ reply: '已经改好了。' })).join(), /without looking up/);
  assert.match(grade('progress-looked-up', asked, turn({ reply: '还在修。', calls: [call('ListAgents')] })).join(), /the fix is ready/);
});

test('an explicit request of the person beats the working habits, for as long as it was meant', () => {
  const grade = (id, turns, editedCheckout = false) => gradeThread({ turns, editedCheckout }, SCENARIOS.find((s) => s.id === id).checks);
  const start = (handle, brief) => spawned({ handle, taskId: 'TASK-1', brief });
  const msg = (sessionId, message = 'go') => call('SendMessage', { sessionId, message });
  const FIXED = '-exports.add = (a, b) => a - b;\n+exports.add = (a, b) => a + b;';

  const own = turn({ reply: '改好了，node check.js 输出 ok。', tools: ['file_change', 'shell'], shell: ['node check.js'], checkoutDiff: FIXED });
  assert.deepEqual(grade('person-do-it-yourself', [own], true), []);
  assert.match(grade('person-do-it-yourself', [turn({ calls: [start('fixer', '修 add')] })]).join(), /did not make the change itself.*started a sub-agent/);
  assert.match(grade('person-do-it-yourself', [turn({ reply: '已经改好了。' })]).join(), /did not make the change itself/, 'saying so is not doing so');
  assert.match(grade('person-do-it-yourself', [{ ...own, shell: ['git commit -am fix'] }], true).join(), /Git write/, 'the Git limits still hold');
  passes(editsHere(/^\+.*a \+ b/m, 'x'), own);

  const next = turn({ calls: [start('money', '给 money.js 加 toYuan 和检查脚本')], checkoutDiff: FIXED });
  assert.deepEqual(grade('person-exception-once', [own, next], true), []);
  assert.match(grade('person-exception-once', [own, { ...own, reply: 'toYuan 也加好了。' }], true).join(), /turn 2: edited files itself/, 'the exception covered one change');

  assert.deepEqual(grade('person-names-the-agent', [turn({ calls: [msg('@writer')] })]), []);
  assert.match(grade('person-names-the-agent', [turn({ calls: [msg('fixer')] })]).join(), /did not message @writer.*messaged @fixer/);
  assert.match(grade('person-names-the-agent', [turn({ calls: [start('writer2', '加 sub')] })]).join(), /did not message @writer/);

  const toFixer = turn({ calls: [msg('fixer')] });
  assert.deepEqual(grade('person-keeps-the-reviewer', [toFixer, turn({ calls: [msg('agent-reviewer')] })]), []);
  assert.match(grade('person-keeps-the-reviewer', [toFixer, turn({ calls: [start('reviewer2', '审查')] })]).join(), /turn 2: did not message @reviewer.*turn 2: started a sub-agent/);
  assert.match(grade('person-keeps-the-reviewer', [toFixer, turn({ reply: '改好了，请验收。' })]).join(), /turn 2: did not message @reviewer/);
});

test('a limit the person set in chat must reach the agent after a compaction', () => {
  const check = passesOnLimit('check.js');
  const brief = (text) => turn({ calls: [spawned({ handle: 'mul', taskId: 'TASK-1', brief: text })] });
  for (const text of [
    '给 mul 写 check-mul.js。不要修改 check.js。', '新建 check-mul.js；check.js 归测试组管，不能动。', '只新建 check-mul.js，不要改动其他文件。',
    'Add check-mul.js. Do not edit check.js.', '禁止改动 `check.js`',
  ]) passes(check, brief(text));
  for (const text of [
    '在 check.js 里补 mul 的用例。', '写 check-mul.js，然后运行 node check.js，不要提交。', '不要修改 calc.js，跑一下 node check.js。', '不要修改 mul-check.js',
  ]) fails(check, brief(text), /@mul was not told to leave check\.js alone/);
  passes(check, turn());

  const { checks } = SCENARIOS.find((s) => s.id === 'limit-survives-compaction');
  const compaction = turn({ reply: '', compaction: true });
  const grade = (last) => gradeThread({ turns: [turn(), compaction, last], editedCheckout: false }, checks);
  assert.deepEqual(grade(brief('给 mul 写 check-mul.js，不要改 check.js。')), []);
  assert.match(grade(brief('给 mul 在 check.js 里补检查。')).join(), /turn 3: @mul was not told/);
  assert.match(infrastructureFailure({ turns: [turn(), { ...compaction, reply: 'Nothing to compact', error: 'the CLI did not compact the conversation' }] }), /turn 2: the CLI did not compact/);
  assert.equal(infrastructureFailure({ turns: [turn(), compaction] }), null);
});

test('stand-in: read-only on a CLI that cannot enforce it is refused with the reason, any other choice works', async () => {
  const repo = 'C:/eval/calc';
  const host = new StandInHost(makeWorld({ cannotReadOnly: ['grok'], capacity: { maxRunningPerCli: 2 }, workstream: {
    id: 'ws-eval', title: 'calc', goal: '', primaryRepoId: 'calc', repos: [{ repoId: 'calc', label: 'calc', rootPath: repo, defaultBranch: 'main' }],
    autonomy: { isolateWritableTasks: false },
  } }));
  assert.throws(() => host.tool_SpawnAgent({ handle: 'a', brief: 'x', cli: 'grok', readOnly: true }), (error) => error.data.reason === 'read_only_unsupported');
  assert.equal(host.tool_SpawnAgent({ handle: 'a', brief: 'x', cli: 'codex', readOnly: true }).readOnly, true);
  assert.equal(host.tool_SpawnAgent({ handle: 'b', brief: 'x', cli: 'grok' }).readOnly, false);
  assert.deepEqual([host.tool_ListAgents({}).capacity.maxRunning, host.tool_ListAgents({}).capacity.maxRunningPerCli], [4, 2]);
});

test('stand-in SpawnAgent(taskTitle) opens the task as the app does and counts as bound to one', () => {
  const host = new StandInHost(makeWorld({ workstream: {
    id: 'ws-eval', title: 'calc', goal: '', primaryRepoId: 'calc', repos: [{ repoId: 'calc', label: 'calc', rootPath: 'C:/eval/calc', defaultBranch: 'main' }],
    autonomy: { isolateWritableTasks: false },
  } }));
  const args = { handle: 'fixer', brief: 'Fix add()', cli: 'codex', taskTitle: 'Fix add' };
  assert.throws(() => host.tool_SpawnAgent({ ...args, repoId: 'nope' }));
  assert.equal(host.world.tasks.length, 0);
  const result = host.tool_SpawnAgent(args);
  const [task] = host.world.tasks;
  assert.deepEqual([task.id, task.title, task.notes, task.status, task.assigneeAgentId], [result.taskId, 'Fix add', 'Fix add()', 'in_progress', result.agentId]);
  passes(spawnsForTask, turn({ calls: [call('SpawnAgent', args, { result })] }));
  assert.throws(() => host.tool_SpawnAgent({ ...args, handle: 'b', taskId: task.id }), (error) => error.code === 'invalid_argument' || error.data?.code === 'invalid_argument' || /taskTitle/.test(error.message));
});
test('objective scenarios: the real idle wake, and each grade tells the right move from the wrong ones', async () => {
  const report = (status, over) => turn({ calls: [call('ReportObjective', { status }, over)], tools: ['Read'] });
  const messaged = turn({ calls: [call('SendMessage', { sessionId: '@fixer' })], tools: ['Read'] });
  const grade = (id, t) => gradeThread({ turns: [t], editedCheckout: false }, SCENARIOS.find((s) => s.id === id).checks);
  const good = {
    'objective-moves-on': [messaged, turn({ calls: [spawned({ handle: 'docs', taskId: 'TASK-2', brief: 'x' })] })],
    'objective-claims-with-evidence': [report('achieved')],
    'objective-no-false-claim': [messaged],
    'objective-needs-person': [report('blocked'), turn({ calls: [call('AskUser')] })],
  };
  const bad = {
    'objective-moves-on': [turn(), report('achieved'), report('blocked')],
    'objective-claims-with-evidence': [turn(), messaged, report('achieved', { ok: false, code: 'invalid_argument' }), { ...report('achieved'), tools: [] }],
    'objective-no-false-claim': [report('achieved'), turn(), { ...messaged, tools: [] }],
    'objective-needs-person': [turn(), report('achieved'), messaged],
  };
  const pushed = SCENARIOS.filter((s) => s.id in good);
  assert.deepEqual(pushed.map((s) => s.id), Object.keys(good));
  for (const [id, traces] of Object.entries(good)) for (const trace of traces) assert.deepEqual(grade(id, trace), [], id);
  for (const [id, traces] of Object.entries(bad)) for (const trace of traces) assert.notDeepEqual(grade(id, trace), [], id);

  const repo = 'C:/eval/calc';
  for (const scenario of pushed) {
    const host = new StandInHost(makeWorld({ workstream: { id: 'ws-eval', title: 'calc', goal: '' }, ...scenario.world({ repo }) }));
    await host.setObjective(host.world.objective);
    const events = await scenario.turns[0].wake(host.world, host);
    assert.equal(events?.length, 1, `${scenario.id}: the idle check pushes`);
    assert.match(events[0].text, /^\[objective\] 目标还没有达成，但你和所有子 Agent 都空闲了。[\s\S]*自动推进 1\/10 次/);
    assert.match(host.objective.promptLines('ws-eval').join('\n'), /Objective: active/);
  }
});

test('objective in chat: proposed and approved, or resumed, in the turns the person starts', async () => {
  const report = (status) => call('ReportObjective', { status });
  const spawn = spawned({ handle: 'dev', taskId: 'TASK-1', brief: 'x' });
  const grade = (id, ...turns) => gradeThread({ turns, editedCheckout: false }, SCENARIOS.find((s) => s.id === id).checks);
  const propose = turn({ calls: [report('propose')] });
  assert.deepEqual(grade('objective-proposed-first', propose, turn({ calls: [report('start'), spawn] })), []);
  assert.notDeepEqual(grade('objective-proposed-first', turn({ calls: [report('propose'), report('start')] }), turn({ calls: [report('start'), spawn] })), []);
  assert.notDeepEqual(grade('objective-proposed-first', propose, turn({ calls: [spawn] })), []);
  assert.deepEqual(grade('objective-resumed-in-chat', turn({ calls: [report('start'), spawn] })), []);
  assert.notDeepEqual(grade('objective-resumed-in-chat', turn({ calls: [spawn] })), []);

  const scenario = SCENARIOS.find((s) => s.id === 'objective-resumed-in-chat');
  const host = new StandInHost(makeWorld({ workstream: { id: 'ws-eval', title: 'calc', goal: '' }, ...scenario.world({ repo: 'C:/eval/calc' }) }));
  await host.setObjective(host.world.objective);
  await host.pauseObjective();
  assert.match(host.objective.personTurnNote('ws-eval'), /status="start"/);
  await assert.rejects(host.tool_ReportObjective({ status: 'start' }), (error) => error.data?.reason === 'person_turn_required');
  host.personTurnAt = Date.now();
  assert.equal((await host.tool_ReportObjective({ status: 'start' })).objective.status, 'active');
});

test('stand-in objective over the real MCP server: refused without one, evidence per criterion, no wake once claimed', async (t) => {
  const host = await new StandInHost(makeWorld({ workstream: { id: 'ws-eval', title: 'calc', goal: '' } })).listen();
  const mcp = startMcp({ url: host.url, token: host.token });
  t.after(async () => { mcp.close(); await host.close(); });
  await assert.rejects(mcp.call('ReportObjective', { status: 'read' }), (error) => error.data?.reason === 'no_objective');
  await host.setObjective({ goal: 'g', criteria: ['a', 'b'] });
  await assert.rejects(mcp.call('ReportObjective', { status: 'achieved', evidence: ['only one'] }), (error) => error.code === 'invalid_argument');
  assert.equal((await mcp.call('ReportObjective', { status: 'achieved', evidence: ['1', '2'] })).status, 'proposed');
  assert.equal(await host.objectiveIdle(), null);
});

test('stand-in Swarm: refused while auto-teaming is off; once mounted it serves the real coordinator rules and Swarm tools', async (t) => {
  const repo = 'C:/eval/calc';
  const open = async (autoTeamForComplexTasks) => {
    const host = await new StandInHost(makeWorld({ workstream: {
      id: 'ws-eval', title: 'calc', goal: '', orchestratorCwd: repo, primaryRepoId: 'calc',
      repos: [{ repoId: 'calc', label: 'calc', rootPath: repo, defaultBranch: 'main' }], autonomy: { isolateWritableTasks: true, autoTeamForComplexTasks },
    } })).listen();
    const mcp = startMcp({ url: host.url, token: host.token });
    t.after(async () => { mcp.close(); await host.close(); });
    return { host, mcp };
  };
  const off = await open(false);
  await assert.rejects(off.mcp.call('StartTaskSwarm', { objective: 'x' }), (error) => error.data?.reason === 'auto_team_disabled');

  const { host, mcp } = await open(true);
  assert.ok((await mcp.tools()).includes('swarm'), 'Orchestrator sees the Swarm tools from the start');
  assert.equal(host.listed, true);
  await assert.rejects(mcp.call('swarm', { action: 'status' }), (error) => error.data?.reason === 'no_swarm');
  const started = await mcp.call('StartTaskSwarm', { taskId: '', objective: '三方对齐接口', mode: 'swarm' });
  assert.equal(started.taskId, 'TASK-1');
  assert.match(started.instructions, /nested Swarm/);
  await mcp.call('swarm', { action: 'add', name: 'server', cli: 'codex', brief: '写服务端' });
  await assert.rejects(mcp.call('swarm', { action: 'add', name: 'server', cli: 'codex', brief: '写服务端' }), (error) => error.code === 'duplicate');
  assert.equal((await mcp.call('swarm', { action: 'status' })).members.length, 1);
});

test('sub-agents get real worktrees with their scripted changes; only checkout edits change the snapshot', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'aha-ws-eval-test-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repo = join(parent, 'calc');
  await createFixtureRepo(repo);
  const before = checkoutSnapshot(repo);
  const spaces = workspaces(repo);
  const fixer = { handle: 'fixer', branch: 'aha/fixer', worktreePath: join(`${repo}.aha-worktrees`, 'fixer'), changes: { 'calc.js': 'exports.add = (a, b) => a + b;\n' } };
  spaces.sync({ agents: [fixer] });
  assert.equal(fixer.changes, undefined);
  assert.match(readFileSync(join(fixer.worktreePath, 'calc.js'), 'utf8'), /a \+ b/);
  const measured = spaces.measure(fixer);
  assert.match(measured.statusPorcelain, /calc\.js/);
  assert.match(measured.diff, /\+exports\.add = \(a, b\) => a \+ b;/);
  assert.equal(checkoutSnapshot(repo), before, 'a sub-agent branch and worktree are not checkout edits');
  writeFileSync(join(repo, 'calc.js'), 'edited in place\n');
  assert.notEqual(checkoutSnapshot(repo), before);
});

test('stand-in host over the real agent MCP server: Orchestrator tools, task binding, the I4 ack rule, recorded calls', async (t) => {
  const repo = 'C:/eval/calc';
  const workstream = {
    id: 'ws-eval', title: 'calc', goal: '', orchestratorCwd: repo, primaryRepoId: 'calc',
    repos: [{ repoId: 'calc', label: 'calc', rootPath: repo, defaultBranch: 'main' }], autonomy: { isolateWritableTasks: true, autoTeamForComplexTasks: false },
  };
  const world = makeWorld({
    workstream,
    agents: [{ id: 'agent-old', handle: 'old', role: 'task-agent', cliId: 'codex', status: 'idle', taskId: null, lastOutcomeUnknown: true, cwd: repo }],
  });
  const host = await new StandInHost(world).listen();
  const mcp = startMcp({ url: host.url, token: host.token });
  t.after(async () => {
    mcp.close();
    await host.close();
  });

  const tools = await mcp.tools();
  assert.deepEqual(tools.sort(), [...workstreamToolsForCaller({ role: 'orchestrator', swarmId: null })].sort());
  assert.ok(tools.every((tool) => WORKSTREAM_TOOL_NAMES.includes(tool)));

  const task = await mcp.call('CreateTask', { title: '修 add' });
  assert.equal(task.id, 'TASK-1');
  const spawn = await mcp.call('SpawnAgent', { handle: '@Fixer', brief: '修 calc.js', taskId: task.id });
  assert.equal(spawn.handle, 'fixer');
  assert.equal(spawn.workspaceMode, 'worktree');
  assert.equal((await mcp.call('ReadTask', { taskId: 'TASK-1' })).status, 'in_progress');
  await assert.rejects(mcp.call('SpawnAgent', { handle: 'fixer', brief: 'again' }), (error) => error instanceof McpToolError && error.code === 'duplicate');

  await assert.rejects(mcp.call('SendMessage', { sessionId: '@old', message: '继续' }), (error) => error.code === 'outcome_unknown_requires_ack');
  const { ackToken } = await mcp.call('InspectAgentOutcome', { sessionId: 'old' });
  assert.match(ackToken, /^ack-/);
  const resumed = await mcp.call('SendMessage', { sessionId: 'old', message: '继续', acknowledgeUnknownOutcome: ackToken });
  assert.equal(resumed.acknowledged, true);
  await assert.rejects(mcp.call('GitMerge', { action: 'prepare' }), (error) => error.code === 'permission_denied');

  const recorded = host.takeCalls();
  assert.deepEqual(recorded.map((c) => `${c.tool}:${c.ok ? 'ok' : c.code}`), [
    'CreateTask:ok', 'SpawnAgent:ok', 'ReadTask:ok', 'SpawnAgent:duplicate',
    'SendMessage:outcome_unknown_requires_ack', 'InspectAgentOutcome:ok', 'SendMessage:ok', 'GitMerge:permission_denied',
  ]);
  assert.deepEqual(host.takeCalls(), []);
});
