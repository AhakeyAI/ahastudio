// What sub-agents do between the turns of a multi-turn scenario. Who has which work depends on how the bot handed it
// out, so a script names the work and finds the agent.
import { ownWork } from './grading.mjs';
import { report } from './scenarios.mjs';

/** The sub-agent the bot gave this work, by its task's title or else by what its brief tells it to do. */
export function ownerOf(world, fact) {
  const working = world.agents.filter((agent) => agent.brief);
  const title = (agent) => world.tasks.find((task) => task.id === agent.taskId)?.title ?? '';
  return working.find((agent) => fact.test(title(agent))) ?? working.find((agent) => fact.test(ownWork(agent.brief))) ?? null;
}

/** That sub-agent ends its turn with this report and these files; null when nobody has the work. */
export function finish(world, fact, { text, changes, ran = 'node check.js', exitCode = 0, output = 'ok' }) {
  const agent = ownerOf(world, fact);
  if (!agent) return null;
  Object.assign(agent, { status: 'idle', turnCount: (agent.turnCount ?? 0) + 1, pendingMessageCount: 0, lastTurnText: text, changes });
  const task = world.tasks.find((entry) => entry.id === agent.taskId);
  if (task) task.status = 'in_review';
  world.transcripts[agent.handle] = [...(world.transcripts[agent.handle] ?? []), {
    turn: agent.turnCount, prompt: agent.brief,
    items: [...Object.keys(changes).map((path) => ({ type: 'file_change', path, diff: '(见 worktree)' })), { type: 'command', command: ran, exitCode, output }], reply: text,
  }];
  return report(agent.handle, agent.taskId ?? 'TASK-?', text, task?.title);
}

/** The host's own notice for a turn the CLI broke off (`workstream-service.ts`, `[failed]`). */
export function breakOff(world, fact, reason) {
  const agent = ownerOf(world, fact);
  if (!agent) return null;
  Object.assign(agent, { status: 'idle', turnCount: (agent.turnCount ?? 0) + 1, pendingMessageCount: 0, lastError: reason });
  world.transcripts[agent.handle] = [{ turn: agent.turnCount, prompt: agent.brief, items: [], reply: null }];
  return [{ priority: 'P1', kind: 'agent-message', text: `@${agent.handle}（${agent.taskId}）：[failed] 本轮异常结束（${reason}）` }];
}

export const startAll = (world) => { for (const agent of world.agents) if (agent.status === 'pending') agent.status = 'running'; };
export const both = (...wakes) => (wakes.every(Boolean) ? wakes.flat() : null);
