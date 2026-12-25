import type { AgentDriverId, AgentModelRole, AgentModelSetting, AgentModelSettings } from '../types';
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
