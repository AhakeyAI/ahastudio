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
