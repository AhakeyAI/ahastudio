import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertDocument } from '../dist-electron/artifacts/office/high-fidelity-converter.js';

test(
  'isolated conversion, cache, fallback, process group timeout and cancellation',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'convert-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const cache = join(root, 'cache'),
      workspace = join(root, 'workspace');
    await mkdir(workspace);
    const signal = new AbortController();
    const run = (name, tool, timeout) =>
      convertDocument(Buffer.from(name), 'docx', cache, signal.signal, [tool], timeout);
    const tool = { engine: 'soffice', path: join(root, 'fake') };
    assert.equal((await run('missing', tool)).engine, 'none');
    const mock = (body) => writeFile(tool.path, '#!/bin/sh\n' + body, { mode: 0o700 });
    await mock('echo "%PDF-1.7" > source.pdf');
    assert.equal((await run('word', tool)).engine, 'soffice');
    assert.equal((await run('word', tool)).engine, 'cache');
    await mock('mkdir source.docx.qlpreview; echo "%PDF-1.7" > source.docx.qlpreview/Preview.pdf');
    assert.equal((await run('quick', { ...tool, engine: 'quicklook' })).engine, 'quicklook');
    await mock('sleep 30 & echo $! > ../pid; wait');
    assert.equal((await run('timeout', tool, 500)).engine, 'none');
    const pid = Number(await readFile(join(cache, 'pid'), 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    signal.abort();
    assert.equal((await run('abort', tool)).engine, 'none');
    assert.deepEqual(await readdir(workspace), []);
    assert.ok(!(await readdir(cache)).some((f) => f.startsWith('job-')));
  },
);
