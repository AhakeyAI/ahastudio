import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { roomTurn, RoomHistory, storedCrop, trimHistory } from '../dist-electron/artifact-host/room-turn.js';
import { codexItemUpdate } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { WorkerTimeline } from '../dist-electron/orchestration/worker-timeline.js';
import { finalReply, publicMessage, publicText, redactCommand, roomStream } from '../dist-electron/artifact-host/room-stream.js';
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
    ['curl redis://:', '@example.invalid:6379/0', 'curl redis://:***@example.invalid:6379/0'],
    ['curl https://alice:1234!', '@example.invalid/', 'curl https://alice:***@example.invalid/'],
    ['export SECRET_KEY=', ' run', 'export SECRET_KEY=*** run'],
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

test('Codex masks decoded URL arguments before quoting, joining and truncation', () => {
  const url = 'https://example.invalid/?token=';
  for (const [prefix, value] of [
    [url, '(FAKE_DEMO)'],
    ['--url=/api?user.access_token=', "a)b(' c\\d;|<>\x60"],
    ['?API-KEY=', 'one two\nthree'],
  ]) {
    const job = {};
    const stream = roomStream(job, { id: 'row' }, () => {});
    for (let i = 1; i <= value.length; i++) {
      const command = Object.freeze(['curl', prefix + value.slice(0, i), '-I']);
      const item = codexItemUpdate({ id: 'cmd', type: 'commandExecution', command, status: 'inProgress' });
      const expected = 'curl ' + prefix + '*** -I';
      assert.equal(item.command, expected);
      stream.push(item);
      stream.flush();
      assert.equal(job.activities[0].detail, expected);
      assert.equal(job.progress, '正在执行命令 · ' + expected);
    }
  }
  const command = ['curl', '--url=' + url + '('.repeat(5000) + '&ok=1&secret=a b#top', 'two words', '-I'];
  const item = codexItemUpdate({ id: 'cmd', type: 'commandExecution', command, status: 'completed' });
  const expected = "curl '--url=" + url + "***&ok=1&secret=***#top' 'two words' -I";
  assert.equal(item.command, expected);
  assert.equal(redactCommand(item.command), expected);
  assert.equal(redactCommand('URL=/api?token=FAKE_DEMO#top cmd'), 'URL=/api?token=***#top cmd');
  const source = 'const u = "' + url + '(FAKE_DEMO)"; next();';
  assert.equal(codexItemUpdate({ id: 'cmd', type: 'commandExecution', command: source }).command, source);
  assert.equal(redactCommand(source), 'const u = "' + url + '***"; next();');
});

test('mixed shell and argv steps keep their own query boundaries through stream, save and reopen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'room-mixed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const open = () => new RoomHistory(dir, 'mixed');
  const path = join(dir, createHash('sha256').update('mixed').digest('hex') + '.json');
  const row = { id: 'row', text: '', job: { question: 'check' } };
  const frames = [];
  const stream = roomStream(row.job, row, (frame) => frames.push(structuredClone(frame)));
  const timeline = new WorkerTimeline({
    workerHandle: 'test', cliId: 'codex', model: null, readOnly: true,
    onPatch: ({ item }) => { if (item) stream.push(item); },
  });
  timeline.beginTurn({ dispatchId: 'test', prompt: 'check' });
  const push = (id, command, status = 'completed') => {
    const item = codexItemUpdate({ type: 'commandExecution', id, command, status });
    timeline.apply({ type: 'item', item });
    stream.flush();
    return frames.at(-1);
  };
  const url = 'https://example.invalid/?token=';
  const prefix = '(curl -I ' + url;
  const group = prefix + 'FAKE_DEMO) && echo done';
  const safe = prefix + '***) && echo done';
  const rows = [];
  for (const [id, command, expected, source] of [
    ['array', ['curl', url + '(FAKE_DEMO)', '-I'], 'curl ' + url + '*** -I', 'argv'],
    ['shell', group, safe, 'shell'],
    ['script', ['sh', '-c', group, 'two words'], "sh -c '" + safe + "' 'two words'", 'argv'],
  ]) {
    const frame = push(id, command, 'inProgress');
    assert.equal(frame.activities.at(-1).commandSource, source);
    assert.equal(frame.progress, '正在执行命令 · ' + expected);
    rows.push(structuredClone(row));
    const done = push(id, command);
    assert.equal(done.activities.at(-1).detail, expected);
    assert.equal(done.progress, '执行命令完成 · ' + expected);
    rows.push(structuredClone(row));
  }
  // Even identical displays can change source on the next cumulative update.
  assert.equal(push('same', ['echo', 'done']).activities.at(-1).commandSource, 'argv');
  assert.equal(push('same', 'echo done').activities.at(-1).commandSource, 'shell');
  assert.doesNotMatch(JSON.stringify([frames, rows]), /FAKE_DEMO/);
  let input = structuredClone(rows);
  for (let pass = 0; pass < 2; pass++) {
    await open().save(input);
    assert.deepEqual(input, rows);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), rows);
    input = await open().load();
    assert.deepEqual(input, rows);
  }
});

test('stored URL queries respect argv boundaries only when the command format recorded them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'room-query-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const open = () => new RoomHistory(dir, 'queries');
  const path = join(dir, createHash('sha256').update('queries').digest('hex') + '.json');
  const prefix = 'curl https://example.invalid/?token=';
  const row = (tail, tagged) => ({
    text: 'ok',
    job: {
      question: 'check',
      ...(tagged && { commandFormat: 'quoted-argv' }),
      progress: '正在执行命令 · ' + prefix + tail,
      activities: [{ kind: 'command', detail: prefix + tail }],
    },
  });
  const raw = [row('one FAKE_DEMO -I'), row('*** FAKE_DEMO -I'), row('(FAKE_DEMO) -I', true), row('*** -I', true)];
  const safe = [row('***'), row('***'), row('*** -I', true), row('*** -I', true)];
  await writeFile(path, JSON.stringify(raw));
  const loaded = await open().load();
  assert.deepEqual(loaded, safe);
  for (const rows of [loaded, raw]) {
    await open().save(rows);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), safe);
    assert.deepEqual(await open().load(), safe);
  }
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

test('R4 cumulative URL passwords, shell words and ordinary code survive projection and repeated history cleanup', async (t) => {
  const code = [
    '密码输入框、验证码按钮、design token、口令，design token = color.primary',
    'CSS: .sk-title { color: red; } class="sk-button" sk-ui/src/button.ts',
    'if (token === undefined || token == null) return <TextInput password={false} />;',
    'const token = process.env.SECRET_KEY;',
    'please use Bearer authentication for the next request.',
    'http://localhost:3000?ok / http://[::1]:8000/test',
  ].join('\n');
  assert.equal(publicText(code, true), code);
  assert.equal(publicText(code), code);
  assert.equal(publicText('class="sk-button" sk-ui/src/button.ts', true), 'class="sk-button" sk-ui/src/button.ts');
  assert.equal(publicText('sk-ui/src/sk-R4_VALUE', true), 'sk-ui/src/***');
  assert.equal(publicText('redis://:1234'), 'redis://:***');
  assert.equal(publicText('TOKEN="abc"foo SECRET_KEY="abc". 完成'), 'TOKEN=*** SECRET_KEY="***". 完成');
  assert.equal(publicText('Cookie: session=R4_ONE; sid=R4_SYNTH 完毕'), 'Cookie: ***; sid=*** 完毕');
  const cases = [
    ['SECRET_KEY=', 'R4_SYNTH', '，继续'],
    ['export MY_SECRET_KEY=', 'R4_SYNTH', ' cmd'],
    ['https://alice:', '1234!R4_SYNTH', '@example.invalid/'],
    ['redis://:', 'R4_PARTIAL', '@example.invalid:6379/0'],
    ['https://:', '1234!R4_SYNTH', '@example.invalid/login'],
    ['PASSWORD=', 'prefix&R4_SYNTH', '，继续'],
    ...['pa,R4_SYNTH', 'pa\\ R4_SYNTH', 'pa\\&R4_SYNTH', 'pa"R4_SYNTH"', "pa'R4_SYNTH'"]
      .map((word) => ['\x60export DB_PASSWORD=', word, '\x60。']),
  ];
  const source = [code], expected = [code];
  for (const [prefix, secret, suffix] of cases) {
    const stream = roomStream({}, { id: 'r' }, ({ text, activities }) => {
      assert.equal(text, prefix + '***', prefix);
      // In a shell an unquoted '&' terminates the command.
      if (!prefix.startsWith('\x60') && !secret.includes('&')) assert.equal(activities[0].detail, 'run ' + prefix + '***');
    });
    for (let i = 1; i <= secret.length; i++) {
      const text = prefix + secret.slice(0, i);
      stream.push({ kind: 'message', id: 'm', role: 'assistant', text });
      stream.push({ kind: 'command', id: 'c', status: 'running', command: 'run ' + text });
      stream.flush();
    }
    source.push(prefix + secret + suffix);
    expected.push(prefix + '***' + suffix);
  }
  const text = source.join('\n'), masked = expected.join('\n');
  const assignments = [{ member: 'design', question: text }];
  const reply = finalReply(JSON.stringify({ answer: text, assignments }));
  assert.equal(reply.text, masked);
  assert.equal(reply.assignments[0].question, masked);
  const dir = await mkdtemp(join(tmpdir(), 'room-words-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new RoomHistory(dir, 'words');
  const path = join(dir, createHash('sha256').update('words').digest('hex') + '.json');
  const rows = [{ text, job: { question: text, review: text, assignments } }];
  const verify = ([row]) => {
    const { question, review, assignments } = row.job;
    assert.deepEqual([row.text, question, review, assignments[0].question], Array(4).fill(masked));
  };
  await writeFile(path, JSON.stringify(rows));
  verify(await history.load());
  await history.save(rows);
  verify(JSON.parse(await readFile(path, 'utf8')));
  await history.save(await history.load());
  verify(await history.load());
  assert.equal(rows[0].job.question, text);
});

test('R4 distinguishes assignments from code at every stream boundary and across history projections', async (t) => {
  const plain = [
    '```ts\nfunction parse(token: string) { return token; }\n```',
    'const token = await getAccessToken();',
    'class="sk-loading-indicator-container"',
    'const token = process.env.SECRET_KEY;',
    'if (token === undefined) return;',
    'class="sk-button" .sk-title sk-ui/src/button.ts',
    'if (token==null || DB_PASSWORD==="") return;',
    'token===undefined',
    'token===otherToken',
    'const check = async (token: string) => token;',
    'className="sk-user-profile-2-loading-indicator"',
    'const token: string | undefined = await session.getToken();',
    'function read(token: string, password: Secret) { return token; }',
    'interface Auth { token: string; password: Secret }',
    'let token: string\nconst label = "visible";',
    'const password = form.fields[index].value;',
    'const { token: accessToken } = response;',
    'const token = null;',
    'const styles = "sk-loading-indicator-container";',
    'const a = read(1, 2), token: string = await getAccessToken();',
    'const session = { password: user.password, token: getToken() };',
    'login(user: "Alice", password: getPassword())',
    'token = await getAccessToken();',
    'token = await getAccessToken()',
    'token = getAccessToken()',
    'token = auth.getToken()',
    'const opts = {\n auth: {token: user.token, password: readPassword()}\n};',
    'function f(token: "kind" | "tag") { return token; }',
    '密码输入框、验证码按钮、design token、口令',
  ];
  // The marker is not the oracle. Check even the very first character of
  // each value, including punctuation and an unfinished string literal.
  const values = [
    ['export DB_PASSWORD=', '=R4_LITERAL', '', true],
    ['export DB_PASSWORD=', 'abc]R4_BRACKET', '', true],
    ['```ts\nconst API_KEY: string = "', 'R4_TYPED', '";\n```'],
    ["https://o'brien:", 'R4_URL', '@example.invalid/path', true],
    ['export SECRET_KEY=', 'R4_SAFE', '', true],
    ['https://alice:', '1234!R4_SAFE', '@example.invalid/', true],
    ['DB_PASSWORD=', '=R4_BARE', ' redis://:***@example.invalid', true],
    ['DB_PASSWORD=', '=nullR4_SUFFIX', '', true],
    ['https://example.invalid/?a=1&token=', '=R4_QUERY', '&b=2', true],
    ['export password=', '==R4_MORE', ' run', true],
    ['export ACCESS_TOKEN=', 'a}b,c=R4_TAIL', ' run', true],
    ['readonly DB_PASSWORD=', 'R4_READONLY', '', true],
    ['export X=x DB_PASSWORD=', 'a]R4_SECOND', ' run', true],
    ['(TOKEN=', 'R4_GROUP', ')'],
    ['(Authorization: Bearer ', 'R4_AUTH', ')'],
    ['https://example.invalid:8443，TOKEN=', 'R4_NEAR', '。'],
    ["let accessToken: Token | undefined = '", 'R4_OTHER', "';", true],
    ['function f(token: string = "', 'R4_DEFAULT', '") {}', true],
    ['class Config { API_KEY: string = "', 'R4_FIELD', '"; }', true],
    ['const apiKey: string = /* literal */ "', 'R4_COMMENT', '";', true],
    ['const SECRET_KEY: Readonly<Box<string>> = "', 'R4_ESC\\"APED', '" as const;'],
    ['const token = `', 'first\nR4_LINE', '`;'],
    ["https://user+o'neil:", '4!R4_ALT', '@example.invalid/path', true],
    ['https://token:', 'R4_NAMED', '@example.invalid/', true],
  ];
  // Compare complete snapshots too. In particular a later comma, '=', or
  // closing delimiter must never bring part of a previously hidden value back.
  const boundaries = [
    ['const API_KEY = ("', 'R4_GROUPED', '");'],
    ['login(user: "Alice", password: "', 'R4_PARAM', '")'],
    ['const username = "Alice", API_KEY: string = "', 'R4_TYPED2', '";'],
    ['export X=x DB_PASSWORD=', 'abc,user=R4_PAIR', ''],
    ['let token; token = await getAccessToken();', '', ''],
    ['const session = { token: getAccessToken() };', '', ''],
    ['const apiKey = (( /* value */ "', 'R4_ESCAPE\\"D', '"));'],
    ['login(password: (\'', 'R4_ARG', '\'), user: "Bob")'],
    ['function f(x = login(password: "', 'R4_NESTED', '")) {}'],
    ['let a = f(1, 2), b = "a,b", token: Box<A, B> = ("', 'R4_TYPED3', '");'],
    ['const { name } = user, API_KEY: string = "', 'R4_MORE', '";'],
    ['const a = create<A,B>(), token: string = "', 'R4_GENERIC', '";'],
    ['const a = x<y, token: string = "', 'R4_COMPARISON', '";'],
    ['class Config { user = getUser(); token: string = "', 'R4_CLASS', '"; }'],
    ['login(user: getUser(a, b), password: "', 'R4_SECOND', '")'],
    ['调用 login(x), password: ', 'R4_TEXT', ' done'],
    ['const session = { token: ("', 'R4_OBJ', '") };'],
    ['export X="a b" Y=x DB_PASSWORD=', 'a,user=R4_LIST', ' Z=ok'],
    ['declare -x X=x ACCESS_TOKEN=', '==abc,user=R4_MORE', ' run'],
    ['User: Alice, password: ', 'R4_PROSE', ' done'],
    ['https://example.invalid/?user.token=', 'R4_QUERY', ''],
    ['DB_PASSWORD = ', 'R4_ENV(7!', ''],
    ['const auth = (token: "auto" | string = "', 'R4_DEFAULT', '") => token;'],
    ['credentials: {password: ', 'R4_YAML!9', ', user: dev}'],
    ['DB_PASSWORD=', 'abc,user=R4_INLINE', ' printenv DB_PASSWORD'],
    ['const parse = (token: "kind" | "tag") => token;', '', ''],
    ['MY_SECRET = ', 'R4_ENV(x)done', ' # note'],
    ['X="a b" DB_PASSWORD=', 'a,user=R4_PAIR', ' Y=kept run'],
    ['run && KEY=x ACCESS_TOKEN=', 'a,b=R4_TAIL', ' next'],
    ['auth: {user: dev, token: ', 'R4_FLOW(test)!', ', id: 9}'],
    ['auth: {user: dev, password: "', 'a,R4_FLOW}!', '"}'],
    ['const f = async (id: number, password: "auto" | string = (\'', 'R4_ARG', '\')) => id;'],
    ['arr.map((token: "kind" | "tag") => token);', '', ''],
    ['const f = (token: "auto" | string = getToken()) => token;', '', ''],
    ['const f = (token: "auto" | string, password: string = "', 'R4_VALUE', '") => token;'],
    ['const f = (token: "a=b" | "c,d") => token;', '', ''],
    ['const f = (input = login(password: "', 'R4_CALL', '")) => input;'],
    ['class Auth { login(token: string = "', 'R4_METHOD', '") { return token; } }'],
    ['class Parser { parse(token: "kind" | "tag") { return token; } }', '', ''],
    ['class A { init() {} async run<T>(x: T, apiKey: "a=b" | string = (\'', 'R4_KEY', '\')) {} }'],
    ['class A { run(token: string = getToken()) { login(password: "', 'R4_CALL', '"); } }'],
    ['const url = "https://example.invalid/?token=', 'R4_KEY', '"; console.log(url);'],
    ['const url = "/api?token=', 'R4_KEY', '".slice(1); next();'],
    ['"/api?token=', 'R4_KEY', '".trim()'],
    ['curl "https://example.invalid/?token=', 'R4_SHELL', '" -I'],
    ['curl "https://example.invalid/?token="', 'R4_SHELL', ' -I'],
    ["request '/api?x=1&password='\"", 'R4_\\"VALUE', '"\'&lang=en#top\' -v'],
    ['request --url="/api?api_key="', 'R4_S\\ P', '"&ok=1" -v'],
    ['request https://example.invalid/?token="', 'R4_QUERY', '"\'&ok=1\' -v'],
    ['request /api?token= -I', '', ''],
    ["fetch('/api?x=1&access_token=", "a\\'R4_URL", "&ok=1#top'); next();"],
    ['const url = \x60https://example.invalid/?password=', 'R4_URL', '#keep\x60; next();'],
    ['示例 credentials: {password: ', 'R4_INLINE', ', user: dev}'],
    ['示例 \x60DB_PASSWORD=', 'abc,user=R4_INLINE', ' printenv DB_PASSWORD\x60'],
    ['示例 DB_PASSWORD=', 'abc,user=R4_INLINE', ' printenv DB_PASSWORD'],
    ['DB_PASSWORD=', 'a"b"]c,user=R4_INLINE', ' printenv DB_PASSWORD'],
    ['auth(API_KEY=', '1234!R4_NUMERIC', ')'],
    ['const token = ', '123', '!;'],
  ];
  const rows = [];
  const safe = [];
  for (const sample of [...values, ...boundaries, ...plain.map((text) => [text, '', ''])]) {
    const exact = boundaries.includes(sample);
    const [prefix, value, suffix, command = exact] = sample;
    const text = prefix + value + suffix;
    const expected = prefix + (value ? '***' : '') + suffix;
    const output = [];
    const stream = roomStream({}, { id: 'r' }, (patch) => output.push(patch));
    for (let i = 1; i <= text.length; i++) {
      const part = text.slice(0, i);
      stream.push({ kind: 'message', id: 'm', role: 'assistant', text: part });
      if (command) stream.push({ kind: 'command', id: 'c', status: 'running', command: part });
      stream.flush();
      const patch = output.at(-1);
      if (exact) {
        const visible = i <= prefix.length ? part : prefix + '***' + part.slice(prefix.length + value.length);
        assert.equal(publicText(part, true), visible, part);
        // A possible delegation envelope is held back starting at its first brace.
        const held = /\{\s*$/.test(visible);
        assert.equal(patch.text, held ? visible.slice(0, visible.lastIndexOf('{')).trimEnd() : visible, part);
        assert.equal(patch.activities[0].detail, visible.trimEnd(), part);
        assert.equal(patch.progress, held ? '正在整理分工方案' : '正在执行命令 · ' + visible.trimEnd(), part);
      } else if (i > prefix.length && i <= prefix.length + value.length) {
        assert.equal(patch.text, prefix + '***', part);
        if (command) {
          assert.equal(patch.activities[0].detail, prefix + '***', part);
          assert.equal(patch.progress, '正在执行命令 · ' + prefix + '***', part);
        }
      }
    }
    assert.doesNotMatch(JSON.stringify(output), /R4_/);
    assert.equal(publicText(text, true), expected);
    assert.equal(publicText(text), expected);
    assert.equal(publicText(expected), expected);
    if (command) assert.equal(redactCommand(redactCommand(text)), expected);
    const row = (s) => ({ text: s, job: { question: s, review: s, assignments: [{ member: 'design', question: s }] } });
    const original = row(text);
    assert.deepEqual(publicMessage(original), row(expected));
    assert.deepEqual(original, row(text));
    assert.equal(finalReply(text).text, expected);
    assert.deepEqual(finalReply(JSON.stringify({ answer: text, assignments: original.job.assignments })), {
      text: expected, assignments: row(expected).job.assignments,
    });
    rows.push(original);
    safe.push(row(expected));
  }
  const dir = await mkdtemp(join(tmpdir(), 'room-typed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new RoomHistory(dir, 'typed');
  const path = join(dir, createHash('sha256').update('typed').digest('hex') + '.json');
  const original = structuredClone(rows);
  await writeFile(path, JSON.stringify(rows));
  assert.deepEqual(await history.load(), safe);
  await history.save(rows);
  assert.deepEqual(rows, original);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), safe);
    const reopened = await new RoomHistory(dir, 'typed').load();
    assert.deepEqual(reopened, safe);
    await history.save(reopened);
  }
});

test('R4 keeps a query value masked across quote transitions in one shell argument', () => {
  const prefix = 'request "/api?token=';
  let raw = prefix;
  for (const [chunk, visible] of [
    ['A', '***'],
    ['"B', '***"'],
    ["'C D", '***"\''],
    ["'E\\", '***"\'\''],
    ['&ok=1 -v', '***"\'\'\\&ok=1 -v'],
  ]) {
    raw += chunk;
    assert.equal(publicText(raw, true), prefix + visible);
    assert.equal(redactCommand(raw, false, true), prefix + visible);
    assert.equal(finalReply(raw).text, prefix + visible);
  }
});

test('R4 respects the active fence while a configuration scalar or typed default is incomplete', () => {
  const cases = [
    ['dotenv', 'DB_PASSWORD = ', 'R4_ENV(x) a,b=c', ' # note'],
    ['env', 'clientSecret = ', 'getToken();', ''],
    ['dotenv', 'API_KEY="', 'R4_(a,b)# x', '" # note'],
    ['yaml', 'account: {user: dev, token: ', 'R4_F(1) z', ', id: 1}'],
    ['yml', "password: '", "a''R4_VALUE", "' # note"],
    ['bash', 'X=x DB_PASSWORD=', 'abc,user=R4_INLINE', ' printenv DB_PASSWORD'],
    ['sh', 'DB_PASSWORD=', 'a,b=R4_TAIL', ' run'],
    ['sh', 'curl "https://example.invalid/?token="', 'R4_SHELL', ' -I'],
    ['zsh', "url='/api?token='", 'R4_URL', "'&ok=1' run"],
    ['ts', 'const url = "/api?token=', 'R4_KEY', '".slice(1); next();'],
    ['ts', 'const f = (token: "kind" | string = "', 'R4_DEFAULT', '") => token;'],
    ['ts', 'const g = (token: "kind" |\n string = "', 'R4_MULTILINE', '") => token;'],
  ];
  let finished = '';
  let safe = '';
  for (const [lang, key, value, suffix] of cases) {
    const prefix = '\x60\x60\x60' + lang + '\n' + key;
    const tail = suffix + '\n\x60\x60\x60\n';
    const frames = [];
    const stream = roomStream({}, { id: 'row' }, (patch) => frames.push(patch));
    for (let i = 1; i <= value.length + tail.length; i++) {
      const part = prefix + (value + tail).slice(0, i);
      // A trailing space on a plain scalar or one apparent closing quote is
      // still punctuation until more input extends the value.
      const boundary = i <= value.length && ((key.endsWith(' ') && part.endsWith(' ')) ||
        (lang === 'yml' && value.slice(i - 1, i + 1) === "''"));
      const suffix = boundary ? part.at(-1) : tail.slice(0, Math.max(0, i - value.length));
      const expected = prefix + '***' + suffix;
      assert.equal(publicText(finished + part, true), safe + expected, part);
      assert.equal(redactCommand(part, false, true), expected.trim().replace(/\s+/g, ' '), part);
      stream.push({ kind: 'message', id: 'm', role: 'assistant', text: finished + part });
      stream.flush();
      // The delegation filter holds a partial closing fence.
      assert.equal(frames.at(-1).text, safe + expected.replace(/\n\x60{1,3}\n?$/, ''), part);
    }
    assert.doesNotMatch(JSON.stringify(frames), /R4_/);
    finished += prefix + value + tail;
    safe += prefix + '***' + tail;
    assert.equal(finalReply(finished).text, safe);
    assert.equal(publicText(safe), safe);
  }
});

test('R4 conversation masks cumulative values, never keywords, code layout or the execution input', async (t) => {
  const intro = '密码输入框、验证码按钮、design token、口令、API_KEY 和 Bearer 认证\n';
  const code = '```ts\n  const token = getDesignToken();\n' + '    render();\n'.repeat(32) + '```';
  const prose = intro + 'design token: primary，访问 http://localhost:3000?ok 或 "http://127.0.0.1:8000"。\n' + code;
  assert.equal(publicText(prose), prose);
  assert.equal(finalReply(prose).text, prose);
  for (const [prefix, value, suffix] of [
    ['API_KEY=', 'R4_VALUE', '，继续'],
    ['`ACCESS_TOKEN=', 'R4_VALUE', '`。'],
    ['"password": "', 'R4_VALUE with spaces', '", "ok": true'],
    ['Authorization: Bearer ', 'R4_VALUE', '\n下一行'],
    ['Authorization: Basic ', 'R4_VALUE==', '。'],
    ['https://alice:', 'R4_VALUE', '@example.invalid:7000/test'],
    ['postgres://alice:', 'R4_VALUE', '@example.invalid:5432/test'],
    ['', 'sk-R4_VALUE', '。'],
    ['', 'ghp_R4_VALUE', ' 继续'],
  ]) {
    const stream = roomStream({}, { id: 'r' }, ({ text }) => {
      assert.doesNotMatch(text, /R4_|with spaces/);
      assert.ok(text.startsWith(intro));
    });
    for (let length = 1; length <= value.length; length++) {
      stream.push({ id: 'r', kind: 'message', role: 'assistant', text: intro + prefix + value.slice(0, length) });
      stream.flush();
    }
    const raw = intro + prefix + value + suffix;
    assert.equal(finalReply(raw).text, intro + prefix + '***' + suffix);
    assert.equal(publicText(publicText(raw)), publicText(raw));
  }
  const text = '验证码按钮 TOKEN=R4_VALUE 和密码框';
  const answer = JSON.stringify({ answer: text, assignments: [{ member: 'design', task: text }] });
  const result = finalReply(answer);
  assert.equal(result.text, '验证码按钮 TOKEN=*** 和密码框');
  assert.equal(result.assignments[0].question, result.text);
  const dir = await mkdtemp(join(tmpdir(), 'room-r4-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = new RoomHistory(dir, 'workspace');
  const rows = [{ text, job: { question: text, review: text, assignments: [{ member: 'design', question: text }] } }];
  const file = join(dir, createHash('sha256').update('workspace').digest('hex') + '.json');
  await writeFile(file, JSON.stringify(rows));
  const old = await history.load();
  assert.doesNotMatch(JSON.stringify(old), /R4_VALUE/);
  await history.save(rows);
  assert.equal(rows[0].job.assignments[0].question, text);
  assert.equal(rows[0].job.question, text);
  assert.doesNotMatch(await readFile(file, 'utf8'), /R4_VALUE/);
  await history.save(await history.load());
  assert.deepEqual(await history.load(), old);
  assert.equal(old[0].job.review, result.text);
});
