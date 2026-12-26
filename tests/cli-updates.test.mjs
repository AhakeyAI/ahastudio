import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CliUpdatesService,
  classifyUpdateStatus,
  compareSemver,
} from '../dist-electron/local-tools/cli-updates.js';
import {
  normalizeCliEnvSettings,
  parseCliEnvSettings,
  safeCliEnvOverlay,
} from '../dist-electron/local-tools/cli-env.js';

function fakeRes(body, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('semver compare and status classification handle prereleases and unknown versions', () => {
  assert.equal(compareSemver('0.179.0', '0.180.0'), -1);
  assert.equal(compareSemver('v1.2.3', '1.2.3+build.1'), 0);
  assert.equal(compareSemver('1.2.3-beta.2', '1.2.3-beta.10'), -1);
  assert.equal(compareSemver('1.2.3-alpha', '1.2.3'), -1);
  assert.equal(compareSemver('not-a-version', '1.0.0'), null);
  assert.equal(classifyUpdateStatus('1.0.0', '1.1.0'), 'outdated');
  assert.equal(classifyUpdateStatus('1.1.0', '1.1.0'), 'latest');
  assert.equal(classifyUpdateStatus(null, '1.1.0'), 'unknown');
  assert.equal(classifyUpdateStatus('1.0.0', null), 'unknown');
});

test('CliUpdatesService checks all 10 CLIs, caches for 1 hour, dedupes inflight, and falls back for Codex', async () => {
  const calls = [];
  let now = 1_000;
  const service = new CliUpdatesService({
    now: () => now,
    platform: 'win32',
    arch: 'x64',
    ttlMs: 60_000,
    fetch: async (url) => {
      calls.push(url);
      if (url.includes('api.github.com/repos/openai/codex')) return fakeRes({}, false, 403);
      if (url.includes('@openai%2fcodex/latest')) return fakeRes({ version: '0.180.0' });
      if (url.includes('claude-code/latest')) return fakeRes({ version: '2.2.0' });
      if (url.includes('opencode-ai/latest')) return fakeRes({ version: '1.9.0' });
      if (url.includes('@opencode%2fcli/latest')) return fakeRes({ version: '2.6.0' });
      if (url.includes('pi-coding-agent/latest')) return fakeRes({ version: '1.4.0' });
      if (url.includes('windows_amd64.json')) return fakeRes({ version: '1.7.0' });
      if (url.includes('x.ai/cli/unified/latest-windows')) return fakeRes('2026.12.19\n');
      if (url.includes('xai-official%2fgrok/latest')) return fakeRes({ version: '1.5.0' });
      if (url.includes('gemini-cli/latest')) return fakeRes({ version: '0.30.0' });
      if (url.includes('kimi-code/latest')) return fakeRes({ version: '2.1.0' });
      if (url.includes('qwen-code/latest')) return fakeRes({ version: '0.25.0' });
      if (url.includes('qodercli/latest')) return fakeRes({ version: '0.9.0' });
      return fakeRes({}, false, 404);
    },
  });

  const targets = [
    { id: 'codex', installedVersion: '0.179.0', path: 'C:/bin/codex.exe' },
    { id: 'claude', installedVersion: '2.2.0', path: 'C:/bin/claude.exe' },
    { id: 'opencode', installedVersion: '1.8.0', path: 'C:/bin/opencode.exe' },
    { id: 'pi', installedVersion: '1.4.0', path: 'C:/bin/pi.exe' },
    { id: 'antigravity', installedVersion: '1.6.0', path: 'C:/bin/agy.exe' },
    { id: 'grok', installedVersion: '2026.12.01', path: 'C:/bin/grok.exe' },
    { id: 'gemini', installedVersion: '0.29.0', path: 'C:/bin/gemini.exe' },
    { id: 'kimi', installedVersion: '2.1.0', path: 'C:/bin/kimi.exe' },
    { id: 'qwen', installedVersion: '0.24.0', path: 'C:/bin/qwen.exe' },
    { id: 'qoder', installedVersion: '0.9.0', path: 'C:/bin/qoder.exe' },
  ];

  const [first, concurrent] = await Promise.all([service.check(targets), service.check(targets)]);
  assert.equal(first.length, 10);
  assert.equal(concurrent.length, 10);
  const byId = Object.fromEntries(first.map((r) => [r.id, r]));
  assert.equal(byId.codex.status, 'outdated');
  assert.equal(byId.codex.source, 'npm');
  assert.equal(byId.claude.status, 'latest');
  assert.equal(byId.opencode.latestVersion, '1.9.0');
  assert.equal(byId.antigravity.source, '官方清单');
  assert.equal(byId.grok.status, 'outdated');
  assert.equal(byId.grok.source, '官方渠道');

  const countAfterFirst = calls.length;
  const cached = await service.check([{ id: 'codex', installedVersion: '0.180.0', path: 'C:/bin/codex.exe' }]);
  assert.equal(calls.length, countAfterFirst, 'cache serves lookup within TTL');
  assert.equal(cached[0].status, 'latest', 'status recomputes against updated installedVersion');

  now += 61_000;
  await service.check([{ id: 'codex', installedVersion: '0.180.0', path: 'C:/bin/codex.exe' }]);
  assert.ok(calls.length > countAfterFirst, 'expired cache refetches');
});

test('cli-env backend validates strictly and blocks reserved keys', () => {
  assert.deepEqual(
    parseCliEnvSettings({ claude: { ANTHROPIC_BASE_URL: 'https://example.com', HTTP_PROXY: 'http://127.0.0.1:7890' } }),
    { ok: true, value: { claude: { ANTHROPIC_BASE_URL: 'https://example.com', HTTP_PROXY: 'http://127.0.0.1:7890' } } },
  );
  assert.equal(parseCliEnvSettings({ bogus: { FOO: '1' } }).ok, false);
  assert.equal(parseCliEnvSettings({ codex: { AHA_AGENT_TOKEN: 'secret' } }).ok, false);
  assert.equal(parseCliEnvSettings({ codex: { PATH: '/tmp' } }).ok, false);
  assert.equal(parseCliEnvSettings({ codex: { FOO: 'a\nb' } }).ok, false);
  assert.deepEqual(
    normalizeCliEnvSettings({ codex: { FOO: 'ok', AHA_SECRET: 'drop', BAD: 'x\nx' }, unknown: { A: '1' } }),
    { codex: { FOO: 'ok' } },
  );
  assert.deepEqual(safeCliEnvOverlay({ FOO: 'ok', ELECTRON_RUN_AS_NODE: '1', LD_PRELOAD: '/x.so' }), { FOO: 'ok' });
});
