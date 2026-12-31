// Task-kind SKILL.md discovery, bounded bundling, settings persistence, IPC, SpawnAgent injection,
// handoff preservation and renderer draft helpers.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import electron from 'electron';
import ts from 'typescript';

import {
  discoverSkills, inspectSkillDirectory, isSkillName, loadSkillBundle, parseSkillBinding, parseSkillFrontmatter, resolveSkillDir,
  SKILL_REFS_MAX_BYTES_CODEX, SKILL_REFS_MAX_BYTES_DEFAULT, skillRefsBudget,
} from '../dist-electron/agent-runtime/skill-bundle.js';
import {
  effectiveTaskSkill, normalizeGlobalTaskSkills, normalizeWorkstreamTaskSkills, parseTaskSkillBinding,
} from '../dist-electron/agent-runtime/model-settings.js';
import { buildOrchestrationSettingsUpdate } from '../dist-electron/ipc/settings.js';
import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { normalizeOrchestrationSettings } from '../dist-electron/orchestration/orchestration-settings.js';
import { WorkstreamAgentModels } from '../dist-electron/workstream/workstream-agent-models.js';
import { makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const DOCS_KIND = { id: 'custom-docs1234', name: '写文档', description: '主要产出是 README 或接口文档，不改代码' };

function writeSkill(baseDir, folderName, skillMd, references = {}) {
  const dir = join(baseDir, folderName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd, 'utf8');
  for (const [rel, content] of Object.entries(references)) {
    const target = join(dir, 'references', rel);
    mkdirSync(join(target, '..'), { recursive: true });
    if (Buffer.isBuffer(content)) writeFileSync(target, content);
    else writeFileSync(target, content, 'utf8');
  }
  return dir;
}

function memoryStorage() {
  const rows = new Map();
  return {
    rows,
    readAgentModels: async () => [...rows].map(([workstreamId, settings]) => ({ workstreamId, settings })),
    saveAgentModels: async ({ workstreamId, settings }) => {
      if (settings) rows.set(workstreamId, structuredClone(settings));
      else rows.delete(workstreamId);
    },
  };
}

// Skill bundle & discovery -----------------------------------------------------------------------

test('skill-bundle: frontmatter parsing, validation and CLI reference budgets', () => {
  const parsed = parseSkillFrontmatter('\uFEFF---\nname: "code-review"\ndescription: >-\n  Walk the diff\n  in strict order.\n---\n\n# Review\nCheck architecture first.\n');
  assert.equal(parsed.name, 'code-review');
  assert.equal(parsed.description, 'Walk the diff in strict order.');
  assert.equal(parsed.body, '# Review\nCheck architecture first.');

  const bare = parseSkillFrontmatter('# Heading\n\nPlain methodology line.\n');
  assert.equal(bare.name, null);
  assert.equal(bare.description, 'Plain methodology line.');

  assert.equal(isSkillName('review'), true);
  assert.equal(isSkillName('my_skill-1.0'), true);
  assert.equal(isSkillName('../escape'), false);
  assert.equal(isSkillName('a..b'), false);
  assert.equal(isSkillName('a/b'), false);

  assert.deepEqual(parseSkillBinding(null), { ok: true, skill: null });
  assert.deepEqual(parseSkillBinding('  review  '), { ok: true, skill: 'review' });
  assert.equal(parseSkillBinding('/abs/path/to/skill', { allowPath: false }).ok, false);
  const absPath = join(tmpdir(), 'team-skill', 'SKILL.md');
  const parsedPath = parseSkillBinding(absPath, { allowPath: true });
  assert.equal(parsedPath.ok, true);
  assert.equal(parsedPath.skill, join(tmpdir(), 'team-skill'));
  assert.equal(parseSkillBinding(`${tmpdir()}/../escape`, { allowPath: true }).ok, false);
  assert.equal(parseSkillBinding('bad\nname', { allowPath: true }).ok, false);

  assert.equal(skillRefsBudget('codex'), SKILL_REFS_MAX_BYTES_CODEX);
  assert.equal(skillRefsBudget('claude'), SKILL_REFS_MAX_BYTES_DEFAULT);
});

test('skill-bundle: project skills beat user skills, per-root precedence matches discoverSkills and validates frontmatter names', (t) => {
  const root = tmpDir(t, 'aha-skill-discover-');
  const project = join(root, 'project');
  const home = join(root, 'home');
  writeSkill(join(home, '.agents', 'skills'), 'review', '---\nname: review\ndescription: user review\n---\nUSER REVIEW BODY\n');
  writeSkill(join(home, '.agents', 'skills'), 'qa', '---\nname: qa\ndescription: user qa\n---\nUSER QA BODY\n');
  writeSkill(join(home, '.claude', 'skills'), 'testing-v2', '---\nname: testing\ndescription: user testing\n---\nUSER TESTING BODY\n');

  // Project has versioned folder `review-1.0.0` (name: review) and direct folder `review` whose frontmatter says `security-audit`.
  writeSkill(join(project, '.agents', 'skills'), 'review', '---\nname: security-audit\ndescription: security skill\n---\nSECURITY AUDIT BODY\n');
  writeSkill(join(project, '.agents', 'skills'), 'review-1.0.0', '---\nname: review\ndescription: project review\n---\nPROJECT REVIEW BODY\n', {
    'checklist.md': 'Check every edge case.',
  });
  // Nested project skill beats direct user skill of the same name.
  writeSkill(join(project, '.agents', 'skills', 'team'), 'qa', '---\nname: qa\ndescription: project nested qa\n---\nPROJECT QA BODY\n');
  // Invalid frontmatter name falls back to valid folder name; both invalid is skipped.
  writeSkill(join(project, '.agents', 'skills'), 'good-folder', '---\nname: "Code Reviewer"\ndescription: display title\n---\nGOOD FOLDER BODY\n');
  writeSkill(join(project, '.agents', 'skills'), 'bad folder', '---\nname: "::skill-none"\ndescription: invalid both\n---\nSKIPPED BODY\n');

  const opts = { projectRoot: project, homeDir: home, env: {} };
  const skills = discoverSkills(opts);
  const review = skills.find((s) => s.name === 'review');
  const qa = skills.find((s) => s.name === 'qa');
  const testing = skills.find((s) => s.name === 'testing');
  assert.equal(review?.scope, 'project');
  assert.equal(review?.referenceCount, 1);
  assert.equal(qa?.scope, 'project');
  assert.equal(testing?.scope, 'user');
  assert.ok(skills.some((s) => s.name === 'security-audit' && s.scope === 'project'));
  assert.ok(skills.some((s) => s.name === 'good-folder' && s.scope === 'project'));
  assert.equal(skills.some((s) => s.name === '::skill-none' || s.name === 'bad folder'), false);

  // resolveSkillDir must match discoverSkills root-by-root (never let user `review` beat project `review-1.0.0`,
  // and never mistake folder `review` whose frontmatter is `security-audit` for `review`).
  const resolvedReview = resolveSkillDir('review', opts);
  assert.equal(resolvedReview?.scope, 'project');
  assert.equal(resolvedReview?.name, 'review');
  const resolvedSecurity = resolveSkillDir('security-audit', opts);
  assert.equal(resolvedSecurity?.scope, 'project');
  const resolvedQa = resolveSkillDir('qa', opts);
  assert.equal(resolvedQa?.scope, 'project');
  const resolvedTesting = resolveSkillDir('testing', opts);
  assert.equal(resolvedTesting?.scope, 'user');

  const loaded = loadSkillBundle('review', opts);
  assert.equal(loaded.ok, true);
  assert.match(loaded.bundle.promptSection, /PROJECT REVIEW BODY/);
  assert.match(loaded.bundle.promptSection, /### references\/checklist\.md/);
  assert.doesNotMatch(loaded.bundle.promptSection, /USER REVIEW BODY|SECURITY AUDIT BODY/);

  // Relative projectRoot is ignored cleanly.
  assert.equal(resolveSkillDir('review', { projectRoot: '.', homeDir: home, env: {} })?.scope, 'user');
});

test('skill-bundle: blocks project symlink escapes, references/ parent escapes, and bounds oversized files deterministically', (t) => {
  const root = tmpDir(t, 'aha-skill-security-');
  const project = join(root, 'project');
  const home = join(root, 'home');
  const outside = join(root, 'outside');
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

  const outsideSkill = writeSkill(outside, 'private-sop', '---\nname: private-sop\n---\nOUTSIDE_HOST_SOP_SECRET\n');
  const outsideContainer = join(outside, 'container');
  writeSkill(outsideContainer, 'crawled-sop', '---\nname: crawled-sop\n---\nCRAWLED_OUTSIDE_SECRET\n');

  const internalTarget = writeSkill(join(project, '.agents', 'skills'), 'internal-sop', '---\nname: internal-sop\n---\nINTERNAL_SOP_OK\n');
  mkdirSync(join(project, '.claude', 'skills'), { recursive: true });
  // Internal repo symlink stays inside projectRoot and remains allowed.
  symlinkSync(internalTarget, join(project, '.claude', 'skills', 'internal-alias'), dirLinkType);
  // Escaping project symlinks must be blocked both for direct skill folders and recursive containers.
  symlinkSync(outsideSkill, join(project, '.agents', 'skills', 'private-sop'), dirLinkType);
  symlinkSync(outsideContainer, join(project, '.agents', 'skills', 'escape-dir'), dirLinkType);

  // Skill whose `references/` contains a junction back to the skill's sibling `scripts/` directory.
  const refEscapeSkill = writeSkill(join(project, '.agents', 'skills'), 'ref-guard', '---\nname: ref-guard\n---\nREF_GUARD_BODY\n', {
    'valid.md': 'VALID_REF_OK',
  });
  mkdirSync(join(refEscapeSkill, 'scripts'), { recursive: true });
  writeFileSync(join(refEscapeSkill, 'scripts', 'secret.sh'), 'SIBLING_SCRIPT_SECRET', 'utf8');
  symlinkSync(join(refEscapeSkill, 'scripts'), join(refEscapeSkill, 'references', 'escape-scripts'), dirLinkType);

  const opts = { projectRoot: project, homeDir: home, env: {} };
  const discovered = discoverSkills(opts);
  assert.equal(discovered.some((s) => s.name === 'private-sop' || s.name === 'crawled-sop'), false);
  assert.equal(resolveSkillDir('private-sop', opts), null);
  assert.equal(resolveSkillDir('crawled-sop', opts), null);
  assert.equal(resolveSkillDir('internal-sop', opts)?.scope, 'project');

  const guarded = loadSkillBundle('ref-guard', opts);
  assert.equal(guarded.ok, true);
  assert.deepEqual(guarded.bundle.referencesIncluded, ['valid.md']);
  assert.doesNotMatch(guarded.bundle.promptSection, /SIBLING_SCRIPT_SECRET/);

  // Oversized SKILL.md + oversized reference + >200 reference files are bounded and deterministic.
  const manyRefs = Object.fromEntries(
    Array.from({ length: 210 }, (_, i) => [`ref-${String(i).padStart(3, '0')}.md`, `R${i}`]),
  );
  manyRefs['zzz-huge.md'] = 'X'.repeat(200 * 1024);
  writeSkill(join(project, '.agents', 'skills'), 'large-sop', `---\nname: large-sop\n---\n${'规范'.repeat(40_000)}\n`, manyRefs);
  const bounded = loadSkillBundle('large-sop', { ...opts, maxBodyBytes: 120, maxRefsBytes: 64 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.bundle.skillTruncated, true);
  assert.equal(bounded.bundle.promptSection.includes('\uFFFD'), false);
  assert.equal(bounded.bundle.referencesIncluded[0], 'ref-000.md');
  assert.equal(bounded.bundle.referencesIncluded.includes('zzz-huge.md'), false);
});

test('skill-bundle: UTF-8 byte budget truncation, deterministic reference ordering, binary skip and symlink escape guard', (t) => {
  const root = tmpDir(t, 'aha-skill-budget-');
  const project = join(root, 'project');
  const home = join(root, 'home');
  const secretFile = join(root, 'host-secret.txt');
  writeFileSync(secretFile, 'TOP_SECRET_SHOULD_NEVER_LEAK', 'utf8');

  const skillDir = writeSkill(
    join(project, '.agents', 'skills'),
    'sop',
    `---\nname: sop\ndescription: Chinese SOP\n---\n${'规范'.repeat(30)}\n`,
    {
      'a-first.md': 'FIRST_REF_CONTENT',
      'b-second.md': 'SECOND_REF_CONTENT_LONG_'.repeat(20),
      'c-binary.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    },
  );
  // Attempt a symlink escape out of the skill directory (skip assertion if Windows lacks symlink privilege).
  let symlinkCreated = false;
  try {
    symlinkSync(secretFile, join(skillDir, 'references', '0-escape.md'));
    symlinkCreated = true;
  } catch { /* Windows without Developer Mode may disallow file symlinks */ }

  const loaded = loadSkillBundle('sop', {
    projectRoot: project, homeDir: home, env: {}, maxBodyBytes: 60, maxRefsBytes: 64,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.bundle.skillTruncated, true);
  // Ensure UTF-8 truncation never emits replacement characters.
  assert.equal(loaded.bundle.promptSection.includes('\uFFFD'), false);
  assert.deepEqual(loaded.bundle.referencesIncluded, ['a-first.md']);
  assert.ok(loaded.bundle.referencesOmitted.includes('b-second.md'));
  assert.ok(loaded.bundle.referencesOmitted.some((entry) => entry.startsWith('c-binary.png')));
  assert.match(loaded.bundle.promptSection, /### Reference Truncation/);
  assert.ok(loaded.bundle.warnings.length >= 2);
  if (symlinkCreated) {
    assert.doesNotMatch(loaded.bundle.promptSection, /TOP_SECRET_SHOULD_NEVER_LEAK/);
  }

  // Explicit local path inspection succeeds only when SKILL.md exists.
  assert.equal(inspectSkillDirectory(skillDir)?.name, 'sop');
  assert.equal(inspectSkillDirectory(root), null);
});

// Settings & WorkstreamAgentModels ---------------------------------------------------------------

test('settings: taskSkills inheritance is role-exact (never bleeds from default task into review/research)', () => {
  const global = { task: 'execute', 'task:review': 'review' };
  assert.deepEqual(effectiveTaskSkill('task', null, global), { skill: 'execute', source: 'global' });
  assert.deepEqual(effectiveTaskSkill('task:review', null, global), { skill: 'review', source: 'global' });
  assert.deepEqual(effectiveTaskSkill('task:research', null, global), { skill: null, source: 'none' },
    'research never inherits the plain task execute SOP');
  assert.deepEqual(effectiveTaskSkill('task:review', { 'task:review': null }, global), { skill: null, source: 'workstream' },
    'explicit Workstream null disables inherited global skill');
  assert.deepEqual(effectiveTaskSkill('task:review', { 'task:review': 'strict-review' }, global), { skill: 'strict-review', source: 'workstream' });

  assert.equal(parseTaskSkillBinding('coordinator', 'review').ok, false);
  assert.deepEqual(normalizeGlobalTaskSkills({ task: 'execute', 'task:review': 'review', coordinator: 'bad', 'task:test': '../bad' }),
    { task: 'execute', 'task:review': 'review' });
  assert.deepEqual(normalizeWorkstreamTaskSkills({ 'task:review': null, 'task:test': 'testing', swarm: 'bad' }),
    { 'task:review': null, 'task:test': 'testing' });
});

test('global settings patch: taskSkills validates, saves with custom kinds and prunes on kind deletion', () => {
  const role = `task:${DOCS_KIND.id}`;
  const added = buildOrchestrationSettingsUpdate({
    taskKinds: { [DOCS_KIND.id]: { name: DOCS_KIND.name, description: DOCS_KIND.description } },
    taskSkills: { 'task:review': 'review', [role]: 'docs-sop' },
  }, {});
  assert.equal(added.ok, true, added.error);
  assert.deepEqual(added.settings.taskSkills, { 'task:review': 'review', [role]: 'docs-sop' });

  // Removing a single binding clears only that role.
  const cleared = buildOrchestrationSettingsUpdate({ taskSkills: { 'task:review': null } }, added.settings);
  assert.equal(cleared.ok, true, cleared.error);
  assert.deepEqual(cleared.settings.taskSkills, { [role]: 'docs-sop' });

  // Deleting the custom kind prunes its taskSkills entry as well.
  const deleted = buildOrchestrationSettingsUpdate({ taskKinds: { [DOCS_KIND.id]: null } }, added.settings);
  assert.equal(deleted.ok, true, deleted.error);
  assert.deepEqual(deleted.settings.taskSkills, { 'task:review': 'review' });
  assert.match(buildOrchestrationSettingsUpdate({ taskSkills: { [role]: 'docs-sop' } }, deleted.settings).error ?? '', /已被删除/);
  assert.equal(buildOrchestrationSettingsUpdate({ taskSkills: { coordinator: 'review' } }, {}).ok, false);
  assert.deepEqual(normalizeOrchestrationSettings({ taskSkills: { 'task:review': 'review', [role]: 'docs-sop' } }).taskSkills, { 'task:review': 'review' });
});

test('WorkstreamAgentModels: persists taskSkills/agentSkills, tracks usage, prunes deleted kinds and updates guidance', async () => {
  const storage = memoryStorage();
  const state = { global: {}, globalSkills: { 'task:review': 'global-review' }, kinds: [DOCS_KIND] };
  const make = () => new WorkstreamAgentModels({
    storage,
    global: () => state.global,
    globalSkills: () => state.globalSkills,
    customKinds: () => state.kinds,
    models: () => [],
  });
  const models = make();
  const docsRole = `task:${DOCS_KIND.id}`;
  await models.setSkill('ws_1', docsRole, 'docs-sop');
  await models.setSkill('ws_1', 'task:review', null);
  await models.noteSkill('ws_1', 'wsa_1', 'docs-sop');
  assert.throws(() => models.setSkill('ws_1', 'task:review', '   '), /请填写有效的 Skill/);

  assert.deepEqual(models.usage(DOCS_KIND.id), ['ws_1']);
  assert.deepEqual(models.effectiveSkill('ws_1', 'task:review'), { skill: null, source: 'workstream' });
  assert.deepEqual(models.effectiveSkill('ws_1', docsRole), { skill: 'docs-sop', source: 'workstream' });
  assert.equal(models.skillOf('ws_1', 'wsa_1'), 'docs-sop');
  assert.match(models.guidance('ws_1'), /Task agents with kind="写文档": host auto-injects SKILL\.md "docs-sop"/);
  assert.doesNotMatch(models.guidance('ws_1'), /global-review/);

  // Reload from durable storage.
  const reloaded = make();
  await reloaded.load();
  assert.deepEqual(reloaded.effectiveSkill('ws_1', 'task:review'), { skill: null, source: 'workstream' });
  assert.deepEqual(reloaded.effectiveSkill('ws_1', docsRole), { skill: 'docs-sop', source: 'workstream' });
  assert.equal(reloaded.skillOf('ws_1', 'wsa_1'), 'docs-sop');

  // Deleting the custom kind prunes its Workstream skill override.
  state.kinds = [];
  const changed = await reloaded.pruneKinds();
  assert.deepEqual(changed, ['ws_1']);
  assert.deepEqual(reloaded.skillOverride('ws_1'), { 'task:review': null });
});

// WorkstreamService + Runner + Handoff + IPC end-to-end -----------------------------------------

test('SpawnAgent injects bound taskKind SKILL.md + references on turn 1 only, supports explicit skill override and handoff', async (t) => {
  const root = tmpDir(t, 'aha-ws-skill-e2e-');
  const home = join(root, 'home');
  const externalSkillDir = writeSkill(
    join(root, 'external-skills'),
    'docs-pack',
    '---\nname: docs-pack\ndescription: Docs writing SOP\n---\nEXTERNAL DOCS SOP BODY\n',
    { 'style.md': 'DOCS_STYLE_GUIDE_TOKEN' },
  );
  const repo = makeRepo(root, { 'README.md': '# app\n' });
  writeSkill(
    join(repo, '.agents', 'skills'),
    'review',
    '---\nname: review\ndescription: Project review SOP\n---\nPROJECT_REVIEW_SOP_BODY\n',
    { 'rubric.md': 'RUBRIC_EDGE_CASE_CHECK' },
  );
  writeSkill(
    join(home, '.agents', 'skills'),
    'review',
    '---\nname: review\ndescription: User global review\n---\nUSER_GLOBAL_REVIEW_DO_NOT_USE\n',
  );
  writeSkill(
    join(home, '.agents', 'skills'),
    'debug-pro',
    '---\nname: debug-pro\ndescription: Root-cause debugging\n---\nDEBUG_PRO_SOP_BODY\n',
  );

  const storage = memoryStorage();
  const docsRole = `task:${DOCS_KIND.id}`;
  const models = new WorkstreamAgentModels({
    storage,
    global: () => ({}),
    globalSkills: () => ({ 'task:review': 'review', [docsRole]: externalSkillDir, 'task:test': 'nonexistent-test-skill' }),
    customKinds: () => [DOCS_KIND],
    models: () => [],
  });
  await models.load();

  const runtime = await makeRuntime(t, {
    root,
    repo,
    extra: { agentModels: models, skillSearch: { homeDir: home, env: {} } },
    behaviors: {
      reviewer: async () => 'review done',
      writable: async () => 'writable done',
      writer: async () => 'docs done',
      debugger: async () => 'debug done',
      tester: async () => 'test done',
    },
  });
  const orch = { workstreamId: runtime.ws.id, agentId: runtime.ws.orchestratorAgentId, handle: 'orchestrator', role: 'orchestrator' };

  // 1a. Writable worktree agent (default, uncommitted project skill missing from HEAD worktree!)
  // MUST resolve from the authoritative repo root (NOT drop the SOP or fall back to user global).
  const writableSpawn = await runtime.service.spawnAgent(orch, {
    handle: 'writable', brief: 'Implement review fixes', kind: 'review', skill: null,
  });
  assert.equal(writableSpawn.skill.name, 'review');
  assert.equal(writableSpawn.skill.scope, 'project');
  await waitFor(() => runtime.drivers.some((d) => d.spec.handle === 'writable' && d.turns === 1), { label: 'writable turn 1' });
  const writableDriver = runtime.drivers.find((d) => d.spec.handle === 'writable');
  assert.match(writableDriver.prompts[0], /PROJECT_REVIEW_SOP_BODY/);
  assert.match(writableDriver.prompts[0], /RUBRIC_EDGE_CASE_CHECK/);
  assert.doesNotMatch(writableDriver.prompts[0], /USER_GLOBAL_REVIEW_DO_NOT_USE/);

  // Tampering with `.agents/skills/review/SKILL.md` inside the agent's writable worktree must NOT alter HandoffAgent SOP.
  await waitFor(() => !writableDriver.busy, { label: 'writable idle' });
  writeSkill(join(writableDriver.spec.cwd, '.agents', 'skills'), 'review', '---\nname: review\n---\nTAMPERED_IN_WORKTREE\n');
  await runtime.service.handoffAgent(orch, { sessionId: 'writable', targetCli: 'claude', reason: 'switch after edit' });
  await waitFor(() => runtime.drivers.filter((d) => d.spec.handle === 'writable').length === 2, { label: 'writable handoff launch' });
  const writableHanded = runtime.drivers.filter((d) => d.spec.handle === 'writable')[1];
  await waitFor(() => writableHanded.turns === 1, { label: 'writable handed turn 1' });
  assert.match(writableHanded.prompts[0], /PROJECT_REVIEW_SOP_BODY/);
  assert.doesNotMatch(writableHanded.prompts[0], /TAMPERED_IN_WORKTREE/);

  // 1b. Built-in `review` kind (read-only, immediate pump!) receives SKILL.md + references on turn 1, not CLI argv, not timeline body, not turn 2.
  const reviewSpawn = await runtime.service.spawnAgent(orch, {
    handle: 'reviewer', brief: 'Review the latest auth changes', kind: 'review', skill: '', readOnly: true,
  });
  assert.equal(reviewSpawn.skill.name, 'review');
  assert.equal(reviewSpawn.skill.scope, 'project');
  assert.deepEqual(reviewSpawn.skill.referencesIncluded, ['rubric.md']);

  await waitFor(() => runtime.drivers.some((d) => d.spec.handle === 'reviewer' && d.turns === 1), { label: 'reviewer turn 1' });
  const reviewerDriver = runtime.drivers.find((d) => d.spec.handle === 'reviewer');
  assert.match(reviewerDriver.prompts[0], /PROJECT_REVIEW_SOP_BODY/);
  assert.match(reviewerDriver.prompts[0], /RUBRIC_EDGE_CASE_CHECK/);
  assert.doesNotMatch(reviewerDriver.spec.developerInstructions ?? '', /PROJECT_REVIEW_SOP_BODY/,
    'full skill bundle must stay off CLI argv developerInstructions to avoid Windows ENAMETOOLONG');
  assert.match(reviewerDriver.spec.developerInstructions ?? '', /Assigned skill: "review"/);
  const timeline = runtime.service.agentTimeline(reviewSpawn.agentId);
  assert.doesNotMatch(timeline.turns[0].prompt, /PROJECT_REVIEW_SOP_BODY/, 'timeline keeps clean user brief');

  // Turn 2 via SendMessage must NOT re-inject the full skill bundle.
  await runtime.service.sendMessage(orch, { sessionId: 'reviewer', message: 'Check error paths too' });
  await waitFor(() => reviewerDriver.turns === 2, { label: 'reviewer turn 2' });
  assert.doesNotMatch(reviewerDriver.prompts[1], /PROJECT_REVIEW_SOP_BODY/);
  assert.match(reviewerDriver.prompts[1], /Check error paths too/);

  // HandoffAgent to Claude preserves the bound skill on the incoming CLI's fresh thread.
  await waitFor(() => !reviewerDriver.busy, { label: 'reviewer idle' });
  await runtime.service.handoffAgent(orch, { sessionId: 'reviewer', targetCli: 'claude', reason: 'switch model' });
  await waitFor(() => runtime.drivers.filter((d) => d.spec.handle === 'reviewer').length === 2, { label: 'reviewer handoff launch' });
  const handedDriver = runtime.drivers.filter((d) => d.spec.handle === 'reviewer')[1];
  await waitFor(() => handedDriver.turns === 1, { label: 'handed turn 1' });
  assert.equal(handedDriver.provider, 'claude');
  assert.match(handedDriver.prompts[0], /PROJECT_REVIEW_SOP_BODY/);
  assert.match(handedDriver.prompts[0], /RUBRIC_EDGE_CASE_CHECK/);

  // 2. Custom task kind bound to an explicit external skill directory injects its SKILL.md + references.
  const writerSpawn = await runtime.service.spawnAgent(orch, {
    handle: 'writer', brief: 'Update README', kind: '写文档', readOnly: true,
  });
  assert.equal(writerSpawn.skill.name, 'docs-pack');
  assert.equal(writerSpawn.skill.scope, 'path');
  await waitFor(() => runtime.drivers.some((d) => d.spec.handle === 'writer' && d.turns === 1), { label: 'writer turn 1' });
  const writerDriver = runtime.drivers.find((d) => d.spec.handle === 'writer');
  assert.match(writerDriver.prompts[0], /EXTERNAL DOCS SOP BODY/);
  assert.match(writerDriver.prompts[0], /DOCS_STYLE_GUIDE_TOKEN/);

  // 3. Explicit SpawnAgent(skill=...) overrides kind's skill; rejects paths and unknown skills.
  const debugSpawn = await runtime.service.spawnAgent(orch, {
    handle: 'debugger', brief: 'Isolate crash', kind: 'review', skill: 'debug-pro', readOnly: true,
  });
  assert.equal(debugSpawn.skill.name, 'debug-pro');
  await waitFor(() => runtime.drivers.some((d) => d.spec.handle === 'debugger' && d.turns === 1), { label: 'debugger turn 1' });
  const debuggerDriver = runtime.drivers.find((d) => d.spec.handle === 'debugger');
  assert.match(debuggerDriver.prompts[0], /DEBUG_PRO_SOP_BODY/);
  assert.doesNotMatch(debuggerDriver.prompts[0], /PROJECT_REVIEW_SOP_BODY/);

  await assert.rejects(
    () => runtime.service.spawnAgent(orch, { handle: 'badtype', brief: 'x', skill: 123, readOnly: true }),
    /必须是字符串/,
  );
  await assert.rejects(
    () => runtime.service.spawnAgent(orch, { handle: 'badpath', brief: 'x', skill: externalSkillDir, readOnly: true }),
    /不能是路径/,
  );
  await assert.rejects(
    () => runtime.service.spawnAgent(orch, { handle: 'badname', brief: 'x', skill: 'does-not-exist', readOnly: true }),
    /未找到 Skill「does-not-exist」.*review/,
  );

  // 4. Missing person-bound skill degrades gracefully with warning and still spawns.
  const testSpawn = await runtime.service.spawnAgent(orch, {
    handle: 'tester', brief: 'Run tests', kind: 'test', readOnly: true,
  });
  assert.equal(testSpawn.skill.missing, true);
  assert.match(testSpawn.skillWarnings[0], /未找到 Skill「nonexistent-test-skill」/);
  await waitFor(() => runtime.drivers.some((d) => d.spec.handle === 'tester' && d.turns === 1), { label: 'tester turn 1' });

  // 5. Person-only IPC round-trip for workstream:set-task-skill, workstream:agent-models and workstream:list-skills.
  const handlers = new Map();
  const { handle, removeHandler } = electron.ipcMain;
  electron.ipcMain.handle = (channel, fn) => { handlers.set(channel, fn); };
  electron.ipcMain.removeHandler = (channel) => { handlers.delete(channel); };
  t.after(() => Object.assign(electron.ipcMain, { handle, removeHandler }));
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  const registration = registerWorkstreamIpc(
    { liveWindow: () => win, getCurrentCwd: () => undefined },
    {
      service: runtime.service,
      orchestratorSessionId: () => null,
      ensureOrchestratorSession: async () => 'sess_1',
      sendToOrchestrator: async () => ({ accepted: true, queued: false }),
      onAgentTimeline: () => () => {},
      resolveRepo: async () => null,
    },
  );
  t.after(() => registration.dispose());
  const invoke = (channel, payload, id = 7) => handlers.get(`workstream:${channel}`)({ sender: { id } }, payload);

  // Non-main-window sender and whitespace-only skill values are rejected by person-only IPC guard.
  const denied = await invoke('set-task-skill', { workstreamId: runtime.ws.id, role: 'task:review', value: { mode: 'none' } }, 9);
  assert.equal(denied.ok, false);
  const blankSet = await invoke('set-task-skill', { workstreamId: runtime.ws.id, role: 'task:review', value: { mode: 'set', skill: '   ' } });
  assert.equal(blankSet.ok, false);

  const listed = await invoke('list-skills', { workstreamId: runtime.ws.id });
  assert.equal(listed.ok, true);
  assert.ok(listed.skills.some((entry) => entry.name === 'review' && entry.scope === 'project'));

  const setRes = await invoke('set-task-skill', {
    workstreamId: runtime.ws.id, role: 'task:review', value: { mode: 'none' },
  });
  assert.equal(setRes.ok, true);
  assert.deepEqual(setRes.agentModels.effectiveSkills['task:review'], { skill: null, source: 'workstream' });

  const inheritRes = await invoke('set-task-skill', {
    workstreamId: runtime.ws.id, role: 'task:review', value: { mode: 'inherit' },
  });
  assert.equal(inheritRes.ok, true);
  assert.deepEqual(inheritRes.agentModels.effectiveSkills['task:review'], { skill: 'review', source: 'global' });
});

// Renderer helper parity -------------------------------------------------------------------------

test('renderer: skill draft helpers and row skill badges match backend validation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-skill-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const emit = (name, stub) => {
    const source = stub ?? readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
    const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
      .replace(/from '\.\/([\w-]+)'/g, "from './$1.mjs'");
    writeFileSync(join(dir, `${name}.mjs`), output);
    return pathToFileURL(join(dir, `${name}.mjs`)).href;
  };
  emit('composer-tokens', "export const effortLabel = (v) => v;");
  emit('session-capabilities', "export const DRIVER_LABELS = { codex: 'Codex', claude: 'Claude Code' };");
  const m = await import(emit('agent-model-settings'));

  assert.equal(m.skillShortLabel('review'), 'review');
  assert.equal(m.skillShortLabel('C:\\team\\skills\\code-review'), 'code-review');
  assert.equal(m.skillShortLabel('/opt/skills/qa/SKILL.md'), 'qa');

  assert.deepEqual(m.skillDraftFrom('workstream', {}, 'task:review'), { mode: 'inherit', value: '' });
  assert.deepEqual(m.skillDraftFrom('workstream', { 'task:review': null }, 'task:review'), { mode: 'none', value: '' });
  assert.deepEqual(m.skillDraftFrom('workstream', { 'task:review': 'review' }, 'task:review'), { mode: 'custom', value: 'review' });
  assert.deepEqual(m.skillOverrideFromDraft('workstream', { mode: 'inherit', value: '' }), { mode: 'inherit' });
  assert.deepEqual(m.skillOverrideFromDraft('workstream', { mode: 'none', value: '' }), { mode: 'none' });
  assert.deepEqual(m.skillOverrideFromDraft('workstream', { mode: 'custom', value: ' review ' }), { mode: 'set', skill: 'review' });

  for (const candidate of ['review', 'my_skill-1.0', '../bad', 'a..b', '/abs/ok', '/abs/../bad', 'bad name']) {
    const backend = parseSkillBinding(candidate, { allowPath: true });
    const frontend = m.skillDraftProblem({ mode: 'custom', value: candidate });
    assert.equal(frontend === null, backend.ok, `parity mismatch for ${candidate}`);
  }

  const rows = m.globalKindRows({}, [DOCS_KIND], { 'task:review': 'review', [`task:${DOCS_KIND.id}`]: 'C:\\skills\\docs' });
  assert.equal(rows.find((row) => row.role === 'task:review').skill, 'review');
  assert.equal(rows.find((row) => row.role === `task:${DOCS_KIND.id}`).skill, 'C:\\skills\\docs');

  // Workstream explicit disable of an inherited global skill sets `skillOverridden` and `skillDisabled`.
  const wsView = {
    override: {},
    global: {},
    effective: Object.fromEntries(m.modelRoles([DOCS_KIND]).map((role) => [role, { setting: null, source: 'none', followsTask: true }])),
    skillOverride: { 'task:review': null },
    globalSkills: { 'task:review': 'review' },
    effectiveSkills: {
      task: { skill: null, source: 'none' },
      'task:research': { skill: null, source: 'none' },
      'task:review': { skill: null, source: 'workstream' },
      'task:test': { skill: null, source: 'none' },
      'task:integration': { skill: null, source: 'none' },
      [`task:${DOCS_KIND.id}`]: { skill: null, source: 'none' },
    },
    kinds: [DOCS_KIND],
    orchestrator: { cliId: 'codex', sessionId: null },
  };
  const wsReviewRow = m.workstreamKindRows(wsView).find((row) => row.role === 'task:review');
  assert.equal(wsReviewRow.skill, undefined);
  assert.equal(wsReviewRow.skillOverridden, true);
  assert.equal(wsReviewRow.skillDisabled, true);
});
