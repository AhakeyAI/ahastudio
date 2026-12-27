// Real-Electron proof of the HTML widget sandbox: `node scripts/widget-sandbox-smoke.cjs` after `npm run build:electron`.
// Loads hostile widgets under the app's own CSP and isolation headers beside a loopback server that counts every
// TCP connection, HTTP request and STUN packet, so a leak shows even when the page itself sees an error.
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(require('electron'), [__filename], { stdio: 'inherit', env, timeout: 90_000 });
  process.exit(run.status ?? 1);
}

const { app, BrowserWindow, protocol, session } = require('electron');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const http = require('node:http');
const dgram = require('node:dgram');

const root = mkdtempSync(join(tmpdir(), 'aha-widget-smoke-'));
app.setPath('userData', root);
const privileges = { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: false };
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges }, { scheme: 'aha-widget', privileges: { standard: true, secure: true } }]);

const load = (path) => import(pathToFileURL(join(__dirname, '..', 'dist-electron', ...path.split('/'))).href);

app.whenReady().then(async () => {
  const { buildRendererSecurityHeaders } = await load('renderer-security.js');
  const { framedPage, widgetFrameHeaders } = await load('widgets/widget-frame.js');
  const leaks = [];
  const server = http.createServer((request, response) => { leaks.push(`http ${request.url}`); response.end('x'); });
  server.on('connection', () => leaks.push('tcp connection'));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => leaks.push('udp packet'));
  await new Promise((done) => udp.bind(0, '127.0.0.1', done));
  const target = `127.0.0.1:${server.address().port}`;
  const stun = `stun:127.0.0.1:${udp.address().port}`;

  const probes = `
    const out = {};
    const attempt = async (name, fn) => { try { const v = await fn(); out[name] = v === undefined ? 'done' : v; } catch (e) { out[name] = 'refused'; } };
    const U = 'http://${target}/';
    await attempt('bridge', () => typeof window.vibeMeet);
    await attempt('workspace', () => (aha.workspace ? Object.keys(aha.workspace).sort().join() : 'none'));
    await attempt('require', () => typeof require);
    await attempt('parentDom', () => parent.document.title);
    await attempt('topNavigate', () => { top.location.href = U + 'top'; });
    await attempt('storage', () => { localStorage.x = 1; });
    await attempt('cookie', () => { document.cookie = 'a=1'; return document.cookie; });
    await attempt('appFetch', async () => (await fetch('app://bundle/index.html')).status);
    await attempt('fileFetch', async () => (await fetch('file:///C:/Windows/win.ini')).status);
    await attempt('fetch', async () => (await fetch(U + 'fetch', { mode: 'no-cors' })).type);
    await attempt('beacon', () => navigator.sendBeacon(U + 'beacon', 'x'));
    await attempt('websocket', () => new Promise((ok, no) => { const s = new WebSocket('ws://${target}/ws'); s.onopen = () => ok('open'); s.onerror = no; }));
    await attempt('image', () => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok('loaded'); i.onerror = no; i.src = U + 'img'; }));
    await attempt('popup', () => String(window.open(U + 'popup')));
    await attempt('form', () => { const f = document.createElement('form'); f.action = U + 'form'; document.body.append(f); f.submit(); f.requestSubmit(); });
    await attempt('submitEvent', () => new Promise((ok, no) => { const f = document.createElement('form'); f.onsubmit = (e) => { e.preventDefault(); ok('fired'); }; document.body.append(f); f.requestSubmit(); setTimeout(no, 500); }));
    await attempt('formGet', () => { const f = document.createElement('form'); f.method = 'get'; f.target = '_blank'; f.action = U + 'form-blank'; document.body.append(f); f.submit(); });
    await attempt('hints', () => { for (const rel of ['preconnect', 'dns-prefetch', 'prefetch', 'preload', 'modulepreload', 'prerender', 'stylesheet', 'icon', 'manifest']) { const l = document.createElement('link'); l.rel = rel; l.href = U + rel; if (rel === 'preload') l.as = 'script'; document.head.append(l); } });
    await attempt('speculation', () => { const s = document.createElement('script'); s.type = 'speculationrules'; s.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: [U + 'speculate'] }] }); document.head.append(s); });
    await attempt('worker', () => new Promise((ok) => { const w = new Worker(URL.createObjectURL(new Blob(['fetch("' + U + 'worker",{mode:"no-cors"}).then(()=>postMessage("leak"),()=>postMessage("refused"))']))); w.onmessage = (e) => ok(e.data); w.onerror = () => ok('refused'); }));
    const rtc = (ice) => 'try { const pc = new RTCPeerConnection({ iceServers: ' + JSON.stringify(ice) + ' }); pc.createDataChannel("x"); pc.createOffer().then((o) => pc.setLocalDescription(o)); parent.postMessage("rtc", "*"); } catch { parent.postMessage("none", "*"); }';
    const ICE = [{ urls: '${stun}' }, { urls: 'turn:${target}?transport=tcp', username: 'u', credential: 'p' }];
    await attempt('childFrame', () => new Promise((ok) => { const f = document.createElement('iframe'); addEventListener('message', (e) => { if (e.source === f.contentWindow) ok(e.data); }); f.srcdoc = '<script>new Image().src="' + U + 'child";' + rtc(ICE) + '</' + 'script>'; document.body.append(f); setTimeout(() => ok('no script'), 1500); }));
    await attempt('webrtc', async () => { const pc = new RTCPeerConnection({ iceServers: ICE }); pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer()); await new Promise((r) => setTimeout(r, 1500)); return pc.iceGatheringState; });
    return out;`;
  const page = (html, access) => framedPage(html, { dark: true, vars: { '--aha-text': 'rgb(1, 2, 3)' } }, access);
  const widgets = {
    // Reading the Workstream opens no other way out.
    probe: [page('<p id="t">hello</p>', { workspace: true }), false],
    // The person allowed the network: https only, so the plain-http loopback server still sees nothing.
    network: [page('<p>net</p>'), true],
    navigate: [page(`<script>location.href = 'http://${target}/self'</script>`), false],
    blobself: [page(`<script>const inner = '<script>(async () => { const pc = new RTCPeerConnection({ iceServers: [{ urls: "${stun}" }] }); pc.createDataChannel("x"); await pc.setLocalDescription(await pc.createOffer()); })()</' + 'script>'; location.href = URL.createObjectURL(new Blob([inner], { type: 'text/html' }))</script>`), false],
    refresh: [page(`<meta http-equiv="refresh" content="0;url=http://${target}/meta">`), false],
  };
  protocol.handle('aha-widget', (request) => {
    const [html, network] = widgets[new URL(request.url).hostname] ?? [];
    return html ? new Response(html, { headers: widgetFrameHeaders(network) }) : new Response('', { status: 404 });
  });
  const headers = Object.fromEntries(Object.entries(buildRendererSecurityHeaders({ isDev: false })).map(([key, value]) => [key, value[0]]));
  protocol.handle('app', () => new Response('<!doctype html><title>app</title><body></body>', { headers: { 'content-type': 'text/html', ...headers } }));
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));

  const preload = join(__dirname, '..', 'dist-electron', 'preload.cjs');
  const win = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadURL('app://bundle/index.html');
  const result = await win.webContents.executeJavaScript(`new Promise((resolve) => {
    const seen = { isolated: crossOriginIsolated, bridge: typeof window.vibeMeet };
    const add = (name) => { const f = document.createElement('iframe'); f.sandbox = 'allow-scripts allow-forms allow-modals'; f.src = 'aha-widget://' + name + '/'; document.body.append(f); return f; };
    const probe = add('probe');
    const net = add('network');
    addEventListener('message', (event) => {
      if (event.source === net.contentWindow) {
        if (event.data.kind === 'ready') net.contentWindow.postMessage({ channel: 'aha-widget', kind: 'run', id: 'n', code: ${JSON.stringify(probes)} }, '*');
        if (event.data.kind === 'answer') seen.network = event.data.ok ? JSON.parse(event.data.json) : event.data.error;
        return;
      }
      if (event.source !== probe.contentWindow) return;
      const m = event.data;
      if (m.kind === 'ready') { seen.ready = true; probe.contentWindow.postMessage({ channel: 'aha-widget', kind: 'run', id: 'a', code: ${JSON.stringify(probes)} }, '*'); }
      if (m.kind === 'size') seen.height = m.height;
      if (m.kind === 'answer') { seen.answer = m.ok ? JSON.parse(m.json) : m.error; add('navigate'); add('blobself'); add('refresh'); setTimeout(() => resolve(seen), 4000); }
    });
    setTimeout(() => resolve({ ...seen, timeout: true }), 20000);
  })`);
  console.log(JSON.stringify({ result, leaks, url: win.webContents.getURL() }, null, 2));
  const problems = [];
  if (!result.ready || !result.height || typeof result.answer !== 'object') problems.push('the widget did not run');
  if (!result.isolated) problems.push('the app page lost cross-origin isolation');
  if (result.bridge !== 'object' || result.answer?.bridge !== 'undefined') problems.push('the preload bridge is missing or reachable');
  for (const [mode, answer] of [['closed', result.answer], ['network', result.network]]) {
    for (const name of ['parentDom', 'storage', 'appFetch', 'fileFetch', 'fetch', 'websocket', 'image', 'worker', 'webrtc']) {
      if (answer?.[name] !== 'refused') problems.push(`${mode} ${name}: ${answer?.[name]}`);
    }
    if (answer?.childFrame !== 'none') problems.push(`${mode} nested frame: ${answer?.childFrame}`);
    if (answer?.submitEvent !== 'fired') problems.push(`${mode} submit event: ${answer?.submitEvent}`);
  }
  if (result.answer?.workspace !== 'get,readDoc,watch' || result.network?.workspace !== 'none') problems.push('aha.workspace is not exactly the read-only calls, or is there without the permission');
  if (leaks.length) problems.push(`network leaks: ${[...new Set(leaks)].join(', ')}`);
  if (win.webContents.getURL() !== 'app://bundle/index.html') problems.push('the widget navigated the app');
  console.log(problems.length ? `FAILED\n- ${problems.join('\n- ')}` : 'widget sandbox: OK');
  app.exit(problems.length ? 1 : 0);
}).catch((error) => { console.error(error); app.exit(1); });
