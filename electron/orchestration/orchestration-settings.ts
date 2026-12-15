/**
 * Orchestration-related app settings. After W4b (ADR D7) only the collaboration-platform
 * switches remain: the v1 runtime's review, publication, dispatch and verification settings
 * are gone because the host never verifies, merges, or publishes.
 */
export interface OrchestrationSettings {
  /**
   * Swarm: plain main conversations decide on their own when to start a team. Default off: only an
   * explicit `true` mounts the lobby (manual /swarm and /teamwork always work). Workstream
   * auto-teaming (`autonomy.autoTeamForComplexTasks`) stays on unless this is explicitly `false`.
   */
  swarmAutoTeam?: boolean;
  /** Swarm/Workstream: end members and remove clean worktrees when they are done (default on; stored only when off). */
  swarmAutoCleanup?: false;
  /** Workstreams platform (W2a); `false` rolls the desktop back to plain S2 conversations. Default on; stored only when off. */
  workstreamsEnabled?: false;
  /**
   * Project Brain: models may propose updates to confirmed entries, and project stores move to schema 2
   * when next opened for writing. Default off; stored only when on; read at startup.
   */
  brainChangeProposals?: true;
  /**
   * Project Brain active distillation: a once-per-conversation closing check, task-completion hints,
   * Swarm `Findings:` reports and a per-round proposal cap. Never adds a model turn or wake. Default
   * off; stored only when on; read at startup.
   */
  brainDistillation?: true;
  /**
   * Project Brain maintenance (Stage C): models may propose adding evidence, revoking and rescoping
   * confirmed entries, and the person may link review entries and restore revoked ones. Default off;
   * stored only when on; read at startup. Turning it off keeps stored proposals viewable and rejectable.
   */
  brainMaintenance?: true;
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
    ...(raw.swarmAutoCleanup === false ? { swarmAutoCleanup: false as const } : {}),
    ...(raw.workstreamsEnabled === false ? { workstreamsEnabled: false as const } : {}),
    ...(raw.brainChangeProposals === true ? { brainChangeProposals: true as const } : {}),
    ...(raw.brainDistillation === true ? { brainDistillation: true as const } : {}),
    ...(raw.brainMaintenance === true ? { brainMaintenance: true as const } : {}),
  };
}
