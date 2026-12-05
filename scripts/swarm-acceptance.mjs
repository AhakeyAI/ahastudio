#!/usr/bin/env node
// Phase S1 manual acceptance with REAL coding-agent CLIs (consumes your CLI quota).
//
//   npm run build:electron
//   node scripts/swarm-acceptance.mjs --backend codex --verifier claude --clis codex,claude,grok [--yes] [--keep]
//
// Creates a throwaway repo with a broken `add`, lets a writable backend and a read-only verifier fix
// and review it on the board without coordinator relays, lands it on `aha/run/<id>`, runs host
// verification and a one-shot blind review on a CLI nobody on the team used, then publishes to the
// throwaway repo's local `main` after your confirmation. Nothing is pushed anywhere.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => pathToFileURL(join(root, 'dist-electron', p)).href;
const { SwarmService } = await import(dist('swarm/swarm-service.js'));
const { SwarmHttpServer } = await import(dist('swarm/swarm-http.js'));
const { SwarmStore } = await import(dist('swarm/swarm-store.js'));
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
console.log(`[acceptance] throwaway repo: ${repo}`);

const node = resolveBinaryFromPath('node');
if (!node) throw new Error('node is not on PATH');
const store = new SwarmStore(() => join(parent, 'swarm-state.json'));
store.load();
let http;
const service = new SwarmService({
  store,
  launchDriver: createSwarmDriverLauncher({ mcpServerPath: join(root, 'dist-electron', 'swarm', 'swarm-mcp-server.cjs'), nodePath: node }),
  endpointUrl: () => http.url,
  getVerificationConfig: (r) => (r === repo ? {
    policy: 'required', commands: [{ name: 'check', command: 'node check.js', timeoutMs: 60_000, required: true }], copyIgnored: [],
  } : null),
  availableClis: () => clis,
});
http = new SwarmHttpServer(service);
await http.listen();

const swarm = await service.createSwarm({ title: 'acceptance: fix add', objective: 'Make add(a, b) in calc.js return a + b so that `node check.js` prints ok.', repoPath: repo });
const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
let printed = 0;
const printBoard = () => {
  for (const p of store.listPosts(swarm.id).filter((post) => post.seq > printed)) {
    console.log(`#${p.seq} [${p.channel}] @${p.from}${p.blindScopeMemberId ? ' (blind)' : ''}: ${p.text.split('\n')[0].slice(0, 300)}`);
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

  await waitFor(() => !service.isMemberBusy(store.findMember(swarm.id, 'backend')), 'backend idle');
  console.log('[acceptance] land:', JSON.stringify(await service.landing.land(swarm.id, 'backend', 'fix add')));
  await service.landing.publishToMain(coordinator, { summary: 'Changed: add returns a + b. Verified: node check.js. Risks: none. Follow-ups: none.' });
  const session = service.requireSession(swarm.id);
  await waitFor(() => session.landingGate.status === 'awaiting_confirmation' || (session.landingGate.status === 'idle' && session.landingGate.blindReviewStatus === 'rejected'), 'gate');
  const gate = session.landingGate;
  console.log(`[acceptance] gate: ${gate.status}; verification ${gate.verificationId}; blind review ${gate.blindReviewStatus} on ${gate.blindReviewCliId}${gate.blindReviewSingleCli ? ' (single-cli)' : ''}`);
  for (const f of gate.blindReviewFindings) console.log(`  ${f.severity} ${f.location}: ${f.title}`);
  if (gate.status !== 'awaiting_confirmation') throw new Error('the gate did not turn green');

  let confirm = flag('yes');
  if (!confirm) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    confirm = /^y/i.test(await rl.question(`Publish ${gate.headCommit.slice(0, 10)} to the throwaway repo's local main? [y/N] `));
    rl.close();
  }
  if (!confirm) throw new Error('publication declined');
  await service.landing.confirmPublish(swarm.id, gate.headCommit);
  printBoard();
  console.log(`[acceptance] main:calc.js = ${git(repo, 'show', 'main:calc.js')}`);
  console.log(`[acceptance] node check.js on main: ${execFileSync(process.execPath, ['check.js'], { cwd: repo, encoding: 'utf8' }).trim()}`);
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
  store.close();
  if (!flag('keep')) rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  else console.log(`[acceptance] kept ${parent} (state: ${readFileSync(join(parent, 'swarm-state.json'), 'utf8').length} bytes)`);
  process.exit(exitCode);
}
