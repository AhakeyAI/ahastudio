import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { createProfileBackup, verifyBackup } from '../dist-electron/persistence/profile-backup.js';
import { MarkupDeliveries, decodeMarkup, reconcileMarkup, webImages } from '../dist-electron/browser/markup.js';

async function load(name) {
  const src = readFileSync(new URL('../src/lib/' + name + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
}
const sessionId = 'agent-session-' + randomUUID();
const image = () => ({
  id: randomUUID(),
  sessionId,
  source: 'https://example.org',
  capturedAt: Date.now(),
  dataUrl:
    'data:image/png;base64,' + readFileSync(new URL('../public/icon-96.png', import.meta.url)).toString('base64'),
});
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-markup-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
test('reverse drag, empty selection, out-of-bounds and rounding inside the crop', async () => {
  const { cropFromDrag, cropPixels } = await load('markup/crop');
  const css = { x: 1, y: 3, width: 10, height: 10 };
  assert.deepEqual(cropPixels(css, 100, 100, 150, 150), { x: 2, y: 5, width: 14, height: 14 });
  assert.deepEqual(cropPixels(css, 100, 100, 125, 125), { x: 2, y: 4, width: 11, height: 12 });
  assert.throws(() => cropPixels({ ...css, width: 0 }, 100, 100, 150, 150));
  assert.deepEqual(cropFromDrag({ x: 120, y: 70.2 }, { x: -4, y: 5.1 }, 100, 80), {
    x: 0,
    y: 6,
    width: 100,
    height: 64,
  });
  assert.equal(cropFromDrag({ x: 5, y: 6 }, { x: 5, y: 7 }, 100, 80), null);
  assert.equal(cropFromDrag({ x: -7, y: 6 }, { x: -2, y: 5 }, 100, 80), null);
});
test('session drafts stay distinct, late subscribers see one copy, removals are scoped', async () => {
  const { webImageDrafts: d } = await load('web-image-drafts');
  const a = image(),
    b = { ...image(), sessionId: 'b' };
  d.append(sessionId, [a]);
  d.append(sessionId, [a]);
  d.append('b', [b]);
  const slot = d.reserve('pending');
  assert.throws(() => d.append('pending', [{ ...image(), sessionId: 'pending' }]), /正在取回/);
  assert.throws(() => d.reserve('pending'), /正在取回/);
  slot.release();
  assert.deepEqual(d.get(sessionId), [a]);
  assert.throws(() => d.append('wrong', [a]));
  let notified = 0;
  const off = d.subscribe(() => notified++);
  d.remove(sessionId, [a.id]);
  off();
  assert.equal(notified, 1);
  assert.equal(d.get(sessionId).length, 0);
  assert.deepEqual(d.get('b'), [b]);
  d.drop('b');
  assert.equal(d.get('b').length, 0);
});
test('only PNG, origin-only provenance and a bounded batch are admitted', () => {
  assert.throws(() => decodeMarkup('data:image/png;base64,broken'));
  for (const source of ['file:///tmp/n', 'https://example.org/?private', 'https://user:pw@example.org']) {
    assert.equal(webImages.safeParse([{ ...image(), source }]).success, false);
  }
  assert.equal(webImages.safeParse(Array.from({ length: 7 }, image)).success, false);
});
test('reject wrong target and duplicate submit, roll back definite refusals, do not replay unknown', async (t) => {
  const dir = join(temp(t), sessionId);
  const m = new MarkupDeliveries();
  const a = image();
  let calls = 0;
  await assert.rejects(
    m.submit('b', dir, [a], async () => {
      calls++;
      return { ok: true };
    }),
  );
  await assert.rejects(
    m.submit(sessionId, dir, [a], async () => ({ ok: false, error: 'refused' })),
    /refused/,
  );
  assert.equal(existsSync(join(dir, 'web-' + a.id + '.png')), false);
  const send = async () => {
    calls++;
    return { ok: false, unknown: true };
  };
  await assert.rejects(m.submit(sessionId, dir, [a], send), /未知/);
  await assert.rejects(m.submit(sessionId, dir, [a], send), /已提交/);
  assert.equal(calls, 1);
});
test('preflight before unqueue: insufficient space and changed files preserve all originals', async (t) => {
  const dir = join(temp(t), sessionId),
    m = new MarkupDeliveries();
  let files, saved;
  const a = image(),
    b = image();
  await m.submit(sessionId, dir, [a, b], async (items, refs) => {
    files = items;
    saved = refs;
    return { ok: true, queued: true };
  });
  assert.throws(() => m.prepareTake(sessionId, dir, files, false, 1, saved), /空间不足/);
  assert.ok(files.every((f) => existsSync(f.path)));
  writeFileSync(files[1].path, 'modified');
  assert.throws(() => m.prepareTake(sessionId, dir, files, false, undefined, saved), /变化/);
  assert.ok(files.every((f) => existsSync(f.path)));
  const discard = m.prepareTake(sessionId, dir, files, true, undefined, saved);
  assert.ok(files.every((f) => existsSync(f.path)));
  assert.deepEqual(discard(), { attachments: [] });
  assert.ok(files.every((f) => !existsSync(f.path)));
});
test('snapshot during promotion skips uncommitted markup, preserves ordinary files and committed markup; restart removes only orphans', async (t) => {
  const root = temp(t),
    profileRoot = join(root, 'profile'),
    attachments = join(profileRoot, 'attachments'),
    dir = join(attachments, sessionId);
  const profile = await openProfile(profileRoot);
  const journal = new TimelineJournal({ port: profile.history });
  try {
    const m = new MarkupDeliveries(),
      a = image(),
      b = image();
    const record = {
      id: sessionId,
      kind: 'direct',
      workstreamId: null,
      agentId: null,
      swarmId: null,
      cliId: 'codex',
      providerThreadId: null,
      createdAt: 1,
      updatedAt: 1,
      payload: null,
    };
    journal.session(record);
    await journal.flush();
    const backup = async () => {
      const gen = await createProfileBackup(profile, { profileRoot, backupsRoot: join(root, 'backups') });
      await verifyBackup(gen.dir);
      return gen.manifest.assets.map((i) => i.path);
    };
    const name = 'web-' + a.id + '.png',
      orphan = 'web-' + b.id + '.png';
    await m.submit(sessionId, dir, [a], async () => {
      writeFileSync(join(dir, 'ordinary.png'), 'keep');
      assert.deepEqual(await backup(), ['attachments/' + sessionId + '/ordinary.png']);
      journal.claim({ path: sessionId + '/' + name, sessionId, turnKey: 'p2', at: Date.now() });
      await journal.flush();
      return { ok: true };
    });
    let refs;
    await m.submit(sessionId, dir, [b], async (_, images) => {
      refs = images;
      return { ok: true, queued: true };
    });
    const assets = await backup();
    assert.ok(assets.includes('attachments/' + sessionId + '/' + name));
    assert.ok(!assets.includes('attachments/' + sessionId + '/' + orphan));
    journal.session({ ...record, updatedAt: 2, payload: { markupRecovery: [{ markupRefs: refs }] } });
    await journal.flush();
    assert.ok((await backup()).includes('attachments/' + sessionId + '/' + orphan));
    await reconcileMarkup(attachments, profile.history, new Set([sessionId + '/' + orphan]));
    assert.ok(existsSync(join(dir, orphan)));
    const restored = new MarkupDeliveries();
    restored.remember(refs);
    const take = restored.prepareTake(sessionId, dir, [{ type: 'localImage', path: join(dir, orphan) }],false,undefined,refs);
    assert.equal(typeof take, 'function');
    journal.session({ ...record, updatedAt: 3, payload: {} });
    await journal.flush();
    await reconcileMarkup(attachments, profile.history);
    assert.ok(existsSync(join(dir, name)) && existsSync(join(dir, 'ordinary.png')));
    assert.equal(existsSync(join(dir, orphan)), false);
  } finally {
    await journal.close();
    await profile.close();
  }
});
