/** One merge into a target branch the person made from the review card. */
export interface WorkstreamDelivery {
  id: string;
  integrationId: string;
  repoRootPath: string;
  targetBranch: string;
  beforeOid: string;
  afterOid: string;
  commits: number;
  at: string;
  undoneAt: string | null;
}

export interface DeliveryStorage {
  readDeliveries(): Promise<{ workstreamId: string; entries: unknown }[]>;
  saveDeliveries(input: { workstreamId: string; entries: Record<string, unknown>[] }): Promise<unknown>;
}

const MAX_ENTRIES = 50;
const TEXT_FIELDS = ['id', 'integrationId', 'repoRootPath', 'targetBranch', 'beforeOid', 'afterOid', 'at'] as const;
const isDelivery = (value: unknown): value is WorkstreamDelivery =>
  Boolean(value) && TEXT_FIELDS.every((field) => typeof (value as Record<string, unknown>)[field] === 'string');

/** What went into the person's branches, newest first (`app-state.db`, one document per Workstream). */
export class WorkstreamDeliveries {
  private readonly records = new Map<string, WorkstreamDelivery[]>();

  constructor(private readonly storage: DeliveryStorage | null = null) {}

  async load(): Promise<void> {
    for (const { workstreamId, entries } of await this.storage?.readDeliveries() ?? []) {
      if (Array.isArray(entries)) this.records.set(workstreamId, entries.filter(isDelivery));
    }
  }

  list(workstreamId: string): WorkstreamDelivery[] {
    return structuredClone(this.records.get(workstreamId) ?? []);
  }

  async save(workstreamId: string, entry: WorkstreamDelivery): Promise<void> {
    const entries = [entry, ...this.list(workstreamId).filter((one) => one.id !== entry.id)].slice(0, MAX_ENTRIES);
    this.records.set(workstreamId, entries);
    await this.storage?.saveDeliveries({ workstreamId, entries: entries.map((one) => ({ ...one })) });
  }

  async forget(workstreamId: string): Promise<void> {
    if (!this.records.delete(workstreamId)) return;
    await this.storage?.saveDeliveries({ workstreamId, entries: [] });
  }
}
