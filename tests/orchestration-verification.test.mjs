import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import { runGitCommand } from '../dist-electron/git/git-exec.js';
import { selectAgentForTask } from '../dist-electron/orchestration/agent-roster.js';
import { OrchestrationService } from '../dist-electron/orchestration/orchestration-service.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';
import { dispatchOrchestrationHttpAction } from '../dist-electron/orchestration/orchestration-http-router.js';
import {
  normalizeVerificationSettings, parseVerificationRepoConfig, verificationConfigHash, verificationRepoKey,
} from '../dist-electron/orchestration/verification-config.js';
import {
  copyIgnoredFiles, envFileSecretValues, redactVerificationOutput, runVerificationCommand, verificationEnvironment,
} from '../dist-electron/orchestration/verification-runner.js';
import { buildOrchestrationSettingsUpdate } from '../dist-electron/ipc/settings.js';

const node = JSON.stringify(process.execPath);
const nodeCmd = (script) => `${node} ${JSON.stringify(script)}`;
const pass = (name = 'unit') => ({ name, command: `${node} -e "process.exit(0)"`, timeoutMs: 30_000, required: true });

async function git(cwd, ...args) {
  const res = await runGitCommand(args, { cwd, timeoutMs: 20_000 });
  assert.equal(res.exitCode, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

const roster = () => ['claude', 'codex', 'grok'].map((cliId) => ({
  cliId, label: cliId, command: cliId, installed: true, enabled: true, available: true, specialty: 'coding',
  defaultModel: null, defaultEffort: null, hooksInstalled: true, mcpMode: 'launch-arg', mcpReady: true, idlePanes: [],
}));

async function harness(t, opts = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-verify-')));
  const repo = join(root, 'repo');
  await git(root, 'init', '-b', 'main', 'repo');
  await git(repo, 'config', 'user.name', 'Test User');
  await git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'feature.ts'), 'export const feature = 0;\n');
  writeFileSync(join(repo, 'extra.ts'), 'export const extra = 0;\n');
  writeFileSync(join(repo, '.gitignore'), '.env.local\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'base');
  const baseHead = await git(repo, 'rev-parse', 'HEAD');
  const configs = new Map();
  const setConfig = (config) => {
    const parsed = parseVerificationRepoConfig(config);
    assert.ok(parsed.ok, parsed.error);
    configs.set(verificationRepoKey(repo), parsed.config);
  };
  if (opts.config) setConfig(opts.config);
  const file = join(root, 'state.json');
  const agents = new AgentStatusStore();
  agents.registerPane('local-coord', { agentId: 'claude' });
  let spawned = 0;
  const open = () => {
    const store = new OrchestrationStore({ resolveFile: () => file });
    store.load?.();
    const service = new OrchestrationService({
      store, agentStatusStore: agents,
      listCodingAgents: () => roster(),
      selectAgentForTask: (sel) => selectAgentForTask(sel),
      writePty: () => ({ ok: true }),
      spawnWorkerPty: async ({ cliId, cwd }) => {
        const ptyId = `local-w-${++spawned}`;
        agents.registerPane(ptyId, { agentId: cliId || 'codex' });
        return { ptyId, cwd };
      },
      closeWorkerPty: async () => ({ ok: true }),
      isPtyAlive: () => true,
      isMcpEnabledForCli: () => true,
      confirmPublication: async () => true,
      getReviewPolicy: () => opts.reviewPolicy ?? 'strict',
      getConfirmMode: () => 'auto',
      getDefaultWorktree: () => true,
      getDefaultCwd: () => repo,
      getVerificationConfig: (path) => configs.get(verificationRepoKey(path)) ?? null,
    });
    return { store, service };
  };
  let app = open();
  t.after(() => {
    app.service.dispose();
    try { app.store.flushSync(); } catch { /* closed */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  });
  const run = app.service.runCreate({ objective: 'Verify', from: 'local-coord', paneId: 'local-coord' }).run;
  return {
    root, repo, baseHead, run, setConfig, file,
    /** Bypasses settings validation, e.g. a hand-edited or older settings file. */
    setRawConfig: (config) => configs.set(verificationRepoKey(repo), config),
    get store() { return app.store; },
    get service() { return app.service; },
    reopen() { app.service.dispose(); app = open(); return app; },
    async builder(files = { 'feature.ts': 'export const feature = 1;\n', 'extra.ts': 'export const extra = 1;\n' }) {
      const impl = await app.service.delegateTask({ from: 'local-coord', runId: run.id, role: 'builder', task: 'Change modules', worktree: true });
      for (const [name, content] of Object.entries(files)) writeFileSync(join(impl.worktreePath, name), content);
      await app.service.workerDoneByPane(impl.ptyId, { outcome: 'completed', summary: 'done' });
      return impl;
    },
    async settled(predicate = () => true) {
      for (let n = 0; n < 400; n++) {
        const pending = app.store.listVerifications({ runId: run.id }).filter((r) => r.status === 'queued' || r.status === 'running');
        const records = app.store.listVerifications({ runId: run.id });
        if (pending.length === 0 && records.some(predicate)) return records;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('verification did not settle');
    },
  };
}

test('config parsing validates commands and the hash changes with any field', () => {
  assert.equal(parseVerificationRepoConfig({ policy: 'required', commands: [] }).ok, false);
  assert.equal(parseVerificationRepoConfig({ policy: 'nope' }).ok, false);
  assert.equal(parseVerificationRepoConfig({ policy: 'off', copyIgnored: ['../x'] }).ok, false);
  assert.equal(parseVerificationRepoConfig({ policy: 'off', copyIgnored: ['.git/config'] }).ok, false);
  assert.equal(parseVerificationRepoConfig({ commands: [{ command: 'a', timeoutMs: 10 }] }).ok, false);
  // Only optional commands could never fail, so they cannot back a review skip even under policy off.
  assert.equal(parseVerificationRepoConfig({ policy: 'off', commands: [{ command: 'a', required: false }] }).ok, false);
  assert.equal(parseVerificationRepoConfig({ policy: 'off', commands: [] }).ok, true);
  assert.equal(parseVerificationRepoConfig({ policy: 'off', commands: [{ command: 'a', required: false }, { command: 'b' }] }).ok, true);
  const base = parseVerificationRepoConfig({ policy: 'required', commands: [{ name: 'test', command: 'npm test' }] });
  assert.ok(base.ok);
  assert.equal(base.config.commands[0].timeoutMs, 600_000);
  const hash = verificationConfigHash(base.config);
  for (const change of [
    { ...base.config, policy: 'advisory' },
    { ...base.config, copyIgnored: ['.env'] },
    { ...base.config, commands: [{ ...base.config.commands[0], command: 'npm test -- --x' }] },
    { ...base.config, commands: [{ ...base.config.commands[0], timeoutMs: 1000 }] },
    { ...base.config, commands: [{ ...base.config.commands[0], required: false }, pass()] },
  ]) assert.notEqual(verificationConfigHash(change), hash);
  assert.equal(verificationConfigHash(structuredClone(base.config)), hash);
  assert.deepEqual(Object.keys(normalizeVerificationSettings({ '/x/repo': base.config, bad: { policy: 1 } })), [verificationRepoKey('/x/repo')]);
});

test('settings patch stores verification per repository and validates it (UI-only path)', () => {
  const repoPath = process.platform === 'win32' ? 'C:\\Work\\Repo' : '/work/repo';
  const set = buildOrchestrationSettingsUpdate({ verification: { repoRootPath: repoPath, config: { policy: 'required', commands: [pass()] } } }, {});
  assert.ok(set.ok);
  assert.equal(set.settings.verification[verificationRepoKey(repoPath)].policy, 'required');
  assert.equal(buildOrchestrationSettingsUpdate({ verification: { repoRootPath: 'relative', config: {} } }, {}).ok, false);
  assert.equal(buildOrchestrationSettingsUpdate({ verification: { repoRootPath: repoPath, config: { policy: 'required' } } }, {}).ok, false);
  const removed = buildOrchestrationSettingsUpdate({ verification: { repoRootPath: repoPath, config: null } }, set.settings);
  assert.ok(removed.ok);
  assert.equal(removed.settings.verification, undefined);
});

test('runner records pass, failure and redacted output', async () => {
  const { env, secrets } = verificationEnvironment({ ...process.env, AHA_WORKER_TOKEN: 'aha-secret-token-value', MY_API_KEY: 'k3y-from-env-123456' });
  assert.equal(env.AHA_WORKER_TOKEN, undefined);
  assert.equal(env.AHA_VERIFICATION, '1');
  const ok = await runVerificationCommand({ ...pass(), cwd: process.cwd(), env, secrets });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.timedOut, false);
  const script = join(mkdtempSync(join(tmpdir(), 'aha-verify-run-')), 'fail.js');
  writeFileSync(script, [
    'console.log("k3y-from-env-123456 leaked");',
    'console.log("token=ghp_abcdefghijklmnopqrstuvwxyz0123");',
    'console.error("Authorization: Bearer abcdefghijklmnop");',
    'console.log("copied:" + "dotenv-value-777");',
    'process.exit(3);',
  ].join('\n'));
  const failed = await runVerificationCommand({ name: 'fail', command: nodeCmd(script), required: true, timeoutMs: 30_000,
    cwd: process.cwd(), env, secrets: [...secrets, ...envFileSecretValues('API=dotenv-value-777\n# c\nSHORT=ab\n')] });
  assert.equal(failed.exitCode, 3);
  for (const secret of ['k3y-from-env-123456', 'ghp_abcdefghijklmnopqrstuvwxyz0123', 'abcdefghijklmnop', 'dotenv-value-777']) {
    assert.ok(!failed.outputTail.includes(secret), `${secret} leaked: ${failed.outputTail}`);
  }
  assert.match(failed.outputTail, /<redacted>/);
  assert.equal(redactVerificationOutput('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), '<redacted private key>');
});

test('runner timeout stops the whole process tree', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-verify-tree-'));
  const pidFile = join(dir, 'grandchild.pid');
  const child = join(dir, 'child.js');
  writeFileSync(child, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
  const parent = join(dir, 'parent.js');
  writeFileSync(parent, `require('child_process').spawn(process.execPath, [${JSON.stringify(child)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);\n`);
  const { env, secrets } = verificationEnvironment();
  const result = await runVerificationCommand({ name: 'hang', command: nodeCmd(parent), required: true, timeoutMs: 1_500, cwd: dir, env, secrets });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, null);
  assert.match(result.outputTail, /Timed out/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let n = 0; n < 40 && alive(pid); n++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(alive(pid), false, 'grandchild survived the timeout');
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
});

test('copyIgnored copies only ignored untracked files and refuses link escapes', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha-verify-copy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await git(root, 'init', '-b', 'main', 'repo');
  await git(repo, 'config', 'user.name', 'T');
  await git(repo, 'config', 'user.email', 't@example.com');
  writeFileSync(join(repo, '.gitignore'), '.env.local\nsecrets/\nlinked/\n');
  writeFileSync(join(repo, 'tracked.txt'), 'x\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'base');
  writeFileSync(join(repo, '.env.local'), 'API_KEY=super-secret-value\n');
  writeFileSync(join(repo, 'plain.txt'), 'untracked but not ignored\n');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'loot.txt'), 'outside\n');
  const tree = join(root, 'tree');
  await git(repo, 'worktree', 'add', '--detach', tree, 'HEAD');
  const secrets = await copyIgnoredFiles({ repoRootPath: repo, worktreePath: tree, paths: ['.env.local'] });
  assert.equal(readFileSync(join(tree, '.env.local'), 'utf8'), 'API_KEY=super-secret-value\n');
  assert.deepEqual(secrets, ['super-secret-value']);
  await assert.rejects(copyIgnoredFiles({ repoRootPath: repo, worktreePath: tree, paths: ['tracked.txt'] }), /ignored and untracked/);
  await assert.rejects(copyIgnoredFiles({ repoRootPath: repo, worktreePath: tree, paths: ['plain.txt'] }), /ignored and untracked/);
  await assert.rejects(copyIgnoredFiles({ repoRootPath: repo, worktreePath: tree, paths: ['../outside/loot.txt'] }), /Invalid/);
  let linked = true;
  try { symlinkSync(outside, join(repo, 'linked'), 'junction'); } catch { linked = false; }
  if (linked) {
    await assert.rejects(copyIgnoredFiles({ repoRootPath: repo, worktreePath: tree, paths: ['linked/loot.txt'] }), /symbolic link/);
  }
  // A snapshot can carry a link where the destination directory should be.
  mkdirSync(join(repo, 'secrets'));
  writeFileSync(join(repo, 'secrets', 'k.txt'), 'k\n');
  let destLinked = true;
  try { symlinkSync(outside, join(tree, 'secrets'), 'junction'); } catch { destLinked = false; }
  if (destLinked) {
    await assert.rejects(copyIgnoredFiles({ repoRootPath: repo, worktreePath: tree, paths: ['secrets/k.txt'] }), /symbolic link/);
    assert.equal(existsSync(join(outside, 'k.txt')), false);
  }
});

test('required policy: auto verification after report_done gates integration and finalize; stale records do not count', { timeout: 120_000 }, async (t) => {
  const h = await harness(t, { config: { policy: 'required', commands: [pass()] } });
  const impl = await h.builder();
  const dispatchId = impl.dispatch.id;
  const [record] = await h.settled((r) => r.status === 'passed');
  assert.equal(record.scope, 'worker');
  assert.equal(record.dispatchId, dispatchId);
  assert.equal(record.trigger, 'auto');
  assert.equal(record.hostId, 'local');
  assert.ok(record.worktreeName.startsWith('_verify-'));
  const { snapshotOid } = await h.service.workerDiff({ dispatchId }, 'local-coord');
  assert.equal(record.snapshotOid, snapshotOid);
  assert.equal(existsSync(join(`${h.repo}.aha-worktrees`, record.worktreeName)), false, 'verification worktree cleaned up');
  const posts = h.store.listBoardPosts(h.run.id).filter((p) => p.subject.startsWith('验证 @builder'));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].mentions, ['coordinator']);
  assert.ok(h.store.listObservationFacts({ runId: h.run.id }).some((f) => f.kind === 'verification' && f.data.status === 'passed'));

  // The Worker changes its tree after verification: the old record no longer counts.
  writeFileSync(join(impl.worktreePath, 'feature.ts'), 'export const feature = 2;\n');
  h.store.updateDispatchReviewState(dispatchId, { reviewStatus: 'passed', reviewSnapshotOid: null });
  const changed = (await h.service.workerDiff({ dispatchId }, 'local-coord')).snapshotOid;
  h.store.updateDispatchReviewState(dispatchId, { reviewStatus: 'passed', reviewSnapshotOid: changed });
  await assert.rejects(h.service.workerIntegrate({ dispatchId, releaseAfter: false }, 'local-coord'),
    (error) => error.data?.reason === 'verification_required' && /已排队|进行中/.test(error.message));
  await h.settled((r) => r.snapshotOid === changed && r.status === 'passed');

  // A configuration change invalidates the passed record for the same snapshot.
  h.setConfig({ policy: 'required', commands: [pass('unit'), pass('lint')] });
  await assert.rejects(h.service.workerIntegrate({ dispatchId, releaseAfter: false }, 'local-coord'), /宿主验证/);
  await h.settled((r) => r.snapshotOid === changed && r.status === 'passed' && r.results.length === 2);
  const merged = await h.service.workerIntegrate({ dispatchId, releaseAfter: false }, 'local-coord');
  assert.equal(merged.integrated, true);
  assert.equal(merged.usedRunIntegrationBranch, true);

  // Run-level final verification binds the integration branch head.
  await assert.rejects(h.service.runFinalizeIntegration({ runId: h.run.id, force: true }, 'local-coord'), /Run 收尾发布被拦截/);
  const head = h.store.requireRun(h.run.id).integrationHeadCommit;
  const runRecords = await h.settled((r) => r.scope === 'run' && r.status === 'passed');
  assert.equal(runRecords.find((r) => r.scope === 'run').snapshotOid, head);
  const overview = h.service.getRunOverview(h.run.id);
  assert.equal(overview.runVerification.status, 'passed');
  assert.equal(overview.threads.find((th) => th.dispatchId === dispatchId).verification.status, 'passed');
  const final = await h.service.runFinalizeIntegration({ runId: h.run.id });
  assert.equal(final.integrated, true);
});

test('required policy: a failing verification blocks integration and review start; a UI override is audited', { timeout: 120_000 }, async (t) => {
  const script = join(mkdtempSync(join(tmpdir(), 'aha-verify-f-')), 'fail.js');
  writeFileSync(script, 'console.log("FAILED: 2 tests password=hunter2hunter2"); process.exit(1);\n');
  const h = await harness(t, { config: { policy: 'required', commands: [{ name: 'test', command: nodeCmd(script), timeoutMs: 30_000, required: true }] } });
  const impl = await h.builder();
  const dispatchId = impl.dispatch.id;
  await h.settled((r) => r.status === 'failed');
  const post = h.store.listBoardPosts(h.run.id).find((p) => p.subject.includes('未通过'));
  assert.ok(post);
  assert.ok(!post.body.includes('hunter2hunter2'));
  // Review is blocked first; even a passed review does not let a failed verification merge.
  await assert.rejects(
    h.service.workerStart({ from: 'local-coord', runId: h.run.id, agent: 'grok', role: 'audit', reviewOf: dispatchId }),
    /对抗评审启动被拦截/);
  const { snapshotOid } = await h.service.workerDiff({ dispatchId }, 'local-coord');
  h.store.updateDispatchReviewState(dispatchId, { reviewStatus: 'passed', reviewSnapshotOid: snapshotOid });
  const rejected = await h.service.workerIntegrate({ dispatchId, releaseAfter: false }, 'local-coord').catch((error) => error);
  assert.equal(rejected.data?.reason, 'verification_required');
  assert.equal(rejected.data.status, 'failed');
  assert.equal(rejected.data.failed[0].name, 'test');
  assert.match(rejected.data.failed[0].outputTail, /FAILED: 2 tests/);
  assert.ok(!rejected.message.includes('hunter2hunter2'));
  await assert.rejects(
    h.service.workerStart({ from: 'local-coord', runId: h.run.id, agent: 'grok', role: 'audit', reviewOf: dispatchId }),
    /对抗评审启动被拦截/);
  assert.equal(h.store.listDispatches({ runId: h.run.id }).filter((d) => d.reviewOfDispatchId).length, 0);
  // Terminal / MCP callers cannot force; the person in the UI can, with an audit trail.
  await assert.rejects(h.service.workerIntegrate({ dispatchId, releaseAfter: false, force: true }, 'local-coord'), /宿主验证/);
  const forced = await h.service.workerIntegrate({ dispatchId, releaseAfter: false, force: true });
  assert.equal(forced.integrated, true);
  assert.ok(h.store.listObservationFacts({ runId: h.run.id }).some((f) => f.kind === 'verification' && f.data.override === true && f.data.actor === 'person'));
  assert.ok(h.store.listBoardPosts(h.run.id).some((p) => p.subject === '人工放行：未通过宿主验证'));
});

test('red line 15: coordinator may skip review of L1/L2 only with a passed verification of that snapshot', { timeout: 120_000 }, async (t) => {
  const h = await harness(t, { reviewPolicy: 'coordinator' });
  const impl = await h.builder();
  const dispatchId = impl.dispatch.id;
  const { snapshotOid } = await h.service.workerDiff({ dispatchId }, 'local-coord');
  const skip = { dispatchId, releaseAfter: false, skipReviewReason: 'Checked both interfaces', expectedSnapshotOid: snapshotOid };
  await assert.rejects(h.service.workerIntegrate(skip, 'local-coord'), /尚未配置验证命令/);
  // Policy off still lets a person-configured command list back a skip decision.
  h.setConfig({ policy: 'off', commands: [pass()] });
  assert.equal(h.store.listVerifications({ runId: h.run.id }).length, 0, 'policy off does not auto-verify');
  await assert.rejects(h.service.workerIntegrate(skip, 'local-coord'), /红线 15/);
  await h.settled((r) => r.status === 'passed');
  const merged = await h.service.workerIntegrate(skip, 'local-coord');
  assert.equal(merged.integrated, true);
  assert.equal(h.store.getDispatchContext(dispatchId).reviewDecision.actor, 'coordinator');
});

test('manual verify_worker over HTTP (Coordinator only, no caller commands), and a crash mid-run becomes interrupted', { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-verify-slow-'));
  const script = join(dir, 'slow.js');
  writeFileSync(script, 'setTimeout(() => process.exit(0), 20000);\n');
  const h = await harness(t, { config: { policy: 'advisory', commands: [{ name: 'slow', command: nodeCmd(script), timeoutMs: 60_000, required: true }] } });
  const impl = await h.builder();
  for (let n = 0; n < 200 && !h.store.listVerifications({ runId: h.run.id }).some((r) => r.status === 'running'); n++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const running = h.store.listVerifications({ runId: h.run.id }).find((r) => r.status === 'running');
  assert.ok(running, 'advisory policy auto-queues after report_done');
  // A repeat request for the same snapshot joins the running record.
  const again = await dispatchOrchestrationHttpAction(h.service, 'verification-start', { worker: impl.dispatch.id }, { callerPaneId: 'local-coord' });
  assert.equal(again.status, 200);
  assert.equal(again.body.result.verification.id, running.id);
  const fromWorker = await dispatchOrchestrationHttpAction(h.service, 'verification-start', { worker: impl.dispatch.id }, { callerPaneId: impl.ptyId });
  assert.notEqual(fromWorker.status, 200);
  const smuggled = await dispatchOrchestrationHttpAction(h.service, 'verification-start', { worker: impl.dispatch.id, command: 'exit 0' }, { callerPaneId: 'local-coord' });
  assert.notEqual(smuggled.status, 200, 'callers cannot pass their own commands');
  h.store.flushSync();
  // Simulate a crash: reload the persisted state in a new store without letting the old one finish.
  const persisted = JSON.parse(readFileSync(h.file, 'utf8'));
  assert.equal(persisted.verifications.find((r) => r.id === running.id).status, 'running');
  const reopened = h.reopen();
  const recovered = reopened.store.getVerification(running.id);
  assert.equal(recovered.status, 'interrupted');
  assert.match(recovered.error, /stopped/);
  for (let n = 0; n < 100 && !reopened.store.getVerification(running.id).announcedAt; n++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(reopened.store.getVerification(running.id).announcedAt, 'interrupted record announced once');
  assert.equal(reopened.store.listBoardPosts(h.run.id).filter((p) => p.subject.includes('被中断')).length, 1);
  // Re-run is allowed after interruption.
  writeFileSync(script, 'process.exit(0);\n');
  const rerun = await reopened.service.verificationStart({ worker: impl.dispatch.id }, 'local-coord');
  assert.notEqual(rerun.verification.id, running.id);
  await h.settled((r) => r.id === rerun.verification.id && r.status === 'passed');
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
});

test('optional-only commands never produce a pass that could back a review skip', { timeout: 120_000 }, async (t) => {
  const h = await harness(t, { reviewPolicy: 'coordinator' });
  const impl = await h.builder();
  const dispatchId = impl.dispatch.id;
  const { snapshotOid } = await h.service.workerDiff({ dispatchId }, 'local-coord');
  h.setRawConfig({ policy: 'off', copyIgnored: [], commands: [
    { name: 'lint', command: `${node} -e "process.exit(1)"`, timeoutMs: 30_000, required: false },
  ] });
  await assert.rejects(h.service.verificationStart({ dispatchId }, 'local-coord'), /尚未配置/);
  await assert.rejects(h.service.workerIntegrate({ dispatchId, releaseAfter: false, skipReviewReason: 'Checked',
    expectedSnapshotOid: snapshotOid }, 'local-coord'), /尚未配置验证命令/);
  assert.equal(h.store.listVerifications({ runId: h.run.id }).length, 0);
});

test('settings panel looks saved repositories up by the normalized key', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-verify-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(new URL('../src/lib/verification-repo-key.ts', import.meta.url), 'utf8');
  const file = join(dir, 'verification-repo-key.mjs');
  writeFileSync(file, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  const { findVerificationRepoKey, normalizeVerificationRepoInput } = await import(pathToFileURL(file).href);
  const typed = process.platform === 'win32' ? 'C:\\Users\\JHJ\\Desktop\\My Repo\\' : '/Work/Repo/';
  const key = verificationRepoKey(typed);
  assert.equal(normalizeVerificationRepoInput(typed), key, 'renderer and main process agree on the key');
  assert.equal(findVerificationRepoKey(typed, ['other', key]), key);
  assert.equal(findVerificationRepoKey('', [key]), null);
  assert.equal(normalizeVerificationRepoInput('/'), '/');
});
