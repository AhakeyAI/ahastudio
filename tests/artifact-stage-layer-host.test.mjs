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

test('a floating menu grows from its anchor without moving the card or retaining a hidden hit area', async () => {
  const { StageLayerHost } = await mockHost();
  const listeners = {};
  const host = new StageLayerHost({
    contentView: { addChildView() {}, removeChildView() {} },
    on: (name, fn) => { listeners[name] = fn; },
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1000, height: 800 }),
    webContents: { getZoomFactor: () => 1 },
  });
  let closed = 0;
  const dock = host.registerFloatingOverlay('dock', {
    instanceId: 'web', file: 'mock', preload: 'mock', width: 350, height: 182,
    onCollapse: () => closed++,
  });
  await dock.ready;
  const rect = { x: 60, y: 50, width: 900, height: 700 };
  const menu = { height: 210, minimum: 120, top: 117, bottom: 172 };
  const more = { ...menu, height: 340, minimum: 100, step: 30 };
  const bounds = () => dock.view.getBounds();
  host.setBounds('web', rect, true);
  const top = bounds();
  assert.deepEqual(top, { x: 610, y: 50, width: 350, height: 182 });
  for (const request of [menu, more, menu]) {
    const pos = dock.expand(request);
    assert.equal(pos.side, 'bottom');
    assert.equal(pos.top, 0);
    assert.equal(pos.maxHeight, request.height);
    assert.deepEqual(bounds(), { ...top, height: 182 + request.height });
    dock.resize(350, 182);
    host.setBounds('web', { ...rect }, true);
    assert.equal(bounds().height, 182 + request.height);
  }
  assert.equal(closed, 0);
  dock.collapse();
  assert.deepEqual(bounds(), top);
  dock.dragTo(280, 999);
  const bottom = bounds();
  assert.deepEqual(bottom, { ...top, x: 280, y: 568 });
  for (const request of [menu, more, menu]) {
    const pos = dock.expand(request);
    assert.equal(pos.side, 'top');
    assert.equal(pos.bottom, 0);
    assert.ok(pos.top > 0);
    assert.equal(bounds().y + pos.top, bottom.y);
    assert.equal(bounds().y + bounds().height, 750);
    assert.equal(bounds().x, bottom.x);
    assert.equal(pos.offset + pos.maxHeight, pos.top + request.top);
  }
  listeners.blur();
  assert.deepEqual(bounds(), bottom);
  dock.expand(menu);
  listeners.resize();
  assert.deepEqual(bounds(), bottom);
  dock.expand(more);
  const low = { ...rect, height: 310 };
  host.setBounds('web', low, true);
  assert.equal(closed, 4);
  assert.equal(bounds().height, 182);
  const anchor = bounds();
  const pos = dock.expand(more);
  assert.equal(pos.maxHeight, 220);
  assert.equal(bounds().y + pos.top, anchor.y);
  assert.equal(bounds().y, low.y + 15);
  assert.equal(bounds().height, low.height - 15);
  host.setOverlayHidden(true);
  assert.deepEqual(bounds(), anchor);
  assert.equal(dock.expand(more), undefined);
  host.setOverlayHidden(false);
  dock.resize(350, 230);
  const selection = bounds();
  const constrained = dock.expand(more);
  assert.equal(constrained.maxHeight, 160);
  assert.equal(bounds().y + constrained.top, selection.y);
  dock.suppress(true);
  assert.deepEqual(bounds(), selection);
  dock.suppress(false);
  dock.resize(62, 58);
  assert.deepEqual(bounds(), { x: 395, y: 302, width: 62, height: 58 });
  host.dispose();
});
