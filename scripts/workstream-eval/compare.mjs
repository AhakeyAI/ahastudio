// How one playbook did against another on the same scenarios. The scenario is the unit: more runs of one
// scenario say more about that scenario, not about others, so the interval resamples scenarios.
import { graded, passedCount } from './report.mjs';

const DRAWS = 10_000;

/** Seeded (mulberry32), so a report rendered twice shows the same interval. */
function random(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const rateOf = (results) => passedCount(results) / graded(results).length;

/** Fewer scenarios than this and the interval is not to be trusted, whatever it says. */
export const MIN_SCENARIOS = 6;

/** Pass-rate difference (`candidate` - `base`) over the scenarios both have graded runs for. */
export function comparePlaybooks(base, candidate) {
  const ids = [...new Set(base.map((result) => result.scenario.id))];
  const scenarios = ids.flatMap((id) => {
    const [before, after] = [base, candidate].map((results) => results.filter((result) => result.scenario.id === id));
    return graded(before).length && graded(after).length ? [{ id, before: rateOf(before), after: rateOf(after) }] : [];
  });
  if (!scenarios.length) return { scenarios, wins: 0, losses: 0, ties: 0, difference: null, interval: null, verdict: 'too-few' };
  const deltas = scenarios.map((scenario) => scenario.after - scenario.before);
  const next = random(42);
  const draws = Array.from({ length: DRAWS }, () => mean(deltas.map(() => deltas[Math.floor(next() * deltas.length)]))).sort((a, b) => a - b);
  const interval = [draws[Math.floor(DRAWS * 0.025)], draws[Math.ceil(DRAWS * 0.975) - 1]];
  return {
    scenarios,
    wins: deltas.filter((delta) => delta > 0).length, losses: deltas.filter((delta) => delta < 0).length, ties: deltas.filter((delta) => delta === 0).length,
    difference: mean(deltas), interval,
    verdict: scenarios.length < MIN_SCENARIOS ? 'too-few' : interval[0] > 0 ? 'better' : interval[1] < 0 ? 'worse' : 'unclear',
  };
}

const points = (value) => `${value >= 0 ? '+' : ''}${Math.round(value * 100)}`;
const VERDICTS = { better: 'better', worse: 'worse', unclear: 'no clear difference', 'too-few': `too few scenarios to tell (needs ${MIN_SCENARIOS})` };

/** One line per playbook after the first, against the first. */
export function formatComparison(playbooks, results) {
  const [base, ...others] = playbooks;
  const of = (playbook) => results.filter((result) => result.playbook === playbook.label);
  return others.map((playbook) => {
    const { difference, interval, wins, losses, ties, verdict } = comparePlaybooks(of(base), of(playbook));
    const numbers = difference === null ? '' : ` ${points(difference)} points [${points(interval[0])}, ${points(interval[1])}], scenarios won ${wins} lost ${losses} tied ${ties}`;
    return `${playbook.label} vs ${base.label}:${numbers} -> ${VERDICTS[verdict]}`;
  }).join('\n');
}
