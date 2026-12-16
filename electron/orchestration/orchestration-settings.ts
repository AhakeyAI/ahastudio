/**
 * Orchestration-related app settings. After W4b (ADR D7) only the collaboration-platform
 * switches remain: the v1 runtime's review, publication, dispatch and verification settings
 * are gone because the host never verifies, merges, or publishes.
 */
export interface MemoryTidyUpSettings {
  on: boolean;
  every: 'night' | 'week';
  /** Local start time, "HH:MM". */
  at: string;
  /** The tool-less CLI a tidy-up runs on; absent picks Codex, else Claude Code. */
  cli?: 'codex' | 'claude';
}

export const DEFAULT_MEMORY_TIDY_UP: MemoryTidyUpSettings = { on: true, every: 'night', at: '03:00' };

export function normalizeMemoryTidyUp(raw: unknown): MemoryTidyUpSettings | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  return {
    on: typeof value.on === 'boolean' ? value.on : true,
    every: value.every === 'week' ? 'week' : 'night',
    at: typeof value.at === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.at) ? value.at : '03:00',
    ...(value.cli === 'codex' || value.cli === 'claude' ? { cli: value.cli } : {}),
  };
}

export interface OrchestrationSettings {
  /**
   * Swarm: plain main conversations decide on their own when to start a team. Default off: only an
   * explicit `true` mounts the lobby (manual /swarm and /teamwork always work). Workstream
   * auto-teaming (`autonomy.autoTeamForComplexTasks`) stays on unless this is explicitly `false`.
   */
  swarmAutoTeam?: boolean;
  defaultCrossDevice?: boolean;
  /** Swarm/Workstream: end members and remove clean worktrees when they are done (default on; stored only when off). */
  swarmAutoCleanup?: false;
  /** Workstreams platform (W2a); `false` rolls the desktop back to plain S2 conversations. Default on; stored only when off. */
  workstreamsEnabled?: false;
  /** Auto memory: MEMORY.md is loaded into conversations and agents may write it (default on; stored only when off). */
  autoMemoryEnabled?: false;
  /** Background memory tidy-up: on by default, each night at 03:00 local time. */
  memoryTidyUp?: MemoryTidyUpSettings;
}

/** Plain conversations get the Swarm lobby (auto-teaming) only when the person turned it on. */
export function plainConversationAutoTeam(settings: Pick<OrchestrationSettings, 'swarmAutoTeam'> | null | undefined): boolean {
  return settings?.swarmAutoTeam === true;
}

export function normalizeOrchestrationSettings(
  raw?: Partial<OrchestrationSettings> | null,
): OrchestrationSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return {
    ...(typeof raw.swarmAutoTeam === 'boolean' ? { swarmAutoTeam: raw.swarmAutoTeam } : {}),
    ...(raw.defaultCrossDevice === true ? { defaultCrossDevice: true } : {}),
    ...(raw.swarmAutoCleanup === false ? { swarmAutoCleanup: false as const } : {}),
    ...(raw.workstreamsEnabled === false ? { workstreamsEnabled: false as const } : {}),
    // Project Brain's retired switches (brainChangeProposals / brainDistillation / brainMaintenance) are read and dropped.
    ...(raw.autoMemoryEnabled === false ? { autoMemoryEnabled: false as const } : {}),
    ...(normalizeMemoryTidyUp(raw.memoryTidyUp) ? { memoryTidyUp: normalizeMemoryTidyUp(raw.memoryTidyUp)! } : {}),
  };
}
