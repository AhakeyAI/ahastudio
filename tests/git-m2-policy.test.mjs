import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateGitDeliveryAccess,
  newProjectGitDeliveryConfig,
  readGitDeliveryConfig,
  validatePushDestination,
  GIT_DELIVERY_CEILINGS,
  normalizeRepoIdentity,
} from '../dist-electron/agent-runtime/git-delivery-policy.js';

const AUTO_NET = { policy: 'workspace-write', network: true, permission: { permissionMode: 'auto', readOnly: false } };
const AUTO_OFFLINE = { ...AUTO_NET, network: false };
const READ_ONLY = { policy: 'read-only', network: true, permission: { permissionMode: 'ask', readOnly: true } };
const REPO = 'a'.repeat(64);
// Every call targets the project's own repository unless a test says otherwise.
const evaluate = args => evaluateGitDeliveryAccess({ repoIdentity: REPO, projectRepoIdentity: REPO, ...args });
const ISOLATED = { isolatedIndex: true, sharedRefsGuarded: true, siblingWorktreesGuarded: true };
const config = (ceiling, extra = {}) => readGitDeliveryConfig({
  ceiling, allowedRemotes: ['origin'], allowedTargetBranches: ['main'], protectedBranches: ['release'], ...extra,
});
const person = level => [{ source: 'person', level }];

test('legacy configs fall back to keep-changes; new projects default to local-commit', () => {
  assert.equal(readGitDeliveryConfig(undefined).ceiling, 'keep-changes');
  assert.equal(readGitDeliveryConfig({ allowedRemotes: ['origin'] }).ceiling, 'keep-changes');
  assert.equal(readGitDeliveryConfig({ ceiling: 'push-everything' }).ceiling, 'keep-changes');
  assert.equal(newProjectGitDeliveryConfig().ceiling, 'local-commit');
  assert.equal(newProjectGitDeliveryConfig({ ceiling: 'push-branch' }).ceiling, 'push-branch');
  assert.deepEqual(readGitDeliveryConfig({ ceiling: 'deliver-target', allowedTargetBranches: ['refs/heads/main', 'refs/tags/x', 7] }).allowedTargetBranches, ['main']);
  const legacy = evaluate({ config: null, parentCeiling: AUTO_NET, role: 'orchestrator', requests: person('deliver-target') });
  assert.equal(legacy.effective, 'keep-changes');
  assert.equal(legacy.can.commit, false);
});

test('intersection matrix: person ceiling x task goal x role x isolation x network', () => {
  const roles = ['orchestrator', 'coordinator', 'task-agent', 'swarm-member', 'read-only', 'inherited-workspace'];
  for (const ceiling of GIT_DELIVERY_CEILINGS) {
    for (const goal of GIT_DELIVERY_CEILINGS) {
      for (const role of roles) {
        for (const isolation of [ISOLATED, null]) {
          for (const parent of [AUTO_NET, AUTO_OFFLINE, READ_ONLY, null]) {
            const access = evaluate({ config: config(ceiling), requests: person(goal), parentCeiling: parent, role, isolation });
            const rank = GIT_DELIVERY_CEILINGS.indexOf(access.effective);
            assert.ok(rank <= GIT_DELIVERY_CEILINGS.indexOf(ceiling), 'never above the person ceiling');
            assert.ok(rank <= GIT_DELIVERY_CEILINGS.indexOf(goal), 'never above the task goal');
            if (role === 'read-only' || role === 'inherited-workspace') {
              assert.equal(access.effective, 'keep-changes');
              assert.equal(access.can.commit || access.can.pushBranch || access.can.finalizeTarget, false);
            }
            if (role === 'task-agent' || role === 'swarm-member') {
              assert.notEqual(access.effective, 'deliver-target');
              assert.equal(access.can.finalizeTarget || access.can.pushTarget || access.can.integrate || access.can.preview, false);
              if (!isolation) assert.equal(access.can.pushBranch, false, 'an unverified CLI pushes only with a person');
            }
            if (parent === READ_ONLY || parent === null) assert.equal(access.effective, 'keep-changes');
            if (parent !== AUTO_NET) assert.equal(access.can.pushBranch || access.can.pushTarget, false);
            if (parent === AUTO_OFFLINE) assert.ok(rank <= 1, 'no network caps at local-commit');
          }
        }
      }
    }
  }
});

test('a high ceiling alone never pushes; only person requests set the goal, others only narrow', () => {
  const base = { config: config('deliver-target'), parentCeiling: AUTO_NET, role: 'orchestrator' };
  assert.equal(evaluate(base).effective, 'local-commit');
  assert.equal(evaluate({ ...base, requests: person('deliver-target') }).effective, 'deliver-target');
  for (const source of ['agent-message', 'system-wake', 'git-output', 'pr-comment', 'auto-memory', 'tool-argument']) {
    assert.equal(evaluate({ ...base, requests: [{ source, level: 'deliver-target' }] }).effective, 'local-commit', source);
    assert.equal(evaluate({ ...base, requests: [...person('deliver-target'), { source, level: 'keep-changes' }] }).effective, 'keep-changes', source);
  }
  // "Edit only, don't commit" narrows below the configured ceiling.
  const editOnly = evaluate({ ...base, requests: person('keep-changes') });
  assert.equal(editOnly.effective, 'keep-changes');
  assert.equal(editOnly.can.commit, false);
  assert.equal(editOnly.can.preview, true);
});

test('sub-agents inheriting deliver-target cap at push-branch; coordinator capabilities follow the level', () => {
  const member = evaluate({ config: config('deliver-target'), requests: person('deliver-target'), parentCeiling: AUTO_NET, role: 'swarm-member', isolation: ISOLATED });
  assert.equal(member.effective, 'push-branch');
  assert.deepEqual(member.can, { commit: true, pushBranch: true, preview: false, integrate: false, finalizeTarget: false, pushTarget: false, cleanup: false });
  const partial = evaluate({ config: config('push-branch'), requests: person('push-branch'), parentCeiling: AUTO_NET, role: 'task-agent', isolation: { isolatedIndex: true } });
  assert.equal(partial.effective, 'local-commit');
  const free = evaluate({ config: config('push-branch', { pushApproval: 'never' }), requests: person('push-branch'), parentCeiling: AUTO_NET, role: 'task-agent' });
  assert.equal(free.can.pushBranch, true, 'the person said pushes need no question');
  assert.equal(evaluate({ config: config('local-commit', { pushApproval: 'never' }), requests: person('push-branch'), parentCeiling: AUTO_NET, role: 'task-agent' }).effective, 'local-commit', 'never above the ceiling');
  assert.equal(readGitDeliveryConfig({ ceiling: 'push-branch', pushApproval: 'yes' }).pushApproval, 'sub-agents');
  const coord = evaluate({ config: config('deliver-target'), requests: person('deliver-target'), parentCeiling: AUTO_NET, role: 'coordinator' });
  assert.deepEqual(coord.can, { commit: true, pushBranch: true, preview: true, integrate: true, finalizeTarget: true, pushTarget: true, cleanup: true });
  const offline = evaluate({ config: config('deliver-target'), requests: person('deliver-target'), parentCeiling: AUTO_OFFLINE, role: 'coordinator' });
  assert.equal(offline.effective, 'local-commit');
  assert.equal(offline.can.finalizeTarget, false);
  assert.equal(offline.can.integrate, true);
  // Recomputed on demotion: the same inputs with a read-only parent lose every write.
  const demoted = evaluate({ config: config('deliver-target'), requests: person('deliver-target'), parentCeiling: READ_ONLY, role: 'coordinator' });
  assert.equal(demoted.effective, 'keep-changes');
  assert.equal(demoted.can.cleanup, false);
});

test('repository confinement: empty allowlist means the project repository; entries are identities or common dirs', () => {
  const OTHER = 'b'.repeat(64);
  const args = { config: config('push-branch'), requests: person('push-branch'), parentCeiling: AUTO_NET, role: 'coordinator' };
  // Empty allowedRepos confines to the project's own repository, and an unknown identity is refused.
  assert.equal(evaluate(args).effective, 'push-branch');
  assert.equal(evaluate({ ...args, repoIdentity: OTHER }).effective, 'keep-changes');
  assert.equal(evaluate({ ...args, projectRepoIdentity: null }).effective, 'keep-changes');
  assert.equal(evaluate({ ...args, repoIdentity: null }).effective, 'keep-changes');
  assert.ok(evaluate({ ...args, repoIdentity: OTHER }).limits.some(l => l.source === 'repository'));

  // Entries are normalized: hash case, or a canonical common dir hashed like repoIdentityOf.
  const dir = process.platform === 'win32' ? 'C:\\Repos\\Project\\.git' : '/repos/project/.git';
  const id = normalizeRepoIdentity(dir);
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(normalizeRepoIdentity(REPO.toUpperCase()), REPO);
  assert.equal(normalizeRepoIdentity('repo-a'), null, 'free-form names never match anything');
  assert.equal(normalizeRepoIdentity('relative/.git'), null);
  if (process.platform === 'win32') assert.equal(normalizeRepoIdentity('c:/repos/project/.git/'), id);
  const listed = { ...args, config: config('push-branch', { allowedRepos: [dir, REPO.toUpperCase(), 'repo-a'] }) };
  assert.equal(evaluate({ ...listed, repoIdentity: id, projectRepoIdentity: OTHER }).effective, 'push-branch');
  assert.equal(evaluate({ ...listed, repoIdentity: REPO }).effective, 'push-branch');
  assert.equal(evaluate({ ...listed, repoIdentity: OTHER, projectRepoIdentity: OTHER }).effective, 'keep-changes', 'a non-empty list does not fall back to the project');
  assert.equal(evaluate({ ...listed, repoIdentity: 'repo-a' }).effective, 'keep-changes');
});

test('protected branches also bind delivery pushes', () => {
  const cfg = config('deliver-target', { allowedTargetBranches: ['main', 'release'], protectedBranches: ['release'] });
  const access = evaluate({ config: cfg, requests: person('deliver-target'), parentCeiling: AUTO_NET, role: 'orchestrator' });
  const deliver = extra => validatePushDestination({ mode: 'delivery', access, config: cfg, remote: 'origin', destination: 'main', deliveryTarget: 'main', repoDefaultBranch: 'main', ...extra });
  assert.equal(deliver({}).ok, true);
  assert.equal(deliver({ destination: 'release', deliveryTarget: 'release' }).code, 'protected_destination');
});

test('member push destinations exclude the actual default, protected and target branches', () => {
  const cfg = config('push-branch');
  const access = evaluate({ config: cfg, requests: person('push-branch'), parentCeiling: AUTO_NET, role: 'task-agent', isolation: ISOLATED });
  const push = extra => validatePushDestination({ mode: 'member', access, config: cfg, remote: 'origin', repoDefaultBranch: 'trunk', ownBranch: 'aha/task-1', destination: 'aha/task-1', deliveryTarget: 'main', ...extra });
  assert.deepEqual(push({}), { ok: true, remote: 'origin', destinationRef: 'refs/heads/aha/task-1' });
  assert.equal(push({ destination: 'refs/heads/aha/task-1' }).ok, true);
  assert.equal(push({ remote: 'upstream' }).code, 'remote_not_allowed');
  assert.equal(push({ destination: 'aha/task-2' }).code, 'not_own_branch');
  assert.equal(push({ repoDefaultBranch: null }).code, 'unconfirmed_destination');
  assert.equal(push({ destination: 'refs/tags/v1' }).code, 'unconfirmed_destination');
  assert.equal(push({ destination: 'HEAD' }).code, 'unconfirmed_destination');
  // The actual default branch is protected even when it is not called main/master.
  assert.equal(push({ ownBranch: 'trunk', destination: 'trunk' }).code, 'protected_destination');
  assert.equal(push({ ownBranch: 'release', destination: 'release' }).code, 'protected_destination');
  assert.equal(push({ ownBranch: 'main', destination: 'main' }).code, 'protected_destination');
  assert.equal(push({ ownBranch: 'feature/x', destination: 'feature/x', deliveryTarget: 'feature/x' }).code, 'protected_destination');
  const local = evaluate({ config: config('local-commit'), requests: person('push-branch'), parentCeiling: AUTO_NET, role: 'task-agent', isolation: ISOLATED });
  assert.equal(validatePushDestination({ mode: 'member', access: local, config: cfg, remote: 'origin', repoDefaultBranch: 'main', ownBranch: 'a', destination: 'a' }).code, 'not_permitted');
});

test('coordinator delivery push needs deliver-target, network, authorized remote and explicit target', () => {
  const cfg = config('deliver-target');
  const ok = evaluate({ config: cfg, requests: person('deliver-target'), parentCeiling: AUTO_NET, role: 'orchestrator' });
  const deliver = (access, extra = {}) => validatePushDestination({ mode: 'delivery', access, config: cfg, remote: 'origin', destination: 'main', deliveryTarget: 'main', repoDefaultBranch: 'main', ...extra });
  assert.equal(deliver(ok).ok, true);
  assert.equal(deliver(ok, { deliveryTarget: null }).code, 'target_not_allowed');
  assert.equal(deliver(ok, { destination: 'release', deliveryTarget: 'release' }).code, 'target_not_allowed');
  assert.equal(deliver(ok, { remote: 'fork' }).code, 'remote_not_allowed');
  const offline = evaluate({ config: cfg, requests: person('deliver-target'), parentCeiling: AUTO_OFFLINE, role: 'orchestrator' });
  assert.equal(deliver(offline).code, 'not_permitted');
  const member = evaluate({ config: cfg, requests: person('deliver-target'), parentCeiling: AUTO_NET, role: 'swarm-member', isolation: ISOLATED });
  assert.equal(deliver(member).code, 'not_permitted');
  assert.equal(validatePushDestination({ mode: 'delivery', access: ok, config: null, remote: 'origin', destination: 'main', deliveryTarget: 'main', repoDefaultBranch: 'main' }).code, 'remote_not_allowed');
});
