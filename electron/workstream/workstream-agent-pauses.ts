/** `objective`: stopped together with the objective, so it goes on together with it. */
export type AgentPausedBy = 'person' | 'objective';

export interface AgentPause {
  at: number;
  by: AgentPausedBy;
  /** The pause cut a turn off, so going on needs a message of its own even with an empty queue. */
  interrupted: boolean;
}

/** Where pauses are kept (`app-state.db`, one document per Workstream). */
export interface AgentPauseStorage {
  readAgentPauses(): Promise<{ workstreamId: string; pauses: unknown }[]>;
  saveAgentPauses(input: { workstreamId: string; pauses: Record<string, unknown> | null }): Promise<unknown>;
}

function restorePause(value: unknown): AgentPause {
  const raw = (value ?? {}) as Partial<AgentPause>;
  // An unreadable entry still says the person stopped this agent: it stays paused.
  return {
    at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : Date.now(),
    by: raw.by === 'objective' ? 'objective' : 'person', interrupted: raw.interrupted === true,
  };
}

/** The sub-agents the person paused, held in memory; a change is visible only once it is durable. */
export class WorkstreamAgentPauses {
  private readonly records = new Map<string, Map<string, AgentPause>>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: AgentPauseStorage) {}

  async load(): Promise<void> {
    for (const { workstreamId, pauses } of await this.storage.readAgentPauses()) {
      const entries = pauses && typeof pauses === 'object' ? Object.entries(pauses) : [];
      this.records.set(workstreamId, new Map(entries.map(([agentId, value]) => [agentId, restorePause(value)])));
    }
  }

  get(workstreamId: string, agentId: string): AgentPause | null {
    return this.records.get(workstreamId)?.get(agentId) ?? null;
  }

  list(workstreamId: string): [agentId: string, pause: AgentPause][] {
    return [...this.records.get(workstreamId) ?? []];
  }

  set(workstreamId: string, agentId: string, pause: AgentPause | null): Promise<void> {
    return this.write(workstreamId, (next) => {
      if (pause) next.set(agentId, pause);
      else next.delete(agentId);
    });
  }

  async forget(workstreamId: string): Promise<void> {
    if (this.records.has(workstreamId)) await this.write(workstreamId, (next) => next.clear());
  }

  private write(workstreamId: string, change: (next: Map<string, AgentPause>) => void): Promise<void> {
    const run = this.writes.then(async () => {
      const next = new Map(this.records.get(workstreamId));
      change(next);
      await this.storage.saveAgentPauses({ workstreamId, pauses: next.size ? Object.fromEntries(next) : null });
      if (next.size) this.records.set(workstreamId, next);
      else this.records.delete(workstreamId);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }
}
