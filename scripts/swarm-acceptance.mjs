#!/usr/bin/env node
// Manual acceptance with REAL coding-agent CLIs (consumes your CLI quota).
//
//   npm run build:electron
//   node scripts/swarm-acceptance.mjs --backend codex --verifier claude --clis codex,claude,grok [--keep]
//
// Creates a throwaway repo with a broken `add`, lets a writable backend and a read-only verifier fix
// and review it on the board without coordinator relays, then verifies under default uncommitted
// isolation (ADR D7.1, no target delivery goal) that:
//   - `node check.js` passes inside the backend's isolated worktree (with uncommitted edits intact),
//   - the throwaway repo's main checkout HEAD and `calc.js` stay completely untouched so the person
//     can inspect the diff and commit/merge by hand.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => pathToFileURL(join(root, 'dist-electron', p)).href;
const { SwarmService } = await import(dist('swarm/swarm-service.js'));
const { SwarmHttpServer } = await import(dist('swarm/swarm-http.js'));
const { RuntimeSwarms } = await import(dist('workstream/runtime-swarms.js'));
const { WorkstreamStore } = await import(dist('workstream/workstream-store.js'));
const { openProfile } = await import(dist('persistence/sqlite/client.js'));
const { createSwarmDriverLauncher } = await import(dist('swarm/swarm-drivers.js'));
const { resolveBinaryFromPath } = await import(dist('bin-resolve.js'));

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const backendCli = option('backend', 'codex');
const verifierCli = option('verifier', 'claude');
const clis = option('clis', 'codex,claude,grok').split(',').map((s) => s.trim()).filter(Boolean);
const timeoutMs = Number(option('timeout-min', '20')) * 60_000;

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const parent = mkdtempSync(join(tmpdir(), 'aha-swarm-acceptance-'));
const repo = join(parent, 'repo');
mkdirSync(repo);
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'user.email', 'swarm@acceptance.local');
git(repo, 'config', 'user.name', 'Swarm Acceptance');
writeFileSync(join(repo, 'calc.js'), 'exports.add = (a, b) => a - b;\n');
writeFileSync(join(repo, 'check.js'), "const { add } = require('./calc');\nif (add(2, 3) !== 5) { console.error('add(2, 3) = ' + add(2, 3)); process.exit(1); }\nconsole.log('ok');\n");
git(repo, 'add', '-A');
git(repo, 'commit', '-q', '-m', 'init: broken add');
const headBefore = git(repo, 'rev-parse', 'HEAD');
console.log(`[acceptance] throwaway repo: ${repo}`);

const node = resolveBinaryFromPath('node');
if (!node) throw new Error('node is not on PATH');
const profile = await openProfile(join(parent, 'profile'));
const runtime = new WorkstreamStore({ db: profile.orchestration, rootDir: () => parent });
await runtime.load({ orchestratorCwd: repo, cliId: 'codex' });
const store = new RuntimeSwarms({ store: runtime, ownerFor: () => runtime.getDefaultWorkstreamId() });
await store.hydrate();
let http;
const service = new SwarmService({
  store,
  launchDriver: createSwarmDriverLauncher({ mcpServerPath: join(root, 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs'), nodePath: node }),
  endpointUrl: () => http.url,
  availableClis: () => clis,
});
http = new SwarmHttpServer(service);
await http.listen();

const swarm = await service.createSwarm({ title: 'acceptance: fix add', objective: 'Make add(a, b) in calc.js return a + b so that `node check.js` prints ok.', repoPath: repo });
const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
let printed = 0;
const printBoard = () => {
  for (const p of store.listPosts(swarm.id).filter((post) => post.seq > printed)) {
    console.log(`#${p.seq} [${p.channel}] @${p.from}: ${p.text.split('\n')[0].slice(0, 300)}`);
    printed = p.seq;
  }
};
const ticker = setInterval(printBoard, 500);
const waitFor = async (predicate, label) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 500));
  }
};

let exitCode = 1;
try {
  // The scripted coordinator stands in for the coordinator LLM: when a member goes silent mid-work
  // (e.g. a permission denial killed its turn), re-engage it once per silent notice, like a real
  // coordinator would after reading the board.
  const nudged = new Set();
  let nudgeCount = 0;
  const nudger = setInterval(() => {
    if (nudgeCount >= 6) return;
    for (const p of store.listPosts(swarm.id)) {
      if (nudged.has(p.seq) || p.from !== 'host' || !p.text.includes('[silent]')) continue;
      const match = p.text.match(/\[silent\] @([a-z][a-z0-9-]*)/);
      if (!match || ['backend', 'verifier'].includes(match[1]) === false) continue;
      nudged.add(p.seq);
      nudgeCount += 1;
      service.postMessage(coordinator, {
        text: `@${match[1]} You went silent mid-work (a denied permission can end your turn without warning). Finish the task now within the permission rules — single simple commands, nothing chained — and report on the board.`,
      });
    }
  }, 1_000);
  try {
    await service.addMember(coordinator, {
      name: 'backend', cli: backendCli,
      brief: 'Fix `add` in calc.js so that `node check.js` prints ok. Then post `@verifier ready for review`. Fix whatever @verifier reports and post `@verifier fixed`. Do not commit.',
    });
    await service.addMember(coordinator, {
      name: 'verifier', cli: verifierCli, readOnly: true, inheritFrom: 'backend',
      brief: 'You review @backend\'s worktree (your workspace). Until @backend says "ready" or "fixed", reply once with "standing by". When it does, run `node check.js` and read calc.js. If anything is wrong, post `@backend <what is wrong>`. If it is right, post `[done] @coordinator verified`.',
    });
    await waitFor(() => store.listPosts(swarm.id).some((p) => p.from === 'verifier' && p.isDone), 'verifier [done]');
    const relays = store.listPosts(swarm.id).filter((p) => p.from === 'coordinator').length;
    console.log(`[acceptance] verifier signed off; coordinator posts so far: ${relays} (briefs only)`);

    const backend = store.findMember(swarm.id, 'backend');
    await waitFor(() => !service.isMemberBusy(backend), 'backend idle');
    if (!backend?.worktreePath) throw new Error('backend member has no isolated worktree');

    // D7 verification: worktree passes check.js with uncommitted diff; main checkout stays untouched.
    const checkOutput = execFileSync(process.execPath, ['check.js'], { cwd: backend.worktreePath, encoding: 'utf8', windowsHide: true }).trim();
    const diff = git(backend.worktreePath, 'diff', '--', 'calc.js');
    const mainHead = git(repo, 'rev-parse', 'HEAD');
    const mainStatus = git(repo, 'status', '--porcelain');
    if (checkOutput !== 'ok') throw new Error(`expected worktree check.js to print ok, got: ${checkOutput}`);
    if (!diff.includes('a + b')) throw new Error(`expected uncommitted fix in backend worktree diff:\n${diff}`);
    if (mainHead !== headBefore || mainStatus !== '') throw new Error(`D7 violation: main checkout was modified (head=${mainHead}, status=${mainStatus})`);

    printBoard();
    console.log(`[acceptance] backend worktree: ${backend.worktreePath}`);
    console.log(`[acceptance] node check.js in worktree: ${checkOutput}`);
    console.log(`[acceptance] worktree diff:\n${diff}`);
    console.log('[acceptance] main checkout untouched (D7 manual Git review/merge ready)');
    console.log('[acceptance] PASSED');
    exitCode = 0;
  } finally {
    clearInterval(nudger);
  }
} catch (error) {
  printBoard();
  console.error(`[acceptance] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  console.error(JSON.stringify(service.status(swarm.id), null, 2));
} finally {
  clearInterval(ticker);
  for (const m of store.listMembers(swarm.id).filter((member) => member.state !== 'killed')) {
    await service.killMember(swarm.id, m.name, { force: true }).catch(() => undefined);
  }
  await service.dispose();
  await http.close();
  try { await store.flushDurable(); } finally { runtime.close(); await profile.close(); }
  if (!flag('keep')) rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  else console.log(`[acceptance] kept ${parent}`);
  process.exit(exitCode);
}
