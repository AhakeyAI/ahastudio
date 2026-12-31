// Real Electron integration checks. Never load the app's profile or its bridges.
const { app, BrowserWindow, session, webContents } = require('electron');
const { once } = require('node:events');
const { join } = require('node:path');
const { mkdirSync, writeFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { Page, installPolicy, preferences } = require('./page.cjs');
const { fixtures } = require('./fixtures.cjs');

const { AHA_P0_ROOT: root, AHA_P0_OUTPUT: out, AHA_P0_PHASE: phase } = process.env;
assert.ok(root && out && ['seed', 'restore', 'cleared', 'stress', 'dpi-repeat', 'dpi-software'].includes(phase));
if (phase === 'dpi-software') app.disableHardwareAcceleration();
app.setPath('userData', root);
const storage = join(root, 'runtime', 'session-data');
mkdirSync(storage, { recursive: true });
app.setPath('sessionData', storage);
app.on('window-all-closed', () => {});
const report = { phase, pid: process.pid, electron: process.versions.electron, checks: [], failures: [], blocked: [] };
report.crashes = [];
app.on('child-process-gone', (_event, details) => report.crashes.push([details.type, details.reason]));
const check = (name, ok) => (ok ? report.checks : report.failures).push(name);
const js = (page, source) => page.wc.executeJavaScript(source);
const text = page => js(page, 'document.body.innerText.trim()');
const save = (name, image) => writeFileSync(join(out, phase + '-' + name + '.png'), image.toPNG());
const size = page => js(page, '[innerWidth,innerHeight]');
const left = { x: 0, y: 56, width: 460, height: 520 };
const right = { ...left, x: 460 };
const host = `<!doctype html><meta charset=utf-8><style>
body{margin:0;color:#fff;background:#17243d;font:15px "Segoe UI"}
header{height:56px;display:flex;align-items:center}
header b{padding-left:20px;width:440px}canvas{position:absolute;left:460px;top:56px}
dialog{border:0;border-radius:12px;padding:32px}dialog::backdrop{background:#00102488}
</style><header><b>01　外部网页 · www.electronjs.org</b><b>02　本地开发页 · Worktree A</b></header>
<canvas id=markup width=460 height=520></canvas><dialog>已暂停网页交互 <button>返回预览</button></dialog>`;

async function run() {
  const f = await fixtures();
  report.sink = f.hits;
  report.display = require('electron').screen.getPrimaryDisplay().workAreaSize;
  const external = session.fromPartition('persist:aha-browser-p0');
  const local = session.fromPartition('p0-local');
  const example = 'https://www.electronjs.org';
  const remoteOK = installPolicy(external, [example, f.dev.url, 'http://route.test'], report.blocked);
  const ws = f.dev.url.replace('http:', 'ws:');
  const localOK = installPolicy(local, [f.dev.url, ws], report.blocked);
  // The loopback test server stands in for login and worker tests only.
  const proxy = process.env.HTTPS_PROXY ? new URL(process.env.HTTPS_PROXY) : null;
  const upstream = proxy?.protocol === 'http:' && !proxy.username ? proxy.host : null;
  report.proxy = upstream ? 'environment HTTP proxy for HTTPS' : 'direct HTTPS';
  await external.setProxy({ mode: 'fixed_servers', proxyRules:
    'http=' + f.route.url.slice(7) + (upstream ? ';https=' + upstream : '') });
  await local.setProxy({ mode: 'direct' });
  const win = new BrowserWindow({ show: false, width: 920, height: 576, useContentSize: true,
    autoHideMenuBar: true, frame: false, webPreferences: preferences });
  const shell = source => win.webContents.executeJavaScript(source);
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(host));
  win.showInactive();
  const a = new Page(win, external, remoteOK);
  const b = new Page(win, local, localOK);
  a.attach(left);
  b.attach(right);
  await b.navigate(f.dev.url);
  check('local development websocket', await js(b, `new Promise(resolve=>{
    const socket=new WebSocket('${ws}/hmr');
    socket.onmessage=event=>{socket.close();resolve(event.data==='update')};
    socket.onerror=()=>resolve(false);
    setTimeout(()=>resolve(false),3000);
  })`));
  report.compositing = app.getGPUFeatureStatus().gpu_compositing;
  report.dpr = await js(b, 'devicePixelRatio');
  check('no Node or app bridge', await js(b, 'typeof require==="undefined" && typeof window.vibeMeet==="undefined"'));
  if (phase === 'seed') {
    await a.navigate(f.dev.url + '/login');
    await external.cookies.flushStore();
  }
  await a.navigate(f.dev.url + '/check');
  report.login = await text(a);
  check('persistent cookie ' + phase, report.login === (['seed','restore'].includes(phase) ? 'signed in' : 'anonymous'));
  await b.navigate(f.dev.url + '/check');
  check('worktree isolated', await text(b) === 'anonymous');
  await b.navigate(f.dev.url);
  if (phase === 'restore') {
    await a.navigate(f.dev.url);
    await external.clearData();
    await external.cookies.flushStore();
    check('clear cookies', !(await external.cookies.get({name:'p0'})).length);
  }
  if (phase === 'seed') {
    await a.navigate('http://route.test/first');
    check('synthetic external to loopback denied', await js(a,
      `fetch('${f.sink}/from-test',{mode:"no-cors"}).then(()=>false,()=>true)`));
    check('fixture route', await text(a) === 'public fixture');
    await a.navigate('http://route.test/second');
    check('simulated route change', await text(a) === 'denied');
    report.routes = f.decisions;
  }
  await a.navigate(f.dev.url);
  await js(a, 'window.open("https://www.electronjs.org/");void 0');
  check('popup denied', a.deniedPopups === 1);
  check('permission denied', await js(a, 'Notification.requestPermission()') === 'denied');
  const urls = [f.sink + '/request', f.ipv6 + '/v6', f.dev.url + '/redirect'];
  report.requests = await js(a, `Promise.all(${JSON.stringify(urls)}.map(u =>
    fetch(u,{mode:"no-cors"}).then(()=>"received",()=>"blocked")))`);
  check('fetch and redirect blocked', report.requests.every(x => x === 'blocked'));
  await js(a, `new Image().src='${f.sink}/image';
    document.body.appendChild(document.createElement('iframe')).src='${f.sink}/frame';
    new WebSocket('${f.sink.replace('http:', 'ws:')}/socket');void 0`);
  const worker = await js(a, `(async()=>{
    await navigator.serviceWorker.register('/worker.js');
    const reg=await navigator.serviceWorker.ready;
    const ch=new MessageChannel();
    return new Promise(resolve=>{
      ch.port1.onmessage=e=>resolve(e.data);
      reg.active.postMessage('worker',[ch.port2]);
      setTimeout(()=>resolve('timeout'),3000);
    })
  })()`);
  check('service worker denied', worker === 'blocked' && report.blocked.some(x => x.path === '/worker'));
  const bg = new Page(win, external, remoteOK);
  await bg.navigate(f.dev.url);
  await js(bg, `navigator.serviceWorker.ready.then(reg=>{
    const ch=new MessageChannel();
    reg.active.postMessage('later',[ch.port2]);
  })`);
  await delay(90);
  const bgClosed = once(bg.wc, 'destroyed');
  bg.dispose();
  await bgClosed;
  check('worker request pending at close', !report.blocked.some(x => x.path === '/later'));
  await delay(750);
  check('worker after tab closed', bg.wc.isDestroyed() && report.blocked.some(x => x.path === '/later'));
  for (const path of ['/image','/socket','/request','/v6','/redirected']) {
    check(path, report.blocked.some(x => x.path === path));
  }
  check('frame denied', a.deniedFrames > 0 && !a.wc.mainFrame.frames.some(frame => frame.url.startsWith(f.sink)));
  check('local page cannot reach another port',
    await js(b, `fetch('${f.sink}/other-port',{mode:"no-cors"}).then(()=>false,()=>true)`));
  if (phase === 'seed') {
    try {
      await a.navigate(example + '/docs/latest/api/web-contents-view');
      const heading = await js(a, 'document.querySelector("h1")?.textContent.trim()');
      report.external = { title: a.wc.getTitle(), url: a.wc.getURL(), heading };
      check('live HTTPS', heading === 'WebContentsView' && report.external.url === example + '/docs/latest/api/web-contents-view');
      check('external isolated', await js(a, 'typeof require==="undefined" && typeof window.vibeMeet==="undefined"'));
    } catch (error) {
      report.external = error.message;
      check('live HTTPS', false);
    }
  }

  await delay(200);
  // BrowserWindow.capturePage omits native child views. Save both layer
  // captures at their actual DIP bounds, then use the left snapshot under overlays.
  if (phase === 'seed' && report.external?.title) {
    const layers = await Promise.all([a.capture(), b.capture()]);
    await shell(`(async()=>{
      const layer=document.createElement('canvas');
      layer.id='layers';layer.width=920;layer.height=520;
      layer.style.left='0';document.body.prepend(layer);
      const ctx=layer.getContext('2d');
      const urls=${JSON.stringify(layers.map(img=>img.toDataURL()))};
      for (const [index,url] of urls.entries()) {
        const img=new Image();img.src=url;await img.decode();
        ctx.drawImage(img,index*460,0,460,520);
      }
    })()`);
    await delay(130);
    save('split-layers', await win.capturePage());
    await shell('document.querySelector("#layers").getContext("2d").clearRect(460,0,460,520)');
  } else {
    await shell('document.querySelector("b").textContent="01　受控测试页面"');
  }
  await js(b, 'document.querySelector("input").value="Worktree A"');
  for (const x of [340, 390, 580, 460]) {
    a.setBounds({ ...left, width: x });
    b.setBounds({ ...right, x, width: 920 - x });
    const start = Date.now();
    let wa, wb, ready;
    do {
      await delay(30);
      [wa, wb] = await Promise.all([size(a), size(b)]);
      ready = Math.abs(wa[0] - x) <= 1 && Math.abs(wb[0] - (920-x)) <= 1;
    } while (!ready && Date.now() - start < 1500);
    (report.resizes ??= []).push({
      x, wa, wb, ms: Date.now() - start, visible: win.isVisible(), minimized: win.isMinimized(),
      native: [a.view.getBounds().width, b.view.getBounds().width],
      document: await js(b, 'document.visibilityState')
    });
    check('resize ' + x, ready);
  }
  b.detach();
  b.attach(right);
  check('reattach kept input', await js(b, 'document.querySelector("input").value==="Worktree A"'));
  b.focus();
  await delay(100);
  check('guest focus', b.wc.isFocused());
  a.setVisible(false);
  b.setVisible(false);
  win.webContents.focus();
  await shell('document.querySelector("dialog").showModal()');
  await delay(150);
  check('modal focus', await shell('document.activeElement.tagName==="BUTTON"') && !b.view.getVisible());
  save('modal', await win.capturePage());
  await shell('document.querySelector("dialog").close()');
  a.setVisible(true);
  b.setVisible(true);
  b.focus();
  await delay(150);
  check('focus restored', b.wc.isFocused());
  const stale = b.capture();
  b.setVisible(false);
  check('stale capture discarded', await stale === null);
  b.setVisible(true);
  await delay(200);
  const shot = await b.capture();
  save('page', shot);
  report.size = shot.getSize();
  check('capture pixel scale', report.size.width === right.width * report.dpr && report.size.height === right.height * report.dpr);
  b.setVisible(false);
  await shell(`(async()=>{
    const img = new Image();
    img.src = '${shot.toDataURL()}';
    await img.decode();
    const canvas=document.querySelector('#markup');
    const ctx=canvas.getContext('2d');
    ctx.drawImage(img,0,0,460,520);
    ctx.strokeStyle='#dc3545';
    ctx.lineWidth=3;
    ctx.strokeRect(39,191,382,58);
  })()`);
  await js(b, 'document.body.style.background="black"');
  await delay(180);
  check('markup on right', await shell('document.querySelector("#markup").getBoundingClientRect().left===460 && document.querySelector("#markup").getContext("2d").getImageData(39,191,1,1).data[0]===220'));
  save('frozen-layers', await win.capturePage());
  check('snapshot independent', await shell('document.querySelector("#markup").getContext("2d").getImageData(10,10,1,1).data[0]===238'));
  b.setVisible(true);
  await delay(150);
  check('live restored', await js(b, 'document.body.style.background==="black"'));
  if (phase === 'stress') {
    const baseline = webContents.getAllWebContents().length;
    for (let i=0; i<20; i++) {
      const c = new Page(win, local, localOK);
      c.attach(right);
      await c.navigate(f.dev.url);
      const closed = once(c.wc, 'destroyed');
      c.dispose();
      await closed;
      c.dispose();
    }
    check('20 cycles', baseline === webContents.getAllWebContents().length);
  }
  const closed = [a,b].map(page => once(page.wc, 'destroyed'));
  win.destroy();
  await Promise.all(closed);
  await delay(200);
  report.remaining = webContents.getAllWebContents().length;
  check('release', report.remaining === 0);
  check('no child crashes', !report.crashes.length);
  check('zero sink traffic', Object.values(f.hits).every(n => n === 0));
}

app.whenReady().then(run).catch(error => {
  report.failures.push(error.stack);
}).finally(() => {
  console.log(phase, report.checks.length, 'passed', report.failures, report.external || '');
  writeFileSync(join(out, phase + '.json'), JSON.stringify(report, null, 2));
  app.exit(report.failures.length ? 1 : 0);
});
