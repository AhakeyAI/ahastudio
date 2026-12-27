import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { roomTurn, RoomHistory, storedCrop, trimHistory } from '../dist-electron/artifact-host/room-turn.js';
import { codexItemUpdate } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { finalReply, redactCommand, roomStream } from '../dist-electron/artifact-host/room-stream.js';
import { ArtifactEvidenceService } from '../dist-electron/artifacts/evidence-service.js';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const screenshot = (bytes) => ({
  dataUrl: 'data:image/png;base64,' + bytes.toString('base64'),
  width: 1,
  height: 1,
  mime: 'image/png',
  sha256: createHash('sha256').update(bytes).digest('hex'),
});
const packet = {
  artifact: { kind: 'web-static', entry: 'site/index.html' },
  sceneState: { pagePath: 'site/order.html' },
  label: '支付',
  selection: { type: 'dom-area', items: [{ label: '支付', role: 'button', classes: ['pay'] }] },
  privacy: { verified: false, redacted: false },
  screenshot: screenshot(png),
  excerpts: [],
};

test('require intact matching PNGs for every crop and verification only for external surfaces', () => {
  for (const kind of ['web-static', 'web-local-server', 'native-window', 'mobile-simulator']) {
    const type = kind.startsWith('web') ? 'dom-area' : 'image-rect';
    const value = { ...packet, artifact: { kind }, selection: { type }, privacy: { verified: true } };
    for (const privacy of [undefined, { verified: false }]) {
      assert.equal(storedCrop({ ...value, privacy }), type === 'dom-area' ? packet.screenshot : undefined);
    }
    assert.equal(storedCrop(value), packet.screenshot);
    assert.equal(
      storedCrop({ ...value, selection: { type: type === 'dom-area' ? 'image-rect' : 'dom-area' } }),
      undefined,
    );
  }
  const corrupt = Buffer.from(png);
  corrupt[42] ^= 1;
  for (const change of [
    { artifact: { kind: 'image' } },
    ...[
      screenshot(corrupt),
      screenshot(png.subarray(0, 32)),
      screenshot(Buffer.alloc(2300000)),
      screenshot(Buffer.from('not PNG')),
      { ...packet.screenshot, sha256: '0'.repeat(64) },
      { ...packet.screenshot, mime: 'image/jpeg' },
      { ...packet.screenshot, width: 801 },
      { ...packet.screenshot, dataUrl: packet.screenshot.dataUrl + '?' },
    ].map((screenshot) => ({ screenshot })),
  ])
    assert.equal(storedCrop({ ...packet, ...change }), undefined);
  const rows = [{ packet: { ...packet, screenshot: screenshot(corrupt) } }, { packet }];
  trimHistory(rows);
  assert.equal(rows[0].packet.screenshot, undefined);
  assert.deepEqual(rows[1].packet.screenshot, packet.screenshot);
});

test('web request carries valid localImage, readable source coordinates only when enabled and nonempty user context', async () => {
  for (const [kind, associate, pagePath] of [
    ['web-static', true, 'desk-collection/secret.html'],
    ['web-static', true, 'site/../outside.html'],
    ['web-static', true, '/outside.html'],
    ['web-static', true, 'C:\\outside.html'],
    ['web-static', false, 'site/order.html'],
    ['web-local-server', true, 'site/order.html'],
  ]) {
    let path;
    const agents = {
      createReady: async () => ({ id: 'room', permission: { readOnly: true }, policy: 'read-only' }),
      send: async (_, request) => {
        assert.equal(request.attachments.length, 1);
        assert.equal(request.attachments[0].type, 'localImage');
        path = request.attachments[0].path;
        assert.equal((await stat(path)).mode & 511, 384);
        assert.deepEqual(await readFile(path), png);
        assert.match(request.text, /当前用户请求：请分析这个选区/);
        assert.doesNotMatch(request.text, /base64|未附像素/);
        const { evidence } = JSON.parse(request.text.split('\n')[1]);
        assert.equal(evidence.label, '支付');
        if (associate && kind === 'web-static' && pagePath.startsWith('desk-collection/')) {
          assert.equal(evidence.source.entry, join('/work', 'site/index.html'));
          assert.equal(evidence.source.page, join('/work', pagePath));
          assert.deepEqual(evidence.source.targets[0], { text: '支付', role: 'button', classes: ['pay'] });
        } else assert.equal(evidence.source, undefined);
        return { status: 'accepted' };
      },
      sessionBusy: () => false,
      getTimeline: () => ({
        turns: [{ status: 'completed', items: [{ kind: 'message', role: 'assistant', text: 'ok' }] }],
      }),
      close: async () => {},
    };
    const rows = [{ text: '', packet: { ...packet, sceneState: { pagePath }, artifact: { ...packet.artifact, kind } } }];
    await roomTurn(
      agents,
      '/work',
      'design',
      rows,
      async () => {},
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { associate },
    );
    await assert.rejects(stat(path), { code: 'ENOENT' });
  }
});

test('error-only probe updates survive null packet deduplication and clear on retry', () => {
  const service = new ArtifactEvidenceService();
  const errors = [];
  service.onSelectionChange((id, packet, error) => errors.push([id, packet, error]));
  service.publish('page', null, '不可截取');
  assert.equal(service.getError('page'), '不可截取');
  service.publish('page', null, '不可截取');
  service.publish('page', null);
  assert.deepEqual(errors, [
    ['page', null, '不可截取'],
    ['page', null, undefined],
  ]);
});

test('stream coalesces cumulative tokens by row, projects public fields and persists at most ten steps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'room-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new RoomHistory(dir, 'work');
  const row = { id: 'row', text: '', job: { question: 'check', status: 'running' }, packet };
  const events = [];
  const stream = roomStream(row.job, row, (data) => events.push(structuredClone(data)));
  const push = (kind, fields, id = kind) => stream.push({ kind, id, status: 'running', ...fields });
  push('message', { role: 'user', text: 'PRIVATE' });
  push('reasoning', { text: 'PRIVATE', summary: '公开首行\nPRIVATE' });
  push('command', { command: 'curl --password PRIVATE', output: 'PRIVATE' });
  push('command', { command: 'ls ' + 'x'.repeat(150) }, 'long');
  push('file_change', { files: [{ path: 'src/a.ts', diff: 'PRIVATE' }, { path: 'b' }] });
  push('tool_call', { tool: 'lookup', progress: '读取', args: 'PRIVATE', output: 'PRIVATE' });
  push('plan', { steps: [{ status: 'in_progress', step: '核对布局' }] });
  for (let i = 1; i <= 50; i++) push('message', { role: 'assistant', text: '回'.repeat(i) });
  assert.equal(events.length, 0);
  await delay(80);
  assert.equal(events.length, 1);
  assert.equal(events[0].rowId, row.id);
  assert.equal(events[0].text.length, 50);
  assert.equal(events[0].activities[2].detail, 'ls ' + 'x'.repeat(106) + '…');
  assert.match(
    JSON.stringify(events),
    /公开首行.*curl --password \*\*\*.*src\/a\.ts、b.*lookup · 读取.*核对布局/,
  );
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|base64|rows/);
  push('message', { role: 'assistant', text: 'api_key=PRIVATE' });
  for (let i = 0; i < 12; i++) push('command', { command: 'ls' }, String(i));
  push('command', { command: 'done', status: 'completed' }, '11');
  stream.flush();
  assert.equal(events.length, 2);
  assert.equal(row.job.activities.length, 10);
  assert.equal(row.job.activities[0].id, '2');
  assert.equal(row.job.activities.at(-1).status, 'completed');
  await history.save([row]);
  const [saved] = await history.load();
  assert.deepEqual(saved.job.activities, row.job.activities);
  assert.deepEqual(saved.packet.screenshot, packet.screenshot);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE/);
});

test('fragmented delegation envelopes stay hidden, including malformed and fenced replies', () => {
  const json = JSON.stringify({ answer: '建议', assignments: [{ member: 'design', question: '布局' }] });
  for (const text of [json, '\x60\x60\x60json\n' + json + '\n\x60\x60\x60']) {
    const events = [];
    const stream = roomStream({}, { id: 'member' }, (patch) => events.push(patch));
    for (let i = 1; i <= text.length; i++) {
      stream.push({ id: 'message', kind: 'message', role: 'assistant', text: text.slice(0, i) });
      stream.flush();
    }
    assert.ok(events.every((event) => event.text === '' && event.progress === '正在整理分工方案'));
    assert.equal(finalReply(text).text, '建议');
    assert.equal(finalReply(text).assignments[0].member, 'design');
  }
  assert.doesNotMatch(finalReply(json.slice(0, -3)).text, /assignments|member/);
});

test('command details preserve ordinary keywords and arguments, but never command output', () => {
  for (const command of [
    'rg "token" src/',
    "rg 'api_key|secret|key' src",
    'ls -la',
    'npm run build',
    'curl --user-agent Test',
    'curl --url http://localhost:3000/app',
    'curl https://localhost:3000/app',
    'git diff --check',
    'git add --update src/',
    'git status --untracked-files=all',
    'rg "key" src/',
    'npm run --update-snapshots',
    'test --user-agent Test --token-count=10 --password-policy strict',
    'sed -n "1,5p" app.ts',
  ]) {
    const job = {};
    const stream = roomStream(job, { id: 'row' }, () => {});
    stream.push({ id: 'cmd', kind: 'command', command, status: 'completed', output: 'FAKE_OUT' });
    stream.flush();
    assert.equal(job.activities[0].detail, command);
    assert.equal(job.progress, '执行命令完成 · ' + command);
    trimHistory([{ job }]);
    assert.equal(job.progress, '执行命令完成 · ' + command);
    assert.equal(job.activities[0].detail, command);
    assert.doesNotMatch(JSON.stringify(job), /FAKE_OUT/);
  }
  assert.equal(redactCommand(' npm \n run    build '), 'npm run build');
});

test('mask every cumulative credential prefix before emitting activity, progress or truncating', () => {
  for (const [prefix, suffix, masked] of [
    ['curl -u demo:', ' https://example.invalid', 'curl -u *** https://example.invalid'],
    ["curl '--user' demo:", ' -I', "curl '--user' *** -I"],
    ['curl -udemo:', ' -I', 'curl -u*** -I'],
    ["curl -u'demo:'", ' -I', 'curl -u*** -I'],
    ['curl --user="demo:', '" -v', 'curl --user=*** -v'],
    ['curl --proxy-user "demo:sp ace', '" -v', 'curl --proxy-user *** -v'],
    ['curl https://demo:1234', '@example.invalid/path', 'curl https://demo:***@example.invalid/path'],
    ["curl https://demo:'", "'@example.invalid/path", 'curl https://demo:***@example.invalid/path'],
    ['export "TOKEN=abc ', '" run', 'export "TOKEN=***" run'],
    ['curl -H "Authorization: Bearer x"', ' -L', 'curl -H "Authorization: Bearer ***" -L'],
    ['curl https://demo:', '@example.invalid/path', 'curl https://demo:***@example.invalid/path'],
    ['curl -H "Authorization: Bearer ', '" -L', 'curl -H "Authorization: Bearer ***" -L'],
    ['curl -H "Authorization: Basic ', '"', 'curl -H "Authorization: Basic ***"'],
    ['curl -H "Authorization: Token ', '"', 'curl -H "Authorization: Token ***"'],
    ['send Bearer ', ' -v', 'send Bearer *** -v'],
    ['demo:', '', '***'],
    ['curl ' + ' '.repeat(116) + '--auth=', ' -L', 'curl --auth=*** -L'],
    ...[
      'auth',
      'token',
      'api-key',
      'apikey',
      'password',
      'passwd',
      'pwd',
      'secret',
      'cookie',
      'credential',
    ].flatMap((key) => [
      ['cmd --' + key + '=', ' arg', 'cmd --' + key + '=*** arg'],
      ['cmd -' + key + ' ', ' arg', 'cmd -' + key + ' *** arg'],
    ]),
    ...[
      'API_KEY',
      'ACCESS_KEY',
      'SECRET',
      'TOKEN',
      'PASSWORD',
      'PASSWD',
      'PWD',
      'CREDENTIAL',
      'COOKIE',
      'PRIVATE_KEY',
    ].map((key) => ['MY_' + key + "='", "' run", 'MY_' + key + '=*** run']),
    ...[
      'sk-',
      'ghp_',
      'gho_',
      'ghu_',
      'ghs_',
      'ghr_',
      'github_pat_',
      'xoxb-',
      'xoxa-',
      'xoxp-',
      'xoxr-',
      'xoxs-',
      'AKIA',
      'eyJ',
    ].map((key) => ['cmd ' + key, '.part.tail arg', 'cmd *** arg']),
  ]) {
    const command = prefix + 'FAKE_DEMO' + suffix;
    const job = {};
    const events = [];
    const stream = roomStream(job, { id: 'row' }, (event) => events.push(event));
    for (let i = 1; i <= command.length; i++) {
      stream.push({
        id: 'cmd',
        kind: 'command',
        status: 'running',
        command: command.slice(0, i),
        output: 'FAKE_OUT',
      });
      stream.flush();
      if (i > prefix.length) {
        assert.match(job.activities[0].detail, /\*{3}/, command.slice(0, i));
        assert.doesNotMatch(job.progress, /FAKE|_DEMO/);
      }
    }
    assert.equal(job.activities[0].detail, masked, command);
    assert.equal(redactCommand(masked), masked);
    assert.doesNotMatch(JSON.stringify([events, job]), /FAKE|_DEMO/);
  }
  const raw = 'curl https://demo:1234';
  for (let i = raw.indexOf('1234') + 1; i <= raw.length; i++) {
    const command = raw.slice(0, i);
    const job = { progress: '正在执行命令 · ' + command, activities: [{ kind: 'command', detail: command }] };
    trimHistory([{ job }]);
    assert.equal(job.progress, '正在执行命令 · curl https://demo:***');
    assert.equal(job.activities[0].detail, 'curl https://demo:***');
    assert.equal(redactCommand(command), job.activities[0].detail);
  }
  assert.equal(redactCommand('TOKEN: "a b"c curl -u foo\\ bar -I'), 'TOKEN: *** curl -u *** -I');
  assert.equal(redactCommand('curl -u "demo:FAKE_DEMO' + 'x'.repeat(180) + '" --help'), 'curl -u *** --help');
});

test('Codex continuations and argv preserve masking through every prefix, disk save and reopen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'room-argv-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new RoomHistory(dir, 'commands');
  const path = join(dir, createHash('sha256').update('commands').digest('hex') + '.json');
  const url = 'https://example.invalid';
  const inputs = [
    ['curl -u \\\n  demo:FAKE_DEMO ' + url, 'curl -u *** ' + url],
    ['curl --user \\\r\n \t\\\n  "demo:one FAKE_DEMO" ' + url, 'curl --user *** ' + url],
    ['curl --us\\\ner \\\n  "demo:one FAKE_DEMO', 'curl --user ***'],
    ['curl -u\\\ndemo:FAKE_DEMO -I', 'curl -u*** -I'],
    [['curl', '--user', 'demo:one FAKE_DEMO', url], 'curl --user *** ' + url],
    [['curl', '-u', "demo:'one FAKE_DEMO", url], 'curl -u *** ' + url],
    [['curl', '--proxy-user', 'demo:one; FAKE_DEMO', url], 'curl --proxy-user *** ' + url],
    [['curl', '--token', 'demo:"one FAKE_DEMO', url], 'curl --token *** ' + url],
    [['curl', '--user=demo:one FAKE_DEMO', url], "curl '--user=***' " + url],
    [['curl', '-udemo:one FAKE_DEMO', url], "curl '-u***' " + url],
    [['rg', 'token key', 'src/'], "rg 'token key' src/"],
  ];
  const rows = [];
  for (const [input, expected] of inputs) {
    const row = { id: String(rows.length), text: '', job: { question: 'check' } };
    const snapshots = [];
    const stream = roomStream(row.job, row, (patch) => snapshots.push(structuredClone(patch)));
    const push = (command) => {
      stream.push(codexItemUpdate({ id: 'cmd', type: 'commandExecution', command, status: 'inProgress' }));
      stream.flush();
    };
    if (Array.isArray(input)) {
      const original = [...input];
      for (let i = 0; i < input.length; i++)
        for (let j = 0; j <= input[i].length; j++) push([...input.slice(0, i), input[i].slice(0, j)]);
      assert.deepEqual(input, original);
    } else {
      for (let i = 1; i <= input.length; i++) push(input.slice(0, i));
    }
    assert.doesNotMatch(JSON.stringify(snapshots), /FAKE|_DEMO|demo:/);
    assert.equal(row.job.activities[0].detail, expected);
    assert.equal(row.job.progress, '正在执行命令 · ' + expected);
    rows.push(row);
  }
  const original = structuredClone(rows);
  trimHistory(rows);
  trimHistory(rows);
  assert.deepEqual(rows, original);
  await history.save(rows);
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /FAKE|_DEMO|demo:/);
  assert.deepEqual(await new RoomHistory(dir, 'commands').load(), original);
});

test('legacy command activity and progress are safe on read and on disk after save', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'room-old-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new RoomHistory(dir, 'old');
  const path = join(dir, createHash('sha256').update('old').digest('hex') + '.json');
  const legacy = (detail) => [
    {
      text: 'ok',
      job: {
        question: 'check',
        progress: '正在执行命令 · ' + detail,
        activities: [{ id: 'cmd', kind: 'command', status: 'running', label: '执行命令', detail }],
      },
    },
  ];
  const check = ([row]) => {
    assert.equal(row.job.progress, '正在执行命令 · curl --user ***');
    assert.equal(row.job.activities[0].detail, 'curl --user ***');
    assert.doesNotMatch(JSON.stringify(row), /FAKE/);
  };
  for (const detail of [
    'curl --user demo:FAKE_DEMO',
    'curl --user demo:one FAKE_DEMO https://example.invalid',
    'curl --user *** FAKE_DEMO https://example.invalid',
    'curl --user *** --FAKE_DEMO',
  ]) {
    await writeFile(path, JSON.stringify(legacy(detail)));
    check(await history.load());
    await history.save(legacy(detail));
    check(JSON.parse(await readFile(path, 'utf8')));
    check(await new RoomHistory(dir, 'old').load());
    const unlabeled = legacy(detail);
    unlabeled[0].job.progress = detail;
    await history.save(unlabeled);
    const [reopened] = await new RoomHistory(dir, 'old').load();
    assert.equal(reopened.job.progress, 'curl --user ***');
    assert.doesNotMatch(await readFile(path, 'utf8'), /FAKE/);
  }
});
