import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const {
  WorkspaceFileSearch,
  WORKSPACE_FILE_CACHE_LIMIT,
  WORKSPACE_FILE_LIST_TTL_MS,
  scoreWorkspacePath,
} = await import(pathToFileURL(join(ROOT, 'dist-electron/agent-drivers/workspace-file-search.js')).href);

const {
  onGitRefresh,
  notifyGitRefresh,
} = await import(pathToFileURL(join(ROOT, 'dist-electron/ipc/git.js')).href);

test('WorkspaceFileSearch: caches up to 8 worktrees without cross-eviction and supports 30s TTL + LRU', async () => {
  assert.equal(WORKSPACE_FILE_CACHE_LIMIT, 8);
  assert.equal(WORKSPACE_FILE_LIST_TTL_MS, 30_000);

  let clock = 1_000;
  const listed = [];
  const search = new WorkspaceFileSearch({
    now: () => clock,
    maxEntries: 3,
    ttlMs: 30_000,
    getGitInfo: () => ({ path: '/usr/bin/git' }),
    listFiles: async (cwd) => {
      listed.push(cwd);
      const tag = cwd.split(/[\\/]/).at(-1);
      return [`src/${tag}-main.ts`, `docs/${tag}-guide.md`];
    },
  });

  try {
    const wtA = join(ROOT, '.tmp-wt-a');
    const wtB = join(ROOT, '.tmp-wt-b');
    const wtC = join(ROOT, '.tmp-wt-c');
    const wtD = join(ROOT, '.tmp-wt-d');

    // Alternating across 3 worktrees hits cache every time after initial listing.
    for (let round = 0; round < 4; round++) {
      const a = await search.search(wtA, 'main');
      const b = await search.search(wtB, 'main');
      const c = await search.search(wtC, 'main');
      assert.equal(a[0].path, 'src/.tmp-wt-a-main.ts');
      assert.equal(b[0].path, 'src/.tmp-wt-b-main.ts');
      assert.equal(c[0].path, 'src/.tmp-wt-c-main.ts');
    }
    assert.equal(listed.length, 3);

    // Touch wtA so wtB becomes LRU; adding wtD must evict wtB, NOT wtA or wtC.
    await search.search(wtA, 'guide');
    await search.search(wtD, 'main');
    assert.equal(listed.length, 4);
    assert.equal(search.cachedKeys().length, 3);

    await search.search(wtA, 'main');
    await search.search(wtC, 'main');
    assert.equal(listed.length, 4, 'wtA and wtC must remain cached');

    await search.search(wtB, 'main');
    assert.equal(listed.length, 5, 'evicted LRU wtB must re-list');

    // TTL boundary: hit at +29_999ms, miss at +30_000ms.
    clock += 29_999;
    await search.search(wtB, 'main');
    assert.equal(listed.length, 5, 'entry still fresh at ttlMs - 1');

    clock += 1;
    await search.search(wtB, 'main');
    assert.equal(listed.length, 6, 'entry expires at exact ttlMs');
  } finally {
    search.dispose();
  }
});

test('WorkspaceFileSearch: git path change, rejected listing eviction, and scoped invalidation', async () => {
  let gitPath = '/git/v1';
  let failOnce = true;
  let calls = 0;

  const search = new WorkspaceFileSearch({
    now: () => 5_000,
    getGitInfo: () => ({ path: gitPath }),
    listFiles: async (cwd) => {
      calls++;
      if (failOnce && cwd.endsWith('flaky')) {
        failOnce = false;
        throw new Error('transient list error');
      }
      return [`file-${calls}.ts`];
    },
  });

  try {
    const repoA = join(ROOT, 'repo-a');
    const repoASub = join(repoA, 'packages', 'sub');
    const repoB = join(ROOT, 'repo-b');
    const flaky = join(ROOT, 'flaky');

    // Rejected listing is evicted immediately and retried cleanly.
    await assert.rejects(() => search.search(flaky, 'file'), /transient list error/);
    const recovered = await search.search(flaky, 'file');
    assert.equal(recovered[0].path, 'file-2.ts');

    // Scoped invalidate(repoA) evicts repoA and nested repoASub, keeping repoB and flaky intact.
    await search.search(repoA, 'file');
    await search.search(repoASub, 'file');
    await search.search(repoB, 'file');
    const beforeInvalidate = calls;
    search.invalidate(repoA);
    assert.equal(search.cachedKeys().length, 2, 'only repoB and flaky remain cached');

    await search.search(repoB, 'file');
    assert.equal(calls, beforeInvalidate, 'unrelated repoB stays warm');

    await search.search(repoA, 'file');
    await search.search(repoASub, 'file');
    assert.equal(calls, beforeInvalidate + 2, 'repoA and nested subdir re-listed after invalidation');

    // Git executable change forces a fresh listing.
    gitPath = '/git/v2';
    const beforeGitChange = calls;
    await search.search(repoB, 'file');
    assert.equal(calls, beforeGitChange + 1);

    // Unscoped invalidate() clears everything.
    search.invalidate();
    assert.deepEqual(search.cachedKeys(), []);
  } finally {
    search.dispose();
  }
});

test('git refresh pub-sub invalidates WorkspaceFileSearch for the changed repo without breaking IPC on listener error', async () => {
  let calls = 0;
  const search = new WorkspaceFileSearch({
    now: () => 10_000,
    getGitInfo: () => ({ path: '/usr/bin/git' }),
    listFiles: async () => [`v${++calls}.ts`],
  });

  const sent = [];
  const fakeCtx = {
    liveWindow: () => ({
      webContents: {
        isDestroyed: () => false,
        send: (channel, payload) => sent.push({ channel, payload }),
      },
    }),
  };

  const offThrowing = onGitRefresh(() => { throw new Error('boom'); });
  const offSearch = onGitRefresh((rootPath) => search.invalidate(rootPath));

  try {
    const repoA = join(ROOT, 'git-wt-a');
    const repoB = join(ROOT, 'git-wt-b');

    assert.equal((await search.search(repoA, 'v'))[0].path, 'v1.ts');
    assert.equal((await search.search(repoB, 'v'))[0].path, 'v2.ts');

    notifyGitRefresh(fakeCtx, repoA, join(repoA, '.git'));

    assert.equal(sent.length, 1);
    assert.equal(sent[0].channel, 'git:changed');
    assert.equal(sent[0].payload.rootPath, repoA);

    // repoB stayed warm; repoA was invalidated and gets v3.ts.
    assert.equal((await search.search(repoB, 'v'))[0].path, 'v2.ts');
    assert.equal((await search.search(repoA, 'v'))[0].path, 'v3.ts');
    assert.equal(scoreWorkspacePath('src/foo/bar.ts', 'bar'), 1);
  } finally {
    offThrowing();
    offSearch();
    search.dispose();
  }
});
