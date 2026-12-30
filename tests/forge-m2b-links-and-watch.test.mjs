import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ForgeError } from '../dist-electron/forge/forge-types.js';
import { ForgeWatch } from '../dist-electron/forge/forge-watch.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

const REPO = { host: 'github.com', path: 'octo/demo' };
const ref = (number, headBranch = `feat-${number}`) => ({ repo: REPO, number, headRepo: 'octo/demo', headBranch });
const pr = (number, more = {}) => ({
  ...ref(number), title: `PR ${number}`, url: `https://github.com/octo/demo/pull/${number}`, state: 'open', draft: false, headOid: 'a'.repeat(40), baseBranch: 'main',
  checks: { state: 'passing', total: 1, failed: 0, pending: 0 }, reviewDecision: null, unresolvedThreads: 0, unresolvedIncomplete: false, ...more,
});
const PENDING = { checks: { state: 'pending', total: 2, failed: 0, pending: 1 } };
const settle = () => new Promise(resolve => { setImmediate(resolve); });

/** Conversations in three folders: `main` is the main checkout, `wt` a worktree, `shared` a worktree of two. */
function world() {
  const w = {
    now: 0, awake: true, stored: new Map(), pulls: new Map(), branches: new Map(), reads: [], pushed: [], probes: 0,
    sessions: [
      { id: 'main', cwd: 'C:/repo', plain: true }, { id: 'alone', cwd: 'C:/wt', plain: true },
      { id: 'one', cwd: 'C:/shared', plain: true }, { id: 'two', cwd: 'C:/shared/src', plain: true }, { id: 'loose', cwd: 'C:/notes', plain: true },
    ],
    workstreams: new Set(['w']),
  };
  const answer = (number) => {
    const found = w.pulls.get(number);
    if (found instanceof Error) throw found;
    return found;
  };
  w.start = () => new ForgeWatch({
    storage: {
      readForgeLinks: async () => [...w.stored].map(([owner, link]) => ({ owner, link: JSON.parse(link) })),
      saveForgeLink: async ({ owner, link }) => { if (link) w.stored.set(owner, JSON.stringify(link)); else w.stored.delete(owner); },
    },
    service: {
      pullRequestSummary: async ({ number }) => { w.reads.push(`#${number}`); return answer(number); },
      pullRequest: async (_repo, number) => ({ summary: answer(number) }),
      branchStatus: async cwd => {
        w.reads.push(cwd);
        const number = w.branches.get(cwd);
        try {
          return number ? { kind: 'pull-request', pullRequest: answer(number) } : { kind: 'no-pull-request' };
        } catch (error) { return { kind: 'failed', failure: error.toFailure() }; }
      },
    },
    exists: owner => owner.startsWith('session:') ? w.sessions.some(({ id }) => `session:${id}` === owner) : w.workstreams.has(owner.slice(11)),
    conversations: () => w.sessions,
    checkout: async cwd => {
      w.probes += 1;
      if (cwd === 'C:/notes') return null;
      return cwd === 'C:/repo' ? { root: cwd, linked: false } : { root: cwd.replace('/src', ''), linked: true };
    },
    awake: () => w.awake,
    changed: links => { w.pushed.push(links); },
    now: () => w.now,
  });
  /** What is read when the clock reaches `ms`. */
  w.at = async (watch, ms) => {
    w.now = ms;
    w.reads.length = 0;
    await watch.tick();
    return [...w.reads].sort();
  };
  return w;
}

test('the branch links only a conversation alone in a linked worktree, never the main checkout or a shared folder', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  for (const cwd of ['C:/repo', 'C:/wt', 'C:/shared', 'C:/shared/src']) w.branches.set(cwd, 5);
  const watch = w.start();
  assert.deepEqual(await w.at(watch, 0), ['C:/wt']);
  assert.deepEqual(Object.keys(watch.snapshot()), ['session:alone']);
  assert.deepEqual([watch.snapshot()['session:alone'].number, watch.snapshot()['session:alone'].explicit], [5, false]);

  // A second conversation arrives in it, even one that coordinates a Workstream.
  w.sessions.push({ id: 'late', cwd: 'C:/wt', plain: false });
  await w.at(watch, 1_000);
  assert.deepEqual(watch.snapshot(), {});
});

test('an explicit link wins over the branch, survives a switch and a restart, and stores the reference only', async () => {
  const w = world();
  w.pulls.set(5, pr(5)).set(8, pr(8));
  w.branches.set('C:/wt', 5);
  const watch = w.start();
  await watch.tick();
  await watch.linkByNumber('session:alone', 'octo/demo', 8);
  await watch.linkByNumber('session:main', 'octo/demo', 8);
  assert.deepEqual(JSON.parse(w.stored.get('session:alone')), ref(8));
  w.branches.set('C:/wt', 9);
  assert.deepEqual(await w.at(watch, 200_000), ['#8'], 'two conversations share one request');
  assert.equal(watch.snapshot()['session:alone'].number, 8);

  const again = w.start();
  await again.load();
  assert.deepEqual([again.snapshot()['session:main'].number, again.snapshot()['session:main'].pullRequest], [8, null]);
  await again.tick();
  assert.equal(again.snapshot()['session:main'].pullRequest.title, 'PR 8');
});

test('a link taken away stays away, and a missing pull request links nothing', async () => {
  const w = world();
  w.pulls.set(5, pr(5)).set(6, new ForgeError('not_found', '没有找到'));
  w.branches.set('C:/wt', 5);
  const watch = w.start();
  await watch.tick();
  await watch.unlink('session:alone');
  await w.at(watch, 200_000);
  assert.deepEqual(watch.snapshot(), {});
  const again = w.start();
  await again.load();
  await again.tick();
  assert.deepEqual(again.snapshot(), {});

  await assert.rejects(again.linkByNumber('session:main', 'octo/demo', 6), { code: 'not_found' });
  await assert.rejects(again.linkByNumber('session:gone', 'octo/demo', 5), { code: 'not_found' });
  assert.deepEqual([...w.stored.keys()], ['session:alone']);
});

test('a closed conversation loses the pull request its branch gave it at once', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  w.branches.set('C:/wt', 5);
  const watch = w.start();
  await watch.tick();
  assert.deepEqual(Object.keys(watch.snapshot()), ['session:alone']);
  w.sessions = w.sessions.filter(({ id }) => id !== 'alone');
  await watch.forget('session:alone');
  assert.deepEqual([watch.snapshot(), w.pushed.at(-1)], [{}, {}]);
});

test('deleting a conversation or Workstream removes its link, also one that was missed while the app was closed', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  const watch = w.start();
  for (const owner of ['session:main', 'session:one', 'workstream:w']) await watch.link(owner, ref(5));
  w.sessions = w.sessions.filter(({ id }) => id !== 'main');
  await watch.forget('session:main');
  assert.deepEqual([...w.stored.keys()], ['session:one', 'workstream:w']);
  assert.deepEqual(Object.keys(w.pushed.at(-1)), ['session:one', 'workstream:w']);

  w.workstreams.clear();
  w.stored.set('session:one', JSON.stringify({ repo: { host: 'evil.example', path: 'a/b' }, number: 1, headRepo: 'a/b', headBranch: 'x' }));
  const again = w.start();
  await again.load();
  assert.deepEqual([[...w.stored.keys()], again.snapshot()], [[], {}]);
});

test('25 seconds while viewed checks run, 90 while viewed, 3 minutes in the background, never once merged', async () => {
  const w = world();
  w.pulls.set(5, pr(5, PENDING));
  const watch = w.start();
  await watch.link('session:main', ref(5));
  await settle();
  assert.deepEqual(await w.at(watch, 179_000), []);
  assert.deepEqual(await w.at(watch, 180_000), ['#5']);
  watch.view('session:main');
  await settle();
  assert.deepEqual(await w.at(watch, 204_000), []);
  assert.deepEqual(await w.at(watch, 205_000), ['#5']);
  w.pulls.set(5, pr(5));
  assert.deepEqual(await w.at(watch, 230_000), ['#5']);
  assert.deepEqual(await w.at(watch, 319_000), []);
  w.pulls.set(5, pr(5, { state: 'merged' }));
  assert.deepEqual(await w.at(watch, 320_000), ['#5']);
  watch.nudge();
  await settle();
  assert.deepEqual(await w.at(watch, 9_000_000), []);
  assert.equal(watch.snapshot()['session:main'].pullRequest.state, 'merged');
});

test('nothing is read without focus or network, and what is due is read on return', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  const watch = w.start();
  await watch.link('session:main', ref(5));
  await settle();
  w.awake = false;
  assert.deepEqual(await w.at(watch, 600_000), []);
  w.awake = true;
  assert.deepEqual(await w.at(watch, 601_000), ['#5']);
});

test('a push is read soon, many Git changes at once are not many requests, and a change during a read is not lost', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  const watch = w.start();
  watch.view('session:main');
  await watch.link('session:main', ref(5));
  await settle();
  w.now = 4_000;
  w.reads.length = 0;
  for (let i = 0; i < 20; i += 1) watch.nudge();
  await settle();
  assert.deepEqual(w.reads, []);
  assert.deepEqual(await w.at(watch, 10_000), ['#5']);

  let release;
  w.pulls.get = () => new Promise(resolve => { release = () => resolve(pr(5)); });
  watch.nudge();
  w.now = 20_000;
  const reading = watch.tick();
  await settle();
  watch.nudge();
  release();
  await reading;
  delete w.pulls.get;
  assert.deepEqual(await w.at(watch, 31_000), ['#5']);
});

test('a failed read keeps the last state and says so; a rate limit is waited out', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  const watch = w.start();
  watch.view('session:main');
  await watch.link('session:main', ref(5));
  await settle();
  w.pulls.set(5, new ForgeError('rate_limited', '请求过多', { retryAt: 900_000 }));
  await w.at(watch, 90_000);
  const link = watch.snapshot()['session:main'];
  assert.deepEqual([link.pullRequest.title, link.failure.code], ['PR 5', 'rate_limited']);
  assert.deepEqual(await w.at(watch, 899_000), []);
  w.pulls.set(5, pr(5, { title: 'back' }));
  assert.deepEqual(await w.at(watch, 900_001), ['#5']);
  assert.deepEqual([watch.snapshot()['session:main'].pullRequest.title, watch.snapshot()['session:main'].failure], ['back', null]);
});

test('another account forgets what the last one saw, also an answer still on its way', async () => {
  const w = world();
  let release;
  w.pulls.get = () => new Promise(resolve => { release = () => resolve(pr(5, { title: 'private' })); });
  const watch = w.start();
  await watch.link('session:main', ref(5));
  await settle();
  watch.reset();
  release();
  await watch.tick();
  assert.equal(watch.snapshot()['session:main'].pullRequest, null);
  delete w.pulls.get;
  w.pulls.set(5, pr(5, { title: 'mine' }));
  await watch.tick();
  assert.equal(watch.snapshot()['session:main'].pullRequest.title, 'mine');
});

test('a folder without Git is not probed on every tick, and unchanged answers are not announced again', async () => {
  const w = world();
  w.pulls.set(5, pr(5));
  const watch = w.start();
  await watch.link('session:main', ref(5));
  await settle();
  const { probes, pushed } = w;
  const announced = pushed.length;
  for (const ms of [5_000, 10_000, 15_000]) await w.at(watch, ms);
  await w.at(watch, 180_000);
  assert.deepEqual([w.probes > probes, w.probes <= probes + w.sessions.length, pushed.length], [true, true, announced]);
  watch.seen(pr(5, { title: 'read elsewhere' }));
  assert.equal(pushed.at(-1)['session:main'].pullRequest.title, 'read elsewhere');
});

test('links live in the Profile and come back after a restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aha-forge-link-'));
  let profile = await openProfile(dir);
  t.after(async () => { await profile.close(); await rm(dir, { recursive: true, force: true }); });
  const read = async () => Object.fromEntries((await profile.appState.readForgeLinks()).map(({ owner, link }) => [owner, link]));
  await profile.appState.saveForgeLink({ owner: 'session:a', link: { ...ref(5) } });
  await profile.appState.saveForgeLink({ owner: 'session:a', link: { ...ref(6) } });
  await profile.appState.saveForgeLink({ owner: 'workstream:w', link: { off: true } });
  await profile.close();
  profile = await openProfile(dir);
  assert.deepEqual(await read(), { 'session:a': ref(6), 'workstream:w': { off: true } });
  await profile.appState.saveForgeLink({ owner: 'session:a', link: null });
  assert.deepEqual(await read(), { 'workstream:w': { off: true } });
});
