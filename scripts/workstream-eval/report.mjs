// What a report states besides pass counts: how sure a rate is, what it cost, and which runs the harness lost.
// `wilson` and the report layout are adapted from Orca's bot-orchestration eval (stablyai/orca `9632b2a32d1`, MIT).

/** The 95% Wilson interval of a pass rate, in whole percent; a handful of runs gives a wide one. */
export function wilson(passed, total) {
  if (total === 0) return [0, 100];
  const z = 1.96;
  const p = passed / total;
  const center = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  const scale = 1 + (z * z) / total;
  return [Math.round((100 * (center - margin)) / scale), Math.round((100 * (center + margin)) / scale)];
}

export const graded = (results) => results.filter((result) => !result.infrastructure);
export const passedCount = (results) => graded(results).filter((result) => result.failures.length === 0).length;

/** Passes over graded runs, with a 95% interval, and how many runs the infrastructure lost. */
export function rate(results) {
  const counted = graded(results);
  const passed = passedCount(results);
  const [low, high] = wilson(passed, counted.length);
  const infra = results.length - counted.length;
  return `${passed}/${counted.length} [${low}-${high}%]${infra ? ` infra ${infra}` : ''}`;
}

function spend(results) {
  const turns = results.flatMap((result) => result.thread.turns);
  const cost = turns.reduce((sum, turn) => sum + (turn.costUsd ?? 0), 0);
  const input = turns.reduce((sum, turn) => sum + (turn.usage?.input ?? 0), 0);
  const output = turns.reduce((sum, turn) => sum + (turn.usage?.output ?? 0), 0);
  return `${cost ? `$${cost.toFixed(2)}, ` : ''}tokens in ${input} out ${output}`;
}

/** Tool calls per turn (median), reported only: fewer is cheaper, but it is not graded. */
function callsPerTurn(results) {
  const counts = results.flatMap((result) => result.thread.turns.filter((turn) => !turn.skipped).map((turn) => turn.calls.length)).sort((a, b) => a - b);
  return `calls/turn median ${counts[Math.floor(counts.length / 2)] ?? 0} max ${counts.at(-1) ?? 0}`;
}

export function formatReport(results, { agent, version, model, runs }) {
  const ids = [...new Set(results.map((result) => result.scenario.id))];
  const rows = ids.map((id) => {
    const subset = results.filter((result) => result.scenario.id === id);
    const label = `${id}${subset[0].scenario.heldOut ? ' (held out)' : ''}`;
    return `${label.padEnd(36)} pass ${rate(subset).padEnd(22)} ${callsPerTurn(subset)}`;
  });
  const failures = graded(results).filter((result) => result.failures.length)
    .map((result) => `- ${result.scenario.id} #${result.run}: ${result.failures.join('; ')}`);
  const broken = results.filter((result) => result.infrastructure)
    .map((result) => `- ${result.scenario.id} #${result.run}: ${result.infrastructure}`);
  return [
    `workstream orchestrator eval (${agent} ${version}, model ${model ?? 'CLI default'}, ${runs} run(s) each)`,
    ...rows,
    `${'total'.padEnd(36)} pass ${rate(results)}`,
    `${'tuned'.padEnd(36)} pass ${rate(results.filter((result) => !result.scenario.heldOut))}`,
    `${'held out'.padEnd(36)} pass ${rate(results.filter((result) => result.scenario.heldOut))}`,
    `${'spend'.padEnd(36)} ${spend(results)}`,
    '',
    ...failures,
    ...(broken.length ? ['', 'infrastructure (not graded):', ...broken] : []),
  ].join('\n');
}
