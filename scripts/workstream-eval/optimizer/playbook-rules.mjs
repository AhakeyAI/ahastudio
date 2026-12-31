// What an optimizing agent may change in a template's playbook. The steps come from the template (`template.steps` in
// src/lib/workstream-templates.ts); everything around them is the app's wording, or promises the person relies on.
import { PLAYBOOK_MAX_BYTES } from '../playbooks.mjs';
import { ContractError } from './records.mjs';

const HEADING = '## 协调者怎么分工';
const MAX_STEPS = 8;

/** The text before the steps, the steps, and the text after them; null when it is not laid out that way. */
export function playbookParts(text) {
  const lines = text.split('\n');
  const start = lines.indexOf(HEADING) + 1;
  if (!start) return null;
  const length = lines.slice(start).findIndex((line) => !/^\d+\. \S/.test(line));
  if (length < 1) return null;
  const steps = lines.slice(start, start + length);
  return {
    before: lines.slice(0, start).join('\n'),
    steps: steps.map((line) => line.replace(/^\d+\. /, '')),
    numbered: steps.every((line, index) => line.startsWith(`${index + 1}. `)),
    after: lines.slice(start + length).join('\n'),
  };
}

/** File names and camelCase identifiers. Plain words are left out: a step may well say "release" or "review". */
const namesIn = (text) =>
  (text.match(/[A-Za-z_$][\w$-]*(?:\.[A-Za-z]\w*)?/g) ?? []).filter(
    (name) => /\.|[a-z][A-Z]/.test(name) && !/^readme\.md$/i.test(name),
  );

/**
 * Names that belong to the tasks and not to the job: files and identifiers in the scenarios that the Orchestrator's
 * own instructions never mention. A playbook that uses one has learned the test.
 */
export function taskNames(scenarios, instructions) {
  const known = new Set(namesIn(instructions));
  const texts = scenarios.flatMap((scenario) => [
    ...Object.keys(scenario.files ?? {}),
    ...scenario.turns.map((turn) => turn.message ?? ''),
  ]);
  return new Set(texts.flatMap(namesIn).filter((name) => !known.has(name)));
}

export function playbookValidator({ seed, forbiddenNames }) {
  const original = playbookParts(seed);
  if (!original?.numbered) throw new Error(`the playbook has no numbered steps under "${HEADING}"`);
  return ({ playbook_md: text }) => {
    const parts = playbookParts(text);
    if (!parts) throw new ContractError(`the numbered steps under "${HEADING}" are missing`);
    if (parts.before !== original.before || parts.after.trimEnd() !== original.after.trimEnd()) {
      throw new ContractError(
        `only the numbered steps under "${HEADING}" may change; the rest must stay exactly as it was`,
      );
    }
    if (!parts.numbered) throw new ContractError('the steps must be numbered 1, 2, 3 ... in order');
    if (parts.steps.length > MAX_STEPS) throw new ContractError(`more than ${MAX_STEPS} steps`);
    const bytes = Buffer.byteLength(text);
    if (bytes > PLAYBOOK_MAX_BYTES)
      throw new ContractError(`the playbook has ${bytes} bytes; ${PLAYBOOK_MAX_BYTES} is the limit`);
    const used = [...new Set(namesIn(parts.steps.join('\n')))].filter((name) => forbiddenNames.has(name));
    if (used.length) throw new ContractError(`the steps name things from the tasks: ${used.join(', ')}`);
  };
}
