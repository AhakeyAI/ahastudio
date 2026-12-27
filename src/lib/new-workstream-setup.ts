import type { AgentDriverId, AgentModelRole, AgentModelSetting, AgentModelSettings, CliSkillStatus } from '../types';
import type { ModelChoice } from './agent-model-settings';

/** Models picked while creating a Workstream; `agent` without a CLI leaves the choice to the coordinator. */
export interface WorkstreamModelSetup {
  coordinator: ModelChoice;
  sameForAgents: boolean;
  agent: ModelChoice;
}

const choice = (setting: AgentModelSetting | undefined): ModelChoice =>
  ({ cliId: setting?.cliId ?? null, model: setting?.model ?? '', effort: setting?.effort ?? null });

/** What the form starts with: the global defaults, and one shared model only while the person set none for agents. */
export function initialModelSetup(global: AgentModelSettings, cliId: AgentDriverId): WorkstreamModelSetup {
  const coordinator = global.coordinator?.cliId === cliId ? choice(global.coordinator) : { cliId, model: '', effort: null };
  const agentsSet = Object.entries(global).some(([role, setting]) => (role === 'task' || role.startsWith('task:')) && setting);
  return { coordinator, sameForAgents: !agentsSet, agent: choice(global.task) };
}

/** The CLIs a template's skill is looked up for; agents left to the coordinator have none yet. */
export function skillClis(setup: WorkstreamModelSetup): AgentDriverId[] {
  return [...new Set([setup.coordinator.cliId, setup.sameForAgents ? null : setup.agent.cliId])].filter((id) => id !== null);
}

const SKILL_STATUS_TEXT: Record<CliSkillStatus, string> = { installed: '已安装', missing: '没有找到', unknown: '无法确认' };

/** What the form says about a skill. It can be used unless every CLI lacks it, and starts ticked once one has it. */
export function skillOffer(setup: WorkstreamModelSetup, status: Readonly<Record<string, CliSkillStatus>>, label: (cliId: AgentDriverId) => string): {
  usable: boolean; preset: boolean; text: string;
} {
  const clis = skillClis(setup);
  const of = (cliId: AgentDriverId) => status[cliId] ?? 'unknown';
  const agent = setup.sameForAgents ? setup.coordinator.cliId : setup.agent.cliId;
  const parts = clis.length === 1 && agent === setup.coordinator.cliId
    ? [`${label(clis[0])}：${SKILL_STATUS_TEXT[of(clis[0])]}`]
    : [
      ...(setup.coordinator.cliId ? [`协调者（${label(setup.coordinator.cliId)}）：${SKILL_STATUS_TEXT[of(setup.coordinator.cliId)]}`] : []),
      agent ? `子 Agent（${label(agent)}）：${SKILL_STATUS_TEXT[of(agent)]}` : '子 Agent：CLI 由协调者决定，无法确认',
    ];
  return { usable: clis.some((id) => of(id) !== 'missing'), preset: clis.some((id) => of(id) === 'installed'), text: parts.join('；') };
}

const matches = (a: ModelChoice, b: ModelChoice) => a.cliId === b.cliId && a.model.trim() === b.model && a.effort === b.effort;

/** The Workstream's own settings to store; a choice equal to what it inherits anyway stores nothing. */
export function modelSetupChanges(setup: WorkstreamModelSetup, global: AgentModelSettings): { role: AgentModelRole; setting: AgentModelSetting }[] {
  const stored = (value: ModelChoice): AgentModelSetting => (value.cliId
    ? { cliId: value.cliId, model: value.model.trim() || null, effort: value.effort, mode: 'fixed' }
    : { cliId: null, model: null, effort: null, mode: 'default' });
  const out: { role: AgentModelRole; setting: AgentModelSetting }[] = [];
  const inherited = global.coordinator?.cliId === setup.coordinator.cliId
    ? choice(global.coordinator)
    : { cliId: setup.coordinator.cliId, model: '', effort: null };
  if (!matches(setup.coordinator, inherited)) out.push({ role: 'coordinator', setting: stored(setup.coordinator) });
  if (setup.sameForAgents) out.push({ role: 'task', setting: stored(setup.coordinator) });
  else if (!matches(setup.agent, choice(global.task))) out.push({ role: 'task', setting: stored(setup.agent) });
  return out;
}
