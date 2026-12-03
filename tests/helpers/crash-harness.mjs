import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { AgentStatusStore } from '../../dist-electron/agent/agent-status-store.js';
import { pathKey } from '../../dist-electron/orchestration/cleanup-outbox.js';
import {
  ACTIVE_DISPATCH_STATUSES, assertDispatchTransition, assertTaskTransition,
} from '../../dist-electron/orchestration/orchestration-lifecycle-graph.js';
import { OrchestrationStore } from '../../dist-electron/orchestration/orchestration-store.js';
import { createTrackedTestService } from '../fixtures/tracked-orchestration-service.mjs';

export class SimulatedCrash extends Error {
  constructor(point, occurrence) {
    super(`Simulated crash at ${point} #${occurrence}`);
    this.name = 'SimulatedCrash';
  }
}

export const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}).trimEnd();

function initRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Crash Harness');
  git(repo, 'config', 'user.email', 'crash@example.invalid');
  git(repo, 'config', 'core.hooksPath', join(root, 'empty-hooks'));
  git(repo, 'commit', '--allow-empty', '-m', 'base');
  return repo;
}

export function captureLifecycle(store) {
  return { tasks: store.listTasks(), dispatches: store.listDispatches() };
}

export function assertLifecycleTransitions(before, after) {
  for (const [key, check] of [['tasks', assertTaskTransition], ['dispatches', assertDispatchTransition]]) {
    const statuses = new Map(before[key].map(record => [record.id, record.status]));
    for (const record of after[key]) {
      if (statuses.has(record.id)) check(record.id, statuses.get(record.id), record.status);
    }
  }
}

export function assertInvariants(store, { repo, before, deliveries = [] } = {}) {
  const after = captureLifecycle(store);
  if (before) assertLifecycleTransitions(before, after);
  const tasks = new Map(after.tasks.map(task => [task.id, task]));
  const runs = new Map(store.listRuns().map(run => [run.id, run]));
  const active = new Map();
  const paths = new Set();
  const branches = new Set();
  const claims = new Map();
  const ownPath = path => { if (path) paths.add(pathKey(path)); };
  const ownBranch = branch => { if (branch) branches.add(branch); };
  for (const task of tasks.values()) {
    assert.notEqual(task.queuedLaunch?.state, 'claimed', `task ${task.id}: stranded queue claim`);
    if (task.workerLaunchIntent) {
      assert.equal(task.workerLaunchIntent.state, 'needs_reconciliation', `task ${task.id}: stranded Worker launch`);
      ownPath(task.workerLaunchIntent.worktreePath);
      ownBranch(task.workerLaunchIntent.branch);
    }
  }
  for (const d of after.dispatches) {
    const task = tasks.get(d.taskId);
    assert.equal(task?.runId, d.runId, `dispatch ${d.id}: task ${d.taskId} missing or in another Run`);
    if (ACTIVE_DISPATCH_STATUSES.has(d.status)) {
      assert.ok(!active.has(d.taskId), `task ${d.taskId}: active dispatches ${active.get(d.taskId)} and ${d.id}`);
      active.set(d.taskId, d.id);
    }
    if (d.ownsWorktree) {
      assert.ok(d.worktreePath && runs.has(d.runId), `dispatch ${d.id}: worktree has no path or Run`);
      ownPath(d.worktreePath);
    }
    if (d.ownsBranch) {
      assert.ok(d.branch && runs.has(d.runId), `dispatch ${d.id}: branch has no name or Run`);
      ownBranch(d.branch);
    }
    if (d.stage === 'needs_reconciliation') {
      assert.ok(!deliveries.some(event => event.dispatchId === d.id || event.target === (d.assigneePaneId ?? d.assigneeHandle)),
        `task ${d.taskId}, dispatch ${d.id}: sent a prompt during reconciliation`);
    }
  }
  for (const claim of store.listResumeClaims()) {
    if (claim.status === 'stale') continue;
    const key = pathKey(claim.cwd);
    assert.ok(!claims.has(key), `dispatch ${claim.dispatchId}: claims ${claims.get(key)} and ${claim.id} share ${key}`);
    claims.set(key, claim.id);
  }
  for (const run of runs.values()) {
    ownPath(run.integrationWorktreePath);
    ownBranch(run.integrationBranch);
    ownPath(run.integrationIntent?.worktree);
    ownBranch(run.integrationIntent?.target);
  }
  for (const record of store.listVerifications()) {
    assert.ok(record.status !== 'queued' && record.status !== 'running', `verification ${record.id}: stranded ${record.status}`);
    if (record.worktreeName) ownPath(join(dirname(record.repoRootPath), `${basename(record.repoRootPath)}.aha-worktrees`, record.worktreeName));
  }
  for (const entry of store.listCleanupEntries()) {
    if (entry.status !== 'pending' && entry.status !== 'needs_attention') continue;
    assert.ok(runs.has(entry.runId), `cleanup ${entry.id}: missing Run ${entry.runId}`);
    if (entry.dispatchId) {
      const owner = store.getDispatchContext(entry.dispatchId);
      assert.equal(owner?.runId, entry.runId, `cleanup ${entry.id}: missing owner ${entry.dispatchId}`);
      if (entry.status === 'pending' && entry.deleteBranch) {
        assert.ok(owner.ownsBranch, `cleanup ${entry.id}: pending deletion lost branch ownership on ${entry.dispatchId}`);
      }
    }
    ownPath(entry.worktreePath);
    ownBranch(entry.worktreeBranch);
  }
  if (repo) {
    // This isolated repo has no unmanaged linked worktrees; the first entry is the user's checkout.
    const listed = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0')
      .filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length));
    for (const path of listed.slice(1)) assert.ok(paths.has(pathKey(path)), `orphan Git worktree: ${path}`);
    const refs = git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/aha/').split(/\r?\n/).filter(Boolean);
    for (const ref of refs) assert.ok(branches.has(ref), `orphan Git branch: ${ref}`);
  }
}

function createCrashProbe(readSnapshots) {
  const observers = new Set();
  let fault, crash, drained, crashBytes;
  const block = () => { if (crash) throw crash; };
  return {
    get crashed() { return Boolean(crash); },
    block,
    caught: error => Boolean(crash) && error === crash,
    arm(point, { occurrence = 1, when = () => true } = {}) {
      assert.ok(!fault && !crash, 'use one crash cut per app instance');
      assert.ok(Number.isInteger(occurrence) && occurrence > 0);
      return new Promise(reached => { fault = { point, occurrence, remaining: occurrence, when, reached }; });
    },
    at(point, when) {
      return new Promise(resolve => {
        const notify = event => {
          if (event !== point || !when()) return;
          observers.delete(notify);
          resolve();
        };
        observers.add(notify);
      });
    },
    onPoint(point, abandonPendingWrites, store) {
      block();
      if (fault?.point === point && fault.when(store) && --fault.remaining === 0) {
        crash = new SimulatedCrash(point, fault.occurrence);
        crashBytes = readSnapshots();
        drained = abandonPendingWrites();
        fault.reached(crash);
        throw crash;
      }
      for (const notify of observers) notify(point);
    },
    async retire(store, service) {
      if (!crash) {
        fault = undefined;
        await service.stopCodexWorkers();
        await store.flushDurable();
        service.dispose();
        return;
      }
      // The writer is fenced before teardown; even the synchronous quit write must throw.
      assert.throws(() => service.dispose(), error => error === crash);
      await service.stopCodexWorkers();
      await drained;
      assert.deepEqual(readSnapshots(), crashBytes, 'discarded writer published after the crash');
    },
  };
}

export function crashHarness(t, {
  reviewPolicy = 'strict', gitRepo = false, pilotEnabled = false, providerOutcome = 'accepted', verificationConfig = null,
  beforePtySpawn, beforePtyWrite, afterPtyWrite, afterProviderSubmit,
} = {}) {
  // Git may report the physical path (e.g. /private/var instead of /var on macOS).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-crash-')));
  const file = join(root, 'state.json');
  const repo = gitRepo ? initRepo(root) : undefined;
  const cwd = repo ?? root;
  const panes = new Map([['coord', 'claude']]);
  const deliveries = [];
  const starts = [];
  const now = Date.now();
  let current;
  let epoch = 0;

  const bytes = path => existsSync(path) ? readFileSync(path, 'utf8') : null;
  const disk = () => JSON.parse(bytes(file));

  function open() {
    const generation = ++epoch;
    const agents = new AgentStatusStore();
    const probe = createCrashProbe(() => [bytes(file), bytes(`${file}.bak`)]);
    const store = new OrchestrationStore({
      now: () => new Date(now).toISOString(),
      resolveFile: () => file,
      persistenceTestHook: (point, abandonPendingWrites) => probe.onPoint(point, abandonPendingWrites, store),
    });
    store.load();
    for (const [id, cli] of panes) agents.registerPane(id, { agentId: cli });

    // The transport ledger outlives the app, like a terminal daemon or provider receiving a turn.
    function launchProvider(cli, id, dir, events) {
      probe.block();
      starts.push({ epoch: generation, kind: 'provider', target: id, cli, cwd: dir });
      return {
        alive: true, busy: false, closing: false, latestTurnKey: null,
        async open(options) { return this.sessionId = options.resumeSessionId ?? `thread-${id}`; },
        async close() {
          if (!this.alive) return;
          this.alive = false;
          if (!probe.crashed) events.onExit('closed', 0);
        },
        async waitForIdle() { return true; },
        redactText: text => text,
        read: () => null,
        async startTurn({ turnKey }) {
          probe.block();
          deliveries.push({ epoch: generation, kind: 'provider', target: id, dispatchId: turnKey });
          afterProviderSubmit?.(store);
          this.latestTurnKey = turnKey;
          if (providerOutcome === 'accepted') events.onTurnStarted(turnKey);
          return { status: providerOutcome, reason: 'test transport lost the acknowledgement' };
        },
      };
    }
    const service = createTrackedTestService({
      store, agentStatusStore: agents, getDefaultCwd: () => cwd,
      getReviewPolicy: () => reviewPolicy,
      getVerificationConfig: () => verificationConfig,
      confirmPublication: async () => true,
      getConfirmMode: () => 'auto', handoffQuiescenceMs: 0, settleDelayMs: 0,
      isPtyAlive: id => panes.has(id),
      spawnWorkerPty: async ({ cliId, cwd }) => {
        probe.block();
        beforePtySpawn?.(store, cwd);
        const ptyId = `worker-${starts.length + 1}`;
        starts.push({ epoch: generation, kind: 'pty', target: ptyId, cli: cliId, cwd });
        panes.set(ptyId, cliId);
        agents.registerPane(ptyId, { agentId: cliId });
        return { ptyId, cwd };
      },
      closeWorkerPty: async id => { panes.delete(id); return { ok: true }; },
      writePty: (id) => {
        probe.block();
        beforePtyWrite?.(store, id);
        deliveries.push({ epoch: generation, kind: 'pty', target: id,
          dispatchId: store.getActiveDispatchForIdentity(id, id)?.id });
        afterPtyWrite?.(store, id);
        return { ok: true };
      },
      codexPilot: { enabled: () => pilotEnabled, launch: (...args) => launchProvider('codex', ...args) },
      headlessWorkers: { available: () => true, launch: launchProvider },
    });

    return {
      store, service, agents, generation, arm: probe.arm, at: probe.at, caught: probe.caught,
      get crashed() { return probe.crashed; },
      retire: () => probe.retire(store, service),
    };
  }

  current = open();
  t.after(async () => {
    await current?.retire();
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root, repo, cwd, file, disk, deliveries, starts,
    get app() { return current; },
    registerPane(id, cli = 'codex') {
      panes.set(id, cli);
      current.agents.registerPane(id, { agentId: cli });
    },
    async restart({ settle } = {}) {
      assert.ok(current.crashed, 'restart requires a triggered crash; do not flush on shutdown');
      const before = disk();
      await current.retire();
      current = open();
      // Give already queued startup microtasks a turn; Git/cleanup cases additionally join their actual completion.
      await setImmediate();
      await settle?.(current);
      assert.equal(current.store.getPersistenceHealth().status, 'ok');
      assertInvariants(current.store, { repo, before, deliveries: deliveries.filter(event => event.epoch === epoch) });
      return current;
    },
  };
}
