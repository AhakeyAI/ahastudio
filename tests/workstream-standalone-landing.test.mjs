import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { WorkstreamHttpServer } from '../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { captureWorkerSnapshotOid } from '../dist-electron/orchestration/worker-git-integration.js';
import { FakeTaskDriver, git, makeRepo, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

function branchExists(repoRoot, branchName) {
  try {
    execFileSync('git', ['rev-parse', '--verify', `refs/heads/${branchName}`], {
      cwd: repoRoot, encoding: 'utf8', windowsHide: true, stdio: 'pipe',
    });
    return true;
  } catch {
    return false;
  }
}

async function createStandaloneEnv(t, opts = {}) {
  const root = opts.root ?? tmpDir(t, 'aha-ws-landing-');
  const repo = opts.repo ?? makeRepo(root, opts.files ?? { 'README.md': '# app\n' });
  const store = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store.load();
  const drivers = [];
  const wakes = [];
  let activeTurn = null;
  let http;
  const service = new WorkstreamService({
    store,
    endpointUrl: () => http.url,
    getActiveTurnOrigin: () => activeTurn,
    isOrchestratorBusy: () => false,
    deliverOrchestratorWake: async ({ prompt }) => { wakes.push(prompt); return { status: 'accepted' }; },
    availableClis: opts.availableClis ?? (() => ['codex', 'claude']),
    getVerificationConfig: opts.getVerificationConfig,
    getReviewPolicy: opts.getReviewPolicy,
    launchDriver: (spec) => new FakeTaskDriver(spec, opts.behavior ?? (async () => 'done'), drivers),
    wakeWindowMs: 10,
  });
  http = new WorkstreamHttpServer(service);
  await http.listen();
  const ws = opts.workstreamId
    ? store.getWorkstream(opts.workstreamId)
    : store.createWorkstream({
      title: 'Standalone Landing WS',
      goal: 'Ship standalone tasks through real exit gates',
      repos: [{ rootPath: repo, label: 'app', defaultBranch: 'main' }],
      autonomy: opts.autonomy,
    });
  const orch = startMcp(service.orchestratorCredentials(ws.id, 'sess-orch'));
  await orch.tools();
  t.after(async () => {
    orch.close();
    await service.close();
    await http.close();
    store.close();
  });
  return {
    root,
    repo,
    store,
    service,
    http,
    ws,
    orch,
    drivers,
    wakes,
    setTurn: (turn) => { activeTurn = turn; },
  };
}

test('P1-01 / P1-02 / P2-05 / P2-08: real standalone publish_to_main drives verify -> cross-CLI blind review -> awaiting_confirmation -> chat confirmHead -> clean owned branch deletion while idle resident driver auto-stops', async (t) => {
  const reviewerSeen = [];
  let verifyCmd = `"${process.execPath}" -e "process.exit(0)"`;
  const env = await createStandaloneEnv(t, {
    availableClis: () => ['codex', 'claude'],
    getReviewPolicy: () => 'auto',
    getVerificationConfig: () => ({
      policy: 'required',
      commands: [{ name: 'unit', command: verifyCmd, timeoutMs: 15_000, required: true }],
      copyIgnored: [],
    }),
    behavior: async ({ spec, call, driver }) => {
      if (spec.role === 'task-agent') {
        writeFileSync(join(spec.cwd, 'shipped.txt'), 'standalone production path\n', 'utf8');
        git(spec.cwd, 'add', 'shipped.txt');
        git(spec.cwd, 'commit', '-q', '-m', 'feat: standalone change');
        await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review' });
        await call('SendMessage', { to: '@orchestrator', message: 'ready for publish' });
        return 'committed';
      }
      if (spec.role === 'blind-reviewer') {
        // Information firewall: read_board only exposes the blind-review brief.
        const board = await call('read_board', {});
        reviewerSeen.push({ cliId: spec.cliId, cwd: spec.cwd, tools: [...driver.tools], board });
        // P2-only reject is downgraded to PASS (I5).
        await call('post_message', {
          verdict: 'reject',
          findings: [{ severity: 'P2', location: 'shipped.txt:1', title: 'minor wording', evidence: 'advisory only' }],
          text: 'Looks solid overall; only a P2 suggestion.',
        });
        return 'reviewed';
      }
      return 'ok';
    },
  });

  // 1. Create standalone local-main task & spawn writable task-agent (no manual fake landingGate!).
  const { task } = await env.orch.call('CreateTask', {
    title: 'Ship standalone file',
    deliveryTarget: 'local-main',
    notes: 'Add shipped.txt on isolated worktree and merge cleanly.',
  });
  assert.equal(task.id, 'TASK-1');
  assert.equal(task.landingGate, null);

  const spawned = await env.orch.call('SpawnAgent', {
    taskId: task.id,
    handle: 'dev',
    cli: 'codex',
    brief: 'Create shipped.txt and commit it.',
  });
  const agentId = spawned.agentId;
  const spawnedRecord = env.store.getAgent(env.ws.id, agentId);
  const branch = spawnedRecord.branch;
  const worktreePath = spawnedRecord.worktreePath;
  assert.equal(spawnedRecord.ownsBranch, true);
  assert.ok(branch && branch.startsWith('aha/worker/'));

  // Wait for task-agent to finish its turn while staying resident/idle (P2-08 precondition!).
  await waitFor(() => {
    const a = env.store.getAgent(env.ws.id, agentId);
    return a && a.turnCount >= 1 && a.status === 'idle';
  }, { label: 'task-agent turn completed' });
  assert.equal(env.service.runner.hasLiveWriter(agentId), true, 'resident driver stays alive after turn (P2-08)');

  // 2. Orchestrator calls real production `publish_to_main(taskId, summary)` (P1-01).
  const req = await env.orch.call('publish_to_main', {
    taskId: task.id,
    summary: 'Added shipped.txt with full test.',
  });
  assert.equal(req.taskId, 'TASK-1');

  // Gate automatically runs verification -> heterogeneous cross-CLI blind review (claude != codex) -> awaiting_confirmation!
  await waitFor(() => env.service.tasks.readTask(env.ws.id, task.id)?.landingGate?.status === 'awaiting_confirmation', {
    timeoutMs: 25_000,
    label: 'standalone gate reached awaiting_confirmation',
  });
  const readyTask = env.service.tasks.readTask(env.ws.id, task.id);
  const head = readyTask.landingGate.headCommit;
  assert.ok(head);
  assert.equal(readyTask.status, 'in_review');
  assert.equal(readyTask.landingGate.blindReviewCliId, 'claude', 'P1-02: heterogeneous CLI excludes author codex');
  assert.equal(readyTask.landingGate.blindReviewSingleCli, false);
  assert.equal(readyTask.landingGate.blindReviewStatus, 'passed', 'P1-02: P2-only reject downgraded to pass');
  assert.equal(reviewerSeen.length, 1);
  assert.deepEqual(reviewerSeen[0].tools.sort(), ['post_message', 'read_board']);
  assert.equal(reviewerSeen[0].board.posts.length, 1, 'information firewall: blind reviewer sees only its brief');
  await waitFor(() => !existsSync(reviewerSeen[0].cwd), { label: 'detached review worktree cleaned up' });

  // 3. Chat `publish_to_main(taskId, confirmHead)` refuses system turns and pre-request person turns!
  env.setTurn({ origin: 'system', startedAt: Date.now() + 10_000, prompt: 'wake' });
  await assert.rejects(() => env.orch.call('publish_to_main', { taskId: task.id, confirmHead: head }), /人的确认/);

  env.setTurn({ origin: 'person', startedAt: Date.parse(readyTask.landingGate.awaitingSince) - 1_000, prompt: 'earlier' });
  await assert.rejects(() => env.orch.call('publish_to_main', { taskId: task.id, confirmHead: head }), /人的确认/);

  // 4. Person confirms in a fresh turn after `awaitingSince` -> idle resident driver auto-stops (P2-08),
  // squash merges into local main, and deletes BOTH clean worktree AND owned branch (P2-05)!
  assert.equal(env.service.runner.hasLiveWriter(agentId), true, 'resident driver still alive before confirm');
  env.setTurn({ origin: 'person', startedAt: Date.parse(readyTask.landingGate.awaitingSince) + 1_000, prompt: '确认合入' });
  const pub = await env.orch.call('publish_to_main', { taskId: task.id, confirmHead: head });
  assert.equal(pub.landingGate.status, 'published');
  assert.equal(readFileSync(join(env.repo, 'shipped.txt'), 'utf8'), 'standalone production path\n');
  assert.equal(env.service.tasks.readTask(env.ws.id, task.id).status, 'done');
  assert.equal(env.service.tasks.readTask(env.ws.id, task.id).publishIntent ?? null, null);
  assert.equal(env.service.runner.hasLiveWriter(agentId), false, 'P2-08: idle resident driver stopped cleanly');
  assert.equal(existsSync(worktreePath), false, 'clean worktree removed after publish');
  assert.equal(branchExists(env.repo, branch), false, 'P2-05: clean owned branch with commits deleted via CAS');
  assert.equal(env.store.getAgent(env.ws.id, agentId).archived, 'computer-deleted');
});

test('P1-02: reviewPolicy strict/auto governs blind-review skipping; tampered worktree & verdictless reviewer fail closed', async (t) => {
  let reviewMode = 'tamper';
  let reviewPolicy = 'auto';
  const env = await createStandaloneEnv(t, {
    availableClis: () => ['codex'], // only codex available -> tests single-cli flag too
    getReviewPolicy: () => reviewPolicy,
    behavior: async ({ spec, call }) => {
      if (spec.role === 'task-agent') {
        writeFileSync(join(spec.cwd, 'a.txt'), 'v1\n', 'utf8');
        git(spec.cwd, 'add', 'a.txt');
        git(spec.cwd, 'commit', '-q', '-m', 'add a');
        return 'done';
      }
      if (spec.role === 'blind-reviewer') {
        if (reviewMode === 'tamper') {
          // Mutate the read-only review snapshot and falsely claim PASS -> host must override to REJECT!
          writeFileSync(join(spec.cwd, 'tampered.txt'), 'hacked\n', 'utf8');
          await call('post_message', { verdict: 'pass', findings: [], text: 'LGTM' });
        } else if (reviewMode === 'verdictless') {
          // End turn without calling post_message -> bounded nudges, then fail closed.
          return 'forgot to call post_message';
        }
        return 'reviewed';
      }
      return 'ok';
    },
  });

  const { task } = await env.orch.call('CreateTask', { title: 'Policy guarded task', deliveryTarget: 'local-main' });
  const spawned = await env.orch.call('SpawnAgent', { taskId: task.id, handle: 'w1', cli: 'codex', brief: 'write a.txt' });
  await waitFor(() => env.store.getAgent(env.ws.id, spawned.agentId)?.turnCount >= 1 && env.store.getAgent(env.ws.id, spawned.agentId)?.status === 'idle', {
    label: 'w1 finished',
  });

  // 1. Under auto with NO required verification, effectivePolicy === 'strict': skipBlindReviewReason MUST be refused!
  await assert.rejects(
    () => env.orch.call('publish_to_main', { taskId: task.id, summary: 'try skip', skipBlindReviewReason: 'trivial' }),
    /strict|盲审/,
  );

  // 2. Tampered review worktree overrides reviewer's `pass` to `rejected` (fail-closed) & records singleCli=true.
  await env.orch.call('publish_to_main', { taskId: task.id, summary: 'run tamper test' });
  await waitFor(() => env.service.tasks.readTask(env.ws.id, task.id)?.landingGate?.blindReviewStatus === 'rejected', {
    timeoutMs: 25_000,
    label: 'tampered review rejected',
  });
  const afterTamper = env.service.tasks.readTask(env.ws.id, task.id);
  assert.equal(afterTamper.landingGate.status, 'idle');
  assert.equal(afterTamper.landingGate.blindReviewSingleCli, true, 'singleCli flagged when only author CLI is installed');
  const tamperBoard = env.store.listBoardEvents(env.ws.id, { since: 0, limit: 100 }).map((e) => e.summary).join('\n');
  assert.match(tamperBoard, /改动了快照/, 'tampered review snapshot explicitly overrides reviewer PASS to REJECT');

  // 3. Even if reviewPolicy switches to coordinator, skipping AFTER an explicit REJECT on the same head is REFUSED!
  reviewPolicy = 'coordinator';
  await assert.rejects(
    () => env.orch.call('publish_to_main', { taskId: task.id, summary: 'skip after reject', skipBlindReviewReason: 'override' }),
    /REJECT/,
  );

  // 4. New commit -> verdictless reviewer gets 2 nudges (3 turns total) then fails closed as rejected!
  reviewMode = 'verdictless';
  reviewPolicy = 'strict';
  writeFileSync(join(spawned.worktreePath, 'a.txt'), 'v2\n', 'utf8');
  git(spawned.worktreePath, 'add', 'a.txt');
  git(spawned.worktreePath, 'commit', '-q', '-m', 'update a');
  await env.orch.call('publish_to_main', { taskId: task.id, summary: 'run verdictless test' });
  await waitFor(() => env.service.tasks.readTask(env.ws.id, task.id)?.landingGate?.blindReviewStatus === 'rejected', {
    timeoutMs: 25_000,
    label: 'verdictless review failed closed',
  });
  const afterVerdictless = env.service.tasks.readTask(env.ws.id, task.id);
  assert.equal(afterVerdictless.landingGate.status, 'idle');
  assert.equal(afterVerdictless.landingGate.blindReviewNudges, 2, 'bounded nudges before fail-closed');
});

test('P1-03: standalone verification persists across restarts and re-validates configHash & taskId at publish critical point (never trusts bare verificationId)', async (t) => {
  const root = tmpDir(t, 'aha-ws-p103-');
  const repo = makeRepo(root, { 'README.md': '# p103\n' });
  let cmdVersion = 1;
  const configProvider = () => ({
    policy: 'required',
    commands: [{ name: `check-v${cmdVersion}`, command: `"${process.execPath}" -e "process.exit(0)"`, timeoutMs: 15_000, required: true }],
    copyIgnored: [],
  });

  // First boot: run verification and pass blind review to reach awaiting_confirmation.
  const store1 = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store1.load();
  const service1 = new WorkstreamService({
    store: store1,
    endpointUrl: () => 'http://127.0.0.1:0',
    getVerificationConfig: configProvider,
    getReviewPolicy: () => 'auto',
    availableClis: () => ['codex', 'claude'],
  });
  const ws = store1.createWorkstream({
    title: 'P1-03 WS',
    goal: 'Verify persistence across restarts',
    repos: [{ rootPath: repo, label: 'app', defaultBranch: 'main' }],
  });
  const wtPath = join(root, 'wt-p103');
  const baseHead = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', 'aha/worker/p103', wtPath, baseHead);
  writeFileSync(join(wtPath, 'verified.txt'), 'ok\n', 'utf8');
  git(wtPath, 'add', 'verified.txt');
  git(wtPath, 'commit', '-q', '-m', 'add verified.txt');
  const snap = (await captureWorkerSnapshotOid(wtPath)).snapshotOid;

  const agent = store1.insertAgent(ws.id, {
    role: 'task-agent', title: 'Dev', handle: 'dev1', cliId: 'codex', repoId: ws.repos[0].repoId,
    readOnly: false, workspaceMode: 'worktree', cwd: wtPath, worktreePath: wtPath,
    branch: 'aha/worker/p103', baseCommit: baseHead, ownsBranch: true,
  });
  const task1 = service1.tasks.createTask(ws.id, {
    title: 'Verified task', repoId: ws.repos[0].repoId, deliveryTarget: 'local-main', assigneeAgentId: agent.id,
  });
  const task2 = service1.tasks.createTask(ws.id, {
    title: 'Unverified sibling task', repoId: ws.repos[0].repoId, deliveryTarget: 'local-main', assigneeAgentId: agent.id,
  });

  const queued = await service1.verifyAgent(ws, agent, 'person', { taskId: task1.id });
  const rec = await service1.verifier.waitFor(queued.verificationId);
  assert.equal(rec?.status, 'passed');
  service1.tasks.updateTask(ws.id, task1.id, {
    landingGate: {
      status: 'awaiting_confirmation', headCommit: snap, verificationId: rec.id, blindReviewRequired: true,
      blindReviewMemberId: null, blindReviewStatus: 'passed', blindReviewCliId: 'claude', blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: 'ok', skipBlindReviewReason: null, publishSummary: 'Ship verified.txt',
      publishedCommit: null, publishedAt: null,
    },
  });
  // Give task2 the exact same bare verificationId (forged cross-task credential!).
  service1.tasks.updateTask(ws.id, task2.id, {
    landingGate: {
      status: 'awaiting_confirmation', headCommit: snap, verificationId: rec.id, blindReviewRequired: true,
      blindReviewMemberId: null, blindReviewStatus: 'passed', blindReviewCliId: 'claude', blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: 'ok', skipBlindReviewReason: null, publishSummary: 'Forged',
      publishedCommit: null, publishedAt: null,
    },
  });
  await service1.close();
  store1.close();

  // Second boot (simulated restart!): persisted verifications.json reloads!
  const store2 = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store2.load();
  const service2 = new WorkstreamService({
    store: store2,
    endpointUrl: () => 'http://127.0.0.1:0',
    getVerificationConfig: configProvider,
    getReviewPolicy: () => 'auto',
    availableClis: () => ['codex', 'claude'],
  });
  t.after(async () => { await service2.close(); store2.close(); });

  // 1. Forged cross-task verificationId on TASK-2 MUST be refused!
  await assert.rejects(
    () => service2.confirmStandaloneTaskLanding(ws.id, task2.id, snap),
    /宿主验证/,
    'verification passed for TASK-1 must not authorize TASK-2',
  );

  // 2. Changing repo verification config (configHash drift) MUST invalidate TASK-1's old verificationId!
  cmdVersion = 2;
  await assert.rejects(
    () => service2.confirmStandaloneTaskLanding(ws.id, task1.id, snap),
    /宿主验证/,
    'configHash drift after restart must invalidate old verificationId',
  );

  // 3. Restoring original config matches the persisted record -> confirmStandaloneTaskLanding succeeds!
  cmdVersion = 1;
  const landed = await service2.confirmStandaloneTaskLanding(ws.id, task1.id, snap);
  assert.equal(landed.status, 'published');
  assert.equal(readFileSync(join(repo, 'verified.txt'), 'utf8'), 'ok\n');

  // 4. Bare verificationId with deleted verifications.json MUST be refused (no memoryless fallback!).
  rmSync(join(root, 'workstreams', 'verifications.json'), { force: true });
  const store3 = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store3.load();
  const service3 = new WorkstreamService({
    store: store3,
    endpointUrl: () => 'http://127.0.0.1:0',
    getVerificationConfig: configProvider,
    getReviewPolicy: () => 'auto',
    availableClis: () => ['codex', 'claude'],
  });
  t.after(async () => { await service3.close(); store3.close(); });
  const task3 = service3.tasks.createTask(ws.id, {
    title: 'Bare id task', repoId: ws.repos[0].repoId, deliveryTarget: 'local-main', assigneeAgentId: agent.id,
  });
  // Un-archive agent? Create a fresh agent with worktree for clean test.
  const wt3 = join(root, 'wt-p103-bare');
  const mainNow = git(repo, 'rev-parse', 'refs/heads/main');
  git(repo, 'worktree', 'add', '-b', 'aha/worker/p103-bare', wt3, mainNow);
  writeFileSync(join(wt3, 'bare.txt'), 'bare\n', 'utf8');
  git(wt3, 'add', 'bare.txt');
  git(wt3, 'commit', '-q', '-m', 'bare');
  const snap3 = (await captureWorkerSnapshotOid(wt3)).snapshotOid;
  const agent3 = store3.insertAgent(ws.id, {
    role: 'task-agent', title: 'Dev3', handle: 'dev3', cliId: 'codex', repoId: ws.repos[0].repoId,
    readOnly: false, workspaceMode: 'worktree', cwd: wt3, worktreePath: wt3,
    branch: 'aha/worker/p103-bare', baseCommit: mainNow, ownsBranch: true,
  });
  service3.tasks.updateTask(ws.id, task3.id, {
    assigneeAgentId: agent3.id,
    landingGate: {
      status: 'awaiting_confirmation', headCommit: snap3, verificationId: 'wsver_bare_missing', blindReviewRequired: true,
      blindReviewMemberId: null, blindReviewStatus: 'passed', blindReviewCliId: 'claude', blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: 'ok', skipBlindReviewReason: null, publishSummary: 'Bare',
      publishedCommit: null, publishedAt: null,
    },
  });
  await assert.rejects(
    () => service3.confirmStandaloneTaskLanding(ws.id, task3.id, snap3),
    /宿主验证/,
    'bare verificationId without persisted record must be refused (I6)',
  );
});

test('P1-04: durable publishIntent reconciles crash both after and before Git ref advance on startup recover()', async (t) => {
  const root = tmpDir(t, 'aha-ws-p104-');
  const repo = makeRepo(root, { 'README.md': '# p104\n' });
  const beforeHead = git(repo, 'rev-parse', 'refs/heads/main');

  // Create a commit on main to simulate a crash right AFTER `git merge --ff-only` succeeded, before task.json updated.
  writeFileSync(join(repo, 'landed-before-crash.txt'), 'committed\n', 'utf8');
  git(repo, 'add', 'landed-before-crash.txt');
  git(repo, 'commit', '-q', '-m', 'TASK-1: landed before crash');
  const landedCommit = git(repo, 'rev-parse', 'refs/heads/main');

  const store1 = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store1.load();
  const service1 = new WorkstreamService({ store: store1, endpointUrl: () => 'http://127.0.0.1:0' });
  const ws = store1.createWorkstream({
    title: 'P1-04 Recovery WS',
    goal: 'Reconcile publish intents',
    repos: [{ rootPath: repo, label: 'app', defaultBranch: 'main' }],
  });

  // Case A: crash AFTER Git ref moved -> recover() must reconcile task to `done` + `published`!
  const taskAfter = service1.tasks.createTask(ws.id, { title: 'Crashed after Git merge', repoId: ws.repos[0].repoId, deliveryTarget: 'local-main' });
  service1.tasks.updateTask(ws.id, taskAfter.id, {
    status: 'in_review',
    landingGate: {
      status: 'awaiting_confirmation', headCommit: landedCommit, verificationId: null, blindReviewRequired: true,
      blindReviewMemberId: null, blindReviewStatus: 'passed', blindReviewCliId: 'claude', blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: 'ok', skipBlindReviewReason: null, publishSummary: 'Ship',
      publishedCommit: null, publishedAt: null,
    },
    publishIntent: {
      targetBranch: 'main',
      targetRepoPath: repo,
      preparedCommit: landedCommit,
      beforeCommit: beforeHead,
      sourceHead: landedCommit,
      headCommit: landedCommit,
      recordedAt: new Date().toISOString(),
    },
  });

  // Case B: crash BEFORE Git ref moved -> recover() must clear publishIntent and keep awaiting_confirmation!
  const fakePrepared = 'a'.repeat(40);
  const taskBefore = service1.tasks.createTask(ws.id, { title: 'Crashed before Git merge', repoId: ws.repos[0].repoId, deliveryTarget: 'local-main' });
  service1.tasks.updateTask(ws.id, taskBefore.id, {
    status: 'in_review',
    landingGate: {
      status: 'awaiting_confirmation', headCommit: fakePrepared, verificationId: null, blindReviewRequired: true,
      blindReviewMemberId: null, blindReviewStatus: 'passed', blindReviewCliId: 'claude', blindReviewSingleCli: false,
      blindReviewFindings: [], blindReviewSummary: 'ok', skipBlindReviewReason: null, publishSummary: 'Ship 2',
      publishedCommit: null, publishedAt: null,
    },
    publishIntent: {
      targetBranch: 'main',
      targetRepoPath: repo,
      preparedCommit: fakePrepared,
      beforeCommit: landedCommit,
      sourceHead: fakePrepared,
      headCommit: fakePrepared,
      recordedAt: new Date().toISOString(),
    },
  });
  await service1.close();
  store1.close();

  // Restart & run recover().
  const store2 = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store2.load();
  const service2 = new WorkstreamService({ store: store2, endpointUrl: () => 'http://127.0.0.1:0' });
  t.after(async () => { await service2.close(); store2.close(); });
  await service2.recover();

  const recAfter = service2.tasks.readTask(ws.id, taskAfter.id);
  assert.equal(recAfter.status, 'done', 'crash after Git merge reconciles task to done');
  assert.equal(recAfter.landingGate.status, 'published');
  assert.equal(recAfter.landingGate.publishedCommit, landedCommit);
  assert.equal(recAfter.publishIntent ?? null, null);

  const recBefore = service2.tasks.readTask(ws.id, taskBefore.id);
  assert.equal(recBefore.status, 'in_review', 'crash before Git merge preserves awaiting_confirmation');
  assert.equal(recBefore.landingGate.status, 'awaiting_confirmation');
  assert.equal(recBefore.publishIntent ?? null, null, 'stale pre-merge publishIntent is cleared');
});
