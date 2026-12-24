import {
  AgentModelConflict, agentModelGuidance, applyModelFallback, effectiveAgentModel, effortProblem, normalizeAgentModelSettings, parseAgentModelSetting, resolveAgentModel,
  customKindOfRole, isCustomTaskKindId, TASK_KIND_LABELS, TASK_KINDS, taskModelRole, withoutUnknownKinds,
  type AgentModelRequest, type AgentModelRole, type AgentModelSettings, type EffectiveAgentModel, type ResolvedAgentModel,
  type BuiltInTaskKind, type CustomTaskKind, type CustomTaskKindId, type TaskKind, type TaskModelRole,
} from '../agent-runtime/model-settings.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import { WorkstreamError } from './workstream-types.js';

/** Where the overrides are kept (`app-state.db`, one document per Workstream). */
export interface AgentModelStorage {
  readAgentModels(): Promise<{ workstreamId: string; settings: unknown }[]>;
  saveAgentModels(input: { workstreamId: string; settings: Record<string, unknown> | null }): Promise<unknown>;
}

/** What the person decided about one running task agent, apart from its record (kept across restarts). */
export interface AgentControl {
  /**
   * Paused: messages queue and no turn starts. `interrupted`: the pause cut a turn short.
   * `withObjective`: stopped together with the objective, so it goes on together with it.
   */
  paused?: { interrupted: boolean; withObjective?: true };
  /** The person picked this agent's model; the Orchestrator may no longer change it. */
  pinned?: true;
  /** Asked for as read-only on a CLI that cannot enforce it: it runs in its own worktree and is told not to edit. */
  inspectOnly?: true;
}

function parseControl(value: unknown): AgentControl | null {
  const raw = value && typeof value === 'object' ? value as { paused?: unknown; pinned?: unknown; inspectOnly?: unknown } : {};
  const stored = raw.paused && typeof raw.paused === 'object' ? raw.paused as { interrupted?: unknown; withObjective?: unknown } : null;
  const paused = stored ? { interrupted: stored.interrupted === true, ...(stored.withObjective === true ? { withObjective: true as const } : {}) } : null;
  const control: AgentControl = {
    ...(paused ? { paused } : {}), ...(raw.pinned === true ? { pinned: true as const } : {}), ...(raw.inspectOnly === true ? { inspectOnly: true as const } : {}),
  };
  return Object.keys(control).length ? control : null;
}

export interface WorkstreamAgentModelsDeps {
  storage: AgentModelStorage;
  /** The global defaults (app settings). */
  global: () => AgentModelSettings | undefined;
  /** The kinds of work the person added (app settings). */
  customKinds?: () => readonly CustomTaskKind[] | undefined;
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
  private readonly controls = new Map<string, Record<string, AgentControl>>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: WorkstreamAgentModelsDeps) {}

  async load(): Promise<void> {
    for (const { workstreamId, settings } of await this.deps.storage.readAgentModels()) {
      const parsed = normalizeAgentModelSettings(settings);
      if (parsed) this.overrides.set(workstreamId, parsed);
      const stored = settings && typeof settings === 'object' ? (settings as { agentKinds?: unknown }).agentKinds : null;
      const kinds = Object.entries(stored && typeof stored === 'object' ? stored : {}).filter(([, kind]) => TASK_KINDS.includes(kind) || isCustomTaskKindId(kind));
      if (kinds.length) this.kinds.set(workstreamId, Object.fromEntries(kinds));
      const rawControls = settings && typeof settings === 'object' ? (settings as { agentControls?: unknown }).agentControls : null;
      const controls = Object.entries(rawControls && typeof rawControls === 'object' ? rawControls : {}).flatMap(([id, value]) => {
        const control = parseControl(value);
        return control ? [[id, control] as const] : [];
      });
      if (controls.length) this.controls.set(workstreamId, Object.fromEntries(controls));
    }
  }

  private save(
    workstreamId: string, settings: AgentModelSettings, kinds: Record<string, TaskKind>, controls: Record<string, AgentControl> = this.controls.get(workstreamId) ?? {},
  ): Promise<unknown> {
    const document = {
      ...settings, ...(Object.keys(kinds).length ? { agentKinds: kinds } : {}), ...(Object.keys(controls).length ? { agentControls: controls } : {}),
    };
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

  control(workstreamId: string, agentId: string): AgentControl {
    return this.controls.get(workstreamId)?.[agentId] ?? {};
  }

  /** The agents that stopped together with the objective. */
  pausedWithObjective(workstreamId: string): string[] {
    return Object.entries(this.controls.get(workstreamId) ?? {}).filter(([, control]) => control.paused?.withObjective).map(([agentId]) => agentId);
  }

  /** Changes one agent's control; it applies once it is durable, so a pause never outlives a failed write. */
  setControl(workstreamId: string, agentId: string, patch: { paused?: AgentControl['paused'] | null; pinned?: boolean; inspectOnly?: boolean }): Promise<void> {
    const run = this.writes.then(async () => {
      const controls = { ...this.controls.get(workstreamId) };
      const current = controls[agentId] ?? {};
      const next = parseControl({
        paused: patch.paused === undefined ? current.paused : patch.paused,
        pinned: patch.pinned === undefined ? current.pinned : patch.pinned,
        inspectOnly: patch.inspectOnly === undefined ? current.inspectOnly : patch.inspectOnly,
      });
      if (JSON.stringify(next ?? {}) === JSON.stringify(current)) return;
      if (next) controls[agentId] = next;
      else delete controls[agentId];
      await this.save(workstreamId, this.overrides.get(workstreamId) ?? {}, this.kinds.get(workstreamId) ?? {}, controls);
      this.controls.set(workstreamId, controls);
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Null for a plain task agent, also once the person deleted its kind. */
  kindOf(workstreamId: string, agentId: string): TaskKind | null {
    const kind = this.kinds.get(workstreamId)?.[agentId] ?? null;
    return kind && this.exists(kind) ? kind : null;
  }

  customKinds(): CustomTaskKind[] {
    return structuredClone([...this.deps.customKinds?.() ?? []]);
  }

  private exists(kind: TaskKind): boolean {
    return !isCustomTaskKindId(kind) || this.customKinds().some((entry) => entry.id === kind);
  }

  /** The kind a coordinator named in SpawnAgent; throws with the kinds there are now. */
  findKind(name: string | undefined): TaskKind | null {
    const key = name?.replace(/\s+/g, ' ').toLowerCase();
    if (!key || key === 'other') return null;
    if (key === 'research' || key === 'review' || key === 'test') return key;
    const kinds = this.customKinds();
    const found = kinds.find((kind) => kind.name.toLowerCase() === key || kind.id === key);
    if (found) return found.id;
    throw new WorkstreamError('invalid_argument',
      `未知的任务类型：${name!.slice(0, 40)}（可用：research、review、test、other${kinds.map((kind) => `、${kind.name}（${kind.description}）`).join('')}）。`);
  }

  /** What the person calls a kind. */
  kindLabel(kind: TaskKind): string {
    return isCustomTaskKindId(kind) ? this.customKinds().find((entry) => entry.id === kind)?.name ?? kind : TASK_KIND_LABELS[kind as BuiltInTaskKind];
  }

  /** The Workstreams with their own setting for a custom kind. */
  usage(kind: CustomTaskKindId): string[] {
    return [...this.overrides].filter(([, settings]) => settings[taskModelRole(kind)]).map(([workstreamId]) => workstreamId);
  }

  /** Forgets what is stored about deleted kinds; reads ignore it until then. Resolves to the Workstreams it changed. */
  pruneKinds(): Promise<string[]> {
    const run = this.writes.then(async () => {
      const changed: string[] = [];
      for (const workstreamId of new Set([...this.overrides.keys(), ...this.kinds.keys()])) {
        const settings = this.overrides.get(workstreamId) ?? {};
        const kinds = this.kinds.get(workstreamId) ?? {};
        const keptSettings = withoutUnknownKinds(settings, this.customKinds()) ?? {};
        const keptKinds = Object.fromEntries(Object.entries(kinds).filter(([, kind]) => this.exists(kind)));
        if (Object.keys(keptSettings).length === Object.keys(settings).length && Object.keys(keptKinds).length === Object.keys(kinds).length) continue;
        await this.save(workstreamId, keptSettings, keptKinds);
        if (Object.keys(keptSettings).length) this.overrides.set(workstreamId, keptSettings);
        else this.overrides.delete(workstreamId);
        this.kinds.set(workstreamId, Object.fromEntries(Object.entries(this.kinds.get(workstreamId) ?? {}).filter(([, kind]) => this.exists(kind))));
        changed.push(workstreamId);
      }
      return changed;
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  override(workstreamId: string | null): AgentModelSettings {
    return structuredClone((workstreamId ? withoutUnknownKinds(this.overrides.get(workstreamId), this.customKinds()) : null) ?? {});
  }

  global(): AgentModelSettings {
    return structuredClone(this.deps.global() ?? {});
  }

  effective(workstreamId: string | null, role: AgentModelRole): EffectiveAgentModel {
    const custom = customKindOfRole(role);
    if (custom && !this.exists(custom)) return { ...this.effective(workstreamId, 'task'), followsTask: true };
    return effectiveAgentModel(role, workstreamId ? this.overrides.get(workstreamId) : null, this.deps.global());
  }

  /** Validates one role's setting, including what the CLI reports about the model; throws with the reason. */
  parse(role: AgentModelRole, value: unknown) {
    const custom = customKindOfRole(role);
    if (custom && !this.exists(custom)) throw new WorkstreamError('invalid_argument', '这个任务类型已被删除。');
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
      const known = [this.overrides.delete(workstreamId), this.kinds.delete(workstreamId), this.controls.delete(workstreamId)];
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
    const custom = this.customKinds();
    const all: TaskKind[] = [...TASK_KINDS, ...custom.map((kind) => kind.id)];
    const kinds = all.map((kind) => ({ kind, effective: this.effective(workstreamId, taskModelRole(kind)) })).filter((entry) => !entry.effective.followsTask);
    const kindLines = kinds.flatMap(({ kind, effective }) => {
      const label = kind === 'integration' ? 'Integration agents (integration=true)' : `Task agents with kind="${isCustomTaskKindId(kind) ? this.kindLabel(kind) : kind}"`;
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
    const defined = custom.length ? [
      'Kinds of work the person defined, for SpawnAgent `kind` besides the built-in ones. Pass the name exactly; when one of them describes the agent\'s main deliverable, it goes before research / review / test / other:',
      ...custom.map((kind) => `- kind="${kind.name}": ${kind.description}`),
    ] : [];
    const models = lines.length ? ['Sub-agent models chosen by the person in the settings (only the person can change them; they may change later, so trust the cli / model / effort a tool result returns):', ...lines] : [];
    return [...defined, ...models].join('\n');
  }

  private effortProblem(cliId: string, model: string | null, effort: string | null): string | null {
    return effortProblem(cliId, model, effort, this.deps.models(cliId));
  }
}
