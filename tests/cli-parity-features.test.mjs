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
