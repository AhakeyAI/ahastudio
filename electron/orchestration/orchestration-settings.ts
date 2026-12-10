/**
 * Orchestration-related app settings. After W4b (ADR D7) only the collaboration-platform
 * switches remain: the v1 runtime's review, publication, dispatch and verification settings
 * are gone because the host never verifies, merges, or publishes.
 */
export interface OrchestrationSettings {
  defaultCrossDevice?: boolean;
  /** Swarm: plain main conversations decide on their own when to start a team (default on; stored only when off). */
  swarmAutoTeam?: false;
  /** Swarm/Workstream: end members and remove clean worktrees when they are done (default on; stored only when off). */
  swarmAutoCleanup?: false;
  /** Workstreams platform (W2a); `false` rolls the desktop back to plain S2 conversations. Default on; stored only when off. */
  workstreamsEnabled?: false;
}

export const DEFAULT_ORCHESTRATION_SETTINGS = { defaultCrossDevice: false } as const;

export function normalizeOrchestrationSettings(
  raw?: Partial<OrchestrationSettings> | null,
): OrchestrationSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return {
    ...(raw.defaultCrossDevice === true ? { defaultCrossDevice: true } : {}),
    ...(raw.swarmAutoTeam === false ? { swarmAutoTeam: false as const } : {}),
    ...(raw.swarmAutoCleanup === false ? { swarmAutoCleanup: false as const } : {}),
    ...(raw.workstreamsEnabled === false ? { workstreamsEnabled: false as const } : {}),
  };
}
