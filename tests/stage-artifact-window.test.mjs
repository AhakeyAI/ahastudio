import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { workspaceStateSetSchema } from '../dist-electron/ipc/shell-pty.js';

async function load(entry) {
  const result = await build({
    entryPoints: ['src/lib/' + entry + '.ts'],
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [
      {
        name: 'stage-fixtures',
        setup(b) {
          b.onResolve({ filter: /^\.\/(toast|browser-store|terminal-session-store)$/ }, (args) => ({
            path: args.path,
            namespace: 'fixture',
          }));
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: 'export const toast={},browserStore={setVisible:async()=>{}},terminalSessionStore={};',
          }));
        },
      },
    ],
  });
  return import(
    'data:text/javascript;base64,' +
      Buffer.from(result.outputFiles[0].contents).toString('base64') +
      '#' +
      Math.random()
  );
}
test('multiple overlay owners hide once and only the last release restores', async () => {
  const { StageOverlayCoordinator } = await load('artifacts/stage-overlay-coordinator');
  const coordinator = new StageOverlayCoordinator(),
    events = [];
  coordinator.subscribe((value) => events.push(value));
  const release = coordinator.acquireHide('modal'),
    other = coordinator.acquireHide('menu');
  release();
  release();
  assert.deepEqual(events, [true]);
  other();
  assert.deepEqual(events, [true, false]);
});
test('artifact tabs never persist handles or metadata and dispose on close', async (t) => {
  let state = null;
  const disposed = [];
  globalThis.window = {
    location: { search: '' },
    vibeMeet: {
      workspaceState: {
        get: async () => ({ ok: true, state }),
        set: async (value) => {
          state = value;
          return { ok: true };
        },
      },
      artifacts: { dispose: async (value) => disposed.push(value) },
    },
  };
  t.after(() => delete globalThis.window);
  const { stageWindowStore: store } = await load('stage-window-store');
  const descriptor = {
    artifactId: 'a'.repeat(64),
    kind: 'web-static',
    entry: 'index.html',
    snapshotId: 'b'.repeat(64),
    workspaceRoot: '/site',
    title: 'index.html',
  };
  const id = store.openArtifact({ instanceId: 'first', descriptor });
  assert.equal(state,null);
  await store.setActiveWindow(id);
  await store.closeWindow(id);
  assert.deepEqual(disposed,[{instanceId:'first'}]);
  assert.equal(state,null);
});
