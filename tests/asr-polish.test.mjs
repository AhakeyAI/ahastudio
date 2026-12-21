import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { polishAsrText } from '../dist-electron/asr-polish.js';
import { listenSafeLoopback } from '../dist-electron/shared/loopback-port.js';
import { installSettings, updateSettings } from '../dist-electron/store.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

const dir = mkdtempSync(join(tmpdir(), 'aha-asr-polish-'));
const profile = await openProfile(join(dir, 'profile'));
await installSettings(profile.appState);
test.after(async () => {
  await profile.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
});

test('voice polish uses its dedicated settings and returns the polished response', async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [{ type: 'text', text: '整理后的文本' }] }));
    });
  });
  await listenSafeLoopback(server);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  await updateSettings({
    voicePolishEnabled: true,
    voicePolishApiKey: 'local-test-key',
    voicePolishBaseUrl: `http://127.0.0.1:${address.port}`,
    voicePolishModel: 'local-test-model',
  });

  const result = await polishAsrText('嗯 今天 测试');
  assert.equal(result, '整理后的文本');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/v1/messages');
  assert.equal(requests[0].body.model, 'local-test-model');
  assert.equal(requests[0].body.messages[0].content, '嗯 今天 测试');
});

test('a polish deadline aborts the local HTTP request and returns the transcript', { timeout: 5000 }, async t => {
  const deadline = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', ms => ms === 10000 ? deadline.signal : realTimeout(ms));
  let disconnected;
  const closed = new Promise(resolve => { disconnected = resolve; });
  const server = http.createServer((_req, res) => {
    res.once('close', disconnected);
    deadline.abort(new Error('fixture deadline'));
  });
  await listenSafeLoopback(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  await updateSettings({ voicePolishEnabled: true, voicePolishApiKey: 'local-test-key',
    voicePolishBaseUrl: 'http://127.0.0.1:' + server.address().port });
  assert.equal(await polishAsrText('原文'), '原文');
  await closed;
});
