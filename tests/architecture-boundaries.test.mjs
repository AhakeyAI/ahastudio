import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import ts from 'typescript';
import { ipcMain } from 'electron';
import {
  checkArchitecture,
  GOLDEN_KERNEL_ORCHESTRATION_MODULES,
  SWARM_ALLOWED_ORCHESTRATION_KERNELS,
} from '../scripts/check-architecture.mjs';
import { registerOrchestrationIpc } from '../dist-electron/ipc/orchestration.js';
import { buildRunOverview } from '../dist-electron/orchestration/run-overview.js';

const repoRoot = resolve('.');

async function importTsModule(relPath) {
  const result = await build({
    entryPoints: [join(repoRoot, relPath)],
    absWorkingDir: repoRoot,
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty', '.jpg': 'empty', '.jpeg': 'empty', '.gif': 'empty' },
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

test('architecture check passes on the repository and catches boundary & hygiene violations', () => {
  const live = checkArchitecture({ repoRoot });
  assert.deepEqual(live.violations, []);
  assert.equal(live.ok, true);

  const dir = mkdtempSync(join(tmpdir(), 'aha-arch-check-'));
  try {
    mkdirSync(join(dir, 'electron', 'orchestration'), { recursive: true });
    mkdirSync(join(dir, 'src', 'components'), { recursive: true });

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { effect: '1' } }));
    writeFileSync(join(dir, 'electron', 'orchestration', 'other.cjs'), "const { app } = require('electron');");
    // Sub-service runtime importing orchestration-service.js and orchestration-store.js -> rejected.
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'board-service.ts'),
      `import { OrchestrationService } from './orchestration-service.js';\nimport type { OrchestrationStore } from './orchestration-store.js';\nexport const x = OrchestrationService;\n`,
    );
    // Sub-store runtime importing orchestration-store.js -> rejected.
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'orchestration-mailbox-store.ts'),
      `import { OrchestrationStore } from './orchestration-store.js';\nexport const y = OrchestrationStore;\n`,
    );
    // Renderer importing node:* and electron/ -> rejected.
    writeFileSync(
      join(dir, 'src', 'components', 'BadView.tsx'),
      `import { readFileSync } from 'node:fs';\nimport { foo } from '../../electron/main.js';\nexport const z = [readFileSync, foo];\n`,
    );
    // Out-of-sync CLI / server idempotent sets -> rejected.
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'request-idempotency.ts'),
      `export const IDEMPOTENT_ORCHESTRATION_ACTIONS = new Set(['approve', 'delegate-task']);\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'aha-orchestration-cli.cjs'),
      `const IDEMPOTENT_ACTIONS = new Set(['approve']);\n`,
    );

    const synthetic = checkArchitecture({
      repoRoot: dir,
      trackedFiles: ['README.md', '.codex-pilot-test-abc123/state.json'],
    });
    assert.equal(synthetic.ok, false);
    assert.ok(synthetic.violations.some(v => v.includes('other.cjs')));
    assert.ok(synthetic.violations.some(v => v.includes('prohibited dependency effect')));
    assert.ok(synthetic.violations.some((v) => v.includes('board-service.ts') && v.includes('./orchestration-service.js')));
    assert.ok(!synthetic.violations.some((v) => v.includes('board-service.ts') && v.includes('./orchestration-store.js')), 'import type is allowed');
    assert.ok(synthetic.violations.some((v) => v.includes('orchestration-mailbox-store.ts')));
    assert.ok(synthetic.violations.some((v) => v.includes('node:fs')));
    assert.ok(synthetic.violations.some((v) => v.includes('../../electron/main.js')));
    assert.ok(synthetic.violations.some((v) => v.includes('IDEMPOTENT_ACTIONS is out of sync')));
    assert.ok(synthetic.violations.some((v) => v.includes('.codex-pilot-test-abc123/state.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('architecture check enforces electron/swarm boundaries and Golden Kernel purity', () => {
  // Every audited Golden Kernel listed in SWARM_ALLOWED_ORCHESTRATION_KERNELS must exist in the repo.
  for (const stem of SWARM_ALLOWED_ORCHESTRATION_KERNELS) {
    const filePath = join(repoRoot, 'electron', 'orchestration', `${stem}.ts`);
    assert.ok(readFileSync(filePath, 'utf8').length > 0, `expected Golden Kernel file ${stem}.ts`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'aha-swarm-arch-check-'));
  try {
    mkdirSync(join(dir, 'electron', 'swarm', 'sub'), { recursive: true });
    mkdirSync(join(dir, 'electron', 'orchestration'), { recursive: true });
    mkdirSync(join(dir, 'electron', 'persistence'), { recursive: true });
    mkdirSync(join(dir, 'electron', 'agent-drivers'), { recursive: true });
    mkdirSync(join(dir, 'electron', 'git'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });

    // Clean Swarm file using only audited Golden Kernels, persistence, drivers, and type-only store import -> allowed.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'good-swarm.ts'),
      [
        `import type { OrchestrationSettings } from '../orchestration/orchestration-settings.js';`,
        `import { previewWorkerBaseSync } from '../orchestration/worker-base-sync.js';`,
        `import { OrchestrationVerificationService } from '../orchestration/verification-service.js';`,
        `import { CleanupOutbox } from '../orchestration/cleanup-outbox.js';`,
        `import { executeCleanup } from '../orchestration/cleanup-git-executor.js';`,
        `import { evaluateAdversarialVerdict } from '../orchestration/adversarial-review.js';`,
        `import { beginDurableRequest } from '../orchestration/request-idempotency.js';`,
        `import { VersionedSnapshotRepository } from '../persistence/versioned-snapshot-repository.js';`,
        `import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';`,
        `export type Settings = OrchestrationSettings;`,
        `export const ok = [previewWorkerBaseSync, OrchestrationVerificationService, CleanupOutbox, executeCleanup, evaluateAdversarialVerdict, beginDurableRequest, VersionedSnapshotRepository, launchHeadlessWorkerDriver];`,
      ].join('\n'),
    );

    // Forbidden Swarm imports: electron, node:sqlite, legacy orchestration (runtime, type-only, ImportTypeNode, ImportEquals), ipc, main, runtime store, src, dist-electron.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'bad-swarm.ts'),
      [
        `import { app } from 'electron';`,
        `import sqlite from 'node:sqlite';`,
        `import type { OrchestrationService } from '../orchestration/orchestration-service.js';`,
        `import { OrchestrationStore } from '../orchestration/orchestration-store.js';`,
        `import { guardCleanup } from '../orchestration/cleanup-git.js';`,
        `import { registerOrchestrationIpc } from '../ipc/orchestration.js';`,
        `import { mainBoot } from '../main.js';`,
        `import { loadSettings } from '../store.js';`,
        `import { App } from '../../src/App.js';`,
        `import { compiled } from '../../dist-electron/main.js';`,
        `type Sneaky = import('../orchestration/review-service.js').OrchestrationReviewService;`,
        `import legacyEq = require('../orchestration/board-service.js');`,
        `export type Svc = OrchestrationService | Sneaky;`,
        `export const bad = [app, sqlite, OrchestrationStore, guardCleanup, registerOrchestrationIpc, mainBoot, loadSettings, App, compiled, legacyEq];`,
      ].join('\n'),
    );

    // Nested Swarm file attempting deep relative import of legacy sub-service -> rejected.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'sub', 'nested-bad.ts'),
      `import { OrchestrationWorkerLifecycleService } from '../../orchestration/worker-lifecycle-service.js';\nexport const x = OrchestrationWorkerLifecycleService;\n`,
    );

    // Legacy orchestration reverse-importing electron/swarm -> rejected (one-way Strangler boundary).
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'legacy-reverse.ts'),
      `import { ok } from '../swarm/good-swarm.js';\nexport const r = ok;\n`,
    );

    // Golden Kernel module importing legacy orchestration store / lifecycle-graph / preamble / runtime store -> rejected.
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'verification-service.ts'),
      [
        `import type { OrchestrationStore } from './orchestration-store.js';`,
        `import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';`,
        `import { buildDispatchPreamble } from './worker-dispatch-preamble.js';`,
        `import { getSettings } from '../store.js';`,
        `export type S = OrchestrationStore;`,
        `export const a = [ACTIVE_DISPATCH_STATUSES, buildDispatchPreamble, getSettings];`,
      ].join('\n'),
    );

    // Shared headless kernel directories (git, agent-drivers, persistence) must not couple to IPC, Electron, legacy orchestration, or swarm.
    writeFileSync(
      join(dir, 'electron', 'git', 'bad-git.ts'),
      `import { isUncOrDevicePath } from '../ipc/shell-pty.js';\nexport const g = isUncOrDevicePath;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'agent-drivers', 'bad-driver.ts'),
      `import { OrchestrationService } from '../orchestration/orchestration-service.js';\nexport const d = OrchestrationService;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'persistence', 'bad-persist.ts'),
      `import { app } from 'electron';\nimport { ok } from '../swarm/good-swarm.js';\nexport const p = [app, ok];\n`,
    );

    const result = checkArchitecture({ repoRoot: dir, trackedFiles: [] });
    assert.equal(result.ok, false);

    // good-swarm.ts must have zero violations.
    assert.equal(
      result.violations.some((v) => v.includes('good-swarm.ts')),
      false,
      `unexpected violations for good-swarm.ts: ${result.violations.join('\n')}`,
    );

    // bad-swarm.ts violations.
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('electron')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('node:sqlite')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('orchestration-service.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('orchestration-store.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('cleanup-git.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('../ipc/orchestration.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('../main.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('../store.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('../../src/App.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('../../dist-electron/main.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('review-service.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes('board-service.js')));

    // Nested swarm file violation.
    assert.ok(result.violations.some((v) => v.includes('nested-bad.ts') && v.includes('worker-lifecycle-service.js')));

    // Legacy reverse-import violation.
    assert.ok(result.violations.some((v) => v.includes('legacy-reverse.ts') && v.includes('../swarm/good-swarm.js')));

    // Golden Kernel purity violations (type-only store, runtime lifecycle-graph, removed preamble, runtime electron/store).
    assert.ok(result.violations.some((v) => v.includes('verification-service.ts') && v.includes('./orchestration-store.js')));
    assert.ok(result.violations.some((v) => v.includes('verification-service.ts') && v.includes('./orchestration-lifecycle-graph.js')));
    assert.ok(result.violations.some((v) => v.includes('verification-service.ts') && v.includes('./worker-dispatch-preamble.js')));
    assert.ok(result.violations.some((v) => v.includes('verification-service.ts') && v.includes('../store.js')));

    // Shared headless kernel directory violations.
    assert.ok(result.violations.some((v) => v.includes('bad-git.ts') && v.includes('../ipc/shell-pty.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-driver.ts') && v.includes('orchestration-service.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-persist.ts') && v.includes('electron')));
    assert.ok(result.violations.some((v) => v.includes('bad-persist.ts') && v.includes('../swarm/good-swarm.js')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Every Golden Kernel + driver + persistence + git module must import cleanly in plain Node WITHOUT the Electron stub.
  const probeScript = [
    `import { SWARM_ALLOWED_ORCHESTRATION_KERNELS } from './scripts/check-architecture.mjs';`,
    `for (const stem of SWARM_ALLOWED_ORCHESTRATION_KERNELS) {`,
    `  await import('./dist-electron/orchestration/' + stem + '.js');`,
    `}`,
    `await import('./dist-electron/agent-drivers/driver-registry.js');`,
    `await import('./dist-electron/persistence/versioned-snapshot-repository.js');`,
    `await import('./dist-electron/git/git-service.js');`,
    `for (const name of ['swarm-service', 'swarm-http', 'swarm-drivers', 'swarm-store', 'swarm-landing']) {`,
    `  await import('./dist-electron/swarm/' + name + '.js');`,
    `}`,
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
});

test('architecture check enforces electron/workstream boundaries (rule 1d) and the one-way forbidWorkstream DAG', () => {
  assert.equal(GOLDEN_KERNEL_ORCHESTRATION_MODULES, SWARM_ALLOWED_ORCHESTRATION_KERNELS);

  const dir = mkdtempSync(join(tmpdir(), 'aha-workstream-arch-check-'));
  try {
    for (const sub of ['workstream/sub', 'swarm', 'orchestration', 'persistence', 'agent-drivers', 'git']) {
      mkdirSync(join(dir, 'electron', ...sub.split('/')), { recursive: true });
    }
    mkdirSync(join(dir, 'src'), { recursive: true });

    // Allowed: Golden Kernels, shared kernels, one-way electron/swarm imports, type-only electron/store.
    writeFileSync(
      join(dir, 'electron', 'workstream', 'good-workstream.ts'),
      [
        `import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';`,
        `import { previewWorkerBaseSync } from '../orchestration/worker-base-sync.js';`,
        `import { VersionedSnapshotRepository } from '../persistence/versioned-snapshot-repository.js';`,
        `import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';`,
        `import { GitService } from '../git/git-service.js';`,
        `import { effectiveMemberPolicy } from '../swarm/swarm-autonomy.js';`,
        `import type { SwarmLandingGate } from '../swarm/swarm-types.js';`,
        `import type { AppSettings } from '../store.js';`,
        `import { other } from './sub/helper.js';`,
        `export type P = AgentSessionPolicy | SwarmLandingGate | AppSettings;`,
        `export const ok = [previewWorkerBaseSync, VersionedSnapshotRepository, launchHeadlessWorkerDriver, GitService, effectiveMemberPolicy, other];`,
      ].join('\n'),
    );
    writeFileSync(join(dir, 'electron', 'workstream', 'sub', 'helper.ts'), `export const other = 1;\n`);

    // Forbidden: electron, node:sqlite, legacy v1 runtime (runtime / type-only / ImportTypeNode), non-allowlisted
    // orchestration modules, IPC, main, runtime electron/store, renderer, compiled output.
    writeFileSync(
      join(dir, 'electron', 'workstream', 'bad-workstream.ts'),
      [
        `import { app } from 'electron';`,
        `import sqlite from 'node:sqlite';`,
        `import { OrchestrationService } from '../orchestration/orchestration-service.js';`,
        `import type { WorkerLifecycle } from '../orchestration/worker-lifecycle-service.js';`,
        `import { guardCleanup } from '../orchestration/cleanup-git.js';`,
        `import { registerSwarmIpc } from '../ipc/swarm.js';`,
        `import { mainBoot } from '../main.js';`,
        `import { loadSettings } from '../store.js';`,
        `import { App } from '../../src/App.js';`,
        `import { compiled } from '../../dist-electron/main.js';`,
        `type Sneaky = import('../orchestration/integration-service.js').IntegrationService;`,
        `export type X = WorkerLifecycle | Sneaky;`,
        `export const bad = [app, sqlite, OrchestrationService, guardCleanup, registerSwarmIpc, mainBoot, loadSettings, App, compiled];`,
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'electron', 'workstream', 'sub', 'nested-bad.ts'),
      `import { OrchestrationLifecycleStore } from '../../orchestration/orchestration-lifecycle-store.js';\nexport const n = OrchestrationLifecycleStore;\n`,
    );

    // Reverse imports into electron/workstream are forbidden everywhere below it.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'swarm-reverse.ts'),
      `import type { Workstream } from '../workstream/good-workstream.js';\nimport { ok } from '../workstream/good-workstream.js';\nexport type W = Workstream;\nexport const s = ok;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'verification-service.ts'),
      `import { ok } from '../workstream/good-workstream.js';\nexport const v = ok;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'legacy-reverse.ts'),
      `import { ok } from '../workstream/good-workstream.js';\nexport const l = ok;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'persistence', 'persist-reverse.ts'),
      `import { ok } from '../workstream/good-workstream.js';\nexport const p = ok;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'agent-drivers', 'driver-reverse.ts'),
      `import type { Workstream } from '../workstream/workstream-types.js';\nexport type D = Workstream;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'git', 'git-reverse.ts'),
      `import { ok } from '../workstream/good-workstream.js';\nexport const g = ok;\n`,
    );

    const result = checkArchitecture({ repoRoot: dir, trackedFiles: [] });
    assert.equal(result.ok, false);
    const has = (file, needle) => result.violations.some((v) => v.includes(file) && v.includes(needle));

    for (const file of ['good-workstream.ts', 'helper.ts']) {
      assert.equal(
        result.violations.some((v) => v.includes(file)),
        false,
        `unexpected violations for ${file}: ${result.violations.join('\n')}`,
      );
    }
    for (const needle of [
      'must not import electron',
      'node:sqlite',
      'orchestration-service.js',
      'worker-lifecycle-service.js',
      'cleanup-git.js',
      '../ipc/swarm.js',
      '../main.js',
      '../store.js',
      '../../src/App.js',
      '../../dist-electron/main.js',
      'integration-service.js',
    ]) {
      assert.ok(has('bad-workstream.ts', needle), `expected bad-workstream.ts violation for ${needle}`);
    }
    assert.ok(has('nested-bad.ts', 'orchestration-lifecycle-store.js'));

    for (const file of ['swarm-reverse.ts', 'verification-service.ts', 'legacy-reverse.ts', 'persist-reverse.ts', 'driver-reverse.ts', 'git-reverse.ts']) {
      assert.ok(has(file, '../workstream/'), `expected reverse-import violation for ${file}: ${result.violations.join('\n')}`);
    }
    // Type-only reverse imports are rejected too: the DAG must stay acyclic at the type level.
    assert.equal(result.violations.filter((v) => v.includes('swarm-reverse.ts')).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Every Workstreams module must import cleanly in plain Node WITHOUT the Electron stub.
  const probeScript = [
    `for (const name of ['workstream-types', 'workstream-store', 'workstream-tasks', 'shared-space-provider', 'local-shared-space', 'ask-user-queue', 'workstream-permissions', 'workstream-wake-queue', 'workstream-agent-runner', 'workstream-swarm-bridge', 'workstream-service', 'workstream-http']) {`,
    `  await import('./dist-electron/workstream/' + name + '.js');`,
    `}`,
  ].join('\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
});

test('frontend/IPC contracts: workerIntegrate IPC accepts keepResident, RunAttention counts native questions & cleanup, mergeRunSnapshot keeps cleanupAttention, and AgentSessionView surfaces dormant state', async () => {
  // 1. Desktop IPC schema accepts `keepResident: true` on `orchestration:worker-integrate`.
  let capturedIntegrateInput = null;
  const handlers = new Map();
  const prevHandle = ipcMain.handle;
  ipcMain.handle = (channel, fn) => {
    handlers.set(channel, fn);
  };
  let registration;
  try {
    registration = registerOrchestrationIpc({
      liveWindow: () => ({ webContents: { id: 1, isDestroyed: () => false, send: () => {} } }),
      orchestrationService: {
        isStateReadOnly: () => false,
        assertStateWritable: () => {},
        waitForPendingWrites: async () => {},
        onEvent: () => () => {},
        onPaneSpawned: () => () => {},
        onPaneClosed: () => () => {},
        onWorkerTimelineChange: () => () => {},
        onWorkerTimelinePatch: () => () => {},
        workerIntegrate: async (payload) => {
          capturedIntegrateInput = payload;
          return {
            integrated: true,
            noChanges: false,
            clean: true,
            targetBranch: 'main',
            usedRunIntegrationBranch: false,
            changedFiles: [],
            conflictFiles: [],
            resident: true,
            released: false,
            message: 'ok',
          };
        },
      },
    });
    const integrateHandler = handlers.get('orchestration:worker-integrate');
    assert.equal(typeof integrateHandler, 'function');
    const ipcRes = await integrateHandler({ sender: { id: 1 } }, { worker: 'builder', targetBranch: 'main', keepResident: true });
    assert.equal(ipcRes.ok, true, ipcRes.error);
    assert.equal(capturedIntegrateInput.keepResident, true);
  } finally {
    registration?.dispose();
    ipcMain.handle = prevHandle;
  }

  // 2. RunAttention includes openNativeQuestions and cleanupAttention alongside regular questions/approvals,
  //    and CLEANUP_KIND_LABELS covers `worker.stop_worktree`.
  const { EMPTY_SNAPSHOT, mergeRunSnapshot } = await importTsModule('src/lib/orchestration-view.ts');
  const { summarizeRunAttention } = await importTsModule('src/components/RunAttention.tsx');
  const { CLEANUP_KIND_LABELS } = await importTsModule('src/lib/orchestration-overview-model.ts');
  assert.equal(CLEANUP_KIND_LABELS['worker.stop_worktree'], '停止时工作树');

  const snap = {
    ...EMPTY_SNAPSHOT,
    runs: [
      { id: 'run-1', objective: 'A', status: 'active', coordinatorHandle: 'c', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', endedAt: null },
      { id: 'run-2', objective: 'B', status: 'active', coordinatorHandle: 'c', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', endedAt: null },
    ],
    questions: [{ messageId: 'q1', runId: 'run-1', status: 'pending', createdAt: '2026-01-01T00:00:00Z' }],
    openNativeQuestions: [{ requestId: 'nq1', runId: 'run-1', status: 'pending', createdAt: '2026-01-01T00:00:01Z' }],
    cleanupAttention: [
      { id: 'c1', kind: 'worker.release', runId: 'run-1', worktreePath: '/wt1', branch: 'aha/worker/1', attempts: 2, status: 'needs_attention', updatedAt: 10 },
      { id: 'c2', kind: 'worker.release', runId: 'run-2', worktreePath: '/wt2', branch: 'aha/worker/2', attempts: 6, status: 'pending', updatedAt: 20 },
    ],
  };
  assert.equal(summarizeRunAttention(snap, 'run-1'), '待回答 2 · 待清理 1');

  // 3. mergeRunSnapshot preserves other runs' cleanupAttention while updating the target run,
  //    and buildRunOverview skips reverted `not_accepted` follow-up attempts.
  const merged = mergeRunSnapshot(snap, 'run-1', {
    ...EMPTY_SNAPSHOT,
    runs: snap.runs,
    cleanupAttention: [],
  });
  assert.deepEqual(merged.cleanupAttention.map((item) => item.id), ['c2']);

  const overview = buildRunOverview({
    runId: 'run-1',
    snapshot: {
      ...EMPTY_SNAPSHOT,
      runs: snap.runs,
      tasks: [
        { id: 't-main', runId: 'run-1', spec: 'Build API', taskTitle: 'Build API', displayName: 'builder', status: 'completed', priority: 'normal', deps: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', latestDispatch: null },
        { id: 't-unaccepted', runId: 'run-1', spec: 'Continue', taskTitle: 'Follow-up: Continue', status: 'failed', priority: 'normal', deps: [], createdAt: '2026-01-01T00:00:05Z', updatedAt: '2026-01-01T00:00:05Z', latestDispatch: null },
      ],
      dispatches: [
        { id: 'd-main', taskId: 't-main', runId: 'run-1', creator: 'c', creatorRunId: 'run-1', depth: 1, assigneeHandle: 'grok-worker-1', assigneePaneId: null, processIncarnation: null, status: 'completed', stage: 'done', failureCount: 0, lastFailureReason: null, failureSummary: null, lastHeartbeatAt: null, consumerGeneration: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z' },
        { id: 'd-unaccepted', taskId: 't-unaccepted', runId: 'run-1', creator: 'c', creatorRunId: 'run-1', depth: 1, assigneeHandle: 'claude-worker-2', assigneePaneId: null, processIncarnation: null, status: 'failed', stage: 'released', releasedAt: '2026-01-01T00:00:05Z', codexDeliveryFailure: 'not_accepted', followUpOfDispatchId: null, failureCount: 1, lastFailureReason: 'Claude not_accepted', failureSummary: 'refused', lastHeartbeatAt: null, consumerGeneration: 1, createdAt: '2026-01-01T00:00:05Z', updatedAt: '2026-01-01T00:00:05Z', completedAt: '2026-01-01T00:00:05Z' },
      ],
    },
    posts: [],
    handoffs: [],
    facts: [],
    roleOf: (d) => (d.id === 'd-main' ? 'builder' : ''),
    isPaneAlive: () => false,
    now: '2026-01-01T00:00:10Z',
  });
  assert.deepEqual(overview.members.map((m) => m.dispatchId), ['d-main']);
  assert.deepEqual(overview.threads.map((t) => t.taskId), ['t-main']);

  // 4. deriveSessionStageBadge distinguishes dormant, resident-dormant, resident-ready, and normal done states.
  const { deriveSessionStageBadge } = await importTsModule('src/lib/worker-timeline-model.ts');

  assert.deepEqual(
    deriveSessionStageBadge({
      direct: false,
      dispatch: { stage: 'done', headlessLive: { alive: false, busy: false, dormant: true } },
      hasOpenApproval: false,
      hasOpenQuestion: false,
      hasTimeline: true,
      alive: false,
    }),
    { stageTone: 'dormant', stageLabel: '休眠中' },
  );
  assert.deepEqual(
    deriveSessionStageBadge({
      direct: false,
      dispatch: {
        stage: 'done',
        headlessLive: { alive: false, busy: false, dormant: true },
        residentAfterIntegration: { targetBranch: 'main' },
      },
      hasOpenApproval: false,
      hasOpenQuestion: false,
      hasTimeline: true,
      alive: false,
    }),
    { stageTone: 'dormant', stageLabel: '常驻休眠' },
  );
  assert.deepEqual(
    deriveSessionStageBadge({
      direct: false,
      dispatch: {
        stage: 'done',
        headlessLive: { alive: true, busy: false, dormant: false },
        residentAfterIntegration: { targetBranch: 'main' },
      },
      hasOpenApproval: false,
      hasOpenQuestion: false,
      hasTimeline: true,
      alive: true,
    }),
    { stageTone: 'done', stageLabel: '常驻待命' },
  );
});

test('Workstream MCP tools and permissions must be declared together and have the same names', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-tool-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'electron', 'workstream');
  mkdirSync(dir, { recursive: true });
  const check = () => checkArchitecture({ repoRoot: root, trackedFiles: [] });
  const permissions = join(dir, 'workstream-permissions.ts');
  writeFileSync(join(dir, 'workstream-mcp-server.cjs'), "const TOOL_DEFS = { read: {}, 'list': {} };");
  assert.equal(check().ok, false);
  writeFileSync(permissions, "export const WORKSTREAM_TOOL_NAMES = ['list', 'read'] as const;");
  assert.equal(check().ok, true);
  writeFileSync(permissions, "export const WORKSTREAM_TOOL_NAMES = ['read', 'other'] as const;");
  assert.match(check().violations.join('\n'), /missing=\[list\], extra=\[other\]/);
  writeFileSync(permissions, 'export const WORKSTREAM_TOOL_NAMES = dynamicNames();');
  assert.equal(check().ok, false);
});
