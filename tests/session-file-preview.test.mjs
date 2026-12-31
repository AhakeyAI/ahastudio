// Files named in a conversation open in the right panel: which directory a path is read under, the
// line a log row points at, and what still goes to the system instead.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = async (contents) => {
  const out = await build({
    stdin: { contents, resolveDir: new URL('..', import.meta.url).pathname.replace(/^\/(?=[A-Z]:)/i, ''), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'node', external: ['react'],
  });
  return out.outputFiles[0].text;
};
const load = async (contents) => import(`data:text/javascript;base64,${Buffer.from((await bundle(contents)).replaceAll('"react"', JSON.stringify(import.meta.resolve('react')))).toString('base64')}`);
const { locateSessionFile, onOpenFilePreview, openSessionFile, describeExploreLine } = await load(`
  export * from './src/lib/session-file-preview.ts';
  export { openSessionFile } from './src/components/agent-session/session-context.ts';
  export { describeExploreLine } from './src/lib/session-work-log-model.ts';
`);

test('a path is read under the conversation directory, or under its own folder when it lies outside', () => {
  const wt = 'C:\\repo.aha-worktrees\\fixer';
  const inside = { rootPath: wt, relativePath: 'src/a.ts' };
  for (const path of ['src/a.ts', '.\\src\\a.ts', 'src/x/../a.ts', 'c:\\Repo.aha-worktrees\\FIXER\\src\\a.ts', '/C:/repo.aha-worktrees/fixer/src/a.ts', '/c/repo.aha-worktrees/fixer/src/a.ts']) {
    assert.deepEqual(locateSessionFile(path, wt), inside, path);
  }
  // A sibling whose name only starts the same is outside.
  assert.deepEqual(locateSessionFile('C:/repo.aha-worktrees/fixer-2/a.ts', wt), { rootPath: 'C:/repo.aha-worktrees/fixer-2', relativePath: 'a.ts' });
  assert.deepEqual(locateSessionFile('../../repo/a.ts', wt), { rootPath: 'C:/repo', relativePath: 'a.ts' });
  assert.deepEqual(locateSessionFile('C:\\a.ts', null), { rootPath: 'C:/', relativePath: 'a.ts' });
  assert.deepEqual(locateSessionFile('/home/me/repo/src/a.ts', '/home/me/repo'), { rootPath: '/home/me/repo', relativePath: 'src/a.ts' });
  assert.deepEqual(locateSessionFile('/etc/hosts', '/home/me/repo'), { rootPath: '/etc', relativePath: 'hosts' });
  assert.deepEqual(locateSessionFile('/home/me/Repo/a.ts', '/home/me/repo'), { rootPath: '/home/me/Repo', relativePath: 'a.ts' }, 'case matters outside Windows');
  for (const path of ['', 'https://example.com/a.ts', 'file:///C:/repo/a.ts', '~/notes.md', '\\\\server\\share\\a.ts', '.', wt]) {
    assert.equal(locateSessionFile(path, wt), null, path);
  }
  assert.equal(locateSessionFile('src/a.ts', null), null);
});

test('a read row points at the first line that was read', () => {
  const tool = (args) => ({ id: 't', kind: 'tool_call', toolType: 'tool', server: null, tool: 'Read', args: JSON.stringify(args), output: '', error: null, status: 'completed', startedAt: 1, completedAt: 2 });
  const command = (text) => ({ id: 'c', kind: 'command', command: text, cwd: null, output: '', exitCode: 0, status: 'completed', startedAt: 1, completedAt: 2 });
  const line = (item) => describeExploreLine(item, '/repo').openLine;
  assert.equal(line(tool({ Path: '/repo/a.ts', StartLine: 200, EndLine: 400 })), 200);
  assert.equal(line(tool({ file_path: '/repo/a.ts', offset: 120, limit: 40 })), 120);
  assert.equal(line(command("sed -n '200,260p' src/a.ts")), 200);
  assert.equal(line(command('sed -n 7p src/a.ts')), 7);
  for (const item of [tool({ file_path: '/repo/a.ts' }), tool({ file_path: '/repo/a.ts', offset: -20 }), command('cat src/200,260p.ts')]) assert.equal(line(item), undefined);
});

test('text files go to the panel; everything else, Ctrl + click and an absent panel go to the system', async (t) => {
  const target = new EventTarget();
  const opened = [];
  const notices = [];
  const reads = [];
  const results = {
    'a.ts': { ok: true, binary: false }, 'slow.ts': { ok: true, binary: false }, 'logo.png': { ok: true, binary: true }, 'gone.ts': { ok: false, error: 'ENOENT' },
  };
  let releaseSlow;
  globalThis.window = Object.assign(target, { vibeMeet: {
    workspaceFs: { readFile: async (input) => {
      reads.push(input);
      if (input.filePath === 'slow.ts') await new Promise((resolve) => { releaseSlow = resolve; });
      return results[input.filePath];
    } },
    shellPty: { openLink: async (input) => { opened.push(input); return input.target === 'gone.ts' ? { ok: false, error: '目标文件或目录不存在' } : { ok: true }; } },
  } });
  t.after(() => { delete globalThis.window; });
  const session = { cwd: '/wt', appearance: 'light', onNotify: (m) => notices.push(m) };

  await openSessionFile('a.ts', session, { line: 9 });
  assert.deepEqual(opened.splice(0), [{ target: 'a.ts', cwd: '/wt' }], 'nobody listens: the system opens it');

  const shown = [];
  const off = onOpenFilePreview((detail) => shown.push(detail));
  await openSessionFile('a.ts', session, { line: 9 });
  assert.deepEqual(shown.splice(0), [{ rootPath: '/wt', relativePath: 'a.ts', line: 9 }]);
  assert.deepEqual(opened, []);

  await openSessionFile('a.ts', session, { external: true });
  await openSessionFile('logo.png', session);
  await openSessionFile('https://example.com/', session);
  await openSessionFile('gone.ts', session);
  assert.deepEqual(opened.splice(0).map((one) => one.target), ['a.ts', 'logo.png', 'https://example.com/', 'gone.ts']);
  assert.deepEqual(notices, ['目标文件或目录不存在']);
  assert.deepEqual(shown, []);

  const slow = openSessionFile('slow.ts', session);
  await openSessionFile('a.ts', session);
  releaseSlow();
  await slow;
  assert.deepEqual(shown.map((one) => one.relativePath), ['a.ts'], 'the file clicked last stays');
  assert.deepEqual(opened, []);
  off();
});

test('every file link of a conversation takes this path', async () => {
  for (const file of ['agent-session/SessionWorkLog.tsx', 'workstream/WorkstreamTaskToolCard.tsx']) {
    const source = await readFile(new URL(`../src/components/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /openSessionTarget/, file);
  }
});
