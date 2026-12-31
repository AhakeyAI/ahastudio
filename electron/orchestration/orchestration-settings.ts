import {
  normalizeAgentModelSettings, normalizeCustomTaskKinds, normalizeGlobalTaskSkills, withoutUnknownKinds, withoutUnknownKindSkills,
  type AgentModelSettings, type CustomTaskKind, type GlobalTaskSkillSettings,
} from '../agent-runtime/model-settings.js';

/**
 * Orchestration-related app settings. Only collaboration-platform, Auto Memory, and sub-agent
 * scheduling switches remain: the v1 runtime's review, publication, dispatch and verification
 * settings are gone (the host never runs verification, blind review, or the v1 publish pipeline;
 * managed Git delivery follows ADR D7.1).
 */
export interface MemoryTidyUpSettings {
  on: boolean;
  every: 'night' | 'week';
  /** Local start time, "HH:MM". */
  at: string;
  /** The tool-less CLI a tidy-up runs on; absent picks Codex, then Claude Code, then Pi. */
  cli?: 'codex' | 'claude' | 'pi';
}

export const DEFAULT_MEMORY_TIDY_UP: MemoryTidyUpSettings = { on: true, every: 'night', at: '03:00' };

export function normalizeMemoryTidyUp(raw: unknown): MemoryTidyUpSettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return {
    on: typeof value.on === 'boolean' ? value.on : true,
    every: value.every === 'week' ? 'week' : 'night',
    at: typeof value.at === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.at) ? value.at : '03:00',
    ...(value.cli === 'codex' || value.cli === 'claude' || value.cli === 'pi' ? { cli: value.cli } : {}),
  };
}

export interface OrchestrationSettings {
  /**
   * Plain conversations decide on their own when to start a Swarm (default off; stored only when on).
   * Off, no lobby is mounted; manual /swarm and /teamwork always work.
   */
  swarmAutoTeam?: true;
  /**
   * A Workstream's Orchestrator may start a nested Swarm on its own (`autonomy.autoTeamForComplexTasks`;
   * default on; stored only when off). Off, it starts one only on the person's /swarm or /teamwork.
   */
  workstreamAutoTeam?: false;
  /** Swarm/Workstream: end members and remove clean worktrees when they are done (default on; stored only when off). */
  swarmAutoCleanup?: false;
  /** Auto memory: MEMORY.md is loaded into conversations and agents may write it (default on; stored only when off). */
  autoMemoryEnabled?: false;
  /** Agents may show interactive HTML widgets in the person's conversations (default on; stored only when off). */
  htmlWidgetsEnabled?: false;
  widgetCanvasEnabled?: false;
  agentBrowserEnabled?: false;
  /** Background memory tidy-up: on by default, each night at 03:00 local time. */
  memoryTidyUp?: MemoryTidyUpSettings;
  /** Sub-agent turns (Workstream agents and Swarm members) running at once; 0 = no cap. Stored only when not the default. */
  maxRunningAgents?: number;
  /** Sub-agent turns running at once on one CLI; 0 = no cap. Stored only when not the default. */
  maxRunningAgentsPerCli?: number;
  /** Minutes a running sub-agent turn may stay silent before its coordinator is told; 0 = never. Stored only when not the default. */
  agentStallWarningMinutes?: number;
  /** Global CLI / model / effort choices per role; a Workstream may override each. Absent: the coordinator decides. */
  agentModels?: AgentModelSettings;
  /** Kinds of work the person added to the built-in ones; every Workstream shares them. */
  taskKinds?: CustomTaskKind[];
  /** Global SKILL.md bindings per task kind (`task` or `task:<kind>`); a Workstream may override or disable each. */
  taskSkills?: GlobalTaskSkillSettings;
}

export const AGENT_SCHEDULING_DEFAULTS = { maxRunningAgents: 4, maxRunningAgentsPerCli: 4, agentStallWarningMinutes: 10 } as const;
export const AGENT_SCHEDULING_MAX = { maxRunningAgents: 32, maxRunningAgentsPerCli: 32, agentStallWarningMinutes: 240 } as const;
export type AgentSchedulingKey = keyof typeof AGENT_SCHEDULING_DEFAULTS;
export const AGENT_SCHEDULING_KEYS = Object.keys(AGENT_SCHEDULING_DEFAULTS) as AgentSchedulingKey[];

export function isAgentSchedulingValue(key: AgentSchedulingKey, value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= AGENT_SCHEDULING_MAX[key];
}

/** The scheduling settings with their defaults filled in. */
export function agentScheduling(settings: OrchestrationSettings | null | undefined): Record<AgentSchedulingKey, number> {
  return {
    maxRunningAgents: settings?.maxRunningAgents ?? AGENT_SCHEDULING_DEFAULTS.maxRunningAgents,
    maxRunningAgentsPerCli: settings?.maxRunningAgentsPerCli ?? AGENT_SCHEDULING_DEFAULTS.maxRunningAgentsPerCli,
    agentStallWarningMinutes: settings?.agentStallWarningMinutes ?? AGENT_SCHEDULING_DEFAULTS.agentStallWarningMinutes,
  };
}

/** Plain conversations get the Swarm lobby (auto-teaming) only when the person turned it on. */
export function plainConversationAutoTeam(settings: Pick<OrchestrationSettings, 'swarmAutoTeam'> | null | undefined): boolean {
  return settings?.swarmAutoTeam === true;
}

/** A Workstream's Orchestrator may start nested Swarms on its own unless the person turned it off. */
export function workstreamAutoTeam(settings: Pick<OrchestrationSettings, 'workstreamAutoTeam'> | null | undefined): boolean {
  return settings?.workstreamAutoTeam !== false;
}

export function normalizeOrchestrationSettings(
  raw?: Partial<OrchestrationSettings> | null,
): OrchestrationSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const taskKinds = normalizeCustomTaskKinds(raw.taskKinds);
  const agentModels = withoutUnknownKinds(normalizeAgentModelSettings(raw.agentModels), taskKinds ?? []);
  const taskSkills = withoutUnknownKindSkills(normalizeGlobalTaskSkills(raw.taskSkills), taskKinds ?? []);
  return {
    ...(raw.swarmAutoTeam === true ? { swarmAutoTeam: true as const } : {}),
    // Before the two switches were split, a stored `swarmAutoTeam: false` also turned Workstream auto-teaming off.
    ...(raw.workstreamAutoTeam === false || (raw.swarmAutoTeam as unknown) === false ? { workstreamAutoTeam: false as const } : {}),
    ...(raw.swarmAutoCleanup === false ? { swarmAutoCleanup: false as const } : {}),
    // Project Brain's retired switches (brainChangeProposals / brainDistillation / brainMaintenance) are read and dropped.
    ...(raw.autoMemoryEnabled === false ? { autoMemoryEnabled: false as const } : {}),
    ...(raw.htmlWidgetsEnabled === false ? { htmlWidgetsEnabled: false as const } : {}),
    ...(raw.widgetCanvasEnabled === false ? { widgetCanvasEnabled: false as const } : {}),
    ...(raw.agentBrowserEnabled === false ? { agentBrowserEnabled: false as const } : {}),
    ...(normalizeMemoryTidyUp(raw.memoryTidyUp) ? { memoryTidyUp: normalizeMemoryTidyUp(raw.memoryTidyUp)! } : {}),
    ...(agentModels ? { agentModels } : {}),
    ...(taskKinds ? { taskKinds } : {}),
    ...(taskSkills ? { taskSkills } : {}),
    ...Object.fromEntries(AGENT_SCHEDULING_KEYS
      .filter((key) => isAgentSchedulingValue(key, raw[key]) && raw[key] !== AGENT_SCHEDULING_DEFAULTS[key])
      .map((key) => [key, raw[key]])),
  };
}
