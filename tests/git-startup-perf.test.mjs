// Startup Git probe consolidation, caching, single-flight snapshots, and parallel driver/memory launch.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { inspectGitRepo, listGitWorktrees } from '../dist-electron/git/git-service.js';
import { captureWorktreeBaseline } from '../dist-electron/git/git-controlled-commit.js';
import {
  prepareWorkerGitEnvironment,
  readTurnGitSnapshot,
  turnGitChanges,
  workerGitEnvironment,
} from '../dist-electron/git/worker-git.js';
import { prepareWorkerWorktreePlacement } from '../dist-electron/orchestration/worker-worktree-placement.js';
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js';
import { MemoryProjects } from '../dist-electron/project-brain/memory-projects.js';
import { MemorySessionSync } from '../dist-electron/project-brain/memory-session-sync.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { WorkstreamAgentRunner } from '../dist-electron/workstream/workstream-agent-runner.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { runtimeMesh, runtimeStore } from './helpers/sqlite-runtime.mjs';

function tempRoot(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

function gitSync(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_TRACE: '' } },
  ).trim();
}

function initRepo(dir, opts = {}) {
  mkdirSync(dir, { recursive: true });
  gitSync(dir, 'init', '-q', '-b', opts.branch ?? 'main');
  if (!opts.empty) {
    writeFileSync(join(dir, 'README.md'), 'hello\n');
    gitSync(dir, 'add', 'README.md');
    gitSync(dir, 'commit', '-q', '-m', 'init');
  }
  return dir;
}

/** Captures every real `git` built-in invocation spawned during `fn` via Git's native `GIT_TRACE`. */
async function traceGitCalls(root, fn) {
  const traceFile = join(root, `git-trace-${Date.now()}-${Math.random().toString(36).slice(2)}.log`);
  const prev = process.env.GIT_TRACE;
  process.env.GIT_TRACE = traceFile;
  try {
    const result = await fn();
    const raw = existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '';
    const calls = raw
      .split(/\r?\n/)
      .filter((line) => line.includes('trace: built-in: git '))
      .map((line) => line.slice(line.indexOf('trace: built-in: git ') + 'trace: built-in: git '.length).trim());
    return { result, calls };
  } finally {
    if (prev === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = prev;
  }
}

function configValues(env) {
  const out = {};
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i += 1) {
    (out[env[`GIT_CONFIG_KEY_${i}`]] ??= []).push(env[`GIT_CONFIG_VALUE_${i}`]);
  }
  return out;
}

test('inspectGitRepo resolves normal, slash-branch, tag-collision, detached, worktree, subdir, non-repo in 1 git process and falls back for unborn HEAD', async (t) => {
  const root = tempRoot(t, 'aha-git-inspect-');
  const repo = initRepo(join(root, 'repo'));
  const head = gitSync(repo, 'rev-parse', '--verify', 'HEAD^{commit}');

  // 1. Normal branch in 1 process
  const normal = await traceGitCalls(root, () => inspectGitRepo(repo));
  assert.equal(normal.calls.length, 1, `expected 1 git process, got ${normal.calls.length}: ${normal.calls.join(' | ')}`);
  assert.equal(normal.result.ok, true);
  assert.equal(normal.result.isGitRepo, true);
  assert.equal(normal.result.branch, 'main');
  assert.equal(normal.result.head, head);
  assert.equal(resolve(normal.result.rootPath).toLowerCase(), resolve(repo).toLowerCase());
  assert.equal(resolve(normal.result.commonDir).toLowerCase(), resolve(join(repo, '.git')).toLowerCase());

  // 2. Branch with slash + colliding tag name still resolves exact branch name in 1 process
  gitSync(repo, 'checkout', '-q', '-b', 'aha/worker/feat-1');
  gitSync(repo, 'tag', 'aha/worker/feat-1');
  const slash = await traceGitCalls(root, () => inspectGitRepo(repo));
  assert.equal(slash.calls.length, 1);
  assert.equal(slash.result.branch, 'aha/worker/feat-1');
  assert.equal(slash.result.head, head);

  // 3. Linked worktree + subdirectory inside it in 1 process
  const wt = join(root, 'linked-wt');
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
  const sub = join(wt, 'nested', 'dir');
  mkdirSync(sub, { recursive: true });
  const wtRes = await traceGitCalls(root, () => inspectGitRepo(sub));
  assert.equal(wtRes.calls.length, 1);
  assert.equal(wtRes.result.isGitRepo, true);
  assert.equal(wtRes.result.branch, 'wt-branch');
  assert.equal(wtRes.result.head, head);
  assert.equal(resolve(wtRes.result.rootPath).toLowerCase(), resolve(wt).toLowerCase());
  assert.equal(resolve(wtRes.result.commonDir).toLowerCase(), resolve(join(repo, '.git')).toLowerCase());
  assert.notEqual(resolve(wtRes.result.gitDir).toLowerCase(), resolve(wtRes.result.commonDir).toLowerCase());

  // 4. Detached HEAD in 1 process
  gitSync(wt, 'checkout', '-q', '--detach', 'HEAD');
  const detached = await traceGitCalls(root, () => inspectGitRepo(wt));
  assert.equal(detached.calls.length, 1, `detached HEAD should take 1 git process: ${detached.calls.join(' | ')}`);
  assert.equal(detached.result.isGitRepo, true);
  assert.equal(detached.result.branch, null);
  assert.equal(detached.result.head, head);

  // 5. Non-git directory in 1 process
  const nonRepo = join(root, 'plain');
  mkdirSync(nonRepo);
  const plain = await traceGitCalls(root, () => inspectGitRepo(nonRepo));
  assert.equal(plain.calls.length, 1);
  assert.equal(plain.result.ok, true);
  assert.equal(plain.result.isGitRepo, false);
  assert.equal(plain.result.head, null);
  assert.equal(plain.result.branch, null);

  // 6. Unborn HEAD (empty repo) gracefully falls back and reports isGitRepo=true, head=null, branch='main'
  const emptyRepo = initRepo(join(root, 'empty'), { empty: true, branch: 'main' });
  const unborn = await inspectGitRepo(emptyRepo);
  assert.equal(unborn.ok, true);
  assert.equal(unborn.isGitRepo, true);
  assert.equal(unborn.head, null);
  assert.equal(unborn.branch, 'main');
  assert.equal(resolve(unborn.rootPath).toLowerCase(), resolve(emptyRepo).toLowerCase());
});

test('prepareWorkerWorktreePlacement and captureWorktreeBaseline eliminate redundant Git probes while keeping lock-inner checks and D7.1 status capture', async (t) => {
  const root = tempRoot(t, 'aha-wt-probes-');
  const repo = initRepo(join(root, 'repo'));
  const head = gitSync(repo, 'rev-parse', '--verify', 'HEAD^{commit}');

  // listGitWorktrees with pre-inspected repo spawns only 1 git process (worktree list).
  const inspected = await inspectGitRepo(repo);
  const listed = await traceGitCalls(root, () => listGitWorktrees(repo, inspected));
  assert.equal(listed.calls.length, 1, `expected 1 git process for listGitWorktrees, got ${listed.calls.join(' | ')}`);
  assert.equal(listed.result.ok, true);

  // Creating a worktree from inspected.head: 2 rev-parse (outer + lock-inner), 1 worktree list, 1 worktree add
  // (ignoring git worktree add's internal branch/reset child processes), and 0 redundant symbolic-ref / verify HEAD calls.
  const placedTrace = await traceGitCalls(root, () => prepareWorkerWorktreePlacement({
    baseCwd: repo,
    taskId: 'TASK-3',
    name: 'worker-a',
    worktree: true,
  }));
  const revParses = placedTrace.calls.filter((c) => c.startsWith('rev-parse '));
  const worktreeLists = placedTrace.calls.filter((c) => c.startsWith('worktree list '));
  const worktreeAdds = placedTrace.calls.filter((c) => c.startsWith('worktree add '));
  const symbolicRefs = placedTrace.calls.filter((c) => c.startsWith('symbolic-ref '));
  const verifyHeadCalls = placedTrace.calls.filter((c) => c.includes('--verify') && c.includes('HEAD^{commit}'));
  assert.equal(revParses.length, 2, `expected 2 rev-parse calls (outer + lock-inner inspect), got ${revParses.length}: ${placedTrace.calls.join(' | ')}`);
  assert.equal(worktreeLists.length, 1, `expected 1 worktree list call, got ${worktreeLists.length}: ${placedTrace.calls.join(' | ')}`);
  assert.equal(worktreeAdds.length, 1, `expected 1 worktree add call, got ${worktreeAdds.length}: ${placedTrace.calls.join(' | ')}`);
  assert.equal(symbolicRefs.length, 0, `expected 0 redundant symbolic-ref calls: ${placedTrace.calls.join(' | ')}`);
  assert.equal(verifyHeadCalls.length, 0, `expected 0 redundant resolveFullHeadCommit calls: ${placedTrace.calls.join(' | ')}`);
  const placed = placedTrace.result;
  assert.equal(placed.baseCommit, head);
  assert.equal(placed.ownsWorktree, true);
  assert.ok(placed.commonDir);

  // Placement with a named baseBranch (not an OID) still resolves the target branch's commit OID.
  gitSync(repo, 'checkout', '-q', '-b', 'feature-base');
  writeFileSync(join(repo, 'feat.txt'), 'v2\n');
  gitSync(repo, 'add', 'feat.txt');
  gitSync(repo, 'commit', '-q', '-m', 'feature commit');
  const featureHead = gitSync(repo, 'rev-parse', '--verify', 'HEAD^{commit}');
  gitSync(repo, 'checkout', '-q', 'main');

  const placedFromBranch = await prepareWorkerWorktreePlacement({
    baseCwd: repo,
    taskId: 'TASK-3B',
    name: 'worker-b',
    worktree: true,
    baseBranch: 'feature-base',
  });
  assert.equal(placedFromBranch.baseCommit, featureHead);

  // captureWorktreeBaseline without pre-inspected repo: 1 inspect + 1 status = 2 git processes (no redundant headOf).
  const baseNoRepo = await traceGitCalls(root, () => captureWorktreeBaseline({ worktreePath: placed.worktreePath }));
  assert.equal(baseNoRepo.calls.length, 2, `expected 2 git processes, got ${baseNoRepo.calls.join(' | ')}`);
  assert.equal(baseNoRepo.result.ok, true);
  assert.equal(baseNoRepo.result.baseline.headOid, head);

  // Simulate a setup-generated artifact and pass pre-confirmed repo metadata:
  // must skip inspectGitRepo (only status + hash-object for the artifact) and still record the artifact in entries!
  writeFileSync(join(placed.worktreePath, 'setup-artifact.txt'), 'generated by setup\n');
  const baseWithRepo = await traceGitCalls(root, () => captureWorktreeBaseline({
    worktreePath: placed.worktreePath,
    repo: { rootPath: placed.worktreePath, commonDir: placed.commonDir, branch: placed.branch, head: placed.baseCommit },
  }));
  assert.equal(baseWithRepo.result.ok, true);
  assert.ok(!baseWithRepo.calls.some((c) => c.startsWith('rev-parse')), `expected no rev-parse when repo passed: ${baseWithRepo.calls.join(' | ')}`);
  assert.ok(baseWithRepo.result.baseline.entries['setup-artifact.txt']?.blob, 'D7.1 setup artifact must be captured with its blob hash');
});

test('workerGitEnvironment shares cache across worktrees via commonDir and invalidates when .git/config changes', async (t) => {
  const root = tempRoot(t, 'aha-worker-git-cache-');
  const dataDir = join(root, 'user-data');
  const repo = initRepo(join(root, 'repo'));
  gitSync(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  const wt1 = join(root, 'wt1');
  const wt2 = join(root, 'wt2');
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'b1', wt1);
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'b2', wt2);

  // First worktree populates commonDir cache.
  const firstPrep = await traceGitCalls(root, () => prepareWorkerGitEnvironment(wt1, dataDir));
  assert.ok(firstPrep.calls.length >= 2);
  const firstEnv = await traceGitCalls(root, () => workerGitEnvironment(wt1, dataDir));
  assert.equal(firstEnv.calls.length, 0);
  assert.ok(configValues(firstEnv.result)['remote.origin.pushurl']?.includes('aha-blocked://push-disabled'));

  // Sibling worktree hits commonDir cache with 0 git processes on both prepare and sync launch!
  const secondPrep = await traceGitCalls(root, () => prepareWorkerGitEnvironment(wt2, dataDir));
  assert.equal(secondPrep.calls.length, 0, `expected 0 git calls for sibling worktree prepare: ${secondPrep.calls.join(' | ')}`);
  const secondEnv = await traceGitCalls(root, () => workerGitEnvironment(wt2, dataDir));
  assert.equal(secondEnv.calls.length, 0, `expected 0 git calls for sibling worktree launch: ${secondEnv.calls.join(' | ')}`);
  assert.ok(configValues(secondEnv.result)['remote.origin.pushurl']?.includes('aha-blocked://push-disabled'));

  // Editing .git/config (adding a new remote) invalidates the commonDir cache on the next prepare.
  gitSync(repo, 'remote', 'add', 'upstream', join(root, 'upstream.git'));
  const afterConfigPrep = await traceGitCalls(root, () => prepareWorkerGitEnvironment(wt2, dataDir));
  assert.ok(afterConfigPrep.calls.length >= 2, 'expected re-probe after .git/config change');
  const afterConfigEnv = configValues(workerGitEnvironment(wt2, dataDir));
  assert.ok(afterConfigEnv['remote.upstream.pushurl']?.includes('aha-blocked://push-disabled'));

  // Editing .git/config again also invalidates a direct synchronous workerGitEnvironment call on another worktree.
  gitSync(repo, 'remote', 'add', 'mirror', join(root, 'mirror.git'));
  const directSync = await traceGitCalls(root, () => workerGitEnvironment(wt1, dataDir));
  assert.ok(directSync.calls.length >= 2, 'expected sync re-probe after .git/config change');
  assert.ok(configValues(directSync.result)['remote.mirror.pushurl']?.includes('aha-blocked://push-disabled'));
});

test('MemoryProjects caches repo bindings across worktrees and invalidates when repo is deleted or replaced', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-mem-proj-cache-')));
  let projects = null;
  let profile = null;
  t.after(async () => {
    try { await projects?.settled(); } catch { /* best-effort teardown */ }
    try { await profile?.close(); } catch { /* best-effort teardown */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  profile = await openProfile(join(root, 'profile'));
  projects = await MemoryProjects.open(profile.appState);

  const repo = initRepo(join(root, 'repo'));
  const wt = join(root, 'wt1');
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'b1', wt);

  // First bind uses 1 git process (merged inspectGitRepo) and registers the project.
  const first = await traceGitCalls(root, () => projects.bind(repo));
  assert.equal(first.calls.length, 1);
  assert.ok(first.result);

  // Repeated bind on same cwd and first bind on a fresh linked worktree both take 0 git processes.
  const second = await traceGitCalls(root, () => projects.bind(repo));
  assert.equal(second.calls.length, 0);
  assert.equal(second.result, first.result);

  const fromWt = await traceGitCalls(root, () => projects.bind(wt));
  assert.equal(fromWt.calls.length, 0, `expected 0 git processes for linked worktree bind: ${fromWt.calls.join(' | ')}`);
  assert.equal(fromWt.result, first.result);

  // Removing .git turns the directory into a non-repo: bind must NOT return stale projectId.
  const disposable = initRepo(join(root, 'disposable'));
  const dispId = await projects.bind(disposable);
  assert.ok(dispId);
  rmSync(join(disposable, '.git'), { recursive: true, force: true });
  assert.equal(await projects.bind(disposable), null, 'deleted .git must invalidate cached binding');

  // Re-initializing a brand-new repo at the same path produces a different filesystem identity:
  // cache must invalidate so MemoryProjects.register refuses to cross-bind (returns null).
  initRepo(disposable);
  const replacedId = await projects.bind(disposable);
  assert.equal(replacedId, null, 're-initialized repo at same commonDir with new identity must be refused instead of returning stale dispId');

  // A new repository at a distinct path binds to a fresh projectId cleanly.
  const otherRepo = initRepo(join(root, 'other-repo'));
  const otherId = await projects.bind(otherRepo);
  assert.ok(otherId);
  assert.notEqual(otherId, dispId);
});

test('readTurnGitSnapshot single-flight deduplicates concurrent calls across worktrees while turnGitChanges stays fresh', async (t) => {
  const root = tempRoot(t, 'aha-snap-dedupe-');
  const repo = initRepo(join(root, 'repo'));
  const wt1 = join(root, 'wt1');
  const wt2 = join(root, 'wt2');
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'b1', wt1);
  gitSync(repo, 'worktree', 'add', '-q', '-b', 'b2', wt2);
  writeFileSync(join(wt2, 'wt2.txt'), 'commit on wt2\n');
  gitSync(wt2, 'add', 'wt2.txt');
  gitSync(wt2, 'commit', '-q', '-m', 'wt2 commit');
  const head1 = gitSync(wt1, 'rev-parse', 'HEAD');
  const head2 = gitSync(wt2, 'rev-parse', 'HEAD');

  // 3 concurrent calls across sibling worktrees + same worktree share 1 worktree-list + 1 main status = 2 git processes total.
  const concurrent = await traceGitCalls(root, () => Promise.all([
    readTurnGitSnapshot(wt1),
    readTurnGitSnapshot(wt2),
    readTurnGitSnapshot(wt1),
  ]));
  assert.equal(
    concurrent.calls.length,
    2,
    `expected 2 git processes (1 worktree list + 1 status), got ${concurrent.calls.length}: ${concurrent.calls.join(' | ')}`,
  );
  const [s1, s2, s3] = concurrent.result;
  assert.equal(s1.head, head1);
  assert.equal(s2.head, head2);
  assert.equal(s3.head, head1);
  assert.equal(s1.statuses.size, 1);
  assert.deepEqual([...s1.statuses.entries()], [...s2.statuses.entries()]);

  // After modifying the main checkout, turnGitChanges runs a fresh scan and detects the drift.
  writeFileSync(join(repo, 'dirty.txt'), 'untracked change\n');
  const changes = await turnGitChanges(wt1, s1);
  assert.equal(changes.length, 1);
  assert.match(changes[0], /工作树状态已变化/);
});

test('WorkstreamAgentRunner overlaps startDriver, readTurnGitSnapshot, and loadBrainPrompt, and fails cleanly without calling BrainDelivery.begin or polluting memory', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-ws-parallel-')));
  let runner = null;
  let memory = null;
  let projects = null;
  let profile = null;
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  // Single ordered teardown: node:test executes t.after hooks FIFO, so close handles before rmSync.
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled);
    try { await runner?.close(); } catch { /* best-effort teardown */ }
    try { await projects?.settled(); } catch { /* best-effort teardown */ }
    try { await memory?.record.historySettled(); } catch { /* best-effort teardown */ }
    try { await profile?.close(); } catch { /* best-effort teardown */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const repo = initRepo(join(root, 'repo'));
  const store = await runtimeStore(t, root);
  profile = await openProfile(join(root, 'profile'));

  memory = new AutoMemory(join(root, 'memory'), { database: profile.appState });
  projects = await MemoryProjects.open(profile.appState);
  const projectId = await projects.bind(repo);
  await memory.quickAdd(projectId, 'Rule: 始终先跑 typecheck');

  const ws = store.createWorkstream({
    title: 'ParallelTest',
    orchestratorCwd: repo,
    repos: [{ label: 'repo', rootPath: repo, defaultBranch: 'main' }],
  });
  const agent = store.insertAgent(ws.id, {
    role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: repo, workspaceMode: 'inherit',
  });

  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => repo });

  // Case 1: startDriver fails while loadBrainPrompt is in flight -> no unhandledRejection, delivery.begin NOT called, MemorySessionSync NOT polluted.
  let openShouldFail = true;
  let beginCalls = 0;
  let abortedSignals = 0;
  let brainDelayMs = 120;
  let openDelayMs = 120;
  let trackTiming = () => {};
  const prompts = [];
  const brainPrompt = Object.assign(
    async (req) => {
      trackTiming('brain-start');
      req.signal?.addEventListener('abort', () => { abortedSignals += 1; }, { once: true });
      await new Promise((r) => setTimeout(r, brainDelayMs));
      const text = await sync.prompt(req);
      trackTiming('brain-end');
      const origBegin = req.delivery?.begin;
      if (req.delivery) {
        req.delivery.begin = () => {
          beginCalls += 1;
          return origBegin ? origBegin() : () => {};
        };
      }
      return text;
    },
    {
      reset: (id) => sync.reset(id),
      prepare: (target) => sync.prepare(target),
      correction: (id, opts) => sync.correction(id, opts),
      recall: (id, text, opts) => sync.recall(id, text, opts),
    },
  );

  let deliveryFailed = null;
  runner = new WorkstreamAgentRunner({
    store,
    brainPrompt,
    issueCredentials: () => ({ url: 'http://127.0.0.1:1/ws', token: 'tok' }),
    revokeCredentials: () => {},
    deliveryRetryBackoffMs: [],
    onDeliveryFailed: (_a, d) => { deliveryFailed = d; },
    launchDriver: (spec) => {
      let alive = false;
      let exited = false;
      let resolveExit;
      const exitConfirmed = new Promise((r) => { resolveExit = () => { exited = true; alive = false; r(); }; });
      return {
        provider: 'codex',
        capabilities: { resume: true, steer: true, policies: ['read-only', 'workspace-write', 'full-auto'] },
        get alive() { return alive; },
        get busy() { return false; },
        get closing() { return false; },
        get processExited() { return exited; },
        exitConfirmed,
        sessionId: 'thr-ws-1',
        latestTurnKey: null,
        redactText: (s) => s,
        async open() {
          trackTiming('open-start');
          await new Promise((r) => setTimeout(r, openDelayMs));
          trackTiming('open-end');
          if (openShouldFail) throw new Error('simulated driver open failure');
          alive = true;
          return 'thr-ws-1';
        },
        async startTurn(input) {
          prompts.push(input.prompt);
          queueMicrotask(() => spec.events.onTurnCompleted(input.turnKey, {
            turnId: input.turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null,
          }));
          return { status: 'accepted' };
        },
        async interrupt() { return true; },
        async waitForIdle() { return true; },
        read() { return null; },
        async close() { resolveExit(); },
      };
    },
  });

  openDelayMs = 30;
  brainDelayMs = 120;
  runner.enqueueMessage(ws.id, agent.id, 'first attempt');
  for (let i = 0; i < 60 && !deliveryFailed; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(deliveryFailed?.status, 'not_accepted');
  assert.equal(beginCalls, 0, 'BrainDelivery.begin must NEVER be called when startDriver fails');
  assert.equal(abortedSignals, 1, 'in-flight loadBrainPrompt should receive abort signal on startDriver failure');
  assert.equal(unhandled.length, 0);

  // Case 2: retry succeeds; open (250ms) and brainPrompt (250ms) overlap concurrently and full opening memory is delivered!
  openShouldFail = false;
  openDelayMs = 250;
  brainDelayMs = 250;
  let openStartedAt = 0;
  let openFinishedAt = 0;
  let brainStartedAt = 0;
  let brainFinishedAt = 0;
  trackTiming = (phase) => {
    const tNow = performance.now();
    if (phase === 'open-start') openStartedAt = tNow;
    else if (phase === 'open-end') openFinishedAt = tNow;
    else if (phase === 'brain-start') brainStartedAt = tNow;
    else if (phase === 'brain-end') brainFinishedAt = tNow;
  };
  const startedAt = performance.now();
  runner.enqueueMessage(ws.id, agent.id, 'second attempt');
  for (let i = 0; i < 120 && prompts.length < 1; i += 1) await new Promise((r) => setTimeout(r, 15));
  const elapsedMs = performance.now() - startedAt;
  assert.equal(prompts.length, 1);
  assert.equal(beginCalls, 1, 'BrainDelivery.begin must be called once at startTurn');
  assert.match(prompts[0], /始终先跑 typecheck/, 'opening memory must not be lost after an earlier failed startDriver');
  assert.ok(openStartedAt < brainFinishedAt && brainStartedAt < openFinishedAt, 'expected startDriver and loadBrainPrompt to overlap in time');
  assert.ok(elapsedMs < 460, `expected parallel overlap (<460ms vs >=500ms serial), took ${Math.round(elapsedMs)}ms`);
  assert.equal(unhandled.length, 0);
});

test('SwarmService overlaps startDriver, readTurnGitSnapshot, and loadBrainPrompt, and fails cleanly without calling BrainDelivery.begin', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-sw-parallel-')));
  let swarm = null;
  let memory = null;
  let projects = null;
  let profile = null;
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  // Single ordered teardown: node:test executes t.after hooks FIFO, so close handles before rmSync.
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled);
    try { await swarm?.dispose(); } catch { /* best-effort teardown */ }
    try { await projects?.settled(); } catch { /* best-effort teardown */ }
    try { await memory?.record.historySettled(); } catch { /* best-effort teardown */ }
    try { await profile?.close(); } catch { /* best-effort teardown */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const repo = initRepo(join(root, 'repo'));
  const { mesh } = await runtimeMesh(t, root);
  profile = await openProfile(join(root, 'profile'));

  memory = new AutoMemory(join(root, 'memory'), { database: profile.appState });
  projects = await MemoryProjects.open(profile.appState);
  const projectId = await projects.bind(repo);
  await memory.quickAdd(projectId, 'Rule: Swarm 成员只读记忆');
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => repo });

  let openShouldFail = true;
  let beginCalls = 0;
  let openDelayMs = 30;
  let brainDelayMs = 120;
  let trackTiming = () => {};
  const prompts = [];
  const brainPrompt = Object.assign(
    async (req) => {
      trackTiming('brain-start');
      await new Promise((r) => setTimeout(r, brainDelayMs));
      const text = await sync.prompt(req);
      trackTiming('brain-end');
      const origBegin = req.delivery?.begin;
      if (req.delivery) {
        req.delivery.begin = () => {
          beginCalls += 1;
          return origBegin ? origBegin() : () => {};
        };
      }
      return text;
    },
    {
      reset: (id) => sync.reset(id),
      prepare: (target) => sync.prepare(target),
      correction: (id, opts) => sync.correction(id, opts),
      recall: (id, text, opts) => sync.recall(id, text, opts),
    },
  );

  swarm = new SwarmService({
    store: mesh,
    brainPrompt,
    availableClis: () => ['codex'],
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    launchDriver: (spec) => {
      let alive = false;
      let exited = false;
      let resolveExit;
      const exitConfirmed = new Promise((r) => { resolveExit = () => { exited = true; alive = false; r(); }; });
      return {
        provider: 'codex',
        capabilities: { resume: true, steer: true, policies: ['read-only', 'workspace-write', 'full-auto'] },
        get alive() { return alive; },
        get busy() { return false; },
        get closing() { return false; },
        get processExited() { return exited; },
        exitConfirmed,
        sessionId: 'thr-sw-1',
        latestTurnKey: null,
        redactText: (s) => s,
        async open() {
          trackTiming('open-start');
          await new Promise((r) => setTimeout(r, openDelayMs));
          trackTiming('open-end');
          if (openShouldFail) throw new Error('simulated swarm driver open failure');
          alive = true;
          return 'thr-sw-1';
        },
        async startTurn(input) {
          prompts.push(input.prompt);
          queueMicrotask(() => spec.events.onTurnCompleted(input.turnKey, {
            turnId: input.turnKey, stopReason: 'completed', finalText: 'done', diff: null, usage: null, error: null,
          }));
          return { status: 'accepted' };
        },
        async interrupt() { return true; },
        async waitForIdle() { return true; },
        read() { return null; },
        async close() { resolveExit(); },
      };
    },
  });

  const session = await swarm.createSwarm({ title: 'ParallelSwarm', objective: 'Check', repoPath: repo, targetBranch: 'main', mode: 'swarm' });
  const coord = { swarmId: session.id, role: 'coordinator', name: 'coordinator' };
  const member = await swarm.addMember(coord, { name: 'auditor', cli: 'codex', brief: 'check repo', readOnly: true, workspace: 'inherit' });

  for (let i = 0; i < 60 && !mesh.getMember(member.id)?.lastError; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.match(mesh.getMember(member.id)?.lastError ?? '', /simulated swarm driver open failure/);
  assert.equal(beginCalls, 0, 'BrainDelivery.begin must NEVER be called when Swarm startDriver fails');
  assert.equal(unhandled.length, 0);

  // Retry succeeds in parallel (250ms open + 250ms brainPrompt) and delivers opening memory.
  openShouldFail = false;
  openDelayMs = 250;
  brainDelayMs = 250;
  let openStartedAt = 0;
  let openFinishedAt = 0;
  let brainStartedAt = 0;
  let brainFinishedAt = 0;
  trackTiming = (phase) => {
    const tNow = performance.now();
    if (phase === 'open-start') openStartedAt = tNow;
    else if (phase === 'open-end') openFinishedAt = tNow;
    else if (phase === 'brain-start') brainStartedAt = tNow;
    else if (phase === 'brain-end') brainFinishedAt = tNow;
  };
  const startedAt = performance.now();
  swarm.postMessage(coord, { text: '@auditor retry now' });
  for (let i = 0; i < 120 && prompts.length < 1; i += 1) await new Promise((r) => setTimeout(r, 15));
  const elapsedMs = performance.now() - startedAt;
  assert.equal(prompts.length, 1);
  assert.equal(beginCalls, 1, 'BrainDelivery.begin must be called once at startTurn');
  assert.match(prompts[0], /Swarm 成员只读记忆/);
  assert.ok(openStartedAt < brainFinishedAt && brainStartedAt < openFinishedAt, 'expected Swarm startDriver and loadBrainPrompt to overlap in time');
  assert.ok(elapsedMs < 460, `expected parallel overlap (<460ms vs >=500ms serial), took ${Math.round(elapsedMs)}ms`);
  assert.equal(unhandled.length, 0);
});
