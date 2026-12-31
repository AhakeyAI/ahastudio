// Playbooks an eval run compares: the shared document `setup-notes/playbook.md` a Workstream template starts
// with, which the app adds to the Orchestrator's instructions at launch.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { repoRoot, SETUP_NOTES_MAX_BYTES, SETUP_NOTES_PREFIX } from './dist.mjs';

/** The app's limit for a template's playbook (`PLAYBOOK_MAX_BYTES` in workstream-templates.ts). */
export const PLAYBOOK_MAX_BYTES = 2_400;

export const PLAYBOOK_DOC = `${SETUP_NOTES_PREFIX}playbook.md`;

/** The run without a playbook, as the eval has always worked. */
export const NO_PLAYBOOK = Object.freeze({ label: 'none', text: null, sha256: null, source: 'none' });

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * What `collectSetupNotes` (local-shared-space.ts) makes of a space holding only this playbook. The app cuts
 * notes over its budget; here that is an error, because the run would then measure another text than the file.
 */
export function playbookNotes(text) {
  const notes = `Setup notes for this Workstream (Shared File Space ${SETUP_NOTES_PREFIX}; follow them):\n\n### ${PLAYBOOK_DOC}\n${text.trim()}`;
  const bytes = Buffer.byteLength(notes, 'utf8');
  if (bytes > SETUP_NOTES_MAX_BYTES) throw new Error(`the playbook takes ${bytes} bytes as setup notes, over the app's ${SETUP_NOTES_MAX_BYTES}`);
  return notes;
}

/** A built-in template's playbook, rendered by the app's own code from the TypeScript source. */
export async function templatePlaybook(id) {
  const { build } = await import('esbuild');
  const bundled = await build({
    entryPoints: [join(repoRoot, 'src', 'lib', 'workstream-templates.ts')],
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
  });
  const lib = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const template = lib.WORKSTREAM_CATEGORIES.flatMap((category) => category.templates).find((entry) => entry.id === id);
  if (!template) throw new Error(`unknown Workstream template: ${id}`);
  const text = lib.workstreamPlaybook(template);
  if (!text) throw new Error(`the template ${id} has no playbook`);
  return { text, source: `template:${id}@${template.version ?? 1}` };
}

/** `none`, `<label>=template:<id>` or `<label>=<file>`. */
export async function loadPlaybook(spec) {
  if (spec === 'none') return NO_PLAYBOOK;
  const [, label, from] = /^([\w.-]+)=(.+)$/s.exec(spec) ?? [];
  if (!label || label === 'none') throw new Error(`--playbook takes none, <label>=template:<id> or <label>=<file>, not "${spec}"`);
  const { text, source } = from.startsWith('template:')
    ? await templatePlaybook(from.slice('template:'.length))
    : { text: await readFile(from, 'utf8'), source: 'file' };
  if (!text.trim()) throw new Error(`the playbook "${label}" is empty; use --playbook none to run without one`);
  playbookNotes(text);
  return { label, text, sha256: sha256(text), source };
}

export async function loadPlaybooks(specs) {
  const playbooks = await Promise.all(specs.map(loadPlaybook));
  const repeated = playbooks.find((playbook, index) => playbooks.findIndex((other) => other.label === playbook.label) !== index);
  if (repeated) throw new Error(`two playbooks are called "${repeated.label}"`);
  return playbooks;
}
