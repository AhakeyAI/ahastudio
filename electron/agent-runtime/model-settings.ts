import { AGENT_DRIVER_IDS, driverCapabilities, type AgentDriverId } from '../agent-drivers/driver-capabilities.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import { resolveWorkerLaunchConfig, WORKER_LAUNCH_OPTION_CATALOG } from '../orchestration/worker-launch-catalog.js';

/**
 * The person's choice of CLI (harness), model and reasoning effort per role. Pure rules shared by
 * the settings validators, the Orchestrator, SpawnAgent / HandoffAgent and Swarm `add`.
 */
export const AGENT_MODEL_ROLES = ['coordinator', 'task', 'swarm'] as const;
export type AgentModelRole = (typeof AGENT_MODEL_ROLES)[number];
/** `fixed`: the coordinator cannot change it. `default`: used for whatever the coordinator left out. */
export type AgentModelMode = 'fixed' | 'default';

export interface AgentModelSetting {
  /** Null: no choice at this level, the coordinator decides (it overrides an inherited choice). */
  cliId: AgentDriverId | null;
  model: string | null;
  effort: string | null;
  mode: AgentModelMode;
  /** Swarm members only: use whatever applies to task agents. */
  follow?: 'task';
}
export type AgentModelSettings = Partial<Record<AgentModelRole, AgentModelSetting>>;
export type AgentModelSource = 'workstream' | 'global' | 'none';

export interface EffectiveAgentModel {
  setting: AgentModelSetting | null;
  source: AgentModelSource;
  /** Swarm members without their own choice use the task agents' one. */
  followsTask: boolean;
}

export interface AgentModelRequest { cliId?: string | null; model?: string | null; effort?: string | null }
export interface ResolvedAgentModel { cliId: string; model: string | null; effort: string | null; notes: string[] }
export type EffortCheck = (cliId: string, model: string | null, effort: string | null) => string | null;

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function isAgentModelRole(value: unknown): value is AgentModelRole {
  return (AGENT_MODEL_ROLES as readonly unknown[]).includes(value);
}

/** Why a model id cannot be passed to a CLI, or null. */
export function modelIdProblem(model: string): string | null {
  return model.startsWith('-') || model.length > 128 || /\s|[\u0000-\u001f]/.test(model) ? `模型 ID 无效：${model.slice(0, 60)}` : null;
}

/** Strict parse of one role's setting. */
export function parseAgentModelSetting(
  role: AgentModelRole, value: unknown,
): { ok: true; setting: AgentModelSetting } | { ok: false; error: string } {
  if (!isObject(value)) return { ok: false, error: '模型设置格式无效' };
  const unknown = Object.keys(value).find((key) => !['cliId', 'model', 'effort', 'mode', 'follow'].includes(key));
  if (unknown) return { ok: false, error: `未知的模型设置字段：${unknown}` };
  if (value.follow !== undefined) {
    if (role !== 'swarm' || value.follow !== 'task') return { ok: false, error: '只有 Swarm 成员可以跟随 Task agent' };
    return { ok: true, setting: { cliId: null, model: null, effort: null, mode: 'default', follow: 'task' } };
  }
  for (const key of ['cliId', 'model', 'effort'] as const) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') return { ok: false, error: `${key} 必须是字符串` };
  }
  if (value.mode !== undefined && value.mode !== 'fixed' && value.mode !== 'default') return { ok: false, error: '分配方式无效' };
  const cliId = text(value.cliId);
  const model = text(value.model);
  const effort = text(value.effort)?.toLowerCase() ?? null;
  if (!cliId) {
    if (role === 'coordinator') return { ok: false, error: '协调者需要指定 CLI' };
    if (model || effort) return { ok: false, error: '请先选择 CLI，再选择模型或思考等级' };
    return { ok: true, setting: { cliId: null, model: null, effort: null, mode: 'default' } };
  }
  if (!(AGENT_DRIVER_IDS as readonly string[]).includes(cliId)) return { ok: false, error: `未知的 CLI：${cliId}` };
  const badModel = model ? modelIdProblem(model) : null;
  if (badModel) return { ok: false, error: badModel };
  if (effort && !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) return { ok: false, error: `思考等级无效：${effort.slice(0, 40)}` };
  return {
    ok: true,
    setting: { cliId: cliId as AgentDriverId, model, effort, mode: role === 'coordinator' ? 'fixed' : value.mode === 'default' ? 'default' : 'fixed' },
  };
}

/** Stored settings, keeping only valid roles; undefined when nothing is set. */
export function normalizeAgentModelSettings(raw: unknown): AgentModelSettings | undefined {
  if (!isObject(raw)) return undefined;
  const out: AgentModelSettings = {};
  for (const role of AGENT_MODEL_ROLES) {
    const parsed = raw[role] == null ? null : parseAgentModelSetting(role, raw[role]);
    if (parsed?.ok) out[role] = parsed.setting;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The Workstream's own choice first, then the global one. */
export function effectiveAgentModel(
  role: AgentModelRole, override: AgentModelSettings | null | undefined, global: AgentModelSettings | null | undefined,
): EffectiveAgentModel {
  const own = override?.[role];
  const setting = own ?? global?.[role] ?? null;
  if (role === 'swarm' && (!setting || setting.follow)) {
    return { ...effectiveAgentModel('task', override, global), followsTask: true };
  }
  return { setting: setting?.cliId ? setting : null, source: own ? 'workstream' : setting ? 'global' : 'none', followsTask: false };
}

/** Effort levels a CLI accepts for a model, from its own model list when it reported one. */
export function effortLevels(cliId: string, model: string | null, models: readonly CodexModelOption[]): string[] {
  if (!(AGENT_DRIVER_IDS as readonly string[]).includes(cliId) || !driverCapabilities(cliId as AgentDriverId).efforts) return [];
  const listed = model
    ? models.find((entry) => entry.model === model || entry.id === model)
    : models.find((entry) => entry.isDefault);
  if (listed) return listed.efforts.map((entry) => entry.value);
  const catalog = (WORKER_LAUNCH_OPTION_CATALOG as Partial<Record<string, { effortLevels: readonly string[] }>>)[cliId];
  const levels = catalog ? [...catalog.effortLevels] : [...new Set(models.flatMap((entry) => entry.efforts.map((effort) => effort.value)))];
  return levels.filter((effort) => {
    if (!catalog) return true;
    try {
      resolveWorkerLaunchConfig({ cliId, model, effort });
      return true;
    } catch {
      return false;
    }
  });
}

/** Why the CLI's model cannot run at this effort, or null (also when nothing is known about the model). */
export function effortProblem(cliId: string, model: string | null, effort: string | null, models: readonly CodexModelOption[]): string | null {
  if (!effort) return null;
  const levels = effortLevels(cliId, model, models);
  if (levels.includes(effort)) return null;
  const name = model ? `${cliId} 的 ${model}` : cliId;
  if (levels.length) return `${name} 不支持思考等级 ${effort}（可用：${levels.join('、')}）。`;
  // Pi and unlisted CLIs report their levels only once a conversation opened: let the CLI decide then.
  const known = cliId in WORKER_LAUNCH_OPTION_CATALOG || models.length > 0;
  return known ? `${name} 不支持设置思考等级。` : null;
}

/**
 * What a new agent runs on: fixed value > the coordinator's value > default value > the CLI's own
 * default, field by field. Values of one CLI never leak into another.
 */
export function resolveAgentModel(input: {
  setting: AgentModelSetting | null; request: AgentModelRequest; fallbackCli: string; check?: EffortCheck;
}): ResolvedAgentModel {
  const { setting } = input;
  const asked = { cliId: text(input.request.cliId), model: text(input.request.model), effort: text(input.request.effort) };
  if (!setting?.cliId) return { cliId: asked.cliId ?? input.fallbackCli, model: asked.model, effort: asked.effort, notes: [] };
  const notes: string[] = [];
  if (setting.mode === 'fixed') {
    // A model named for the CLI the person ruled out means nothing to the fixed one.
    const usable = !asked.cliId || asked.cliId === setting.cliId;
    const model = setting.model ?? (usable ? asked.model : null);
    const effort = setting.effort ?? (usable ? asked.effort : null);
    const ignored = [
      asked.cliId && asked.cliId !== setting.cliId ? `cli=${asked.cliId}` : null,
      asked.model && asked.model !== model ? `model=${asked.model}` : null,
      asked.effort && asked.effort !== effort ? `effort=${asked.effort}` : null,
    ].filter(Boolean);
    if (ignored.length) notes.push(`人已固定这个角色的模型设置，已忽略 ${ignored.join('、')}。`);
    const problem = setting.effort ? input.check?.(setting.cliId, model, effort) : null;
    if (problem) throw new AgentModelConflict(`人固定的模型设置无法使用：${problem}请人在「设置」里修改。`);
    return { cliId: setting.cliId, model, effort, notes };
  }
  const cliId = asked.cliId ?? setting.cliId;
  if (cliId !== setting.cliId) return { cliId, model: asked.model, effort: asked.effort, notes };
  const model = asked.model ?? setting.model;
  let effort = asked.effort ?? setting.effort;
  if (!asked.effort && setting.effort && model !== setting.model) {
    const problem = input.check?.(cliId, model, setting.effort);
    if (problem) {
      effort = null;
      notes.push(`默认思考等级没有使用：${problem}`);
    }
  }
  return { cliId, model, effort, notes };
}

/** The person's fixed choice cannot be applied; nothing falls back silently. */
export class AgentModelConflict extends Error {
  readonly code = 'agent_model_conflict';
}

/** `codex · gpt-5.5 · high` */
export function describeAgentModel(setting: Pick<AgentModelSetting, 'cliId' | 'model' | 'effort'>): string {
  return [setting.cliId, setting.model ?? 'model not set', setting.effort ? `effort ${setting.effort}` : 'effort not set'].join(' · ');
}

/** The lines a coordinator reads about one role; empty when the person set nothing. */
export function agentModelGuidance(label: string, effective: EffectiveAgentModel, tool: string): string[] {
  const { setting } = effective;
  if (!setting) return [];
  return [setting.mode === 'fixed'
    ? `- ${label}: fixed to ${describeAgentModel(setting)}. Leave those fields out of ${tool}; other values for them are ignored. Fields shown as "not set" are yours to choose.`
    : `- ${label}: default ${describeAgentModel(setting)}, used for whatever you leave out of ${tool}. Pass another cli / model / effort only when the work needs it.`];
}
