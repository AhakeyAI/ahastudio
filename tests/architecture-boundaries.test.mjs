import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  checkArchitecture,
  GOLDEN_KERNEL_INTERNAL_HELPERS,
  GOLDEN_KERNEL_ORCHESTRATION_MODULES,
  SWARM_ALLOWED_ORCHESTRATION_KERNELS,
} from '../scripts/check-architecture.mjs';

const repoRoot = resolve('.');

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
    assert.ok(synthetic.violations.some((v) => v.includes('other.cjs')));
    assert.ok(synthetic.violations.some((v) => v.includes('prohibited dependency effect')));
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
  // The permission kernel is shared by drivers, Swarm, and IPC, so it must stay on the pure allowlist.
  assert.ok([...SWARM_ALLOWED_ORCHESTRATION_KERNELS].includes('agent-permissions'));
  // Every audited Golden Kernel and internal helper must exist in the repo (no stale deleted names).
  for (const stem of SWARM_ALLOWED_ORCHESTRATION_KERNELS) {
    const filePath = join(repoRoot, 'electron', 'orchestration', `${stem}.ts`);
    assert.ok(readFileSync(filePath, 'utf8').length > 0, `expected Golden Kernel file ${stem}.ts`);
  }
  for (const stem of GOLDEN_KERNEL_INTERNAL_HELPERS) {
    const filePath = join(repoRoot, 'electron', 'orchestration', `${stem}.ts`);
    assert.ok(readFileSync(filePath, 'utf8').length > 0, `expected Golden Kernel helper ${stem}.ts`);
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
        `import { prepareWorkerWorktreePlacement } from '../orchestration/worker-worktree-placement.js';`,
        `import { evaluateUnattendedCommand } from '../orchestration/permission-policy.js';`,
        `import { WorkerTimeline } from '../orchestration/worker-timeline.js';`,
        `import { OrchestrationError } from '../orchestration/orchestration-types.js';`,
        `import { writeFileDurable } from '../persistence/durable-file-write.js';`,
        `import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';`,
        `import type { AppSettings } from '../store.js';`,
        `export type Settings = OrchestrationSettings | AppSettings;`,
        `import { normalizeLegacyPolicy } from '../orchestration/agent-permissions.js';`,
        `export const ok = [prepareWorkerWorktreePlacement, evaluateUnattendedCommand, normalizeLegacyPolicy, WorkerTimeline, OrchestrationError, writeFileDurable, launchHeadlessWorkerDriver];`,
      ].join('\n'),
    );

    // Forbidden Swarm imports: electron, node:sqlite, non-allowlisted orchestration (runtime, type-only,
    // internal helper, ImportTypeNode, ImportEquals), ipc, main, runtime store, src, dist-electron.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'bad-swarm.ts'),
      [
        `import { app } from 'electron';`,
        `import sqlite from 'node:sqlite';`,
        `import type { AgentSessionManager } from '../orchestration/agent-session-manager.js';`,
        `import { dispatchCompanionHttpAction } from '../orchestration/companion-cli-router.js';`,
        `import { contextOccupancy } from '../orchestration/context-watermark.js';`,
        `import { registerSwarmIpc } from '../ipc/swarm.js';`,
        `import { mainBoot } from '../main.js';`,
        `import { loadSettings } from '../store.js';`,
        `import { App } from '../../src/App.js';`,
        `import { compiled } from '../../dist-electron/main.js';`,
        `type Sneaky = import('../orchestration/orchestration-service.js').OrchestrationService;`,
        `import legacyEq = require('../orchestration/board-service.js');`,
        `export type Svc = AgentSessionManager | Sneaky;`,
        `export const bad = [app, sqlite, dispatchCompanionHttpAction, contextOccupancy, registerSwarmIpc, mainBoot, loadSettings, App, compiled, legacyEq];`,
      ].join('\n'),
    );

    // Nested Swarm file attempting deep relative import of non-allowlisted orchestration module -> rejected.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'sub', 'nested-bad.ts'),
      `import { AgentSessionManager } from '../../orchestration/agent-session-manager.js';\nexport const x = AgentSessionManager;\n`,
    );

    // Non-kernel orchestration file reverse-importing electron/swarm -> rejected (one-way boundary).
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'legacy-reverse.ts'),
      `import { ok } from '../swarm/good-swarm.js';\nexport const r = ok;\n`,
    );

    // Golden Kernel module importing non-allowlisted orchestration module, swarm, or runtime electron/store -> rejected.
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'permission-policy.ts'),
      [
        `import type { AgentSessionManager } from './agent-session-manager.js';`,
        `import { ok } from '../swarm/good-swarm.js';`,
        `import { getSettings } from '../store.js';`,
        `export type S = AgentSessionManager;`,
        `export const a = [ok, getSettings];`,
      ].join('\n'),
    );

    // The permission kernel must not reach Electron, the settings store, or IPC.
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'agent-permissions.ts'),
      [
        `import { app } from 'electron';`,
        `import { getSettings } from '../store.js';`,
        `import { registerSettingsIpc } from '../ipc/settings.js';`,
        `export const a = [app, getSettings, registerSettingsIpc];`,
      ].join('\n'),
    );

    // Shared headless kernel directories (git, agent-drivers, persistence) must not couple to IPC, Electron, non-kernel orchestration, or swarm.
    writeFileSync(
      join(dir, 'electron', 'git', 'bad-git.ts'),
      `import { isUncOrDevicePath } from '../ipc/shell-pty.js';\nexport const g = isUncOrDevicePath;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'agent-drivers', 'bad-driver.ts'),
      `import { AgentSessionManager } from '../orchestration/agent-session-manager.js';\nexport const d = AgentSessionManager;\n`,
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
    for (const needle of [
      'electron',
      'node:sqlite',
      'agent-session-manager.js',
      'companion-cli-router.js',
      'context-watermark.js',
      '../ipc/swarm.js',
      '../main.js',
      '../store.js',
      '../../src/App.js',
      '../../dist-electron/main.js',
      'orchestration-service.js',
      'board-service.js',
    ]) {
      assert.ok(
        result.violations.some((v) => v.includes('bad-swarm.ts') && v.includes(needle)),
        `expected bad-swarm.ts violation for ${needle}`,
      );
    }

    // Nested swarm file violation.
    assert.ok(result.violations.some((v) => v.includes('nested-bad.ts') && v.includes('agent-session-manager.js')));

    // Reverse-import violation.
    assert.ok(result.violations.some((v) => v.includes('legacy-reverse.ts') && v.includes('../swarm/good-swarm.js')));

    // Golden Kernel purity violations.
    assert.ok(result.violations.some((v) => v.includes('permission-policy.ts') && v.includes('./agent-session-manager.js')));
    assert.ok(result.violations.some((v) => v.includes('permission-policy.ts') && v.includes('../swarm/good-swarm.js')));
    assert.ok(result.violations.some((v) => v.includes('permission-policy.ts') && v.includes('../store.js')));
    for (const needle of ['electron', '../store.js', '../ipc/settings.js']) {
      assert.ok(
        result.violations.some((v) => v.includes('agent-permissions.ts') && v.includes(needle)),
        `expected agent-permissions.ts violation for ${needle}`,
      );
    }

    // Shared headless kernel directory violations.
    assert.ok(result.violations.some((v) => v.includes('bad-git.ts') && v.includes('../ipc/shell-pty.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-driver.ts') && v.includes('agent-session-manager.js')));
    assert.ok(result.violations.some((v) => v.includes('bad-persist.ts') && v.includes('electron')));
    assert.ok(result.violations.some((v) => v.includes('bad-persist.ts') && v.includes('../swarm/good-swarm.js')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Every Golden Kernel + helper + driver + persistence + git + swarm module must import cleanly in plain Node WITHOUT the Electron stub.
  const probeScript = [
    `import { SWARM_ALLOWED_ORCHESTRATION_KERNELS, GOLDEN_KERNEL_INTERNAL_HELPERS } from './scripts/check-architecture.mjs';`,
    `for (const stem of [...SWARM_ALLOWED_ORCHESTRATION_KERNELS, ...GOLDEN_KERNEL_INTERNAL_HELPERS]) {`,
    `  await import('./dist-electron/orchestration/' + stem + '.js');`,
    `}`,
    `await import('./dist-electron/agent-drivers/driver-registry.js');`,
    `await import('./dist-electron/persistence/durable-file-write.js');`,
    `await import('./dist-electron/git/git-service.js');`,
    `await import('./dist-electron/agent-runtime/autonomy.js');`,
    `for (const name of ['swarm-types', 'swarm-board', 'swarm-permissions', 'swarm-prompts', 'swarm-store', 'swarm-drivers', 'swarm-service', 'swarm-http', 'swarm-coordinator', 'swarm-view']) {`,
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
        `import { prepareWorkerWorktreePlacement } from '../orchestration/worker-worktree-placement.js';`,
        `import { evaluateUnattendedCommand } from '../orchestration/permission-policy.js';`,
        `import { writeFileDurable } from '../persistence/durable-file-write.js';`,
        `import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';`,
        `import { GitService } from '../git/git-service.js';`,
        `import { effectiveMemberPolicy } from '../swarm/swarm-autonomy.js';`,
        `import type { SwarmSession } from '../swarm/swarm-types.js';`,
        `import type { AppSettings } from '../store.js';`,
        `import { other } from './sub/helper.js';`,
        `export type P = AgentSessionPolicy | SwarmSession | AppSettings;`,
        `export const ok = [prepareWorkerWorktreePlacement, evaluateUnattendedCommand, writeFileDurable, launchHeadlessWorkerDriver, GitService, effectiveMemberPolicy, other];`,
      ].join('\n'),
    );
    writeFileSync(join(dir, 'electron', 'workstream', 'sub', 'helper.ts'), `export const other = 1;\n`);

    // Forbidden: electron, node:sqlite, non-allowlisted orchestration (runtime / type-only / ImportTypeNode),
    // IPC, main, runtime electron/store, renderer, compiled output.
    writeFileSync(
      join(dir, 'electron', 'workstream', 'bad-workstream.ts'),
      [
        `import { app } from 'electron';`,
        `import sqlite from 'node:sqlite';`,
        `import { OrchestrationService } from '../orchestration/orchestration-service.js';`,
        `import type { AgentSessionManager } from '../orchestration/agent-session-manager.js';`,
        `import { contextOccupancy } from '../orchestration/context-watermark.js';`,
        `import { registerSwarmIpc } from '../ipc/swarm.js';`,
        `import { mainBoot } from '../main.js';`,
        `import { loadSettings } from '../store.js';`,
        `import { App } from '../../src/App.js';`,
        `import { compiled } from '../../dist-electron/main.js';`,
        `type Sneaky = import('../orchestration/companion-cli-router.js').CompanionRouter;`,
        `export type X = AgentSessionManager | Sneaky;`,
        `export const bad = [app, sqlite, OrchestrationService, contextOccupancy, registerSwarmIpc, mainBoot, loadSettings, App, compiled];`,
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'electron', 'workstream', 'sub', 'nested-bad.ts'),
      `import { AgentSessionManager } from '../../orchestration/agent-session-manager.js';\nexport const n = AgentSessionManager;\n`,
    );

    // Reverse imports into electron/workstream are forbidden everywhere below it.
    writeFileSync(
      join(dir, 'electron', 'swarm', 'swarm-reverse.ts'),
      `import type { Workstream } from '../workstream/good-workstream.js';\nimport { ok } from '../workstream/good-workstream.js';\nexport type W = Workstream;\nexport const s = ok;\n`,
    );
    writeFileSync(
      join(dir, 'electron', 'orchestration', 'permission-policy.ts'),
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
      'agent-session-manager.js',
      'context-watermark.js',
      '../ipc/swarm.js',
      '../main.js',
      '../store.js',
      '../../src/App.js',
      '../../dist-electron/main.js',
      'companion-cli-router.js',
    ]) {
      assert.ok(has('bad-workstream.ts', needle), `expected bad-workstream.ts violation for ${needle}`);
    }
    assert.ok(has('nested-bad.ts', 'agent-session-manager.js'));

    for (const file of ['swarm-reverse.ts', 'permission-policy.ts', 'legacy-reverse.ts', 'persist-reverse.ts', 'driver-reverse.ts', 'git-reverse.ts']) {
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

test('architecture check keeps electron/agent-runtime a Golden-Kernel-only leaf shared by Swarm and Workstreams', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-agent-runtime-arch-check-'));
  try {
    for (const sub of ['agent-runtime', 'swarm', 'workstream', 'orchestration']) {
      mkdirSync(join(dir, 'electron', sub), { recursive: true });
    }
    writeFileSync(
      join(dir, 'electron', 'agent-runtime', 'good-runtime.ts'),
      [
        `import { workerAutonomyTier } from '../orchestration/agent-permissions.js';`,
        `import type { PermissionRequestFacts } from '../orchestration/permission-policy.js';`,
        `export type F = PermissionRequestFacts;`,
        `export const ok = workerAutonomyTier;`,
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'electron', 'agent-runtime', 'bad-runtime.ts'),
      [
        `import type { SwarmSession } from '../swarm/swarm-types.js';`,
        `import type { Workstream } from '../workstream/workstream-types.js';`,
        `import { AgentSessionManager } from '../orchestration/agent-session-manager.js';`,
        `import { app } from 'electron';`,
        `export type X = SwarmSession | Workstream;`,
        `export const bad = [AgentSessionManager, app];`,
      ].join('\n'),
    );
    // Both platforms may use the shared runtime.
    writeFileSync(join(dir, 'electron', 'swarm', 'uses-runtime.ts'), `import { ok } from '../agent-runtime/good-runtime.js';\nexport const s = ok;\n`);
    writeFileSync(join(dir, 'electron', 'workstream', 'uses-runtime.ts'), `import { ok } from '../agent-runtime/good-runtime.js';\nexport const w = ok;\n`);

    const result = checkArchitecture({ repoRoot: dir, trackedFiles: [] });
    const has = (file, needle) => result.violations.some((v) => v.includes(file) && v.includes(needle));
    assert.equal(result.violations.some((v) => v.includes('good-runtime.ts') || v.includes('uses-runtime.ts')), false, result.violations.join('\n'));
    assert.ok(has('bad-runtime.ts', '../swarm/swarm-types.js'));
    assert.ok(has('bad-runtime.ts', '../workstream/workstream-types.js'));
    assert.ok(has('bad-runtime.ts', '../orchestration/agent-session-manager.js'));
    assert.ok(has('bad-runtime.ts', 'must not import electron'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Project Brain stays headless and cannot import either orchestration platform', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-brain-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'electron', 'project-brain');
  mkdirSync(dir, { recursive: true });
  const targets = ['electron', '../ipc/swarm', '../swarm/swarm-store', '../workstream/workstream-store', '../../src/types'];
  writeFileSync(join(dir, 'probe.ts'), targets.map(p => "import '" + p + "';").join('\n'));
  const { violations } = checkArchitecture({ repoRoot: root, trackedFiles: [] });
  assert.equal(violations.filter(v => v.includes('Project Brain module')).length, targets.length);
});

test('widgets reach a Workstream only through the port main.ts fills', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-widget-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'electron', 'widgets');
  mkdirSync(dir, { recursive: true });
  const targets = ['electron', '../ipc/widgets', '../swarm/swarm-store', '../workstream/workstream-types', '../../src/types'];
  writeFileSync(join(dir, 'probe.ts'), [...targets, './widget-workspace', '../agent-runtime/control-plane'].map(p => "import '" + p + "';").join('\n'));
  const { violations } = checkArchitecture({ repoRoot: root, trackedFiles: [] });
  assert.equal(violations.filter(v => v.includes('Widget module')).length, targets.length);
});

test('P6: retired JSON stores and importers cannot come back by file, import or name', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-retired-stores-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const sub of ['electron/persistence', 'electron/project-brain', 'src/lib']) mkdirSync(join(root, ...sub.split('/')), { recursive: true });
  const check = () => checkArchitecture({ repoRoot: root, trackedFiles: [] }).violations.filter((v) => v.includes('P6'));
  writeFileSync(join(root, 'electron', 'clean.ts'), [
    '// orchestration-state.json in a comment is fine',
    "import { join } from 'node:path';",
    "export const ok = join('profiles', 'default', 'app-state.db');",
  ].join('\n'));
  assert.deepEqual(check(), []);

  writeFileSync(join(root, 'electron', 'persistence', 'atomic-snapshot-writer.ts'), 'export class Writer {}');
  writeFileSync(join(root, 'electron', 'project-brain', 'memory.ts'), [
    "import { Writer } from '../persistence/atomic-snapshot-writer.js';",
    "const legacy = join(root, 'brain.json');",
    'const marker = `${root}/legacy-brain-imported.json`;',
    'export const opts = { storageFile: () => legacy, marker, Writer };',
  ].join('\n'));
  writeFileSync(join(root, 'src', 'lib', 'sidebar.ts'), [
    "export const preview = 'sqlite-preview';",
    "export function importLegacy() { return window.aha.invoke('workstream:import-legacy'); }",
  ].join('\n'));
  const found = check().join('\n');
  assert.match(found, /electron\/persistence\/atomic-snapshot-writer\.ts: retired module must stay deleted/);
  assert.match(found, /electron\/project-brain\/memory\.ts:1: imports retired module/);
  assert.match(found, /memory\.ts:2: "brain\.json"/);
  assert.match(found, /memory\.ts:3: "legacy-brain-imported\.json"/);
  assert.match(found, /memory\.ts:4: "storageFile"/);
  assert.match(found, /sidebar\.ts:1: "sqlite-preview"/);
  assert.match(found, /sidebar\.ts:2: "importLegacy"/);
  assert.match(found, /sidebar\.ts:2: "workstream:import-legacy"/);
});

test('Workstream MCP tools and permissions must be declared together and have the same names', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-tool-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'electron', 'workstream');
  mkdirSync(dir, { recursive: true });
  const check = () => checkArchitecture({ repoRoot: root, trackedFiles: [] });
  const permissions = join(dir, 'workstream-permissions.ts');
  writeFileSync(join(dir, 'workstream-tool-defs.ts'), "export const WORKSTREAM_TOOL_DEFS: Record<string, unknown> = { read: {}, 'list': {} };");
  assert.equal(check().ok, false);
  writeFileSync(permissions, "export const WORKSTREAM_TOOL_NAMES = ['list', 'read'] as const;");
  assert.equal(check().ok, true);
  writeFileSync(permissions, "export const WORKSTREAM_TOOL_NAMES = ['read', 'other'] as const;");
  assert.match(check().violations.join('\n'), /missing=\[list\], extra=\[other\]/);
  writeFileSync(permissions, 'export const WORKSTREAM_TOOL_NAMES = dynamicNames();');
  assert.equal(check().ok, false);
});

test('architecture check keeps electron/diagnostics headless and bounds synchronous child processes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-diag-arch-check-'));
  try {
    mkdirSync(join(dir, 'electron', 'diagnostics'), { recursive: true });
    mkdirSync(join(dir, 'electron', 'ipc'), { recursive: true });
    writeFileSync(
      join(dir, 'electron', 'diagnostics', 'bad-logger.ts'),
      `import { crashReporter } from 'electron';\nimport { registerDiagnosticsIpc } from '../ipc/diagnostics.js';\nexport const x = [crashReporter, registerDiagnosticsIpc];\n`,
    );
    writeFileSync(join(dir, 'electron', 'diagnostics', 'ok-logger.ts'), `import { appendFileSync } from 'node:fs';\nexport const y = appendFileSync;\n`);
    writeFileSync(join(dir, 'electron', 'ipc', 'diagnostics.ts'), `export function registerDiagnosticsIpc() {}\n`);
    writeFileSync(
      join(dir, 'electron', 'probe.ts'),
      [
        `import { execSync, spawnSync as run, execFileSync } from 'node:child_process';`,
        `import * as cp from 'child_process';`,
        `const opts = { timeout: 1000 };`,
        `execSync('git status');`,
        `run('git', ['status'], { encoding: 'utf8' });`,
        `cp.execFileSync('git', ['status'], opts);`,
        `execFileSync('git', ['status'], { stdio: 'ignore', timeout: 3000 });`,
        `run('git', { timeout: 5000 });`,
        `cp.spawnSync('git', ['status'], { 'timeout': 2000, windowsHide: true });`,
      ].join('\n'),
    );
    const result = checkArchitecture({ repoRoot: dir, trackedFiles: [] });
    const diag = result.violations.filter((v) => v.includes('electron/diagnostics/'));
    assert.ok(diag.some((v) => v.includes('bad-logger.ts:1') && v.includes('Diagnostics module must not import electron')), diag.join('\n'));
    assert.ok(diag.some((v) => v.includes('bad-logger.ts:2') && v.includes('main/IPC module')), diag.join('\n'));
    assert.ok(!diag.some((v) => v.includes('ok-logger.ts')));
    const sync = result.violations.filter((v) => v.includes('electron/probe.ts')).sort();
    assert.deepEqual(sync.map((v) => v.split(':').slice(0, 3).join(':')), [
      'electron/probe.ts:4: execSync must pass an inline options object with a `timeout` (a hung child blocks the main process).',
      'electron/probe.ts:5: spawnSync must pass an inline options object with a `timeout` (a hung child blocks the main process).',
      'electron/probe.ts:6: execFileSync must pass an inline options object with a `timeout` (a hung child blocks the main process).',
    ].map((v) => v.split(':').slice(0, 3).join(':')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
