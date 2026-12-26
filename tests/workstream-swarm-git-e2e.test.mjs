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
//   6. D7.1 (M2-2): managed GitCommit / GitPush / GitMergePreview / GitMerge / GitCleanup with three
//      agents, a host-owned integration worktree, a temporary integration agent, finalize, a bare remote
//      and the unified cleanup proof.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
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
  // SpawnAgent returns before the worktree exists; it is recorded once created.
  const worktreeOf = async (spawned) => {
    await service.runner.workspacePreparation(spawned.agentId);
    return store.getAgent(ws.id, spawned.agentId).worktreePath;
  };

  const swarmStore = new RuntimeSwarms({ store, ownerFor: () => ws.id,
    taskForSwarm: (id, swarmId) => service.tasks.listTasks(id).find(task => task.swarmSessionId === swarmId) });
  await swarmStore.hydrate();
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
  const writerWorktree = await worktreeOf(spawnedWriter);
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
  const fixerWorktree = await worktreeOf(spawnedFixer);
  // Interrupt mid-turn (after its first write), not in the dispatch window behind the durable `running`.
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'fixer')?.status === 'running'
    && existsSync(join(fixerWorktree, 'fix.js')), { label: 'fixer running' });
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
  const cleanerWorktree = await worktreeOf(spawnedCleaner);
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

const ISOLATED = { isolatedIndex: true, sharedRefsGuarded: true, siblingWorktreesGuarded: true };

/**
 * D7.1 / M2-2: three task agents commit and push their own branches through GitCommit / GitPush,
 * the Orchestrator previews, integrates them in a host-owned `aha/integration/<id>` worktree, hands a
 * real conflict to a temporary integration agent, finalizes the delivery target only after the
 * person's deliver-target request, pushes it to a bare remote, and cleans up with the unified proof
 * (a pushed-but-unmerged branch survives).
 */
test('M2-2 real-Git E2E: three agents, integration worktree, conflict hand-off, finalize, push to a bare remote, unified cleanup', async (t) => {
  const root = tmpDir(t, 'aha-m2-e2e-');
  const repo = makeRepo(root, { 'shared.txt': 'line1\nline2\nline3\n', 'README.md': '# app\n' });
  const remote = join(root, 'remote.git');
  git(root, 'init', '--bare', '-q', '-b', 'main', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const remoteTip = (ref) => { try { return git(repo, '--git-dir', remote, 'rev-parse', '-q', '--verify', ref); } catch { return null; } };
  const startMain = git(repo, 'rev-parse', 'HEAD');

  const results = {};
  const commitAndReport = (file, content, { push = false } = {}) => async ({ cwd, call, spec }) => {
    writeFileSync(join(cwd, file), content);
    writeFileSync(join(cwd, 'scratch.local.txt'), 'never committed\n');
    const head = git(cwd, 'rev-parse', 'HEAD');
    const out = { commit: await call('GitCommit', { paths: [file], message: `feat: ${spec.handle} edits ${file}`, expectedHeadOid: head }) };
    if (push) {
      const branch = git(cwd, 'symbolic-ref', '--short', 'HEAD');
      out.push = await call('GitPush', { sourceOid: git(cwd, 'rev-parse', 'HEAD'), remote: 'origin', targetRef: branch });
      out.pushMain = await call('GitPush', { sourceOid: git(cwd, 'rev-parse', 'HEAD'), remote: 'origin', targetRef: 'main' }).catch((e) => e.payload ?? String(e));
    }
    out.merge = await call('GitMerge', { action: 'prepare' }).catch((e) => e.payload ?? String(e));
    results[spec.handle] = out;
    return 'committed';
  };
  const rt = await makeRuntime(t, {
    root,
    repo,
    autonomy: { memberCeiling: { policy: 'workspace-write', network: true, permission: { permissionMode: 'auto', readOnly: false } } },
    extra: { gitIsolation: () => ISOLATED },
    behaviors: {
      alpha: commitAndReport('alpha.txt', 'from alpha\n', { push: true }),
      beta: commitAndReport('shared.txt', 'line1\nfrom beta\nline3\n'),
      gamma: commitAndReport('shared.txt', 'line1\nfrom gamma\nline3\n'),
      delta: commitAndReport('delta.txt', 'pushed but never merged\n', { push: true }),
      resolver: async ({ cwd, call }) => {
        writeFileSync(join(cwd, 'shared.txt'), 'line1\nfrom beta and gamma\nline3\n');
        results.resolver = { commit: await call('GitCommit', { paths: ['shared.txt'], message: 'x', expectedHeadOid: git(cwd, 'rev-parse', 'HEAD') }).catch((e) => e.payload ?? String(e)) };
        return 'resolved shared.txt';
      },
    },
  });
  const { service, store, ws } = rt;
  const agent = (handle) => store.listAgents(ws.id, { includeArchived: true }).find((a) => a.handle === handle);
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());

  // The tools exist on the plane; with the person's default (local-commit, no request) nothing can deliver yet.
  const tools = await orch.tools();
  for (const name of ['GitCommit', 'GitPush', 'GitMergePreview', 'GitMerge', 'GitCleanup']) assert.ok(tools.includes(name), name);
  assert.equal(store.getWorkstream(ws.id).gitDeliveryConfig.ceiling, 'local-commit');

  // Person-only (IPC): ceiling, remotes, target branch, and the delivery level the person asks for.
  await service.updateGitDelivery(ws.id, {
    config: { ceiling: 'deliver-target', allowedRemotes: ['origin'], allowedTargetBranches: ['main'], protectedBranches: ['release'] },
    goal: 'deliver-target',
  });

  await orch.call('CreateTask', { title: 'Three-way change', repoId: ws.primaryRepoId });
  for (const handle of ['alpha', 'beta', 'gamma', 'delta']) {
    const spawned = await orch.call('SpawnAgent', { handle, cli: 'codex', taskId: 'TASK-1', brief: `edit as ${handle}` });
    assert.equal(spawned.workspaceMode, 'worktree');
  }
  await waitFor(() => ['alpha', 'beta', 'gamma', 'delta'].every((h) => results[h] && agent(h)?.status === 'idle'), { label: 'agents committed', timeoutMs: 60_000 });
  for (const handle of ['alpha', 'beta', 'gamma', 'delta']) {
    const a = agent(handle);
    assert.equal(results[handle].commit.ok, true, `${handle}: ${JSON.stringify(results[handle].commit)}`);
    assert.equal(git(a.worktreePath, 'log', '-1', '--format=%s'), `feat: ${handle} edits ${handle === 'beta' || handle === 'gamma' ? 'shared.txt' : `${handle}.txt`}`);
    assert.match(git(a.worktreePath, 'status', '--porcelain'), /scratch\.local\.txt/, 'only the named paths were committed');
    assert.equal(results[handle].merge.code, 'permission_denied', 'sub-agents never integrate');
    assert.equal(a.gitPendingAction ?? null, null);
  }
  assert.equal(results.alpha.push.ok, true, JSON.stringify(results.alpha.push));
  assert.equal(remoteTip(`refs/heads/${agent('alpha').branch}`), git(agent('alpha').worktreePath, 'rev-parse', 'HEAD'));
  assert.equal(results.alpha.pushMain.code, 'operation_rejected', 'a sub-agent never pushes the default branch');
  assert.equal(remoteTip('refs/heads/main'), startMain);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), startMain, 'the main checkout is untouched by agent commits');

  const preview = await orch.call('GitMergePreview', { sources: ['alpha', 'beta', 'gamma'] });
  assert.deepEqual(preview.sources.map((s) => s.uniqueCommitCount), [1, 1, 1]);
  assert.ok(preview.overlaps.some((o) => o.path === 'shared.txt'));

  const prepared = await orch.call('GitMerge', { action: 'prepare' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const iwt = prepared.worktreePath;
  assert.match(git(iwt, 'symbolic-ref', '--short', 'HEAD'), /^aha\/integration\//);

  // The person takes over: the pause is durable and every coordinator step waits; resume hands it back.
  const previewed = (handle) => preview.sources.find((s) => s.agent === handle).sourceOid;
  const taken = await service.takeoverIntegration(ws.id);
  assert.equal(taken.takenOverByPerson, true);
  assert.equal(taken.pauseReason, 'taken_over');
  await assert.rejects(orch.call('GitMerge', { action: 'merge', source: 'alpha', expectedSourceOid: previewed('alpha') }), (e) => e.data?.reason === 'integration_paused');
  const resumedRecord = await service.resumeIntegration(ws.id);
  assert.equal(resumedRecord.paused, false);

  // A merge is bound to the previewed commit: no OID, no merge.
  await assert.rejects(orch.call('GitMerge', { action: 'merge', source: 'alpha' }), (e) => e.data?.reason === 'expected_source_oid_required');
  assert.equal((await orch.call('GitMerge', { action: 'merge', source: 'alpha', expectedSourceOid: previewed('alpha') })).status, 'fast-forward');
  assert.equal((await orch.call('GitMerge', { action: 'merge', source: 'beta', expectedSourceOid: previewed('beta') })).status, 'merged');
  const conflict = await orch.call('GitMerge', { action: 'merge', source: 'gamma', expectedSourceOid: previewed('gamma') });
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(conflict.conflictFiles, ['shared.txt']);
  // Read the durable WAL from runtime.db, not the session working set.
  const persisted = await store.db.getWorkstream({ id: ws.id });
  const findKey = (value, key) => {
    if (!value || typeof value !== 'object') return undefined;
    if (key in value) return value[key];
    for (const child of Object.values(value)) {
      const found = findKey(child, key);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const persistedIntegration = findKey(persisted, 'gitIntegration');
  assert.equal(persistedIntegration.pendingAction.kind, 'merge');
  assert.equal(persistedIntegration.pendingAction.mergeHeadOid, git(agent('gamma').worktreePath, 'rev-parse', 'HEAD'));

  // A temporary integration agent resolves the conflict inside the integration worktree; it cannot commit.
  const resolver = await orch.call('SpawnAgent', { handle: 'resolver', cli: 'codex', integration: true, brief: 'resolve shared.txt' });
  assert.equal(resolver.worktreePath, iwt);
  await waitFor(() => results.resolver && agent('resolver')?.status === 'idle', { label: 'resolver idle' });
  assert.equal(results.resolver.commit.code, 'permission_denied');
  await assert.rejects(orch.call('GitMerge', { action: 'continue', resolvedFiles: ['shared.txt'] }), (e) => e.data?.reason === 'writer_still_running');
  await orch.call('ArchiveAgent', { sessionId: 'resolver', keepWorkspace: true });
  assert.ok(existsSync(iwt), 'archiving the integration agent never removes the integration worktree');
  const continued = await orch.call('GitMerge', { action: 'continue', resolvedFiles: ['shared.txt'] });
  assert.equal(continued.status, 'merged', JSON.stringify(continued));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), startMain, 'integration never touches the main checkout');

  const integrated = git(iwt, 'rev-parse', 'HEAD');
  const finalized = await orch.call('GitMerge', { action: 'finalize', verifiedOid: integrated });
  assert.equal(finalized.status, 'finalized', JSON.stringify(finalized));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), integrated);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'line1\nfrom beta and gamma\nline3\n');
  const delivered = await orch.call('GitPush', { sourceOid: integrated, remote: 'origin', targetRef: 'main' });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal(remoteTip('refs/heads/main'), integrated);
  const snapshot = service.gitDeliverySnapshot(ws.id);
  assert.deepEqual(snapshot.integration.sources.map((s) => s.status), ['pushed', 'pushed', 'pushed']);
  assert.equal(snapshot.integration.pendingAction, null);

  // Unified cleanup: merged agents go entirely; the pushed-but-unmerged branch survives its worktree.
  await assert.rejects(orch.call('GitCleanup', { agent: 'alpha' }), (e) => e.data?.reason === 'agent_not_archived');
  await assert.rejects(orch.call('GitCleanup', { agent: 'alpha', force: true }), (e) => e.code === 'invalid_argument');
  await orch.call('ArchiveAgent', { sessionId: 'alpha', keepWorkspace: true });
  const alphaPath = agent('alpha').worktreePath;
  // An untracked file keeps the worktree (and the branch checked out there): never forced.
  const keptDirty = await orch.call('GitCleanup', { agent: 'alpha' });
  assert.equal(keptDirty.worktreeRemoved, false, JSON.stringify(keptDirty));
  assert.equal(keptDirty.branchDeleted, false);
  assert.equal(readFileSync(join(alphaPath, 'scratch.local.txt'), 'utf8'), 'never committed\n');
  rmSync(join(alphaPath, 'scratch.local.txt'));
  const cleaned = await orch.call('GitCleanup', { agent: 'alpha' });
  assert.equal(cleaned.worktreeRemoved, true, JSON.stringify(cleaned));
  assert.equal(cleaned.branchDeleted, true, JSON.stringify(cleaned));
  assert.equal(existsSync(alphaPath), false);
  // A scratch file is still untracked in beta / gamma / delta: remove it so the tree is clean.
  for (const handle of ['beta', 'gamma', 'delta']) {
    const a = agent(handle);
    rmSync(join(a.worktreePath, 'scratch.local.txt'));
    const archived = await orch.call('ArchiveAgent', { sessionId: handle, keepWorkspace: false });
    assert.equal(existsSync(a.worktreePath), false, `${handle} worktree removed`);
    if (handle === 'delta') {
      assert.ok(git(repo, 'branch', '--list', a.branch).length > 0, 'pushed-but-unmerged branch is kept');
      assert.ok(typeof archived.warning === 'string' && archived.warning.length > 0, 'the kept branch is reported');
    } else {
      assert.equal(git(repo, 'branch', '--list', a.branch), '', `${handle} branch merged and deleted`);
    }
  }
  const cleanedIntegration = await orch.call('GitCleanup', { target: 'integration' });
  assert.equal(cleanedIntegration.worktreeRemoved, true, JSON.stringify(cleanedIntegration));
  assert.equal(existsSync(iwt), false);
  assert.equal(store.getWorkstream(ws.id).gitIntegration ?? null, null);
  assert.equal(git(repo, 'branch', '--list', 'aha/integration/*'), '');
});
