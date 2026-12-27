import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { WorkspaceWriteMutex } from '../dist-electron/agent-runtime/workspace-write-mutex.js';
import * as room from '../dist-electron/artifact-host/room-turn.js';
test('Git ready direct and room writers contend in both orders', async () => {
  const source = readFileSync('electron/main.ts', 'utf8');
  assert.doesNotMatch(
    source.slice(
      source.indexOf('beginDirectFolderTurn:'),
      source.indexOf('launch: (sessionId, cwd, events, options)'),
    ),
    /gitState === 'ready'/,
  );
  for (const pair of [
    ['room', 'direct'],
    ['direct', 'room'],
  ]) {
    const mutex = new WorkspaceWriteMutex();
    const lock = room.acquireWriter(mutex, process.cwd(), pair[0], pair[0]);
    assert.throws(() => room.acquireWriter(mutex, process.cwd() + '/.', pair[1], pair[1]));
    lock.release();
    room.acquireWriter(mutex, process.cwd(), pair[1], pair[1]).release();
  }
});
test('memory and IPC image budget matches durable history', () => {
  // A valid RGBA PNG large enough to exercise the history budget.
  const chunk = (type, data) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4);
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const data = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000190000001b60806000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.alloc((400 * 4 + 1) * 438), { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const screenshot = {
    width: 400, height: 438, mime: 'image/png',
    dataUrl: 'data:image/png;base64,' + data.toString('base64'),
    sha256: createHash('sha256').update(data).digest('hex'),
  };
  const rows = Array.from({ length: 100 }, (_, i) => ({
    text: 'a',
    packet: {
      artifact: { kind: i % 2 ? 'web-static' : 'native-window' },
      selection: { type: i % 2 ? 'dom-area' : 'image-rect' },
      privacy: { verified: i % 2 === 0 },
      screenshot,
    },
  }));
  room.trimHistory(rows);
  assert.ok(JSON.stringify(rows).length < 8 * 1024 * 1024 + 50000);
  assert.ok(rows.at(-1).packet.screenshot);
  assert.ok(rows.at(-2).packet.screenshot);
  assert.ok(!rows[0].packet.screenshot);
  assert.ok(!rows[1].packet.screenshot);
});
test('room policy defaults to read-only and respects live ceiling', async () => {
  const policies = [];
  const agents = {
    createReady: async (o) => {
      policies.push(o.policy);
      throw Error('probe');
    },
  };
  await assert.rejects(room.roomTurn(agents, '/', 'main', [], async () => {}, new AbortController().signal));
  assert.deepEqual(policies, ['read-only']);
});

test('routing distinguishes quotes, ambiguous names and natural stop', async () => {
  const { route, isStop } = await import('../dist-electron/artifact-host/room-routing.js');
  const roster = Object.fromEntries(room.members.map((m) => [m.id, { ...m, aliases: [] }]));
  for (const text of ['@未知 修改', '＠设计和开发 改', '设计、开发 检查'])
    assert.throws(() => route(roster, text));
  assert.equal(route(roster, '请开发检查')[0].member.id, 'dev');
  assert.equal(route(roster, '“设计检查”是标题')[0].member.id, 'main');
  assert.equal(isStop(route(roster, '＠主助手，请停止任务')[0].question), true);
});

test('ignore classes, nested globs and escaped literals protect files and malformed input fails closed', async (t) => {
  const { workspaceIgnore } = await import('../dist-electron/snapshots/ignore-rules.js');
  const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises');
  const root = await mkdtemp('/tmp/ignore-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root + '/sub');
  await writeFile(
    root + '/.gitignore',
    String.raw`private[0-9].json
\#draft
\!name
a\*b
!dist/
!credentials*
`,
  );
  await writeFile(root + '/sub/.ahaignore', '**/abc[!2].md\n');
  const check = await workspaceIgnore(root);
  for (const path of [
    'private7.json',
    '#draft',
    '!name',
    'a*b',
    'sub/abc3.md',
    'sub/more/abc1.md',
    'dist/out',
    'credentials',
    '~$a.docx',
  ])
    assert.ok(await check(path, false), path);
  for (const path of ['privateA.json', 'sub/abc2.md', 'axb'])
    assert.equal(await check(path, false), false, path);
  await writeFile(root + '/.gitignore', 'file[0-9');
  await assert.rejects(workspaceIgnore(root));
});

test('workstream owner and initial ceiling survive switching and validation awaits', async () => {
  let active = { id: 'a', readOnly: true };
  const bind = () => room.bindRoomPolicy(() => active);
  const first = bind();
  active = { id: 'b', readOnly: false };
  assert.ok(first());
  assert.equal(first.owns(), false);
  const second = bind();
  assert.equal(second(), false);
  assert.equal(second.owns(), true);
  active = { id: 'c', readOnly: false };
  assert.ok(second());
  let sent = 0;
  const agents = {
    createReady: async () => ({ id: 'session', policy: 'workspace-write', permission: { readOnly: false } }),
    send: async () => {
      sent++;
      throw Error();
    },
    close: async () => {},
  };
  active = { id: 'b', readOnly: false };
  await assert.rejects(
    room.roomTurn(
      agents,
      '/',
      'main',
      [{ text: 'task' }],
      async () => {},
      new AbortController().signal,
      new Set(),
      second,
      async () => {
        active = { id: 'c', readOnly: false };
        return true;
      },
    ),
  );
  assert.equal(sent, 0);
});

test('parent and child contend both ways while siblings stay independent', async (t) => {
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const root = await mkdtemp('/tmp/overlap-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root + '/src');
  await mkdir(root + '/other');
  for (const [a, b] of [
    [root, root + '/src'],
    [root + '/src', root],
  ]) {
    const mutex = new WorkspaceWriteMutex();
    const held = room.acquireWriter(mutex, a, 'room', 'room');
    await assert.rejects(mutex.snapshotExclusive(b, async () => {}));
    if (a !== root) await mutex.snapshotExclusive(root + '/other', async () => {});
    held.release();
    await mutex.snapshotExclusive(b, async () =>
      assert.throws(() => room.acquireWriter(mutex, a, 'direct', 'direct')),
    );
  }
});

test('direct snapshot scope is the selected directory, even under a Git root', async (t) => {
  const { mkdtemp, mkdir, rm, writeFile, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openProfile } = await import('../dist-electron/persistence/sqlite/client.js');
  const { WorkspaceSnapshotManager } = await import('../dist-electron/snapshots/snapshot-manager.js');
  const { inspectWorkspaceDirectory } = await import('../dist-electron/git/workspace-inspect.js');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'subgit-'))),
    root = join(dir, 'repo'),
    cwd = join(root, 'src');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'a'), 'a');
  await writeFile(join(root, 'outside'), 'b');
  const db = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const manager = new WorkspaceSnapshotManager(db.appState, join(dir, 'store'));
  const git = await inspectWorkspaceDirectory(cwd, {
    gitPath: '/fixture/git',
    runGit: async (args) => ({
      exitCode: 0,
      stdout: args.includes('--show-toplevel')
        ? [root, root + '/.git', root + '/.git'].join('\n')
        : 'refs/heads/main',
      stderr: '',
    }),
  });
  assert.equal(git.rootPath, root);
  assert.equal(git.gitState, 'ready');
  const mutex = new WorkspaceWriteMutex();
  const lease = await room.directSnapshotTurn(manager, mutex, cwd, 'session', 'turn');
  await assert.rejects(mutex.snapshotExclusive(root, async () => {}));
  await writeFile(join(cwd, 'b'), 'more');
  await lease.finish();
  const list = await manager.list(cwd);
  assert.equal(list.snapshots.length, 2);
  for (const row of list.snapshots) {
    const files = await manager.openSnapshotFiles(cwd, row.snapshotId);
    assert.ok(Object.keys(files.entries).every((f) => ['a', 'b'].includes(f)));
  }
  assert.equal((await manager.list(root)).snapshots.length, 0);
});

test('production room policy grants only canonical owned roots and descendants, never their parent or a prefix sibling', async (t) => {
  const { mkdtemp, mkdir, rm, symlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { bindArtifactPolicy } = await import('../dist-electron/artifact-host/room-authority.js');
  const dir = await mkdtemp(join(tmpdir(), 'authority-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'src'),
    child = join(root, 'child'),
    other = join(dir, 'src2');
  await mkdir(child, { recursive: true });
  await mkdir(other);
  await symlink(other, join(root, 'escape'), 'junction');
  await symlink(child, join(dir, 'inside'), 'junction');
  let active = 'one',
    generation = 0,
    readOnly = false;
  const scopes = [
    { id: 'one', roots: [root] },
    { id: 'two', roots: [other] },
  ];
  const policy = (cwd) =>
    bindArtifactPolicy(
      cwd,
      () => ({ active, generation, scopes }),
      () => readOnly,
    );
  assert.equal(policy(root)(), false);
  assert.equal(policy(child)(), false);
  assert.equal(policy(child).canPreviewBuild(),false);
  assert.equal(policy(root).canPreviewBuild(),true);
  assert.equal(policy(join(dir, 'inside'))(), false);
  for (const p of [dir, other, join(root, 'escape')]) assert.equal(policy(p)(), true);
  const opened = policy(child);
  readOnly = true;
  assert.ok(opened());
  const capped = policy(child);
  readOnly = false;
  assert.ok(capped());
  active = 'two';
  generation++;
  assert.equal(opened.owns(), false);
  assert.ok(opened());
  active = 'one';
  generation++;
  assert.ok(opened());
  const live = policy(child);
  scopes[1].roots.push(child);
  assert.ok(live());
  scopes[1].roots.pop();
  scopes[0].roots = [];
  assert.ok(live());
});
