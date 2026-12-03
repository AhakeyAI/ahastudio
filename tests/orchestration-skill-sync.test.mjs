import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ORCHESTRATION_PLAYBOOKS } from '../dist-electron/orchestration/orchestration-playbooks.js';
import {
  getBundledSkillContent,
  ORCHESTRATION_SKILL_MARKDOWN,
  syncBundledOrchestrationSkills,
} from '../dist-electron/orchestration/orchestration-skill-sync.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');

function fixtureHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'aha-skill-sync-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, skillDir: join(home, '.agents', 'skills', 'orchestration') };
}

const sync = (home) => syncBundledOrchestrationSkills({ homeDir: home, env: {} });
const manifestPath = (skillDir) => join(skillDir, '.aha-skill-digests.json');
const readManifest = (skillDir) => JSON.parse(readFileSync(manifestPath(skillDir), 'utf8'));

test('sync installs every playbook with its digest and stays idempotent', (t) => {
  const { home, skillDir } = fixtureHome(t);
  const first = sync(home);
  const manifest = readManifest(skillDir);
  for (const [name, body] of Object.entries(ORCHESTRATION_PLAYBOOKS)) {
    assert.equal(readFileSync(join(skillDir, 'playbooks', name), 'utf8'), body);
    assert.equal(manifest[`playbooks/${name}`], sha(body));
  }
  assert.ok(first.installedSkillDirs.some((entry) => entry.provider === 'shared' && entry.skillDir === skillDir));
  const second = sync(home);
  assert.deepEqual([second.updatedFiles, second.skippedFiles, second.updatesAvailable], [[], [], []]);
});

test('an unmodified file from an older release is upgraded, an edited one is kept and flagged', (t) => {
  const { home, skillDir } = fixtureHome(t);
  sync(home);
  const pristine = join(skillDir, 'playbooks', 'triage-ladder.md');
  const edited = join(skillDir, 'playbooks', 'advisor.md');
  const oldRelease = '# old bundled playbook\n';
  const userEdit = '# my advisor rules\n';
  writeFileSync(pristine, oldRelease);
  writeFileSync(edited, userEdit);
  // As if an older release wrote `oldRelease` for both files and the user then edited advisor.md.
  writeFileSync(manifestPath(skillDir), JSON.stringify({
    ...readManifest(skillDir),
    'playbooks/triage-ladder.md': sha(oldRelease),
    'playbooks/advisor.md': sha(oldRelease),
  }));

  const result = sync(home);
  assert.equal(readFileSync(pristine, 'utf8'), ORCHESTRATION_PLAYBOOKS['triage-ladder.md']);
  assert.ok(result.updatedFiles.includes(pristine));
  assert.equal(readFileSync(edited, 'utf8'), userEdit);
  assert.deepEqual(result.updatesAvailable, [edited]);
  // The base digest survives, so later syncs keep reporting the pending update.
  assert.equal(readManifest(skillDir)['playbooks/advisor.md'], sha(oldRelease));
  assert.deepEqual(sync(home).updatesAvailable, [edited]);

  rmSync(edited);
  const restored = sync(home);
  assert.equal(readFileSync(edited, 'utf8'), ORCHESTRATION_PLAYBOOKS['advisor.md']);
  assert.deepEqual(restored.updatesAvailable, []);
});

test('an edit made against the current release is kept without claiming a new version', (t) => {
  const { home, skillDir } = fixtureHome(t);
  sync(home);
  const edited = join(skillDir, 'playbooks', 'review-verify.md');
  writeFileSync(edited, '# stricter house rules\n');
  const result = sync(home);
  assert.equal(readFileSync(edited, 'utf8'), '# stricter house rules\n');
  assert.ok(result.skippedFiles.includes(edited));
  assert.deepEqual(result.updatesAvailable, []);
});

test('retired managed files are removed only while unmodified and only inside the skill', (t) => {
  const { home, skillDir } = fixtureHome(t);
  sync(home);
  const outside = join(home, '.agents', 'skills', 'victim.md');
  writeFileSync(outside, 'keep me');
  mkdirSync(join(skillDir, 'references'), { recursive: true });
  writeFileSync(join(skillDir, 'references', 'retired.md'), 'old');
  writeFileSync(join(skillDir, 'playbooks', 'retired-edited.md'), 'user edit');
  writeFileSync(manifestPath(skillDir), JSON.stringify({
    ...readManifest(skillDir),
    'references/retired.md': sha('old'),
    'playbooks/retired-edited.md': sha('old'),
    '../victim.md': sha('keep me'),
  }));

  const result = sync(home);
  assert.equal(existsSync(join(skillDir, 'references', 'retired.md')), false);
  assert.deepEqual(result.removedFiles, [join(skillDir, 'references', 'retired.md')]);
  assert.equal(readFileSync(join(skillDir, 'playbooks', 'retired-edited.md'), 'utf8'), 'user edit');
  assert.equal(readFileSync(outside, 'utf8'), 'keep me');
  const manifest = readManifest(skillDir);
  for (const key of ['references/retired.md', 'playbooks/retired-edited.md', '../victim.md']) assert.equal(key in manifest, false, key);
});

test('a foreign orchestration skill is left alone and the playbooks go to the fallback skill', (t) => {
  const { home, skillDir } = fixtureHome(t);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: orchestration\n---\n# Another tool\n');
  const result = sync(home);
  const fallbackDir = join(home, '.agents', 'skills', 'aha-orchestration');
  assert.equal(existsSync(join(skillDir, 'playbooks')), false);
  assert.equal(readFileSync(join(fallbackDir, 'playbooks', 'dual-blind.md'), 'utf8'), ORCHESTRATION_PLAYBOOKS['dual-blind.md']);
  assert.ok(result.installedSkillDirs.some((entry) => entry.provider === 'shared' && entry.skillDir === fallbackDir));
  assert.deepEqual(result.updatesAvailable, []);
});

test('bundled playbooks are readable through the skills API', () => {
  const playbook = getBundledSkillContent({ reference: 'playbooks/rework-escalation.md' });
  assert.equal(playbook.reference, 'playbooks/rework-escalation.md');
  assert.equal(playbook.content, ORCHESTRATION_PLAYBOOKS['rework-escalation.md']);
  assert.equal(getBundledSkillContent({ reference: 'handoff-briefing.md' }).content, ORCHESTRATION_PLAYBOOKS['handoff-briefing.md']);
  assert.throws(() => getBundledSkillContent({ reference: 'playbooks/constructor' }), /Unknown reference/);
  const full = getBundledSkillContent({ full: true }).content;
  for (const body of Object.values(ORCHESTRATION_PLAYBOOKS)) assert.ok(full.includes(body));
  for (const name of Object.keys(ORCHESTRATION_PLAYBOOKS)) assert.ok(ORCHESTRATION_SKILL_MARKDOWN.includes(`playbooks/${name}`), name);
});

test('an edited AhaStation SKILL.md keeps its directory, playbooks and references in sync', (t) => {
  const { home, skillDir } = fixtureHome(t);
  sync(home);
  const entry = join(skillDir, 'SKILL.md');
  const userEntry = `${ORCHESTRATION_SKILL_MARKDOWN}\n## My house rules\n`;
  const oldPlaybook = '# old triage\n';
  writeFileSync(entry, userEntry);
  writeFileSync(join(skillDir, 'playbooks', 'triage-ladder.md'), oldPlaybook);
  writeFileSync(manifestPath(skillDir), JSON.stringify({
    ...readManifest(skillDir),
    'SKILL.md': sha('# older bundled entry\n'),
    'playbooks/triage-ladder.md': sha(oldPlaybook),
  }));

  const result = sync(home);
  assert.equal(readFileSync(entry, 'utf8'), userEntry);
  assert.deepEqual(result.updatesAvailable, [entry]);
  assert.equal(readFileSync(join(skillDir, 'playbooks', 'triage-ladder.md'), 'utf8'), ORCHESTRATION_PLAYBOOKS['triage-ladder.md']);
  assert.equal(existsSync(join(home, '.agents', 'skills', 'aha-orchestration')), false);
  assert.ok(result.installedSkillDirs.some((e) => e.provider === 'shared' && e.skillDir === skillDir));
});

test('another tool overwriting an AhaStation-written SKILL.md still moves AhaStation to the fallback skill', (t) => {
  const { home, skillDir } = fixtureHome(t);
  sync(home);
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: orchestration\n---\n# Orca workers\n');
  const result = sync(home);
  const fallbackDir = join(home, '.agents', 'skills', 'aha-orchestration');
  assert.ok(existsSync(join(fallbackDir, 'playbooks', 'triage-ladder.md')));
  assert.ok(result.installedSkillDirs.some((e) => e.provider === 'shared' && e.skillDir === fallbackDir));
  assert.deepEqual(result.updatesAvailable, []);
});

test('one failed directory preserves earlier and later playbook installs', (t) => {
  const { home } = fixtureHome(t);
  writeFileSync(join(home, '.claude'), 'blocked');
  const result = sync(home);
  assert.deepEqual(result.failedTargets.map(target => target.provider), ['claude']);
  for (const provider of ['shared', 'gemini']) {
    const target = result.installedSkillDirs.find(entry => entry.provider === provider);
    assert.ok(target);
    assert.ok(existsSync(join(target.skillDir, 'playbooks', 'triage-ladder.md')));
  }
});
