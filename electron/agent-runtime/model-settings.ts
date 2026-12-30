import { AGENT_DRIVER_IDS, driverCapabilities, type AgentDriverId } from '../agent-drivers/driver-capabilities.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import { resolveWorkerLaunchConfig, WORKER_LAUNCH_OPTION_CATALOG } from '../orchestration/worker-launch-catalog.js';
import { parseSkillBinding } from './skill-bundle.js';

/**
 * The person's choice of CLI (harness), model and reasoning effort per role. Pure rules shared by
 * the settings validators, the Orchestrator, SpawnAgent / HandoffAgent and Swarm `add`.
 */
export const TASK_KINDS = ['research', 'review', 'test', 'integration'] as const;
export type BuiltInTaskKind = (typeof TASK_KINDS)[number];
export type CustomTaskKindId = `custom-${string}`;
/** What a task agent mainly does; anything else is a plain task agent. */
export type TaskKind = BuiltInTaskKind | CustomTaskKindId;
/** A kind the person defined (global); the coordinator names it by `name` and picks it by `description`. */
export interface CustomTaskKind { id: CustomTaskKindId; name: string; description: string }
export const CUSTOM_TASK_KIND_LIMITS = { count: 8, name: 20, description: 200 } as const;
export const TASK_KIND_LABELS: Record<BuiltInTaskKind, string> = { research: '调研与规划', review: '审查', test: '测试', integration: '整合冲突' };
/** The built-in roles; `task:<custom kind id>` is one too. `task:<kind>` narrows the task agents' setting to one kind of work. */
export const AGENT_MODEL_ROLES = ['coordinator', 'task', 'task:research', 'task:review', 'task:test', 'task:integration', 'swarm'] as const;
export type AgentModelRole = (typeof AGENT_MODEL_ROLES)[number] | `task:${CustomTaskKindId}`;
export const BUILTIN_TASK_MODEL_ROLES = ['task', 'task:research', 'task:review', 'task:test', 'task:integration'] as const;
export type TaskModelRole = 'task' | `task:${TaskKind}`;
export const taskModelRole = (kind: TaskKind | null): TaskModelRole => (kind ? `task:${kind}` : 'task');
/** Global task-kind skill bindings: portable skill name or an explicit local skill directory. */
export type GlobalTaskSkillSettings = Partial<Record<TaskModelRole, string>>;
/** Per-Workstream task-kind skill overrides: string overrides, null explicitly disables an inherited global skill. */
export type TaskSkillSettings = Partial<Record<TaskModelRole, string | null>>;
export interface EffectiveTaskSkill {
  skill: string | null;
  source: AgentModelSource;
}
/** Explicit Workstream skill override action: inherit global, disable, or bind a skill. */
export type TaskSkillOverrideValue =
  | { mode: 'inherit' }
  | { mode: 'none' }
  | { mode: 'set'; skill: string };
/** `fixed`: the coordinator cannot change it. `default`: used for whatever the coordinator left out. */
export type AgentModelMode = 'fixed' | 'default';

/** Used by new agents while the setting's own CLI is out of quota; always another CLI (limits are per CLI). */
export interface AgentModelFallback { cliId: AgentDriverId; model: string | null; effort: string | null }

export interface AgentModelSetting {
  /** Null: no choice at this level, the coordinator decides (it overrides an inherited choice). */
  cliId: AgentDriverId | null;
  model: string | null;
  effort: string | null;
  mode: AgentModelMode;
  /** Swarm members only: use whatever applies to task agents. */
  follow?: 'task';
  /** Task agents and Swarm members with a CLI only. */
  fallback?: AgentModelFallback;
}
export type AgentModelSettings = Partial<Record<AgentModelRole, AgentModelSetting>>;
export type AgentModelSource = 'workstream' | 'global' | 'none';

export interface EffectiveAgentModel {
  setting: AgentModelSetting | null;
  source: AgentModelSource;
  /** Swarm members and kinds of task agents without their own choice use the task agents' one. */
  followsTask: boolean;
}

export interface AgentModelRequest { cliId?: string | null; model?: string | null; effort?: string | null }
export interface ResolvedAgentModel {
  cliId: string;
  model: string | null;
  effort: string | null;
  notes: string[];
  /** The CLI whose usage limit moved this agent to the person's fallback. */
  limitedCli?: string;
}
export type EffortCheck = (cliId: string, model: string | null, effort: string | null) => string | null;

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

export function isAgentModelRole(value: unknown): value is AgentModelRole {
  return (AGENT_MODEL_ROLES as readonly unknown[]).includes(value) || customKindOfRole(value) !== null;
}

export function isTaskModelRole(value: unknown): value is TaskModelRole {
  return (BUILTIN_TASK_MODEL_ROLES as readonly unknown[]).includes(value) || customKindOfRole(value) !== null;
}

export const isCustomTaskKindId = (value: unknown): value is CustomTaskKindId => typeof value === 'string' && /^custom-[a-z0-9]{4,16}$/.test(value);

/** The custom kind a role narrows to, or null for every built-in role. */
export function customKindOfRole(role: unknown): CustomTaskKindId | null {
  const id = typeof role === 'string' && role.startsWith('task:') ? role.slice('task:'.length) : null;
  return isCustomTaskKindId(id) ? id : null;
}

const RESERVED_KIND_NAMES: ReadonlySet<string> = new Set(
  [...TASK_KINDS, ...Object.values(TASK_KIND_LABELS), 'other', '其他', '默认', 'task', 'task agent'].map((name) => name.toLowerCase()));

/** Strict parse of one kind the person defines; `others` are the kinds that stay beside it. */
export function parseCustomTaskKind(
  id: unknown, value: unknown, others: readonly CustomTaskKind[],
): { ok: true; kind: CustomTaskKind } | { ok: false; error: string } {
  if (!isCustomTaskKindId(id)) return { ok: false, error: '任务类型的编号无效' };
  if (!isObject(value)) return { ok: false, error: '任务类型格式无效' };
  const unknown = Object.keys(value).find((key) => key !== 'name' && key !== 'description');
  if (unknown) return { ok: false, error: `未知的任务类型字段：${unknown}` };
  if (typeof value.name !== 'string' || typeof value.description !== 'string') return { ok: false, error: '任务类型需要名称和使用说明' };
  // Both go into the coordinator's rules on one line, the name inside quotes.
  const line = (raw: string) => raw.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  const name = line(value.name);
  const description = line(value.description);
  const limits = CUSTOM_TASK_KIND_LIMITS;
  if (!name) return { ok: false, error: '请填写类型名称' };
  if ([...name].length > limits.name) return { ok: false, error: `类型名称不能超过 ${limits.name} 个字` };
  if (/["`<>]/.test(name)) return { ok: false, error: '类型名称不能包含引号、反引号或尖括号' };
  if (!description) return { ok: false, error: '请填写什么时候用这个类型' };
  if ([...description].length > limits.description) return { ok: false, error: `使用说明不能超过 ${limits.description} 个字` };
  const key = name.toLowerCase();
  if (RESERVED_KIND_NAMES.has(key)) return { ok: false, error: `「${name}」是内置名称，请换一个` };
  const rest = others.filter((entry) => entry.id !== id);
  if (rest.some((entry) => entry.name.toLowerCase() === key)) return { ok: false, error: `已经有名为「${name}」的类型` };
  if (rest.length >= limits.count) return { ok: false, error: `最多添加 ${limits.count} 个自定义类型` };
  return { ok: true, kind: { id, name, description } };
}

/** Stored kinds, keeping only valid ones; undefined when there are none. */
export function normalizeCustomTaskKinds(raw: unknown): CustomTaskKind[] | undefined {
  const out: CustomTaskKind[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!isObject(entry)) continue;
    const parsed = parseCustomTaskKind(entry.id, { name: entry.name, description: entry.description }, out);
    if (parsed.ok && !out.some((kind) => kind.id === parsed.kind.id)) out.push(parsed.kind);
  }
  return out.length ? out : undefined;
}

/** Without the settings of custom kinds that no longer exist; undefined when nothing is left. */
export function withoutUnknownKinds(settings: AgentModelSettings | undefined, kinds: readonly CustomTaskKind[]): AgentModelSettings | undefined {
  const kept = Object.entries(settings ?? {}).filter(([role]) => {
    const id = customKindOfRole(role);
    return !id || kinds.some((kind) => kind.id === id);
  });
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** Strict parse of one task role's skill binding (person-configured settings allow absolute directory paths). */
export function parseTaskSkillBinding(
  role: TaskModelRole, value: unknown,
): { ok: true; skill: string | null } | { ok: false; error: string } {
  if (!isTaskModelRole(role)) return { ok: false, error: `不支持绑定 Skill 的角色：${String(role)}` };
  return parseSkillBinding(value, { allowPath: true });
}

/** Stored global task skill bindings, keeping only valid roles and values; undefined when empty. */
export function normalizeGlobalTaskSkills(raw: unknown): GlobalTaskSkillSettings | undefined {
  if (!isObject(raw)) return undefined;
  const out: GlobalTaskSkillSettings = {};
  for (const role of Object.keys(raw)) {
    if (!isTaskModelRole(role)) continue;
    const parsed = parseTaskSkillBinding(role, raw[role]);
    if (parsed.ok && parsed.skill) out[role] = parsed.skill;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Stored per-Workstream task skill overrides (preserving explicit `null` disables); undefined when empty. */
export function normalizeWorkstreamTaskSkills(raw: unknown): TaskSkillSettings | undefined {
  if (!isObject(raw)) return undefined;
  const out: TaskSkillSettings = {};
  for (const role of Object.keys(raw)) {
    if (!isTaskModelRole(role)) continue;
    if (raw[role] === null) {
      out[role] = null;
      continue;
    }
    const parsed = parseTaskSkillBinding(role, raw[role]);
    if (parsed.ok && parsed.skill) out[role] = parsed.skill;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Drops skill bindings of deleted custom kinds; undefined when nothing is left. */
export function withoutUnknownKindSkills<T extends TaskSkillSettings>(
  skills: T | undefined, kinds: readonly CustomTaskKind[],
): T | undefined {
  const kept = Object.entries(skills ?? {}).filter(([role]) => {
    const id = customKindOfRole(role);
    return !id || kinds.some((kind) => kind.id === id);
  });
  return kept.length ? Object.fromEntries(kept) as T : undefined;
}

/**
 * Effective SOP skill of a task role: Workstream override for that exact role wins (including an
 * explicit `null` disable), otherwise the global binding for that role. Unlike model settings,
 * specialized kinds never inherit the plain `task` skill (an implementation SOP must never leak
 * into read-only research or review agents).
 */
export function effectiveTaskSkill(
  role: TaskModelRole,
  override: TaskSkillSettings | null | undefined,
  global: GlobalTaskSkillSettings | null | undefined,
): EffectiveTaskSkill {
  if (override && Object.prototype.hasOwnProperty.call(override, role)) {
    return { skill: override[role] ?? null, source: 'workstream' };
  }
  const inherited = global?.[role] ?? null;
  return { skill: inherited, source: inherited ? 'global' : 'none' };
}

/** Why a model id cannot be passed to a CLI, or null. */
export function modelIdProblem(model: string): string | null {
  return model.startsWith('-') || model.length > 128 || /\s|[\u0000-\u001f]/.test(model) ? `模型 ID 无效：${model.slice(0, 60)}` : null;
}

type ParsedChoice = { ok: true; cliId: AgentDriverId | null; model: string | null; effort: string | null } | { ok: false; error: string };

function parseChoice(value: Record<string, unknown>): ParsedChoice {
  for (const key of ['cliId', 'model', 'effort'] as const) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') return { ok: false, error: `${key} 必须是字符串` };
  }
  const cliId = text(value.cliId);
  const model = text(value.model);
  const effort = text(value.effort)?.toLowerCase() ?? null;
  if (!cliId) return model || effort ? { ok: false, error: '请先选择 CLI，再选择模型或思考等级' } : { ok: true, cliId: null, model, effort };
  if (!(AGENT_DRIVER_IDS as readonly string[]).includes(cliId)) return { ok: false, error: `未知的 CLI：${cliId}` };
  const badModel = model ? modelIdProblem(model) : null;
  if (badModel) return { ok: false, error: badModel };
  if (cliId === 'pi' && model) {
    const slash = model.indexOf('/');
    if (slash <= 0 || slash === model.length - 1) return { ok: false, error: 'Pi 模型 ID 需写作 provider/model（例如 anthropic/claude-sonnet-4-6）。' };
  }
  if (effort && !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) return { ok: false, error: `思考等级无效：${effort.slice(0, 40)}` };
  return { ok: true, cliId: cliId as AgentDriverId, model, effort };
}

function parseFallback(
  role: AgentModelRole, primary: AgentDriverId, value: unknown,
): { ok: true; fallback: AgentModelFallback } | { ok: false; error: string } {
  if (role === 'coordinator') return { ok: false, error: '协调者不支持备用配置' };
  if (!isObject(value)) return { ok: false, error: '备用配置格式无效' };
  const unknown = Object.keys(value).find((key) => !['cliId', 'model', 'effort'].includes(key));
  if (unknown) return { ok: false, error: `未知的备用配置字段：${unknown}` };
  const parsed = parseChoice(value);
  if (!parsed.ok) return { ok: false, error: `备用配置：${parsed.error}` };
  if (!parsed.cliId) return { ok: false, error: '备用配置需要指定 CLI' };
  if (parsed.cliId === primary) return { ok: false, error: '备用 CLI 不能和主配置相同，额度是按 CLI 计算的' };
  return { ok: true, fallback: { cliId: parsed.cliId, model: parsed.model, effort: parsed.effort } };
}

/** Strict parse of one role's setting. */
export function parseAgentModelSetting(
  role: AgentModelRole, value: unknown,
): { ok: true; setting: AgentModelSetting } | { ok: false; error: string } {
  if (!isObject(value)) return { ok: false, error: '模型设置格式无效' };
  const unknown = Object.keys(value).find((key) => !['cliId', 'model', 'effort', 'mode', 'follow', 'fallback'].includes(key));
  if (unknown) return { ok: false, error: `未知的模型设置字段：${unknown}` };
  if (value.follow !== undefined) {
    if (role !== 'swarm' || value.follow !== 'task') return { ok: false, error: '只有 Swarm 成员可以跟随 Task agent' };
    return { ok: true, setting: { cliId: null, model: null, effort: null, mode: 'default', follow: 'task' } };
  }
  if (value.mode !== undefined && value.mode !== 'fixed' && value.mode !== 'default') return { ok: false, error: '分配方式无效' };
  const parsed = parseChoice(value);
  if (!parsed.ok) return parsed;
  const { cliId, model, effort } = parsed;
  if (!cliId) {
    if (role === 'coordinator') return { ok: false, error: '协调者需要指定 CLI' };
    if (value.fallback !== undefined) return { ok: false, error: '请先选择 CLI，再设置备用配置' };
    return { ok: true, setting: { cliId: null, model: null, effort: null, mode: 'default' } };
  }
  const setting: AgentModelSetting = { cliId, model, effort, mode: role === 'coordinator' ? 'fixed' : value.mode === 'default' ? 'default' : 'fixed' };
  if (value.fallback === undefined) return { ok: true, setting };
  const parsedFallback = parseFallback(role, cliId, value.fallback);
  return parsedFallback.ok ? { ok: true, setting: { ...setting, fallback: parsedFallback.fallback } } : parsedFallback;
}

/** Stored settings, keeping only valid roles; undefined when nothing is set. */
export function normalizeAgentModelSettings(raw: unknown): AgentModelSettings | undefined {
  if (!isObject(raw)) return undefined;
  const out: AgentModelSettings = {};
  for (const role of Object.keys(raw)) {
    if (!isAgentModelRole(role)) continue;
    const parsed = raw[role] == null ? null : parseAgentModelSetting(role, raw[role]);
    if (parsed?.ok) out[role] = parsed.setting;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The Workstream's own choice first, then the global one. For a kind of task agent the closer scope
 * wins as a whole: a Workstream's task agent setting beats a global setting for that kind.
 */
export function effectiveAgentModel(
  role: AgentModelRole, override: AgentModelSettings | null | undefined, global: AgentModelSettings | null | undefined,
): EffectiveAgentModel {
  if (role.startsWith('task:')) {
    for (const [settings, source] of [[override, 'workstream'], [global, 'global']] as const) {
      const setting = settings?.[role] ?? settings?.task;
      if (setting) return { setting: setting.cliId ? setting : null, source, followsTask: !settings?.[role] };
    }
    return { setting: null, source: 'none', followsTask: true };
  }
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

/**
 * Moves a new agent to the person's fallback while the CLI it resolved to is out of quota. It stays
 * where it was (and waits for the limit) when the fallback cannot run it either; a note says which.
 */
export function applyModelFallback(input: {
  setting: AgentModelSetting | null; request: AgentModelRequest; chosen: ResolvedAgentModel; now: number;
  /** When the CLI's usage limit ends, or null when it has none. */
  limitedUntil: (cliId: string) => number | null;
  /** Why this agent cannot run on a CLI (not installed, permission tier), or null. */
  refuse?: (cliId: string) => string | null;
  check?: EffortCheck;
}): ResolvedAgentModel {
  const { setting, chosen } = input;
  const fallback = setting?.fallback;
  if (!setting?.cliId || !fallback || chosen.cliId !== setting.cliId) return chosen;
  const until = input.limitedUntil(setting.cliId);
  if (!until) return chosen;
  const minutes = (end: number) => `约 ${Math.max(1, Math.ceil((end - input.now) / 60_000))} 分钟后恢复`;
  const limited = `${setting.cliId} 额度用完或被限流，${minutes(until)}`;
  // Values the coordinator meant for the limited CLI do not carry over.
  const asked = text(input.request.cliId);
  const request = asked && asked !== setting.cliId ? input.request : {};
  const stay = (reason: string): ResolvedAgentModel => ({
    ...chosen, notes: [...chosen.notes, `${limited}。备用 ${fallback.cliId} 现在用不了（${reason.replace(/。$/, '')}），仍使用 ${setting.cliId} 并等待恢复。`],
  });
  const alsoLimited = input.limitedUntil(fallback.cliId);
  if (alsoLimited) return stay(`额度用完或被限流，${minutes(alsoLimited)}`);
  const refused = input.refuse?.(fallback.cliId);
  if (refused) return stay(refused);
  const next = resolveAgentModel({ setting: { ...fallback, mode: setting.mode }, request, fallbackCli: fallback.cliId });
  const problem = input.check?.(next.cliId, next.model, next.effort);
  if (problem) return stay(problem);
  const used = [next.cliId, next.model ?? '默认模型', ...(next.effort ? [`思考等级 ${next.effort}`] : [])].join(' · ');
  return { ...next, notes: [`${limited}，因额度切换到备用：${used}。`, ...next.notes], limitedCli: setting.cliId };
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
  const fallback = setting.fallback
    ? [`- ${label}, usage limit: while ${setting.cliId} is out of quota the host itself starts new ones on ${describeAgentModel(setting.fallback)} (the result's modelNotes say so) and returns to ${setting.cliId} afterwards. Existing agents stay on their CLI and wait.`]
    : [];
  return [setting.mode === 'fixed'
    ? `- ${label}: fixed to ${describeAgentModel(setting)}. Leave those fields out of ${tool}; other values for them are ignored. Fields shown as "not set" are yours to choose.`
    : `- ${label}: default ${describeAgentModel(setting)}, used for whatever you leave out of ${tool}. Pass another cli / model / effort only when the work needs it.`, ...fallback];
}
