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
import { parseReply, roomStream } from '../dist-electron/artifact-host/room-stream.js';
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
  screenshot: screenshot(png),
  excerpts: [],
};

test('require intact matching PNGs for every crop and ignore legacy flags on all surfaces', () => {
  for (const kind of ['web-static', 'web-local-server', 'native-window', 'mobile-simulator','image','office-pdf','office-ppt','office-word']) {
    const type = kind.startsWith('web') ? 'dom-area' : kind.startsWith('office-') ? 'doc-page-rect' : 'image-rect';
    const value = { ...packet, artifact: { kind }, selection: { type }, privacy: { verified: true } };
    for (const privacy of [undefined, { verified: false }]) {
      assert.equal(storedCrop({ ...value, privacy }), packet.screenshot);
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
  push('command', { command: 'curl --password FAKE_VALUE', output: 'PRIVATE' });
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
    /公开首行.*curl --password FAKE_VALUE.*src\/a\.ts、b.*lookup · 读取.*核对布局/,
  );
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|base64|rows/);
  push('message', { role: 'assistant', text: 'api_key=FAKE_BODY' });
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
  assert.equal(saved.text, 'api_key=FAKE_BODY');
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
    assert.equal(parseReply(text).text, '建议');
    assert.equal(parseReply(text).assignments[0].member, 'design');
  }
  assert.doesNotMatch(parseReply(json.slice(0, -3)).text, /assignments|member/);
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
  const source = 'const u = "' + url + '(FAKE_DEMO)"; next();';
  assert.equal(codexItemUpdate({ id: 'cmd', type: 'commandExecution', command: source }).command, source);
});

test('stream preserves cumulative literals and code, including previously processed upstream text', () => {
  const frames = [];
  const stream = roomStream({}, { id: 'row' }, frame => frames.push(frame));
  const sample = '验证码 密码 token=FAKE_123\n  const password = "FAKE_LITERAL";\n  Authorization: Basic FAKE_AUTH\n<redacted> ***';
  for (let length = 1; length <= sample.length; length++) {
    const text = sample.slice(0, length);
    stream.push({ id: 'reply', kind: 'message', role: 'assistant', text });
    stream.flush();
    assert.equal(frames.at(-1).text, text);
    assert.equal(parseReply(text).text, text);
  }
  stream.push({ id: 'reply', kind: 'message', role: 'assistant', text: sample.repeat(200) });
  stream.flush();
  assert.equal(frames.at(-1).text, sample.repeat(200).slice(0, 16000));
});

test('mixed command sources preserve the actual timeline projection, excluding private output', () => {
  const job = {};
  const stream = roomStream(job, { id: 'row' }, () => {});
  const timeline = new WorkerTimeline({
    workerHandle: 'test', cliId: 'codex', model: null, readOnly: true,
    redact: value => value.replaceAll('UPSTREAM_ONLY', '<redacted>'),
    onPatch: ({ item }) => { if (item) stream.push(item); },
  });
  timeline.beginTurn({ dispatchId: 'test', prompt: 'check' });
  for (const [id, command, expected] of [
    ['argv', ['curl', '--user', 'demo:one FAKE_DEMO'], "curl --user 'demo:one FAKE_DEMO'"],
    ['shell', '  curl -u \\\n  demo:FAKE_DEMO  ', 'curl -u \\ demo:FAKE_DEMO'],
    ['source', 'echo token=UPSTREAM_ONLY', 'echo token=<redacted>'],
    ['prefix', 'echo token=FAKE', 'echo token=FAKE'],
  ]) {
    const item = codexItemUpdate({ type: 'commandExecution', id, command, status: 'inProgress', aggregatedOutput: 'PRIVATE_OUTPUT' });
    timeline.apply({ type: 'item', item });
    stream.flush();
    assert.equal(job.activities.at(-1).detail, expected);
    assert.equal(job.progress, '正在执行命令 · ' + expected);
    assert.doesNotMatch(JSON.stringify(job), /PRIVATE_OUTPUT|UPSTREAM_ONLY/);
  }
});

test('questions, replies, reviews, assignments, old activity and progress survive repeated load, save and reopen verbatim', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'room-original-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const history = () => new RoomHistory(root, 'sample');
  const file = join(root, createHash('sha256').update('sample').digest('hex') + '.json');
  const value = '验证码 token=FAKE_SAMPLE\n  password: "FAKE_CODE"\n';
  const assignments = [{ member: 'design', question: value }];
  assert.deepEqual(parseReply(JSON.stringify({ answer: value, assignments })), { text: value, assignments });
  const rows = ['curl -u demo:FAKE', 'export TOKEN=***', 'echo <redacted>'].map((detail, i) => ({
    text: value, job: {
      question: value, review: value, assignments, progress: '正在执行命令 · ' + detail,
      ...(i === 1 && { commandFormat: 'quoted-argv' }), activities: [{ kind: 'command', detail }],
    },
  }));
  await writeFile(file, JSON.stringify(rows));
  for (let lap = 0; lap < 2; lap++) {
    const loaded = await history().load();
    assert.deepEqual(loaded, rows);
    await history().save(loaded);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), rows);
  }
});

test('room work steps group reasoning, preserve order, and prefer the last running tool', () => {
  const job = {};
  const stream = roomStream(job, { id: 'row' }, () => {});
  const push = (id, fields, status = 'running') => {
    stream.push({ id, kind: 'reasoning', status, ...fields });
    stream.flush();
    assert.doesNotMatch(JSON.stringify(job), /PRIVATE/);
  };
  push('a', { summary: '  > ## **先检查**\nPRIVATE', text: 'PRIVATE' });
  assert.equal(job.activities[0].detail, '先检查');
  push('b', { summary: '  ', text: '\n  > 1. **再核对**\nPRIVATE' });
  push('c', { text: '' }, 'completed');
  assert.deepEqual(job.activities.map(s => [s.detail, s.status]), [['再核对', 'completed']]);
  push('tool', { kind: 'command', command: '/bin/zsh -lc "npm test"', output: 'PRIVATE' });
  push('tool2', { kind: 'command', command: "bash -c 'cat <<EOF\nPRIVATE\nEOF'" });
  push('d', { summary: '', text: '- __' + '字'.repeat(150) + '__' }, 'completed');
  push('b', { summary: '回填', text: 'PRIVATE' }, 'completed');
  assert.deepEqual(job.activities.map(s => s.detail), ['回填', 'npm test', 'cat <<EOF', '字'.repeat(99) + '…']);
  assert.equal(job.progress, '正在执行命令 · cat <<EOF');
  push('tool2', { kind: 'command', command: 'ok' }, 'completed');
  assert.equal(job.progress, '正在执行命令 · npm test');
  push('m', { kind: 'message', role: 'assistant', text: '{"roomPlan":{"summary":' });
  assert.equal(job.progress, '正在整理编排计划');
});

test('room tool labels project only named scalar arguments from the public timeline', () => {
  const job = {};
  const stream = roomStream(job, { id: 'row' }, () => {});
  const args = JSON.stringify({
    title: '改标题\nPRIVATE', taskId: 'TASK-2', handle: 'dev', status: 'ready',
    file_path: 'src/a.ts', query: '手册', url: 'https://example.org', pattern: 'bar',
    text: 'PRIVATE', content: 'PRIVATE', message: 'PRIVATE', prompt: 'PRIVATE',
  });
  for (const [names, label, detail = ''] of [
    ['CreateTask mcp__aha__CreateTask', '创建任务', '改标题'],
    ['UpdateTask', '更新任务', 'TASK-2 · ready'],
    ['ReadTask ListTasks', '查看任务'],
    ['SpawnAgent', '派发代理', 'dev · TASK-2'],
    ['ListAgents ReadAgentTranscript InspectAgentOutcome', '查看代理进度'],
    ['SendMessage', '向代理发消息'],
    ['StartTaskSwarm swarm post_message read_board', '协调团队协作'],
    ['SpaceDoc', '读写共享文档'],
    ['AskUser', '发起确认'],
    ['RequestAttention', '请求关注'],
    ['GitMergePreview GitMerge GitCleanup', '整合代码变更'],
    ['MemoryGet MemoryWrite', '读写项目记忆'],
    ['Read read read_file', '读取文件', 'src/a.ts'],
    ['Grep grep Glob find', '检索代码', 'bar · src/a.ts'],
    ['ls', '查看目录', 'src/a.ts'],
    ['Edit Write edit write', '修改文件', 'src/a.ts'],
    ['web_search WebSearch', '联网搜索', '手册'],
    ['WebFetch', '抓取网页', 'https://example.org'],
  ]) {
    for (const tool of names.split(' ')) {
      stream.push({ id: tool, kind: 'tool_call', tool, status: 'running', args, output: 'PRIVATE', error: 'PRIVATE' });
      stream.flush();
      assert.equal(job.activities.at(-1).label, label);
      assert.equal(job.activities.at(-1).detail, detail);
      assert.doesNotMatch(JSON.stringify(job), /PRIVATE/);
    }
  }
  for (const args of ['PRIVATE', '{"path":{"body":"PRIVATE"}}', '{"path":"unfinished","text":"PRIVATE"']) {
    stream.push({ id: 'invalid', kind: 'tool_call', tool: 'Read', args });
    stream.flush();
    assert.equal(job.activities.at(-1).detail, '');
  }
  stream.push(codexItemUpdate({ id: 'codex', type: 'webSearch', query: '文档' }));
  stream.flush();
  assert.equal(job.activities.at(-1).detail, '文档');
});
