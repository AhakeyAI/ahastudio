// The eval's results as a file: what ran (versions, playbooks), one entry per run, enough to render a report or
// continue an interrupted eval. No replies or transcripts, and nothing that names the machine or a credential.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { repoRoot } from './dist.mjs';

export const RESULTS_SCHEMA = 'aha-workstream-eval/v1';

/** What decides how a run goes and is graded; report code may change between two halves of an eval. */
const BEHAVIOR = ['agent', 'agy', 'coverage-scenarios', 'dist', 'grading', 'hard-scenarios', 'migration-scenarios', 'playbooks', 'sandbox', 'sandbox-exec', 'scenarios', 'stand-in', 'telling-scenarios', 'thread', 'thread-script', 'vulnerability-scenarios'].map((name) => join('scripts', 'workstream-eval', `${name}.mjs`));

async function digest(files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${relative(repoRoot, file).replaceAll('\\', '/')}\0`).update(await readFile(file)).update('\0');
  return hash.digest('hex');
}

export async function sourceVersion() {
  const git = (...args) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? '';
  const built = (await readdir(join(repoRoot, 'dist-electron'), { recursive: true })).filter((name) => /\.c?js$/.test(name)).sort();
  return {
    commit: git('rev-parse', 'HEAD') || null, dirty: git('status', '--porcelain') !== '',
    evalSha256: await digest(BEHAVIOR.map((file) => join(repoRoot, file))),
    appSha256: await digest(built.map((name) => join(repoRoot, 'dist-electron', name))),
  };
}

/** What decides how `--improve` searches, on top of how its threads run. */
export async function optimizerVersion() {
  const root = join(repoRoot, 'scripts', 'workstream-eval', 'optimizer');
  return digest((await readdir(root, { recursive: true })).filter((name) => /\.(mjs|md)$/.test(name)).sort().map((name) => join(root, name)));
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// macOS reports its temporary folder both as /var/... and as /private/var/...
const PLACES = [[realpathSync(tmpdir()), '<tmp>'], [tmpdir(), '<tmp>'], [repoRoot.replace(/[\\/]$/, ''), '<repo>'], [homedir(), '~']].filter(([path]) => path.length > 1)
  .map(([path, name]) => [new RegExp(escape(path).replace(/\\\\|\//g, '[\\\\/]+'), 'gi'), name]);

/** Errors and commands quote paths, accounts and now and then a header or key. */
export function redact(text) {
  let out = String(text ?? '');
  for (const [path, name] of PLACES) out = out.replace(path, name);
  return out
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/\bbearer\s+[^\s"',;]{6,}/gi, 'Bearer <redacted>')
    .replace(/\b((?:[\w-]*[_-])?(?:token|key|secret|password|authorization))(["']?\s*[:=]\s*["']?)(?!Bearer <)[^\s"',;]{6,}/gi, '$1$2<redacted>')
    .replace(/\b(?:sk-|ghp_|github_pat_|gho_|ya29\.|AIza|eyJ)[\w.-]{8,}/g, '<redacted>');
}

/** The part of a run worth keeping. */
export function resultEntry({ playbook, scenario, run, thread, failures, infrastructure, coverage, startedAt }) {
  return {
    playbook, scenario: { id: scenario.id, heldOut: scenario.heldOut === true }, run, startedAt,
    failures: failures.map(redact), infrastructure: infrastructure ? redact(infrastructure) : null, coverage,
    thread: { turns: thread.turns.map((turn) => ({
      calls: turn.calls.map((call) => ({ tool: call.tool, ok: call.ok })), seconds: turn.seconds ?? null,
      ...(turn.skipped ? { skipped: true } : {}), ...(turn.timedOut ? { timedOut: true } : {}),
      ...(turn.usage ? { usage: turn.usage } : {}), ...(typeof turn.costUsd === 'number' ? { costUsd: turn.costUsd } : {}),
      ...(turn.effective ? { effective: turn.effective } : {}),
    })) },
  };
}

export const resultKey = ({ playbook, scenario, run }) => `${playbook}\0${scenario.id ?? scenario}\0${run}`;

/** Whole threads, so a corrected check can grade them again without spending quota. They hold replies and briefs: not for sharing. */
export const threadFile = (resultsFile, { playbook, scenario, run }) => join(`${resultsFile.replace(/\.json$/i, '')}.threads`, `${playbook}-${scenario.id}-${run}.json`);

/** Replaced in one step, so an interruption leaves the previous whole file. */
export async function writeResults(file, data) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify(data, null, 1)}\n`);
  await rename(`${file}.tmp`, file);
}

/**
 * The graded runs of an earlier part of this eval; runs the infrastructure lost are done again. Throws when
 * anything that decides an outcome changed since, because the two halves would not be one experiment.
 */
export async function resumeResults(file, current) {
  let earlier;
  try {
    earlier = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { results: [], playbooks: [], createdAt: null };
    throw error;
  }
  if (earlier.schema !== RESULTS_SCHEMA) throw new Error(`${file} is not a ${RESULTS_SCHEMA} file`);
  const changed = [
    ...['cli', 'version', 'model', 'timeoutMs', 'sandbox'].filter((key) => earlier.agent[key] !== current.agent[key]).map((key) => `${key} (${earlier.agent[key]} -> ${current.agent[key]})`),
    ...['evalSha256', 'appSha256'].filter((key) => earlier.source[key] !== current.source[key]),
    ...current.playbooks.filter((playbook) => earlier.playbooks.some((other) => other.label === playbook.label && other.sha256 !== playbook.sha256)).map((playbook) => `playbook ${playbook.label}`),
  ];
  if (changed.length) throw new Error(`cannot continue ${file}, this changed: ${changed.join(', ')}. Start a new results file.`);
  return { results: earlier.results.filter((result) => !result.infrastructure), playbooks: earlier.playbooks, createdAt: earlier.createdAt };
}
