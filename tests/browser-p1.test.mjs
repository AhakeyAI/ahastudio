import test from 'node:test';
import assert from 'node:assert/strict';
import { destination, localHost, permitted, publicAddresses } from '../dist-electron/browser/navigation.js';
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
    '198.18.0.1',
  ]) {
    await assert.rejects(publicAddresses(site, async () => [ip]));
  }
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
