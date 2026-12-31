/**
 * What the optimizer optimizes here: a template's playbook, measured by running the Orchestrator eval's threads.
 *
 * The prompt pack and the evidence follow AutoSaddler V3's plugins (`cdaab12`, `src/autosaddler/v3/plugins/clawmark/`
 * `prompt_pack.py` and `evidence.py`). MIT License, Copyright (c) 2026.
 */
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gradeThread, infrastructureFailure } from '../grading.mjs';
import { redact } from '../results.mjs';
import { ComponentMap } from './component-map.mjs';
import { historyFiles } from './history.mjs';
import { playbookValidator } from './playbook-rules.mjs';
import { canonicalJson, ContractError, cost, hexOf, isObject, observation } from './records.mjs';

const COMPONENT = 'playbook_md';
const ATTEMPTS = 2;

/** A run that cannot go on until someone fixes the sign-in, the quota or the network. Resuming loses nothing. */
export class InfrastructureLost extends Error {
  name = 'InfrastructureLost';
  stopsRun = true;
}

export function playbookScenario({
  store,
  seed,
  train,
  development,
  repetitions,
  concurrency,
  forbiddenNames,
  fingerprint,
  runThread,
  log = () => {},
}) {
  const validate = playbookValidator({ seed, forbiddenNames });
  const harness = new PlaybookMap({
    baseline: { [COMPONENT]: seed },
    storeRoot: join(store.runDir, 'candidates'),
    validator: validate,
  });
  const cases = (scenarios, split) => scenarios.map((scenario) => ({ case_id: scenario.id, split, scenario }));
  return {
    name: 'aha-workstream-playbook',
    version: '1',
    harness,
    evaluator: new ThreadEvaluator({ harness, concurrency, fingerprint, runThread, log }),
    repetitions,
    evidenceBuilder: { build: (evaluation) => trainingEvidence(store, evaluation) },
    promptPack: new PlaybookPromptPack({ store, harness }),
    trainCases: cases(train, 'train'),
    developmentCases: cases(development, 'development'),
    /** Why a proposed playbook breaks the editing rules. Proposing nothing is an answer, not a mistake. */
    checkPatch(_working, output) {
      if (!Object.keys(output.updates).length) return null;
      try {
        harness.validate(harness.checkedUpdates(output.updates));
        return null;
      } catch (error) {
        if (!(error instanceof ContractError)) throw error;
        return error.message;
      }
    },
  };
}

export const playbookText = (harness, candidateId) => harness.load(candidateId)[COMPONENT];

/** Agents drop or add a last newline. That alone must not count as a change, or give the same text another ID. */
class PlaybookMap extends ComponentMap {
  checkedUpdates(updates) {
    const checked = super.checkedUpdates(updates);
    return Object.fromEntries(
      Object.entries(checked).map(([key, text]) => [key, `${text.replaceAll('\r\n', '\n').trimEnd()}\n`]),
    );
  }
}

class ThreadEvaluator {
  constructor(options) {
    Object.assign(this, options);
  }

  async evaluate(candidate, cases, context) {
    const playbook = playbookText(this.harness, candidate.candidate_id);
    const directory = join(context.artifactDir, 'threads');
    await mkdir(directory, { recursive: true });
    // By repetition first, so that a slow hour touches every case alike.
    const jobs = Array.from({ length: context.repetitions }, (_, repetition) =>
      cases.map((item) => ({ ...item, repetition })),
    ).flat();
    const observations = [];
    let failure = null;
    let next = 0;
    const work = async () => {
      while (next < jobs.length && !failure) {
        const index = next++;
        try {
          observations[index] = await this.observe({ ...jobs[index], candidate, playbook, directory, context });
        } catch (error) {
          failure ??= error;
        }
      }
    };
    // Threads already running are finished and recorded before a failure ends the run.
    await Promise.all(Array.from({ length: Math.min(this.concurrency, jobs.length) }, work));
    if (failure) throw failure;
    return observations;
  }

  async observe({ case_id, split, scenario, repetition, candidate, playbook, directory, context }) {
    const recorded = context.attempts.completed(case_id, repetition);
    if (recorded) return recorded;
    let lost;
    for (let tries = 0; tries < ATTEMPTS; tries++) {
      const { id, number } = context.attempts.start(case_id, repetition);
      const thread = await this.runThread({ scenario, playbook }).catch((error) => {
        context.attempts.fail(id, 'harness', cost({ rollouts: 1 }));
        throw error;
      });
      const spent = threadCost(thread);
      lost = infrastructureFailure(thread);
      if (lost) {
        context.attempts.fail(id, 'infrastructure', spent);
        this.log(`${context.purpose} ${case_id} #${repetition + 1}: infra (${redact(lost)})`);
        continue;
      }
      const failures = gradeThread(thread, scenario.checks).map(redact);
      await writeFile(
        join(directory, `${case_id}-${repetition + 1}.json`),
        `${JSON.stringify({ failures, transcript: redact(thread.transcript), instructions: thread.instructions }, null, 1)}\n`,
      );
      const observed = observation({
        candidate_id: candidate.candidate_id,
        case_id,
        split,
        repetition,
        disposition: failures.length ? 'task_failure' : 'success',
        score: failures.length ? 0 : 1,
        evaluator_fingerprint: this.fingerprint,
        attempts: number,
        cost: spent,
        metadata: { failures },
      });
      context.attempts.complete(id, observed, spent);
      this.log(`${context.purpose} ${case_id} #${repetition + 1}: ${failures.length ? `FAIL ${failures.length}` : 'pass'}`);
      return observed;
    }
    throw new InfrastructureLost(`${case_id}: ${redact(lost)}`);
  }
}

const threadCost = (thread) =>
  cost({
    rollouts: 1,
    input_tokens: thread.turns.reduce((sum, turn) => sum + (turn.usage?.input ?? 0), 0),
    output_tokens: thread.turns.reduce((sum, turn) => sum + (turn.usage?.output ?? 0), 0),
    wall_seconds: thread.turns.reduce((sum, turn) => sum + (turn.seconds ?? 0), 0),
  });

/** The training threads of a round before and after its change, for the session that draws the lesson. */
function roundEvidence(store, number) {
  const measured = store
    .ofType('EvaluationCompleted')
    .map((event) => event.payload.evaluation)
    .filter((evaluation) => evaluation.split === 'train' && evaluation.iteration === number);
  const files = {};
  const runs = measured.flatMap((evaluation) => {
    const stage = evaluation.purpose === 'train_before' ? 'before' : 'after';
    const part = threadFiles(store, evaluation, `${hexOf(evaluation.evaluation_id).slice(0, 6)}-`);
    Object.assign(files, part.files);
    return part.runs.map((run) => ({ stage, ...run }));
  });
  return { ...files, '.autosaddler/training_evidence.json': `${canonicalJson({ runs })}\n` };
}

function threadFiles(store, evaluation, prefix = '') {
  if (evaluation.split !== 'train') throw new Error('Evidence may be built from training evaluations only');
  const files = {};
  let instructions = '';
  const runs = evaluation.observations.map(({ case_id, repetition, score, metadata }) => {
    const name = `${case_id}-${repetition + 1}`;
    const thread = store.readJson(`${evaluation.artifact_dir.uri}/threads/${name}.json`);
    const transcript = `.autosaddler/transcripts/${prefix}${name}.txt`;
    files[transcript] = thread.transcript;
    instructions ||= thread.instructions;
    return { case_id, run: repetition + 1, score, failed_checks: metadata.failures, transcript };
  });
  return { files, runs, instructions };
}

/** Everything the diagnosing agent may see about a training batch. Development threads never pass through here. */
function trainingEvidence(store, evaluation) {
  const { files, runs, instructions } = threadFiles(store, evaluation);
  return store.writeJson(
    `evidence/${hexOf(evaluation.evaluation_id)}/evidence.json`,
    {
      schema_version: 'aha-playbook-evidence/v1',
      files: {
        ...files,
        '.autosaddler/training_evidence.json': `${canonicalJson({ candidate_id: evaluation.candidate_id, runs })}\n`,
        '.autosaddler/orchestrator_instructions.md': instructions,
      },
    },
    'training-evidence',
  );
}

const asset = (name) => readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8').trim();

const SESSIONS = {
  evolve: { skills: ['history-analysis'], prompt: 'evolve' },
  diagnose_patch: { skills: ['history-analysis', 'causal-diagnosis', 'verification-baseline'], prompt: 'diagnose' },
  reflect: { skills: ['history-analysis'], prompt: 'reflect' },
};

const text = { type: 'string', minLength: 1 };
const exactly = (properties) => ({
  type: 'object',
  required: Object.keys(properties),
  properties,
  additionalProperties: false,
});

class PlaybookPromptPack {
  constructor({ store, harness }) {
    Object.assign(this, { store, harness });
  }

  session(kind, context) {
    const { skills, prompt } = SESSIONS[kind];
    const { evidence, ...visible } = context;
    return {
      kind,
      system_context: [asset('methodology/optimizer-invariants'), asset('playbook/system')].join('\n\n'),
      skills: Object.fromEntries(skills.map((name) => [name, asset(`methodology/${name}`)])),
      task_prompt: [asset(`methodology/${prompt}-method`), asset(`playbook/${prompt}`)].join('\n\n'),
      output_schema: this.schema(kind, context),
      workspace_files: {
        '.autosaddler/session_context.json': `${canonicalJson(visible)}\n`,
        ...historyFiles(this.store, this.harness, context),
        ...(isObject(evidence)
          ? {
              ...this.store.readJson(evidence.uri).files,
              '.autosaddler/playbook.md': playbookText(this.harness, context.candidate_ids[0]),
            }
          : {}),
        ...(kind === 'reflect' ? roundEvidence(this.store, context.iteration) : {}),
      },
    };
  }

  schema(kind, context) {
    if (kind === 'evolve') {
      return exactly({
        parent_ids: { type: 'array', minItems: 1, maxItems: 1, items: { type: 'string', enum: context.candidate_ids } },
        component_sources: { type: 'object', properties: {}, additionalProperties: false },
        rationale: text,
      });
    }
    if (kind === 'diagnose_patch') {
      const updates = { type: 'object', properties: { [COMPONENT]: text }, additionalProperties: false };
      return exactly({ diagnosis: text, updates });
    }
    const lesson = exactly({ scope: text, statement: text, evidence_case_ids: { type: 'array', items: { type: 'string' } } });
    return exactly({ lessons: { type: 'array', items: lesson } });
  }
}
