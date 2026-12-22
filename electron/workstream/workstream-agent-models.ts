import {
  AgentModelConflict, agentModelGuidance, applyModelFallback, effectiveAgentModel, effortProblem, normalizeAgentModelSettings, parseAgentModelSetting, resolveAgentModel,
  type AgentModelRequest, type AgentModelRole, type AgentModelSettings, type EffectiveAgentModel, type ResolvedAgentModel,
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
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: WorkstreamAgentModelsDeps) {}

  async load(): Promise<void> {
    for (const { workstreamId, settings } of await this.deps.storage.readAgentModels()) {
      const parsed = normalizeAgentModelSettings(settings);
      if (parsed) this.overrides.set(workstreamId, parsed);
    }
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
      const empty = Object.keys(next).length === 0;
      await this.deps.storage.saveAgentModels({ workstreamId, settings: empty ? null : { ...next } });
      if (empty) this.overrides.delete(workstreamId);
      else this.overrides.set(workstreamId, next);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Drops the overrides of a deleted Workstream. */
  forget(workstreamId: string): Promise<void> {
    const run = this.writes.then(async () => {
      if (!this.overrides.delete(workstreamId)) return;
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
    workstreamId: string | null, role: 'task' | 'swarm', request: AgentModelRequest, fallbackCli: string,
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

  private resolveChoice(workstreamId: string | null, role: 'task' | 'swarm', request: AgentModelRequest, fallbackCli: string): ResolvedAgentModel {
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
  resolveHandoff(workstreamId: string, request: AgentModelRequest & { cliId: string }): ResolvedAgentModel {
    const { setting } = this.effective(workstreamId, 'task');
    if (setting?.mode === 'fixed' && setting.cliId && request.cliId !== setting.cliId) {
      throw new WorkstreamError('operation_rejected',
        `人已把 Task agent 固定为 ${setting.cliId}，不能切换到 ${request.cliId}。需要换 CLI 时请告诉人，由人在「设置」里修改或手动切换。`,
        { reason: 'agent_model_fixed' });
    }
    return this.resolveChoice(workstreamId, 'task', request, request.cliId);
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
    const lines = [
      ...agentModelGuidance('Task agents', task, 'SpawnAgent'),
      ...agentModelGuidance('Swarm members', swarm, 'swarm(action="add")'),
      ...(task.setting?.mode === 'fixed' ? ['- HandoffAgent to a different CLI is refused while task agents are fixed; tell the person when that blocks the work.'] : []),
    ];
    return lines.length ? ['Sub-agent models chosen by the person in the settings (only the person can change them; they may change later, so trust the cli / model / effort a tool result returns):', ...lines].join('\n') : '';
  }

  private effortProblem(cliId: string, model: string | null, effort: string | null): string | null {
    return effortProblem(cliId, model, effort, this.deps.models(cliId));
  }
}
