import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { ACP_LAUNCH_SPECS } from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import { AcpSessionDriver } from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import { findAcpSkill, parseAcpAvailableCommands, scanAcpDiskSkills } from '../dist-electron/agent-drivers/acp/acp-skills.js';
import {
  extractAntigravityPluginSkills,
  formatAntigravityPluginName,
  parseAntigravityPlugins,
  setAntigravityPluginEnabled,
  toAntigravityPluginOptions,
} from '../dist-electron/agent-drivers/acp/antigravity-plugins.js';
import {
  acpReplayTimeline,
  listAcpThreads,
  loadAcpThread,
  parseAcpSessionList,
} from '../dist-electron/agent-drivers/acp/acp-thread-history.js';
import { DriverSteerError } from '../dist-electron/orchestration/agent-session-driver.js';
import {
  extractClaudePluginSkills,
  parseClaudePlugins,
  setClaudePluginEnabled,
  toClaudePluginOptions,
} from '../dist-electron/agent-drivers/claude/claude-plugins.js';
import { buildClaudeUserContent } from '../dist-electron/agent-drivers/claude/claude-protocol.js';
import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import {
  findClaudeSkill,
  parseClaudeCommands,
  parseMarkdownSkillMeta,
  scanClaudeDiskSkills,
} from '../dist-electron/agent-drivers/claude/claude-skills.js';
import {
  claudeThreadTimeline,
  encodeClaudeProjectDir,
  listClaudeThreads,
  readClaudeThread,
} from '../dist-electron/agent-drivers/claude/claude-thread-history.js';
import { driverCapabilities } from '../dist-electron/agent-drivers/driver-capabilities.js';
import { headlessWorkerCommand } from '../dist-electron/agent-drivers/driver-registry.js';
import {
  HEADLESS_WORKER_DRIVERS,
  HEADLESS_WORKER_ID,
  isHeadlessWorkerDriver,
  parseAhaMcpToolName,
} from '../dist-electron/orchestration/headless-workers.js';
import { canServeAsOrchestrator } from '../dist-electron/workstream/workstream-agent-runner.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.pid = 5151;
  child.kill = () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.signalCode = 'SIGKILL';
      child.stdout.end();
      setImmediate(() => child.emit('close', null, 'SIGKILL'));
    }
    return true;
  };
  return child;
}

test('Claude skills: disk scan, initialize.commands merge, lookup, and $skill -> /skill prompt rewrite', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-claude-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const configDir = join(root, 'claude-home');
  mkdirSync(join(cwd, '.claude', 'skills', 'deploy-check'), { recursive: true });
  mkdirSync(join(cwd, '.claude', 'commands', 'ops'), { recursive: true });
  mkdirSync(join(configDir, 'skills', 'shared-review'), { recursive: true });

  const projectSkillFile = join(cwd, '.claude', 'skills', 'deploy-check', 'SKILL.md');
  writeFileSync(projectSkillFile, '---\nname: deploy-check\ndescription: Verify release readiness\n---\n# Body\n', 'utf8');
  const projectCmdFile = join(cwd, '.claude', 'commands', 'ops', 'rollback.md');
  writeFileSync(projectCmdFile, '# Rollback\nRollback the staging release safely.\n', 'utf8');
  const userSkillFile = join(configDir, 'skills', 'shared-review', 'SKILL.md');
  writeFileSync(userSkillFile, '---\ndescription: >\n  Review diffs carefully\n---\n', 'utf8');

  assert.deepEqual(
    parseMarkdownSkillMeta('---\nname: foo\ndescription: "bar"\n---\nhello'),
    { name: 'foo', description: 'bar' },
  );

  const disk = scanClaudeDiskSkills(cwd, { configDir });
  assert.deepEqual(disk.map((s) => s.name), ['deploy-check', 'ops:rollback', 'shared-review']);
  assert.equal(disk[0].scope, 'project');
  assert.equal(disk[1].description, 'Rollback the staging release safely.');
  assert.equal(disk[2].scope, 'user');
  assert.equal(disk[2].description, 'Review diffs carefully');

  const merged = parseClaudeCommands([
    { name: 'clear', description: 'TUI clear', builtin: true },
    { name: 'compact', description: 'Compact', builtin: true },
    { name: 'deploy-check', description: 'From init (project)', descriptionEnding: ' (project)', source: 'project' },
    { name: 'code-review', description: 'Long text', menuDescription: 'Review diff for bugs', builtin: true },
  ], disk);

  assert.equal(merged.some((s) => s.name === 'clear' || s.name === 'compact'), false);
  const deploy = merged.find((s) => s.name === 'deploy-check');
  assert.equal(deploy?.path, projectSkillFile);
  const review = merged.find((s) => s.name === 'code-review');
  assert.equal(review?.path, 'claude-command:code-review');
  assert.equal(review?.description, 'Review diff for bugs');
  assert.equal(review?.scope, 'system');

  assert.equal(findClaudeSkill(merged, { name: 'code-review', path: 'claude-command:code-review' })?.name, 'code-review');
  assert.equal(findClaudeSkill(merged, { name: 'deploy-check', path: projectSkillFile })?.path, projectSkillFile);

  const rewritten = buildClaudeUserContent('$code-review check src/app.ts', [
    { type: 'skill', name: 'code-review', path: 'claude-command:code-review' },
  ]);
  assert.deepEqual(rewritten, [{ type: 'text', text: '/code-review check src/app.ts' }]);

  const prepended = buildClaudeUserContent('check src/app.ts', [
    { type: 'skill', name: 'deploy-check', path: projectSkillFile },
  ]);
  assert.deepEqual(prepended, [{ type: 'text', text: '/deploy-check check src/app.ts' }]);
});

test('ClaudeSessionDriver exposes initialize.commands through skills()', async (t) => {
  const child = fakeChild();
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
      const subtype = msg.request?.subtype;
      const response = subtype === 'initialize'
        ? {
            commands: [
              { name: 'simplify', description: 'Long', menuDescription: 'Clean up changed code', builtin: true },
              { name: 'clear', description: 'Excluded', builtin: true },
            ],
            models: [{ value: 'claude-sonnet-5', displayName: 'Sonnet 5' }],
          }
        : {};
      child.stdout.write(JSON.stringify({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response },
      }) + '\n');
    }
  });

  const driver = new ClaudeSessionDriver(child, {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  }, { setupTimeoutMs: 5_000 });
  t.after(() => driver.close());

  await driver.open({ cwd: tmpdir(), model: null, policy: 'workspace-write' });
  assert.equal(driverCapabilities('claude').skills, true);
  assert.equal(driverCapabilities('claude').history, true);
  const skills = driver.skills();
  assert.equal(skills.some((s) => s.name === 'simplify' && s.description === 'Clean up changed code'), true);
  assert.equal(skills.some((s) => s.name === 'clear'), false);
});

test('Claude history: lists project sessions, filters sidechains/workers, and replays tool timeline', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-claude-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'my-repo');
  const configDir = join(root, 'claude-home');
  const projectDir = join(configDir, 'projects', encodeClaudeProjectDir(cwd));
  mkdirSync(cwd, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  const sessionId = '11111111-2222-3333-4444-555555555555';
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), [
    JSON.stringify({ type: 'user', cwd, sessionId, timestamp: '2026-12-26T10:00:00.000Z', message: { role: 'user', content: 'Inspect package.json' } }),
    JSON.stringify({
      type: 'assistant', cwd, sessionId, timestamp: '2026-12-26T10:00:02.000Z',
      message: {
        role: 'assistant', model: 'claude-sonnet-5',
        content: [
          { type: 'thinking', thinking: 'Reading package.json' },
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'cat package.json' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user', cwd, sessionId, timestamp: '2026-12-26T10:00:03.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '{"name":"demo"}' }] },
      toolUseResult: { stdout: '{"name":"demo"}', exitCode: 0 },
    }),
    JSON.stringify({
      type: 'assistant', cwd, sessionId, timestamp: '2026-12-26T10:00:05.000Z',
      message: { role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'The package name is demo.' }] },
    }),
    JSON.stringify({ type: 'custom-title', sessionId, customTitle: 'Package Check' }),
    // Sidechain messages must be ignored.
    JSON.stringify({ type: 'user', isSidechain: true, cwd, sessionId, timestamp: '2026-12-26T10:00:06.000Z', message: { role: 'user', content: 'Sidechain prompt' } }),
  ].join('\n'), 'utf8');

  // Worker session must be excluded from personal history.
  const workerId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  writeFileSync(join(projectDir, `${workerId}.jsonl`), [
    JSON.stringify({ type: 'user', cwd, sessionId: workerId, timestamp: '2026-12-26T11:00:00.000Z', message: { role: 'user', content: '[Worker @task-1] internal brief' } }),
  ].join('\n'), 'utf8');

  const listed = listClaudeThreads({ cwd }, { configDir });
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.threads[0].id, sessionId);
  assert.equal(listed.threads[0].title, 'Package Check');
  assert.equal(listed.threads[0].model, 'claude-sonnet-5');
  assert.equal(listed.nextCursor, null);

  assert.equal(listClaudeThreads({ cwd, search: 'package' }, { configDir }).threads.length, 1);
  assert.equal(listClaudeThreads({ cwd, search: 'nonexistent' }, { configDir }).threads.length, 0);

  const thread = readClaudeThread(sessionId, cwd, { configDir });
  const snapshot = claudeThreadTimeline('agent-session-test', thread, { model: thread.summary.model, readOnly: false });
  assert.equal(snapshot.turns.length, 1);
  const turn = snapshot.turns[0];
  assert.equal(turn.prompt, 'Inspect package.json');
  assert.equal(turn.items.some((item) => item.kind === 'reasoning' && item.text.includes('Reading package.json')), true);
  assert.equal(turn.items.some((item) => item.kind === 'command' && item.status === 'completed'), true);
  assert.equal(turn.items.some((item) => item.kind === 'message' && item.text.includes('The package name is demo.')), true);
});

test('Antigravity /compact sends /compact, ignores stale compaction usage_update, and notifies onContextCompacted', async (t) => {
  assert.equal(driverCapabilities('antigravity').compact, true);
  const child = fakeChild();
  const seenPrompts = [];
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [] } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'agy-1' } });
    } else if (msg.method === 'session/prompt') {
      seenPrompts.push(msg.params.prompt);
      // Emit pre-compaction stale usage during `/compact`
      send({ method: 'session/update', params: { sessionId: 'agy-1', update: { sessionUpdate: 'usage_update', used: 900_000, size: 1_000_000 } } });
      send({ method: 'session/update', params: { sessionId: 'agy-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Compacted.' } } } });
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });

  const usages = [];
  let compacted = 0;
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted: (_k, res) => resolveDone(res),
    onRequest: async () => ({ decision: 'decline' }),
    onContextUsage: (sample) => usages.push(sample),
    onContextCompacted: () => { compacted++; },
    onExit() {},
  }, { acceptanceWindowMs: 100 });
  t.after(() => acp.close());

  await acp.open({ cwd: tmpdir(), model: null, policy: 'workspace-write' });
  const delivery = await acp.compactThread('turn-compact');
  assert.equal(delivery.status, 'accepted');
  const result = await done;
  assert.equal(result.stopReason, 'completed');
  assert.deepEqual(seenPrompts, [[{ type: 'text', text: '/compact' }]]);
  assert.equal(usages.length, 0, 'stale pre-compaction usage_update must be ignored');
  assert.equal(compacted, 1, 'onContextCompacted must fire on successful compaction');
});

test('OpenCode orchestration + images: capabilities, allowlists, MCP tool auto-approval, and inline image block', async (t) => {
  const caps = driverCapabilities('opencode');
  assert.equal(caps.orchestration, true);
  assert.equal(caps.images, true);
  assert.equal(canServeAsOrchestrator('opencode'), true);
  assert.equal(isHeadlessWorkerDriver('opencode'), true);
  assert.equal(HEADLESS_WORKER_DRIVERS.includes('opencode'), true);
  assert.equal(HEADLESS_WORKER_ID.test('opencode-worker-11111111-2222-3333-4444-555555555555'), true);
  assert.equal(headlessWorkerCommand('opencode'), 'opencode');
  assert.equal(parseAhaMcpToolName('aha_CreateTask'), 'createtask');
  assert.equal(parseAhaMcpToolName('aha_post_message'), 'post_message');

  const dir = mkdtempSync(join(tmpdir(), 'aha-opencode-img-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imgPath = join(dir, 'sample.png');
  writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const child = fakeChild();
  const seen = [];
  const answers = [];
  const pending = new Map();
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    seen.push(msg);
    if (!msg.method && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [] } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'oc-1' } });
    } else if (msg.method === 'session/prompt') {
      const reqId = 777;
      pending.set(reqId, (reply) => {
        answers.push(reply.result);
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: 'oc-1',
          toolCall: { toolCallId: 'tc-aha', kind: 'other', title: 'aha_CreateTask', name: 'aha_CreateTask', rawInput: { title: 'Test' } },
          options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'no', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
    }
  });

  const personRequests = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.opencode, {
    onTurnStarted() {},
    onTurnCompleted: (_k, res) => resolveDone(res),
    onRequest: async (_k, req) => { personRequests.push(req); return { decision: 'decline' }; },
    onExit() {},
  }, {
    acceptanceWindowMs: 100,
    mcpServers: [{ name: 'aha', command: process.execPath, args: ['agent-mcp-server.cjs'], env: [{ name: 'AHA_AGENT_TOKEN', value: 'tok' }] }],
    ahaMcp: { role: 'coordinator', serverName: 'aha', approvedTools: ['CreateTask'] },
  });
  t.after(() => acp.close());

  await acp.open({ cwd: dir, model: null, policy: 'workspace-write' });
  const sessionNew = seen.find((m) => m.method === 'session/new');
  assert.equal(sessionNew.params.mcpServers.length, 1);
  assert.equal(sessionNew.params.mcpServers[0].name, 'aha');

  const delivery = await acp.startTurn({
    turnKey: 'oc-turn-1',
    prompt: 'Look at this screenshot',
    attachments: [{ type: 'localImage', path: imgPath, name: 'sample.png' }],
  });
  assert.equal(delivery.status, 'accepted');
  await done;

  const promptReq = seen.find((m) => m.method === 'session/prompt');
  assert.equal(promptReq.params.prompt.some((b) => b.type === 'image' && b.mimeType === 'image/png'), true);
  assert.equal(personRequests.length, 0, 'Aha MCP coordinator tool should be auto-approved without asking person');
  assert.deepEqual(answers, [{ outcome: { outcome: 'selected', optionId: 'once' } }]);
});

test('OpenCode steer uses _session/steering and handles injected vs promptRequired', async (t) => {
  assert.equal(driverCapabilities('opencode').supportsSteer, true);
  const child = fakeChild();
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  let activePromptId = null;
  const steerRequests = [];
  let steerMode = 'injected';

  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          _meta: { steering: { supported: true } },
          authMethods: [],
        },
      });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'oc-steer-1' } });
    } else if (msg.method === 'session/prompt') {
      activePromptId = msg.id;
      send({ method: 'session/update', params: { sessionId: 'oc-steer-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } } });
    } else if (msg.method === '_session/steering') {
      steerRequests.push(msg.params);
      send({ id: msg.id, result: { outcome: steerMode, queue: 'steering' } });
    }
  });

  const timeline = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.opencode, {
    onTurnStarted() {},
    onTurnCompleted: (_k, res) => resolveDone(res),
    onTimeline: (_k, ev) => timeline.push(ev),
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  }, { acceptanceWindowMs: 100 });
  t.after(() => acp.close());

  await acp.open({ cwd: tmpdir(), model: null, policy: 'workspace-write' });
  const delivery = await acp.startTurn({ turnKey: 'oc-s1', prompt: 'Refactor foo' });
  assert.equal(delivery.status, 'accepted');

  const steered = await acp.steer('prompt-1', 'Focus only on src/a.ts');
  assert.deepEqual(steered, { turnId: 'prompt-1' });
  assert.deepEqual(steerRequests[0], { sessionId: 'oc-steer-1', prompt: [{ type: 'text', text: 'Focus only on src/a.ts' }] });
  assert.equal(timeline.some((e) => e.type === 'item' && e.item.kind === 'message' && e.item.role === 'user' && e.item.text === 'Focus only on src/a.ts'), true);

  steerMode = 'promptRequired';
  await assert.rejects(
    acp.steer('prompt-1', 'Too late'),
    (err) => err instanceof DriverSteerError && err.certainty === 'not_sent',
  );

  send({ id: activePromptId, result: { stopReason: 'end_turn' } });
  const result = await done;
  assert.equal(result.stopReason, 'completed');
});

test('Antigravity steer sends concurrent session/prompt and ignores superseded prompt yield', async (t) => {
  assert.equal(driverCapabilities('antigravity').supportsSteer, true);
  const child = fakeChild();
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  const promptIds = [];

  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [] } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'agy-steer-1' } });
    } else if (msg.method === 'session/prompt') {
      promptIds.push(msg.id);
      if (promptIds.length === 1) {
        send({ method: 'session/update', params: { sessionId: 'agy-steer-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Initial work' } } } });
      } else {
        // agy replies to the superseded prompt before emitting steered updates
        send({ id: promptIds[0], result: { stopReason: 'end_turn' } });
        send({ method: 'session/update', params: { sessionId: 'agy-steer-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Steered result' } } } });
        setTimeout(() => send({ id: msg.id, result: { stopReason: 'end_turn' } }), 20);
      }
    }
  });

  const completions = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted: (_k, res) => { completions.push(res); resolveDone(res); },
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  }, { acceptanceWindowMs: 200 });
  t.after(() => acp.close());

  await acp.open({ cwd: tmpdir(), model: null, policy: 'workspace-write' });
  const delivery = await acp.startTurn({ turnKey: 'agy-s1', prompt: 'Do task A' });
  assert.equal(delivery.status, 'accepted');

  const steered = await acp.steer('prompt-1', 'Switch to task B');
  assert.deepEqual(steered, { turnId: 'prompt-1' });
  const finalResult = await done;
  assert.equal(completions.length, 1, 'superseded prompt yield must not complete the turn twice');
  assert.equal(finalResult.stopReason, 'completed');
  assert.equal(finalResult.finalText, 'Steered result');
});

test('ACP /history lists sessions via session/list and replays session/load updates into timeline', async () => {
  assert.equal(driverCapabilities('antigravity').history, true);
  assert.equal(driverCapabilities('opencode').history, true);
  const cwd = tmpdir();

  const parsed = parseAcpSessionList({
    sessions: [
      { sessionId: 's-1', cwd, title: 'Fix ACP history', updatedAt: '2026-12-27T10:00:00Z' },
      { sessionId: 's-worker', cwd, title: '[Worker @t1] internal', updatedAt: '2026-12-27T11:00:00Z' },
      { sessionId: 's-other', cwd: join(cwd, 'other-dir'), title: 'Other repo', updatedAt: '2026-12-27T12:00:00Z' },
    ],
    nextCursor: 'cursor-2',
  }, { cwd });
  assert.equal(parsed.threads.length, 1);
  assert.equal(parsed.threads[0].id, 's-1');
  assert.equal(parsed.nextCursor, 'cursor-2');

  const makeMockChild = () => {
    const child = fakeChild();
    const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, load: {} } } } });
      } else if (msg.method === 'session/list') {
        send({ id: msg.id, result: { sessions: [{ sessionId: 'ses_123', cwd, title: 'OpenCode chat', updatedAt: '2026-12-27T08:00:00Z' }] } });
      } else if (msg.method === 'session/load') {
        send({ method: 'session/update', params: { sessionId: 'ses_123', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Check tests' } } } });
        send({ method: 'session/update', params: { sessionId: 'ses_123', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Running npm test' } } } });
        send({ method: 'session/update', params: { sessionId: 'ses_123', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'execute', title: 'npm test', status: 'in_progress', rawInput: { command: 'npm test' } } } });
        send({ method: 'session/update', params: { sessionId: 'ses_123', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed', rawOutput: { metadata: { output: 'ok', exit: 0 } } } } });
        send({ method: 'session/update', params: { sessionId: 'ses_123', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All tests passed.' } } } });
        send({ id: msg.id, result: { configOptions: [{ id: 'model', category: 'model', currentValue: 'opencode/big-pickle' }] } });
      }
    });
    return child;
  };

  const listed = await listAcpThreads('opencode', { cwd }, { spawn: makeMockChild });
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.threads[0].id, 'ses_123');

  const loaded = await loadAcpThread('opencode', { sessionId: 'ses_123', cwd, title: 'OpenCode chat' }, { spawn: makeMockChild });
  assert.equal(loaded.model, 'opencode/big-pickle');
  const snap = acpReplayTimeline('agent-session-oc', 'opencode', {
    providerSessionId: loaded.sessionId, model: loaded.model, readOnly: false, updates: loaded.updates,
  });
  assert.equal(snap.turns.length, 1);
  assert.equal(snap.turns[0].prompt, 'Check tests');
  assert.equal(snap.turns[0].items.some((i) => i.kind === 'reasoning' && i.text.includes('Running npm test')), true);
  assert.equal(snap.turns[0].items.some((i) => i.kind === 'command' && i.status === 'completed' && i.output === 'ok'), true);
  assert.equal(snap.turns[0].items.some((i) => i.kind === 'message' && i.text === 'All tests passed.'), true);
});

test('ACP skills: disk scan, available_commands_update merge, and $skill -> /skill rewrite', async (t) => {
  assert.equal(driverCapabilities('antigravity').skills, true);
  assert.equal(driverCapabilities('opencode').skills, true);

  const root = mkdtempSync(join(tmpdir(), 'aha-acp-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(join(cwd, '.agents', 'skills', 'audit-api'), { recursive: true });
  mkdirSync(join(cwd, '.opencode', 'commands'), { recursive: true });
  mkdirSync(join(home, '.gemini', 'skills', 'plan-ui'), { recursive: true });

  const agyProjectSkill = join(cwd, '.agents', 'skills', 'audit-api', 'SKILL.md');
  writeFileSync(agyProjectSkill, '---\nname: audit-api\ndescription: Audit API endpoints\n---\n', 'utf8');
  writeFileSync(join(home, '.gemini', 'skills', 'plan-ui', 'SKILL.md'), '---\nname: plan-ui\ndescription: Plan UI layout\n---\n', 'utf8');
  writeFileSync(join(cwd, '.opencode', 'commands', 'lint-fix.md'), 'Fix all lint warnings.\n', 'utf8');

  const agyDisk = scanAcpDiskSkills('antigravity', cwd, { homeDir: home });
  assert.deepEqual(agyDisk.map((s) => s.name), ['audit-api', 'plan-ui']);
  const ocDisk = scanAcpDiskSkills('opencode', cwd, { homeDir: home });
  assert.deepEqual(ocDisk.map((s) => s.name), ['lint-fix', 'audit-api']);

  const merged = parseAcpAvailableCommands('opencode', [
    { name: 'compact', description: 'excluded' },
    { name: 'review', description: 'Review diff' },
    { name: 'audit-api', description: 'Live audit' },
  ], ocDisk);
  assert.equal(merged.some((s) => s.name === 'compact'), false);
  assert.equal(findAcpSkill(merged, { name: 'review', path: 'acp-command:opencode:review' })?.scope, 'system');
  assert.equal(findAcpSkill(merged, { name: 'audit-api' })?.path, agyProjectSkill);

  // Live ACP driver receives available_commands_update and rewrites $skill -> /skill
  const child = fakeChild();
  const seenPrompts = [];
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'oc-skill-1' } });
      send({
        method: 'session/update',
        params: {
          sessionId: 'oc-skill-1',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'review', description: 'Review current changes' }],
          },
        },
      });
    } else if (msg.method === 'session/prompt') {
      seenPrompts.push(msg.params.prompt);
      send({ id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });

  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.opencode, {
    onTurnStarted() {},
    onTurnCompleted: (_k, res) => resolveDone(res),
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  }, { acceptanceWindowMs: 100 });
  t.after(() => acp.close());

  await acp.open({ cwd, model: null, policy: 'workspace-write' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(acp.skills().some((s) => s.name === 'review'), true);

  await acp.startTurn({
    turnKey: 'oc-skill-turn',
    prompt: '$review check git diff',
    attachments: [{ type: 'skill', name: 'review', path: 'acp-command:opencode:review' }],
  });
  await done;
  assert.deepEqual(seenPrompts, [[{ type: 'text', text: '/review check git diff' }]]);
});

test('ACP edge cases: empty loaded title falls back cleanly, auth_required gives login hint, overlapping steer is refused', async (t) => {
  const cwd = tmpdir();
  const emptyLoadChild = () => {
    const child = fakeChild();
    const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, load: {} } } } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { configOptions: [] } });
      }
    });
    return child;
  };
  const emptyLoaded = await loadAcpThread('opencode', { sessionId: 'ses_empty', cwd }, { spawn: emptyLoadChild });
  assert.equal(emptyLoaded.title, '未命名会话');

  const authFailChild = () => {
    const child = fakeChild();
    const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    createInterface({ input: child.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } });
      } else if (msg.method === 'session/list') {
        send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      }
    });
    return child;
  };
  await assert.rejects(listAcpThreads('antigravity', { cwd }, { spawn: authFailChild }), /需要先登录/);

  // Overlapping steer on Antigravity fails closed without clobbering the in-flight steer
  const child = fakeChild();
  const send = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  let promptCount = 0;
  let steerPromptId = null;
  createInterface({ input: child.stdin }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === 'session/new') {
      send({ id: msg.id, result: { sessionId: 'agy-overlap' } });
    } else if (msg.method === 'session/prompt') {
      promptCount++;
      if (promptCount === 1) {
        send({ method: 'session/update', params: { sessionId: 'agy-overlap', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First' } } } });
      } else {
        steerPromptId = msg.id;
      }
    }
  });
  const acp = new AcpSessionDriver(child, ACP_LAUNCH_SPECS.antigravity, {
    onTurnStarted() {},
    onTurnCompleted() {},
    onRequest: async () => ({ decision: 'decline' }),
    onExit() {},
  }, { acceptanceWindowMs: 200 });
  t.after(() => acp.close());

  await acp.open({ cwd, model: null, policy: 'workspace-write' });
  await acp.startTurn({ turnKey: 'agy-ov-1', prompt: 'Start' });
  const firstSteer = acp.steer('prompt-1', 'Steer 1');
  await assert.rejects(
    acp.steer('prompt-1', 'Steer 2 overlapping'),
    (err) => err instanceof DriverSteerError && err.certainty === 'not_sent',
  );
  await firstSteer;
  assert.ok(steerPromptId !== null);
  send({ id: steerPromptId, result: { stopReason: 'end_turn' } });
});

test('Antigravity plugins: parses JSON, extracts enabled plugin skills with SKILL.md descriptions, and rejects bad ids', async (t) => {
  assert.equal(driverCapabilities('antigravity').plugins, true);
  assert.equal(formatAntigravityPluginName('structural-biology'), 'Structural Biology');
  assert.equal(formatAntigravityPluginName('android-cli-plugin'), 'Android CLI');
  assert.equal(formatAntigravityPluginName('gemini-api'), 'Gemini API');
  assert.equal(formatAntigravityPluginName('gdocs'), 'Google Docs');

  const root = mkdtempSync(join(tmpdir(), 'aha-agy-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bioDir = join(root, 'structural-biology');
  mkdirSync(join(bioDir, 'skills', 'alphafold_database_fetch_and_analyze'), { recursive: true });
  const afSkillFile = join(bioDir, 'skills', 'alphafold_database_fetch_and_analyze', 'SKILL.md');
  writeFileSync(afSkillFile, '---\nname: alphafold-database-fetch-and-analyze\ndescription: Retrieve and analyze AlphaFold structures.\n---\n', 'utf8');

  const rawJson = JSON.stringify([
    {
      name: 'structural-biology',
      enabled: true,
      version: '1.3.0',
      source: 'antigravity-plugins-official',
      path: bioDir,
      skills: ['alphafold-database-fetch-and-analyze', 'alphafold3', 'uv'],
      rules: ['AGENTS.md'],
      mcpServers: ['structure_viewer'],
    },
    {
      name: 'chemistry',
      enabled: true,
      version: '1.1.0',
      source: 'antigravity-plugins-official',
      skills: ['uv', 'rdkit-general'],
    },
    {
      name: 'data-agent-kit-plugin',
      enabled: false,
      version: '1.4.0',
      source: 'antigravity-plugins-official',
      skills: ['bigquery-ai-ml'],
    },
    {
      name: 'moonlit-gauze-theme',
      enabled: true,
    },
  ]);

  const parsed = parseAntigravityPlugins(rawJson);
  assert.equal(parsed.length, 4);

  const options = toAntigravityPluginOptions(parsed);
  assert.equal(options[0].displayName, 'Structural Biology');
  assert.equal(options[0].developer, '官方插件');
  assert.equal(options[0].category, 'v1.3.0');
  assert.match(options[0].description, /3 项技能/);
  assert.match(options[3].description, /主题/);

  const skills = extractAntigravityPluginSkills(parsed);
  assert.deepEqual(skills.map((s) => s.name), ['alphafold-database-fetch-and-analyze', 'alphafold3', 'uv', 'rdkit-general']);
  assert.equal(skills[0].path, afSkillFile);
  assert.equal(skills[0].description, 'Retrieve and analyze AlphaFold structures.');
  assert.equal(skills[0].pluginId, 'structural-biology');
  assert.equal(skills[0].scope, 'app');
  assert.equal(skills[1].path, 'agy-plugin-skill:structural-biology:alphafold3');
  assert.equal(skills.some((s) => s.name === 'bigquery-ai-ml'), false, 'disabled plugin skills must be excluded');

  await assert.rejects(setAntigravityPluginEnabled('--evil', true), /无效的插件标识/);
  await assert.rejects(setAntigravityPluginEnabled('bad id', false), /无效的插件标识/);
});

test('Claude Code plugins: parses JSON, extracts installPath skills/commands, and rejects bad ids', async (t) => {
  assert.equal(driverCapabilities('claude').plugins, true);
  const root = mkdtempSync(join(tmpdir(), 'aha-claude-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pluginDir = join(root, 'acme-kit');
  mkdirSync(join(pluginDir, 'skills', 'release-audit'), { recursive: true });
  mkdirSync(join(pluginDir, 'commands'), { recursive: true });
  const skillFile = join(pluginDir, 'skills', 'release-audit', 'SKILL.md');
  writeFileSync(skillFile, '---\nname: release-audit\ndescription: Audit release checklist\n---\n', 'utf8');
  const cmdFile = join(pluginDir, 'commands', 'ship.md');
  writeFileSync(cmdFile, 'Ship the build safely.\n', 'utf8');

  const rawJson = JSON.stringify([
    {
      id: 'cc-plugin-agents-md@builtin',
      version: 'unknown',
      scope: 'user',
      enabled: true,
      displayName: 'AGENTS.md',
      summary: 'AGENTS.md as project instructions',
      category: 'model-input',
    },
    {
      id: 'acme-kit@acme-marketplace',
      version: '1.2.0',
      scope: 'project',
      enabled: true,
      displayName: 'Acme Kit',
      summary: 'Internal release tooling',
      installPath: pluginDir,
    },
    {
      id: 'disabled-kit@acme-marketplace',
      version: '0.1.0',
      scope: 'user',
      enabled: false,
      installPath: pluginDir,
    },
  ]);

  const parsed = parseClaudePlugins(rawJson);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].version, null, 'unknown version normalizes to null');
  assert.equal(parsed[1].marketplace, 'acme-marketplace');

  const options = toClaudePluginOptions(parsed);
  assert.equal(options[0].developer, '内置插件');
  assert.equal(options[1].displayName, 'Acme Kit');
  assert.equal(options[1].category, 'v1.2.0');

  const skills = extractClaudePluginSkills(parsed);
  assert.deepEqual(skills.map((s) => s.name), ['release-audit', 'acme-kit:ship']);
  assert.equal(skills[0].path, skillFile);
  assert.equal(skills[0].pluginId, 'acme-kit');
  assert.equal(skills[1].path, cmdFile);

  await assert.rejects(setClaudePluginEnabled('--all', false), /无效的插件标识/);
  await assert.rejects(setClaudePluginEnabled('bad id@foo', true), /无效的插件标识/);
});
