import {
  AgentModelConflict, agentModelGuidance, applyModelFallback, effectiveAgentModel, effortProblem, normalizeAgentModelSettings, parseAgentModelSetting, resolveAgentModel,
  TASK_KINDS, taskModelRole,
  type AgentModelRequest, type AgentModelRole, type AgentModelSettings, type EffectiveAgentModel, type ResolvedAgentModel,
  type TaskKind, type TaskModelRole,
} from '../agent-runtime/model-settings.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import { WorkstreamError } from './workstream-types.js';

/** Where the overrides are kept (`app-state.db`, one document per Workstream). */
export interface AgentModelStorage {
  readAgentModels(): Promise<{ workstreamId: string; settings: unknown }[]>;
  saveAgentModels(input: { workstreamId: string; settings: Record<string, unknown> | null }): Promise<unknown>;
}

export interface WorkstreamAgentModelsDeps {
  storage: AgentModelStorage;
  /** The global defaults (app settings). */
  global: () => AgentModelSettings | undefined;
  /** The CLI's own model list as last reported, empty when it never was. */
  models: (cliId: string) => readonly CodexModelOption[];
  /** The CLI's running usage-limit cool-down; without it fallbacks are never used. */
  cooldown?: (cliId: string) => { until: number } | null;
  now?: () => number;
}

/**
 * The person's model settings of every Workstream, and the one place that resolves them for the
 * Orchestrator, SpawnAgent, HandoffAgent and nested Swarm members. Overrides are kept in memory so
 * a spawn resolves them without waiting; only person IPC writes them.
 */
export class WorkstreamAgentModels {
  private readonly overrides = new Map<string, AgentModelSettings>();
  /** The kind each task agent was started for, per Workstream; a later handoff is checked against it. */
  private readonly kinds = new Map<string, Record<string, TaskKind>>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: WorkstreamAgentModelsDeps) {}

  async load(): Promise<void> {
    for (const { workstreamId, settings } of await this.deps.storage.readAgentModels()) {
      const parsed = normalizeAgentModelSettings(settings);
      if (parsed) this.overrides.set(workstreamId, parsed);
      const stored = settings && typeof settings === 'object' ? (settings as { agentKinds?: unknown }).agentKinds : null;
      const kinds = Object.entries(stored && typeof stored === 'object' ? stored : {}).filter(([, kind]) => TASK_KINDS.includes(kind));
      if (kinds.length) this.kinds.set(workstreamId, Object.fromEntries(kinds));
    }
  }

  private save(workstreamId: string, settings: AgentModelSettings, kinds: Record<string, TaskKind>): Promise<unknown> {
    const document = { ...settings, ...(Object.keys(kinds).length ? { agentKinds: kinds } : {}) };
    return this.deps.storage.saveAgentModels({ workstreamId, settings: Object.keys(document).length ? document : null });
  }

  /** Remembers what a new task agent was started for. */
  noteKind(workstreamId: string, agentId: string, kind: TaskKind): Promise<void> {
    const next = { ...this.kinds.get(workstreamId), [agentId]: kind };
    this.kinds.set(workstreamId, next);
    const run = this.writes.then(async () => { await this.save(workstreamId, this.overrides.get(workstreamId) ?? {}, this.kinds.get(workstreamId) ?? {}); });
    this.writes = run.catch(() => undefined);
    return run;
  }

  kindOf(workstreamId: string, agentId: string): TaskKind | null {
    return this.kinds.get(workstreamId)?.[agentId] ?? null;
  }

  override(workstreamId: string | null): AgentModelSettings {
    return structuredClone(workstreamId ? this.overrides.get(workstreamId) ?? {} : {});
  }

  global(): AgentModelSettings {
    return structuredClone(this.deps.global() ?? {});
  }

  effective(workstreamId: string | null, role: AgentModelRole): EffectiveAgentModel {
    return effectiveAgentModel(role, workstreamId ? this.overrides.get(workstreamId) : null, this.deps.global());
  }

  /** Validates one role's setting, including what the CLI reports about the model; throws with the reason. */
  parse(role: AgentModelRole, value: unknown) {
    const parsed = parseAgentModelSetting(role, value);
    if (!parsed.ok) throw new WorkstreamError('invalid_argument', parsed.error);
    const { cliId, model, effort, fallback } = parsed.setting;
    const problem = (cliId ? this.effortProblem(cliId, model, effort) : null)
      ?? (fallback ? this.effortProblem(fallback.cliId, fallback.model, fallback.effort) : null);
    if (problem) throw new WorkstreamError('invalid_argument', problem);
    return parsed.setting;
  }

  /** Stores (or with null removes) one role's override; it applies once it is durable. */
  set(workstreamId: string, role: AgentModelRole, value: unknown): Promise<void> {
    const setting = value === null ? null : this.parse(role, value);
    const run = this.writes.then(async () => {
      const next = { ...this.overrides.get(workstreamId) };
      if (setting) next[role] = setting;
      else delete next[role];
      await this.save(workstreamId, next, this.kinds.get(workstreamId) ?? {});
      if (Object.keys(next).length === 0) this.overrides.delete(workstreamId);
      else this.overrides.set(workstreamId, next);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Drops the overrides of a deleted Workstream. */
  forget(workstreamId: string): Promise<void> {
    const run = this.writes.then(async () => {
      const known = [this.overrides.delete(workstreamId), this.kinds.delete(workstreamId)];
      if (!known.includes(true)) return;
      await this.deps.storage.saveAgentModels({ workstreamId, settings: null });
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /**
   * What a new agent runs on, including the person's fallback while its CLI is out of quota.
   * `refuse` tells why this agent could not run on the fallback's CLI.
   */
  resolve(
    workstreamId: string | null, role: TaskModelRole | 'swarm', request: AgentModelRequest, fallbackCli: string,
    refuse?: (cliId: string) => string | null,
  ): ResolvedAgentModel {
    return applyModelFallback({
      setting: this.effective(workstreamId, role).setting, request, refuse,
      chosen: this.resolveChoice(workstreamId, role, request, fallbackCli),
      now: this.deps.now?.() ?? Date.now(),
      limitedUntil: (cliId) => this.deps.cooldown?.(cliId)?.until ?? null,
      check: (cliId, model, effort) => this.effortProblem(cliId, model, effort),
    });
  }

  private resolveChoice(workstreamId: string | null, role: TaskModelRole | 'swarm', request: AgentModelRequest, fallbackCli: string): ResolvedAgentModel {
    try {
      return resolveAgentModel({
        setting: this.effective(workstreamId, role).setting, request, fallbackCli,
        check: (cliId, model, effort) => this.effortProblem(cliId, model, effort),
      });
    } catch (error) {
      if (error instanceof AgentModelConflict) throw new WorkstreamError('operation_rejected', error.message, { reason: error.code });
      throw error;
    }
  }

  /**
   * HandoffAgent asked for by the Orchestrator: a fixed CLI cannot be left, and fixed model / effort
   * values win over the ones it passed. The person's own handoffs never come through here, and a
   * usage limit never sends a handoff to another CLI than the one it named.
   */
  resolveHandoff(workstreamId: string, request: AgentModelRequest & { cliId: string }, kind: TaskKind | null = null): ResolvedAgentModel {
    const role = taskModelRole(kind);
    const { setting } = this.effective(workstreamId, role);
    if (setting?.mode === 'fixed' && setting.cliId && request.cliId !== setting.cliId) {
      throw new WorkstreamError('operation_rejected',
        `人已把这类 Task agent 固定为 ${setting.cliId}，不能切换到 ${request.cliId}。需要换 CLI 时请告诉人，由人在「设置」里修改或手动切换。`,
        { reason: 'agent_model_fixed' });
    }
    return this.resolveChoice(workstreamId, role, request, request.cliId);
  }

  /** The Orchestrator's own model and effort, only when the setting is for the CLI it runs on. */
  coordinator(workstreamId: string, cliId: string): { model: string | null; effort: string | null } | null {
    const { setting } = this.effective(workstreamId, 'coordinator');
    return setting?.cliId === cliId ? { model: setting.model, effort: setting.effort } : null;
  }

  /** What the Orchestrator reads about sub-agent models; empty while the person set nothing. */
  guidance(workstreamId: string | null): string {
    const task = this.effective(workstreamId, 'task');
    const swarm = this.effective(workstreamId, 'swarm');
    const kinds = TASK_KINDS.map((kind) => ({ kind, effective: this.effective(workstreamId, taskModelRole(kind)) })).filter((entry) => !entry.effective.followsTask);
    const kindLines = kinds.flatMap(({ kind, effective }) => {
      const label = kind === 'integration' ? 'Integration agents (integration=true)' : `Task agents with kind="${kind}"`;
      return effective.setting ? agentModelGuidance(label, effective, 'SpawnAgent') : [`- ${label}: cli / model / effort are yours to choose.`];
    });
    const lines = [
      ...agentModelGuidance(kinds.length ? 'Other task agents' : 'Task agents', task, 'SpawnAgent'),
      ...kindLines,
      ...(kinds.length ? ['- The person chose models per kind of work: pass the kind that matches the agent\'s main deliverable, never another one to get a different model.'] : []),
      ...agentModelGuidance('Swarm members', swarm, 'swarm(action="add")'),
      ...([task, ...kinds.map((entry) => entry.effective)].some(({ setting }) => setting?.mode === 'fixed')
        ? ['- HandoffAgent to a different CLI is refused for task agents whose setting is fixed; tell the person when that blocks the work.'] : []),
    ];
    return lines.length ? ['Sub-agent models chosen by the person in the settings (only the person can change them; they may change later, so trust the cli / model / effort a tool result returns):', ...lines].join('\n') : '';
  }

  private effortProblem(cliId: string, model: string | null, effort: string | null): string | null {
    return effortProblem(cliId, model, effort, this.deps.models(cliId));
  }
}
