import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createServer, request } from 'node:http';
import { startEgress } from '../dist-electron/browser/egress.js';
import assert from 'node:assert/strict';
import { destination, localHost, permitted, proxiedHost, publicAddresses, upstreams } from '../dist-electron/browser/navigation.js';
import { workspaceStateSetSchema } from '../dist-electron/ipc/shell-pty.js';

test('address bar distinguishes local servers, explicit HTTP, web addresses and search', () => {
  for (const [input, expected] of [
    ['localhost:5173/app', 'http://localhost:5173/app'],
    ['0.0.0.0:3000', 'http://127.0.0.1:3000/'],
    ['[::1]:8080/a', 'http://[::1]:8080/a'],
    ['example.org/path', 'https://example.org/path'],
    ['http://example.org', 'http://example.org/'],
  ])
    assert.equal(destination(input, 'off')?.href, expected);
  assert.ok(localHost(destination('127.0.0.1:4321', 'google').hostname));
  for (const engine of ['google', 'bing']) {
    const search = destination('前端 预览', engine);
    assert.equal(search.hostname, 'www.' + engine + '.com');
    assert.equal(search.searchParams.get('q'), '前端 预览');
  }
  assert.equal(destination('搜索词', 'off'), null);
});

test('do not leak credential, path and protocol input to search', () => {
  for (const input of [
    'file:///a',
    'C:\\src',
    '/home/foo',
    'javascript:alert(1)',
    'aha-widget://x',
    'https://me:password@example.org',
    'token=secret',
    'sk-test',
    '../a',
    'data:,x',
    'ftp://example.org',
  ]) {
    assert.equal(destination(input, 'google'), null, input);
  }
  assert.equal(permitted('wss://example.org/'), null);
  assert.ok(permitted('wss://example.org/', true));
});

test('validate all DNS answers again for every new connection', async () => {
  const site = new URL('https://example.org');
  let i = 0;
  const resolve = async () => (i++ ? ['1.1.1.1', '::1'] : ['1.1.1.1']);
  assert.deepEqual(await publicAddresses(site, resolve), ['1.1.1.1']);
  await assert.rejects(publicAddresses(site, resolve));
  for (const ip of [
    '0.0.0.0',
    '192.168.1.12',
    '10.1.2.3',
    '169.254.1.2',
    '127.0.0.1',
    '::ffff:127.0.0.1',
    'fe80::1',
    'fc00::1',
  ]) {
    await assert.rejects(publicAddresses(site, async () => [ip]));
    await assert.rejects(proxiedHost(site, async () => ['1.1.1.1', ip]));
  }
});

test('a proxy resolves the name itself, whatever the local resolver says, but never a local one', async () => {
  const site = new URL('https://www.google.com');
  // A wrong, reserved, missing or fake local answer must not decide where a proxied connection goes.
  for (const list of [['104.244.42.197'], ['2001::1'], ['198.18.0.7', 'fdfe:dcba:9876::7'], []]) {
    assert.equal(await proxiedHost(site, async () => list), 'www.google.com');
  }
  assert.equal(await proxiedHost(site, async () => Promise.reject(Error('no DNS'))), 'www.google.com');
  assert.equal(await proxiedHost(new URL('https://1.1.1.1')), '1.1.1.1');
  for (const url of ['http://localhost:3000', 'http://192.168.1.2', 'http://198.18.0.7', 'http://[::1]'])
    await assert.rejects(proxiedHost(new URL(url), async () => ['1.1.1.1']));
});

test('direct connections accept fake-ip answers for names only', async () => {
  assert.deepEqual(await publicAddresses(new URL('https://example.org'), async () => ['198.18.0.7', 'fdfe:dcba:9876::7']), ['198.18.0.7']);
  await assert.rejects(publicAddresses(new URL('https://example.org'), async () => ['198.18.0.7', '127.0.0.1']));
  await assert.rejects(publicAddresses(new URL('https://198.18.0.7')));
});

test('system routes are tried in the order given and unknown kinds are left out', () => {
  assert.deepEqual(upstreams('DIRECT'), [null]);
  assert.deepEqual(upstreams('PROXY 127.0.0.1:7897'), ['http://127.0.0.1:7897']);
  assert.deepEqual(upstreams('PROXY a.test:1; SOCKS5 b.test:2; DIRECT'), ['http://a.test:1', null]);
  assert.deepEqual(upstreams('SOCKS5 b.test:2'), []);
});

test('an upstream proxy is asked for the name, and the next route is tried when one is down', async (t) => {
  const names = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
  const env = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  t.after(() => {
    for (const name of names) if (env[name] !== undefined) process.env[name] = env[name];
  });
  const asked = [];
  const upstream = createServer();
  upstream.on('connect', (req, socket) => {
    asked.push(req.url);
    socket.end('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  const closed = createServer();
  for (const one of [upstream, closed]) await once(one.listen(0, '127.0.0.1'), 'listening');
  const down = closed.address().port;
  closed.close();
  let proxy;
  const ses = {
    setProxy: async ({ proxyRules }) => (proxy = proxyRules.replace('http://', '')),
    closeAllConnections: async () => {},
    resolveProxy: async () => 'PROXY ' + proxy,
  };
  const egress = await startEgress(ses, async () => `PROXY 127.0.0.1:${down}; PROXY 127.0.0.1:${upstream.address().port}`);
  t.after(() => {
    egress.stop();
    upstream.close();
  });
  const wc = new EventEmitter();
  egress.bind(wc);
  const login = await new Promise((resolve) =>
    wc.emit('login', { preventDefault() {} }, {}, { isProxy: true, host: '127.0.0.1', port: egress.port, realm: 'AhaStudio' }, (...all) => resolve(all)),
  );
  const visit = (path) =>
    new Promise((resolve) => {
      const headers = { 'proxy-authorization': 'Basic ' + Buffer.from(login.join(':')).toString('base64') };
      const req = request({ host: '127.0.0.1', port: egress.port, method: 'CONNECT', path, headers, agent: false });
      req.on('connect', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on('error', () => resolve('refused'));
      req.end();
    });
  assert.equal(await visit('no-such-name.invalid:443'), 200, 'a name the local resolver does not know');
  assert.deepEqual(asked, ['no-such-name.invalid:443']);
  assert.equal(await visit('192.168.1.2:443'), 'refused');
  assert.equal(await visit('localhost:443'), 'refused');
  assert.equal(asked.length, 1);
});

test('bad browser metadata never drops terminal layout, persisted URLs must be origins', () => {
  const workspace = {
    version: 1,
    windows: [{ id: 'activity-default', type: 'activity', title: '工作区' }],
    activeWindowId: 'activity-default',
  };
  const browser = {
    engine: 'off',
    expanded: false,
    width: 450,
    tabs: [{ id: crypto.randomUUID(), scope: 'project:a', cwd: 'a', origin: 'https://example.org' }],
  };
  assert.deepEqual(workspaceStateSetSchema.parse({ ...workspace, browser }).browser, browser);
  browser.tabs[0].origin += '/?key=test';
  const result = workspaceStateSetSchema.parse({ ...workspace, browser });
  assert.equal(result.browser, undefined);
  assert.deepEqual(result.windows, workspace.windows);
});
