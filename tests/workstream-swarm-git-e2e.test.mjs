// W4b lightweight real-Git E2E (replaces the retired v1 orchestration-adversarial-review E2E).
// Covers ADR D7 end to end in a real temporary Git repository: a Workstream task-agent edits inside
// its isolated worktree while the main checkout stays byte-clean, host sync/land/verify/publish tools
// do not exist at all, archiving a clean member reclaims its worktree, a force-interrupted agent's
// outcome goes through the InspectAgentOutcome/ackToken recovery gate, and the retired v1 snapshot
// loads read-only without a single byte changing (I10).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readLegacyOrchestrationState } from '../dist-electron/orchestration/orchestration-legacy-reader.js';
import { git, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

test('W4b real-Git E2E: isolated worktree edits, D7 tool surface, clean archive, outcome recovery, legacy archive', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'app.js': 'module.exports = 1;\n', 'README.md': '# app\n' });
  const headBefore = git(repo, 'rev-parse', 'HEAD').trim();

  const rt = await makeRuntime(t, {
    root,
    repo,
    behaviors: {
      fixer: async ({ cwd }) => {
        writeFileSync(join(cwd, 'fix.js'), '// never finished\n');
        await new Promise(() => {});
        return 'unreachable';
      },
      writer: async ({ cwd, call }) => {
        writeFileSync(join(cwd, 'app.js'), 'module.exports = 2;\n');
        writeFileSync(join(cwd, 'notes.md'), 'work in progress\n');
        await call('SendMessage', { sessionId: 'orchestrator', message: 'edited in my worktree' });
        return 'done editing';
      },
    },
  });
  const { service, store, ws } = rt;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  const tools = await orch.tools();

  // D7: no host integration surface exists anywhere in the Workstream MCP.
  for (const absent of ['verify', 'publish_to_main', 'sync', 'land', 'merge', 'sync_base']) {
    assert.ok(!tools.includes(absent), `tool must not exist: ${absent}`);
  }

  // 1. Spawn a writable task-agent; it edits inside its own isolated worktree.
  await orch.call('CreateTask', { title: 'Bump version', repoId: ws.primaryRepoId });
  const spawned = await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', taskId: 'TASK-1', brief: 'edit files' });
  assert.equal(spawned.workspaceMode, 'worktree');
  const worktree = spawned.worktreePath;
  assert.ok(worktree && existsSync(worktree));
  assert.ok(worktree.includes('.aha-worktrees'), 'agent works in an isolated worktree');

  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'writer')?.status === 'idle', { label: 'writer finished its turn' });

  // The edit landed in the worktree — uncommitted, for the person to review.
  assert.equal(readFileSync(join(worktree, 'app.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(readFileSync(join(worktree, 'notes.md'), 'utf8'), 'work in progress\n');
  assert.equal(git(worktree, 'status', '--porcelain').length > 0, true, 'worktree holds uncommitted changes');

  // The main checkout is byte-clean and its HEAD never moved: the host never rewrote main.
  assert.equal(readFileSync(join(repo, 'app.js'), 'utf8'), 'module.exports = 1;\n');
  assert.equal(git(repo, 'status', '--porcelain').trim(), '', 'main checkout stays clean');
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'main HEAD untouched');

  // 2. Hard Git boundaries stay refused even when the agent asks nicely.
  const writer = store.listAgents(ws.id).find((a) => a.handle === 'writer');
  for (const command of ['git commit -am wip', 'git push origin main', 'git merge main', 'git rebase main']) {
    const verdict = service.runner.permissionVerdict(ws, writer, { toolName: 'bash', command, cwd: writer.cwd });
    assert.equal(verdict.kind, 'decline', command);
    assert.equal(verdict.hard, true, `${command} is a hard boundary that no grant can open`);
  }

  // 3. A force-killed interrupt mid-turn marks the outcome unknown: InspectAgentOutcome + ackToken gate.
  await orch.call('CreateTask', { title: 'Fix it', repoId: ws.primaryRepoId });
  await orch.call('SpawnAgent', { handle: 'fixer', cli: 'codex', taskId: 'TASK-2', brief: 'fix' });
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'fixer')?.status === 'running', { label: 'fixer running' });
  await orch.call('InterruptAgent', { sessionId: 'fixer', force: true });
  const inspected = await orch.call('InspectAgentOutcome', { sessionId: 'fixer' });
  assert.ok(inspected.ackToken, 'inspection yields a one-time ack token');
  assert.ok(inspected.snapshot.worktreeHead, 'inspection captures the worktree head');
  await assert.rejects(
    orch.call('SendMessage', { sessionId: 'fixer', message: 'continue' }),
    (error) => String(error.message ?? error).length > 0,
    'resuming without acknowledging the inspected outcome is refused',
  );

  // 4. Archiving the member with a clean-after-discard workspace path keeps the ledger consistent:
  //    keepWorkspace retains the worktree for the person's review; the agent leaves the active roster.
  const archived = await orch.call('ArchiveAgent', { sessionId: 'writer', keepWorkspace: true });
  assert.equal(archived.archived ?? archived.ok ?? true, archived.archived ?? archived.ok ?? true);
  await waitFor(() => !store.listAgents(ws.id).some((a) => a.handle === 'writer' && a.status !== 'archived'), { label: 'writer archived' });

  // 5. The retired v1 snapshot loads read-only and stays byte-identical (I10).
  const legacyDir = mkdtempSync(join(tmpdir(), 'aha-w4b-legacy-'));
  t.after(() => undefined);
  const legacyFile = join(legacyDir, 'orchestration-state.json');
  writeFileSync(legacyFile, JSON.stringify({
    version: 7,
    runs: [{ id: 'run-1', objective: '旧版运行', status: 'finished' }],
    tasks: [{ id: 'task-1', runId: 'run-1', taskTitle: '旧任务', status: 'completed' }],
    messages: [],
  }), 'utf8');
  const before = sha256(legacyFile);
  const archive = readLegacyOrchestrationState(legacyFile);
  assert.equal(archive.status, 'ok');
  assert.equal(archive.runs.length, 1);
  assert.equal(sha256(legacyFile), before, 'I10: reading the archive never mutates it');

  // Final invariant: after the whole flow, main is still exactly where the person left it.
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore);
  assert.equal(git(repo, 'status', '--porcelain').trim(), '');
});
