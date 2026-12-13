// W4b real-Git E2E (replaces the retired v1 orchestration-adversarial-review E2E).
// Covers ADR D7 and Workstream + nested Swarm end to end in a real temporary Git repository:
//   1. Standalone Workstream task-agents and nested Swarm (`StartTaskSwarm`) members edit inside
//      their own isolated Git worktrees while the main checkout HEAD and working tree stay clean.
//   2. Retired D7 tools and `swarm` sub-actions (`sync`, `land`, `verify`, `publish_to_main`) are
//      absent from MCP tool lists and rejected by the actual Swarm dispatcher / HTTP endpoint.
//   3. Force-interrupting a running agent triggers I4 unknown-outcome refusal, `InspectAgentOutcome`
//      issues a snapshot-bound `ackToken`, and presenting `acknowledgeUnknownOutcome` recovers cleanly.
//   4. Real filesystem worktree cleanup removes clean worktrees (`!existsSync`) while preserving
//      dirty worktrees (`existsSync`) with uncommitted changes intact (both Workstream and Swarm).
//   5. Any pre-existing `<userData>/orchestration-state.json` is ignored completely (SHA-256 unchanged).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { git, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const SWARM_MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Minimal stdio MCP client for `agent-mcp-server.cjs` (Swarm plane). */
function startSwarmMcp(credentials) {
  const child = spawn(process.execPath, [SWARM_MCP], {
    env: { ...process.env, AHA_SWARM_URL: credentials.url, AHA_SWARM_TOKEN: credentials.token },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    async tools() {
      await rpc('initialize', { protocolVersion: '2024-11-05' });
      return (await rpc('tools/list')).result.tools.map((tool) => tool.name);
    },
    async call(name, args = {}) {
      const msg = await rpc('tools/call', { name, arguments: args });
      const text = msg.result.content[0].text;
      if (msg.result.isError) throw new Error(text);
      return JSON.parse(text);
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

/** Scripted Swarm member acting only through its own Swarm MCP token. */
class SwarmMemberDriver {
  constructor(spec, behavior) {
    this.spec = spec;
    this.behavior = behavior;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.turns = 0;
  }

  async open(input) {
    this.mcp = startSwarmMcp(this.spec.credentials);
    this.tools = await this.mcp.tools();
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}-${Math.random().toString(36).slice(2, 8)}`;
    return this.sessionId;
  }

  async startTurn({ turnKey, prompt }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    const turn = this.turns;
    setImmediate(async () => {
      let finalText = '';
      let error = null;
      try {
        finalText = (await this.behavior({ prompt, turn, cwd: this.spec.cwd, call: (n, a) => this.mcp.call(n, a), tools: this.tools })) ?? '';
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText, diff: null, usage: null, error });
    });
    return { status: 'accepted' };
  }

  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() {
    this.markExited();
    this.alive = false;
    this.mcp?.close();
  }
}

test('W4b real-Git E2E: Workstream + nested Swarm isolation, D7 action rejection, I4 ackToken recovery, and clean/dirty worktree cleanup', async (t) => {
  const root = tmpDir(t, 'aha-w4b-e2e-');
  const repo = makeRepo(root, {
    'app.js': 'module.exports = 1;\n',
    'calc.js': 'exports.add = (a, b) => a - b;\n',
    'README.md': '# app\n',
  });
  const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

  // Pre-existing retired v1 snapshot in userData must remain completely untouched.
  const legacyFile = join(root, 'orchestration-state.json');
  writeFileSync(legacyFile, JSON.stringify({
    version: 7,
    runs: [{ id: 'run-1', objective: 'legacy', status: 'finished' }],
    tasks: [],
    messages: [],
  }), 'utf8');
  const legacyHashBefore = sha256(legacyFile);

  let fixerInvocations = 0;
  let fixerTurn2Done = false;
  const rt = await makeRuntime(t, {
    root,
    repo,
    behaviors: {
      writer: async ({ cwd, call }) => {
        writeFileSync(join(cwd, 'app.js'), 'module.exports = 2;\n');
        writeFileSync(join(cwd, 'notes.md'), 'work in progress\n');
        await call('SendMessage', { sessionId: 'orchestrator', message: 'edited in my worktree' });
        return 'done editing';
      },
      cleaner: async ({ call }) => {
        await call('SendMessage', { sessionId: 'orchestrator', message: 'inspected cleanly without edits' });
        return 'no edits';
      },
      fixer: async ({ cwd, call }) => {
        fixerInvocations += 1;
        if (fixerInvocations === 1) {
          writeFileSync(join(cwd, 'fix.js'), '// interrupted mid-turn\n');
          await new Promise(() => {});
          return 'unreachable';
        }
        writeFileSync(join(cwd, 'recovered.txt'), 'recovered after ackToken\n');
        fixerTurn2Done = true;
        await call('SendMessage', { sessionId: 'orchestrator', message: 'recovered cleanly' });
        return 'recovered';
      },
    },
  });
  const { service, store, ws } = rt;

  // Wire a real SwarmStore + SwarmService + SwarmHttpServer for nested Swarm testing (`StartTaskSwarm`).
  const swarmStore = new SwarmStore(() => join(root, 'swarm-state.json'));
  swarmStore.load();
  let swarmHttp;
  const swarmMemberTools = {};
  const swarm = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => new SwarmMemberDriver(spec, async ({ cwd, call, turn, tools }) => {
      swarmMemberTools[spec.memberName] = tools;
      if (turn > 1) return 'idle';
      if (spec.memberName === 'swarm-writer') {
        writeFileSync(join(cwd, 'calc.js'), 'exports.add = (a, b) => a + b;\n');
        await call('post_message', { text: '@coordinator [done] fixed calc.js in isolated worktree' });
        return 'fixed calc.js';
      }
      await call('post_message', { text: '@coordinator standing by without edits' });
      return 'clean';
    }),
    endpointUrl: () => swarmHttp.url,
    availableClis: () => ['codex', 'claude', 'grok'],
    ...service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  service.attachSwarm(swarm);
  t.after(async () => {
    await swarm.dispose();
    await swarmHttp.close();
    swarmStore.close();
  });

  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  const wsTools = await orch.tools();

  // D7: no host integration surface exists anywhere in the Workstream MCP.
  for (const absent of ['verify', 'publish_to_main', 'sync', 'land', 'merge', 'sync_base']) {
    assert.ok(!wsTools.includes(absent), `Workstream MCP tool must not exist: ${absent}`);
  }

  // 1. Standalone writable Workstream task-agent edits inside its own isolated worktree.
  await orch.call('CreateTask', { title: 'Bump version', repoId: ws.primaryRepoId });
  const spawnedWriter = await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', taskId: 'TASK-1', brief: 'edit files' });
  assert.equal(spawnedWriter.workspaceMode, 'worktree');
  const writerWorktree = spawnedWriter.worktreePath;
  assert.ok(writerWorktree && existsSync(writerWorktree));
  assert.ok(writerWorktree.includes('.aha-worktrees'), 'agent works in an isolated worktree');

  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'writer')?.status === 'idle', { label: 'writer idle' });
  assert.equal(readFileSync(join(writerWorktree, 'app.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(readFileSync(join(writerWorktree, 'notes.md'), 'utf8'), 'work in progress\n');
  assert.ok(git(writerWorktree, 'status', '--porcelain').length > 0, 'writer worktree holds uncommitted changes');

  // Hard Git boundaries stay refused even when the agent asks nicely.
  const writer = store.listAgents(ws.id).find((a) => a.handle === 'writer');
  for (const command of ['git commit -am wip', 'git push origin main', 'git merge main', 'git rebase main']) {
    const verdict = service.runner.permissionVerdict(ws, writer, { toolName: 'bash', command, cwd: writer.cwd });
    assert.equal(verdict.kind, 'decline', command);
    assert.equal(verdict.hard, true, `${command} is a hard boundary that no grant can open`);
  }

  // 2. Nested Swarm (`StartTaskSwarm`): edits stay in isolated member worktree, retired D7 actions rejected.
  await orch.call('CreateTask', { title: 'Fix calc via nested Swarm', repoId: ws.primaryRepoId });
  const startedSwarm = await orch.call('StartTaskSwarm', {
    taskId: 'TASK-2',
    objective: 'Fix add in calc.js inside isolated worktrees',
    mode: 'swarm',
  });
  assert.ok(startedSwarm.swarmId, 'StartTaskSwarm returns nested swarmId');

  const addedSwarmWriter = await orch.call('swarm', {
    action: 'add',
    name: 'swarm-writer',
    cli: 'codex',
    brief: 'Fix add in calc.js',
  });
  const addedSwarmClean = await orch.call('swarm', {
    action: 'add',
    name: 'swarm-clean',
    cli: 'claude',
    brief: 'Inspect without editing',
  });
  const swarmWriterWorktree = addedSwarmWriter.worktreePath;
  const swarmCleanWorktree = addedSwarmClean.worktreePath;
  assert.ok(swarmWriterWorktree && existsSync(swarmWriterWorktree));
  assert.ok(swarmCleanWorktree && existsSync(swarmCleanWorktree));

  await waitFor(
    () => swarmStore.listPosts(startedSwarm.swarmId).some((p) => p.from === 'swarm-writer' && p.isDone) &&
      swarmStore.listPosts(startedSwarm.swarmId).some((p) => p.from === 'swarm-clean'),
    { label: 'nested Swarm members posted' },
  );
  await waitFor(
    () => !swarm.isMemberBusy(swarmStore.findMember(startedSwarm.swarmId, 'swarm-writer')) &&
      !swarm.isMemberBusy(swarmStore.findMember(startedSwarm.swarmId, 'swarm-clean')),
    { label: 'nested Swarm members idle' },
  );
  assert.equal(readFileSync(join(swarmWriterWorktree, 'calc.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n');
  assert.ok(!swarmMemberTools['swarm-writer'].includes('publish_to_main'), 'Swarm MCP omits publish_to_main');
  assert.ok(!swarmMemberTools['swarm-writer'].includes('verify'), 'Swarm MCP omits verify');

  // Retired D7 `swarm` sub-actions must be rejected by both the Orchestrator MCP dispatcher AND the raw Swarm HTTP endpoint.
  const swarmCoordCreds = swarm.coordinatorCredentials(startedSwarm.swarmId);
  for (const retiredAction of ['sync', 'land', 'verify', 'publish_to_main']) {
    await assert.rejects(
      orch.call('swarm', { action: retiredAction, name: 'swarm-writer' }),
      /未知的 swarm action|invalid_argument|operation_rejected/,
      `Orchestrator MCP must reject retired swarm action "${retiredAction}"`,
    );
    const res = await fetch(`${swarmCoordCreds.url}/swarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${swarmCoordCreds.token}`,
      },
      body: JSON.stringify({ action: retiredAction, name: 'swarm-writer' }),
    });
    const body = await res.json();
    assert.ok(res.status >= 400 && res.status < 500, `Swarm HTTP must reject "${retiredAction}" with 4xx, got ${res.status}`);
    assert.equal(body.ok, false, `Swarm HTTP body.ok must be false for "${retiredAction}"`);
  }

  // Swarm worktree cleanup: clean member worktree is removed on disk; dirty member worktree is preserved without force.
  await orch.call('swarm', { action: 'kill', name: 'swarm-clean' });
  assert.equal(existsSync(swarmCleanWorktree), false, 'clean Swarm member worktree is removed on disk');
  await assert.rejects(
    orch.call('swarm', { action: 'kill', name: 'swarm-writer' }),
    (error) => String(error.message ?? error).length > 0,
    'killing a dirty Swarm member without force refuses to drop uncommitted changes',
  );
  assert.equal(existsSync(swarmWriterWorktree), true, 'dirty Swarm member worktree remains on disk');
  assert.equal(readFileSync(join(swarmWriterWorktree, 'calc.js'), 'utf8'), 'exports.add = (a, b) => a + b;\n');

  // 3. I4 unknown-outcome refusal AND valid `ackToken` recovery.
  await orch.call('CreateTask', { title: 'Fix with recovery', repoId: ws.primaryRepoId });
  const spawnedFixer = await orch.call('SpawnAgent', { handle: 'fixer', cli: 'codex', taskId: 'TASK-3', brief: 'fix' });
  const fixerWorktree = spawnedFixer.worktreePath;
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'fixer')?.status === 'running', { label: 'fixer running' });
  await orch.call('InterruptAgent', { sessionId: 'fixer', force: true });
  assert.equal(store.listAgents(ws.id).find((a) => a.handle === 'fixer')?.lastOutcomeUnknown, true);

  // Refused before inspection.
  await assert.rejects(
    orch.call('SendMessage', { sessionId: 'fixer', message: 'continue without inspecting' }),
    (error) => String(error.message ?? error).length > 0,
    'resuming before InspectAgentOutcome must be refused',
  );

  // Inspect yields a snapshot-bound ackToken.
  const inspected = await orch.call('InspectAgentOutcome', { sessionId: 'fixer' });
  assert.ok(inspected.ackToken, 'InspectAgentOutcome yields a one-time ackToken');
  assert.ok(inspected.snapshot.worktreeHead, 'inspection captures the worktree HEAD');

  // Still refused if ackToken is omitted.
  await assert.rejects(
    orch.call('SendMessage', { sessionId: 'fixer', message: 'continue without token' }),
    (error) => String(error.message ?? error).length > 0,
    'resuming without acknowledgeUnknownOutcome must still be refused',
  );

  // Valid ackToken clears lastOutcomeUnknown and completes the recovery turn.
  const resumed = await orch.call('SendMessage', {
    sessionId: 'fixer',
    message: 'continue after inspecting fix.js',
    acknowledgeUnknownOutcome: inspected.ackToken,
  });
  assert.equal(resumed.acknowledged, true);
  await waitFor(() => fixerTurn2Done && store.listAgents(ws.id).find((a) => a.handle === 'fixer')?.status === 'idle', { label: 'fixer recovered turn 2' });
  assert.equal(store.listAgents(ws.id).find((a) => a.handle === 'fixer')?.lastOutcomeUnknown, false);
  assert.equal(readFileSync(join(fixerWorktree, 'recovered.txt'), 'utf8'), 'recovered after ackToken\n');

  // 4. Real filesystem worktree cleanup for Workstream task-agents:
  //    Clean worktree (`keepWorkspace: false`) is deleted on disk; dirty worktree is preserved with warning.
  await orch.call('CreateTask', { title: 'Clean inspection', repoId: ws.primaryRepoId });
  const spawnedCleaner = await orch.call('SpawnAgent', { handle: 'cleaner', cli: 'claude', taskId: 'TASK-4', brief: 'inspect only' });
  const cleanerWorktree = spawnedCleaner.worktreePath;
  assert.ok(cleanerWorktree && existsSync(cleanerWorktree));
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'cleaner')?.status === 'idle', { label: 'cleaner idle' });

  const archivedClean = await orch.call('ArchiveAgent', { sessionId: 'cleaner', keepWorkspace: false });
  assert.equal(archivedClean.archived, 'computer-deleted');
  assert.equal(existsSync(cleanerWorktree), false, 'clean Workstream worktree must be deleted on disk');

  const archivedDirty = await orch.call('ArchiveAgent', { sessionId: 'writer', keepWorkspace: false });
  assert.equal(archivedDirty.archived, 'computer-kept', 'dirty worktree falls back to computer-kept');
  assert.ok(typeof archivedDirty.warning === 'string' && archivedDirty.warning.length > 0, 'dirty worktree refusal reports a warning');
  assert.equal(existsSync(writerWorktree), true, 'dirty Workstream worktree must remain on disk');
  assert.equal(readFileSync(join(writerWorktree, 'app.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(readFileSync(join(writerWorktree, 'notes.md'), 'utf8'), 'work in progress\n');

  // 5. Final invariants: main checkout and any pre-existing legacy v1 snapshot are completely untouched.
  assert.equal(readFileSync(join(repo, 'app.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(readFileSync(join(repo, 'calc.js'), 'utf8'), 'exports.add = (a, b) => a - b;\n');
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'main HEAD untouched');
  assert.equal(git(repo, 'status', '--porcelain').trim(), '', 'main checkout stays byte-clean');
  assert.equal(sha256(legacyFile), legacyHashBefore, 'pre-existing orchestration-state.json is never modified');
});
