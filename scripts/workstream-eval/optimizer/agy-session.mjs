// Runs one of the optimizer's sessions on Antigravity (`agy -p`), in a folder of its own that holds only what that
// session may see. With the eval's sandbox open, `agy` on PATH is the sandboxed one, which has no other files.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cliLaunch } from '../agent.mjs';
import { splitModel } from '../agy.mjs';
import { redact } from '../results.mjs';
import { InfrastructureLost } from './playbook-scenario.mjs';
import { cost, usage } from './records.mjs';

export function agySessions({ model, log = () => {} }) {
  return {
    name: 'agy',
    async run({ spec, timeoutSeconds, previousError }) {
      // The sandbox lets a CLI into folders of this name only.
      const workspace = await realpath(await mkdtemp(join(tmpdir(), 'aha-ws-eval-')));
      try {
        for (const [name, text] of Object.entries(spec.workspace_files)) {
          await mkdir(dirname(join(workspace, name)), { recursive: true });
          await writeFile(join(workspace, name), text);
        }
        const schema = join(workspace, '.autosaddler', 'output_schema.json');
        await writeFile(schema, JSON.stringify(spec.output_schema));
        const { model: id, effort } = splitModel(model);
        const args = [
          '-p', sessionPrompt(spec, previousError), '--output-format', 'json', '--json-schema', schema, '--no-server',
          '--disable-slash-commands', '--dangerously-skip-permissions',
          ...(id ? ['--model', id] : []), ...(effort ? ['--effort', effort] : []),
        ];
        log(`${spec.kind}: asking ${model ?? 'agy'}${previousError ? ` again (${previousError})` : ''}`);
        return await answer(args, workspace, timeoutSeconds * 1000);
      } finally {
        await rm(workspace, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

export const sessionPrompt = (spec, previousError) =>
  [
    spec.system_context,
    ...Object.entries(spec.skills).map(([name, body]) => `<skill name="${name}">\n${body}\n</skill>`),
    spec.task_prompt,
    ...(previousError ? [`Your previous answer to this task was refused: ${previousError}\nCorrect that and answer again.`] : []),
    'Work only in the current folder. Finish with exactly one JSON object that matches the output schema.',
  ].join('\n\n');

async function answer(args, cwd, timeoutMs) {
  const plan = cliLaunch('agy');
  const child = spawn(plan.file, [...plan.args, ...args], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', (chunk) => { output[stream] += chunk; });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
  const code = await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve)).finally(() => clearTimeout(timer));

  let reply = null;
  try {
    reply = JSON.parse(output.stdout);
  } catch { /* Not an answer; reported below. */ }
  const spent = usage({
    input_tokens: reply?.usage?.input_tokens ?? 0,
    output_tokens: reply?.usage?.output_tokens ?? 0,
    duration_seconds: reply?.duration_seconds ?? null,
  });
  const result = {
    status: 'completed',
    structured_output: reply?.structured_output ?? null,
    raw_response: reply?.response ?? '',
    tool_calls: [],
    usage: reply ? [spent] : [],
    cost: cost({ sessions: 1, input_tokens: spent.input_tokens, output_tokens: spent.output_tokens }),
    error: null,
  };
  if (timedOut) return { ...result, status: 'timeout', structured_output: null, error: `no answer within ${timeoutMs / 60_000} min` };
  if (reply?.status !== 'SUCCESS') {
    throw new InfrastructureLost(`agy ended with ${reply?.status ?? `exit code ${code}`}: ${redact(reply?.error ?? output.stderr).trim().slice(-600)}`);
  }
  return result;
}
