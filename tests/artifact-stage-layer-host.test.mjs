import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
async function mockHost() {
  const result = await build({
    entryPoints: ['electron/artifact-host/stage-layer-host.ts'],
    platform: 'node',
    bundle: true,
    format: 'esm',
    write: false,
    plugins: [
      {
        name: 'fake',
        setup(b) {
          b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture' }));
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: `import {EventEmitter} from 'node:events';
 export class WebContentsView {
 constructor(options){this.options=options;const wc=this.webContents=new EventEmitter();Object.assign(wc,{setWindowOpenHandler(){},session:{setPermissionCheckHandler(){},setPermissionRequestHandler(){},webRequest:{onHeadersReceived(){}}},loadFile:async()=>{},isDestroyed:()=>!!this.dead,close:()=>{this.dead=true;wc.emit('destroyed')}})}
 setVisible(v){this.visible=v} getVisible(){return this.visible} setBackgroundColor(c){this.color=c} setBounds(b){this.bounds=b} getBounds(){return this.bounds}
 }`,
          }));
        },
      },
    ],
  });
  return import(
    'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
  );
}
test('product remains below overlays, clips scaled bounds, handles collapse, drag and disposal', async () => {
  const { StageLayerHost } = await mockHost();
  const children = [];
  const host = new StageLayerHost({
    contentView: {
      addChildView(v, i = children.length) {
        children.splice(i, 0, v);
      },
      removeChildView(v) {
        children.splice(children.indexOf(v), 1);
      },
    },
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 800, height: 600 }),
    webContents: { getZoomFactor: () => 1.25 },
  });
  const spec = { file: 'mock', preload: 'mock', width: 240, height: 80, minWidth: 290, instanceId: 'one' };
  const visibility = [];
  const dock = host.registerFloatingOverlay('dock', { ...spec, visibility: (show) => visibility.push(show) });
  await dock.ready;
  const view = new dock.view.constructor();
  const rect = { x: 10.2, y: 50.6, width: 900, height: 580 };
  host.setBounds('one', rect, true);
  visibility.length = 0;
  host.mount('one', view);
  assert.deepEqual(visibility, [true], 'DOM to first native surface never hides the room');
  assert.equal(view.visible, true);
  assert.deepEqual(children, [view, dock.view]);
  assert.deepEqual(view.bounds, { x: 13, y: 63, width: 787, height: 537 });
  assert.equal(dock.view.color, '#00000000');
  dock.dragTo(-50, 5000);
  assert.deepEqual(dock.view.bounds, { x: 13, y: 520, width: 240, height: 80 });
  host.setOverlayHidden(true);
  assert.equal(view.visible, false);
  assert.equal(dock.view.visible, false);
  host.setBounds('one', { ...rect, width: 180 }, true);
  host.setOverlayHidden(false);
  assert.equal(dock.view.visible, false);
  assert.equal(view.visible, true);
  host.setBounds('one', rect, true);
  assert.equal(dock.view.visible, true);
  host.unmount('one');
  assert.equal(children.length, 0);
  assert.ok(dock.view.dead);
  host.dispose();
});
