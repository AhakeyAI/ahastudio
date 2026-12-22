import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkArchitecture } from '../scripts/check-architecture.mjs';
import { discoverSuite, parseRunnerArgs } from '../scripts/run-tests.mjs';

function fixture(t, entries) {
  const root = mkdtempSync(join(tmpdir(), 'aha-product-room-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(entries)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return root;
}

const inspect = (t, entries) => checkArchitecture({ repoRoot: fixture(t, entries), trackedFiles: [] }).violations;

test('domain permits typed IPC integration, Profile client, audited shell adapters and separate QA entry', t => {
  assert.deepEqual(inspect(t, {
    'electron/product-room/ipc.ts': "import { ipcMain } from 'electron'; import '../ipc/validators.js';",
    'electron/product-room/topic.ts': "import type { BrowserWindow } from 'electron'; import '../persistence/sqlite/client.js';",
    'room-a/boot.mjs': "await import('../dist-electron/main.js');",
    'room-a/host.mjs': "import '../dist-electron/product-room/ipc.js'; import '../dist-electron/product-room/service.js';",
    'room-a/profile.mjs': "import '../dist-electron/app-paths.js'; import '../dist-electron/persistence/sqlite/client.js';",
    'room-a/bridge.cjs': "const { ipcRenderer } = require('electron');",
    'room-a/qa-host.mjs': "import './test-pilot.mjs'; import './verify.mjs';",
    'room-a/room.test.mjs': "import './test-pilot.mjs'; import test from 'node:test';",
  }), []);
});

test('checked TS domain rejects runtime Electron indirection, prototype or compiled imports and retired stores', t => {
  const entries = {
    'electron/product-room/not-compiled.jsx': 'export default function Bad() { return <div/>; }',
    'electron/product-room/nested/raw.js': 'export const raw = true;',
    'electron/product-room/bypass.ts': '// @ts-nocheck\nexport const broken: string = 0;',
    'electron/product-room/require.ts': "const runtime = require('electron');",
    'electron/product-room/dynamic.ts': "await import('elect' + 'ron/main');",
    'electron/product-room/ipc-bypass.ts': "export * from './ipc.js';",
    'electron/product-room/nested/ipc.ts': "import 'electron';",
    'electron/product-room/history.ts': "export type Old = import('../../room-a/history.mjs').History;",
    'electron/product-room/compiled.ts': "import '../../dist-electron/product-room/service.js';",
    'electron/product-room/private.ts': "import '../persistence/sqlite/kernel.js';",
    'electron/product-room/retired.ts': "export const legacy = 'projects.json';",
  };
  const violations = inspect(t, entries);
  for (const file of Object.keys(entries)) {
    assert.ok(violations.some(v => v.startsWith(file+':')), 'missing boundary for ' + file);
  }
});

test('room shell rejects QA dependencies, write paths, unaudited compiled bridges and direct SQLite', t => {
  const entries = {
    'room-a/host.mjs': "import './test-pilot.mjs';",
    'room-a/boot.mjs': "export * from './qa-host.mjs';",
    'room-a/reply.js': "await import('./verify-' + 'shell.mjs');",
    'room-a/bridge.cjs': "module.require('../tests/fixture.mjs');",
    'room-a/internal/view.jsx': "import '../room.test.mjs';",
    'room-a/ui.js': "import './patchExecutor.mjs';",
    'room-a/authorize.mjs': "export const grant = true;",
    'room-a/dock.js': "import '../dist-electron/product-room/change-authorization.js';",
    'room-a/panel-data.mjs': "await import('../dist-electron/workstream/workstream-service.js');",
    'room-a/controller.mjs': "await import(dynamicPath);",
    'room-a/agent.mjs': "import '../electron/main.ts';",
    'room-a/catalog.mjs': "import '../dist-electron/persistence/sqlite/worker.js';",
    'room-a/profile.mjs': "process.getBuiltinModule('node:sqlite');",
  };
  const violations = inspect(t, entries);
  for (const file of Object.keys(entries)) {
    assert.ok(violations.some(v => v.startsWith(file+':')), 'missing boundary for ' + file);
  }
});

test('suite discovery includes both room directories without enrolling GUI QA in CI or modifying E2E', t => {
  const root = fixture(t, {
    'tests/ordinary.test.mjs': '',
    'tests/product-room-future.test.mjs': '',
    'tests/workstream-swarm-git-e2e.test.mjs': '',
    'room-a/new.test.mjs': '',
    'room-a/qa-host.mjs': '',
    'room-a/test-pilot.mjs': '',
    'room-a/verify.mjs': '',
  });
  const ordinary = join('tests', 'ordinary.test.mjs');
  const e2e = join('tests', 'workstream-swarm-git-e2e.test.mjs');
  const domain = join('tests', 'product-room-future.test.mjs');
  const shell = join('room-a', 'new.test.mjs');
  assert.deepEqual(discoverSuite(root,'fast'), [ordinary,domain,shell]);
  assert.deepEqual(discoverSuite(root,'all'), [ordinary,domain,e2e,shell]);
  assert.deepEqual(discoverSuite(root,'e2e'), [e2e]);
  assert.deepEqual(discoverSuite(root,'room'), [domain,shell]);
  assert.deepEqual(parseRunnerArgs(['--room', '--concurrency=2']), {
    mode:'room', concurrency:'2', extraNodeArgs:[], explicitFiles:[],
  });
});
