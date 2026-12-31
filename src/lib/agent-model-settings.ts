import type {
  AgentDriverId, AgentHarness, AgentModelFallback, AgentModelRole, AgentModelSetting, AgentModelSettings, CodexModelOption, CustomTaskKind, CustomTaskKindId, EffectiveAgentModel,
  GlobalTaskSkillSettings, ProviderModels, TaskModelRole, TaskSkillOverrideValue, TaskSkillSettings, WorkstreamAgentModelsView,
} from '../types';
import { effortLabel } from './composer-tokens';
import { DRIVER_LABELS } from './session-capabilities';

/** The roles shown as rows and tabs; the kinds belong to `task`. */
export const MAIN_ROLES = ['coordinator', 'task', 'swarm'] as const satisfies readonly AgentModelRole[];
export type MainRole = (typeof MAIN_ROLES)[number];
export const TASK_KIND_ROLES = ['task:research', 'task:review', 'task:test', 'task:integration'] as const satisfies readonly AgentModelRole[];
export const customKindRole = (id: CustomTaskKindId): AgentModelRole => `task:${id}`;
/** The kinds in the order they are listed: built-in ones, then the person's. */
export const kindRoles = (kinds: readonly CustomTaskKind[]): AgentModelRole[] => [...TASK_KIND_ROLES, ...kinds.map((kind) => customKindRole(kind.id))];
export const modelRoles = (kinds: readonly CustomTaskKind[]): AgentModelRole[] => [...MAIN_ROLES, ...kindRoles(kinds)];

export const isKindRole = (role: AgentModelRole): boolean => role.startsWith('task:');
export const isTaskRole = (role: AgentModelRole): role is TaskModelRole => role === 'task' || role.startsWith('task:');
export const mainRole = (role: AgentModelRole): MainRole => (isKindRole(role) ? 'task' : role as MainRole);

export const customKindId = (role: AgentModelRole): CustomTaskKindId | null => (role.startsWith('task:custom-') ? role.slice('task:'.length) as CustomTaskKindId : null);

const ROLE_META: Record<MainRole | (typeof TASK_KIND_ROLES)[number], { label: string; description: string }> = {
  coordinator: { label: '协调者', description: '和你对话、拆分并分派任务的 Agent。' },
  task: { label: 'Task agent', description: '协调者为每个任务派出的 Agent。' },
  swarm: { label: 'Swarm 成员', description: '嵌套 Swarm 里的成员。' },
  'task:research': { label: '调研与规划', description: '读代码、查原因、审计现有代码、出方案，不改代码。' },
  'task:review': { label: '审查', description: '检查别人已经做的改动。' },
  'task:test': { label: '测试', description: '主要写测试、跑测试或复现问题。' },
  'task:integration': { label: '整合冲突', description: '解决合并冲突的临时 Agent，由应用自动识别。' },
};

export function roleMeta(role: AgentModelRole, kinds: readonly CustomTaskKind[] = []): { label: string; description: string } {
  const id = customKindId(role);
  if (!id) return ROLE_META[role as keyof typeof ROLE_META];
  const kind = kinds.find((entry) => entry.id === id);
  return { label: kind ? kind.name.trim() || '未命名类型' : '已删除的类型', description: kind?.description ?? '' };
}

/** A role's name on its own, outside the task agents' list. */
export const roleName = (role: AgentModelRole, kinds: readonly CustomTaskKind[] = []): string =>
  (isKindRole(role) ? `Task agent（${roleMeta(role, kinds).label}）` : roleMeta(role).label);

// Mirrors CUSTOM_TASK_KIND_LIMITS and parseCustomTaskKind in electron/agent-runtime/model-settings.ts, which has the last word.
export const KIND_LIMITS = { count: 8, name: 20, description: 200 } as const;
const RESERVED_NAMES = new Set(['research', 'review', 'test', 'integration', 'other', '其他', '默认', 'task', 'task agent', ...TASK_KIND_ROLES.map((role) => ROLE_META[role].label)]);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

export function kindProblem(kind: CustomTaskKind, kinds: readonly CustomTaskKind[]): string | null {
  const name = oneLine(kind.name);
  if (!name) return '请填写类型名称。';
  if ([...name].length > KIND_LIMITS.name) return `类型名称不能超过 ${KIND_LIMITS.name} 个字。`;
  if (/["`<>]/.test(name)) return '类型名称不能包含引号、反引号或尖括号。';
  if (RESERVED_NAMES.has(name.toLowerCase())) return `「${name}」是内置名称，请换一个。`;
  if (kinds.some((entry) => entry.id !== kind.id && oneLine(entry.name).toLowerCase() === name.toLowerCase())) return `已经有名为「${name}」的类型。`;
  const description = oneLine(kind.description);
  if (!description) return '请填写什么时候用这个类型。';
  return [...description].length > KIND_LIMITS.description ? `使用说明不能超过 ${KIND_LIMITS.description} 个字。` : null;
}

export const sameKind = (a: CustomTaskKind, b: CustomTaskKind | undefined): boolean =>
  Boolean(b) && oneLine(a.name) === b!.name && oneLine(a.description) === b!.description;

export interface SkillDraft {
  mode: 'inherit' | 'none' | 'custom';
  value: string;
}

const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SKILL_PATH_MAX_CHARS = 512;
const isAbsolutePathLike = (text: string) => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(text);

/** Short label for a bound skill ref (shows folder name when it is a local path). */
export function skillShortLabel(skillRef: string): string {
  const trimmed = skillRef.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  if (!/[\\/]/.test(trimmed)) return trimmed;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  const last = parts[parts.length - 1] ?? trimmed;
  return last.toLowerCase() === 'skill.md' && parts.length >= 2 ? parts[parts.length - 2]! : last;
}

/** Mirrors `parseSkillBinding(..., { allowPath: true })` in `electron/agent-runtime/skill-bundle.ts`. */
export function skillDraftProblem(draft: SkillDraft): string | null {
  if (draft.mode !== 'custom') return null;
  const value = draft.value.trim();
  if (!value) return '请选择一个 Skill，或输入技能名称 / 本地目录路径。';
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'Skill 名称或路径不能包含控制字符。';
  if (SKILL_NAME_RE.test(value) && !value.includes('..')) return null;
  if (isAbsolutePathLike(value)) {
    if (value.length > SKILL_PATH_MAX_CHARS) return `Skill 路径不能超过 ${SKILL_PATH_MAX_CHARS} 个字符。`;
    if (value.split(/[\\/]+/).includes('..')) return 'Skill 路径不能包含 .. 相对跳转。';
    return null;
  }
  return 'Skill 请填写有效的技能名称（字母/数字开头，可含 . _ -，最多 64 字符）或包含 SKILL.md 的本地绝对目录路径。';
}

export function skillDraftFrom(
  scope: ModelScope, stored: TaskSkillSettings | GlobalTaskSkillSettings | undefined, role: TaskModelRole,
): SkillDraft {
  const hasOwn = Boolean(stored && Object.prototype.hasOwnProperty.call(stored, role));
  const raw = hasOwn ? stored![role] ?? null : undefined;
  if (scope === 'workstream') {
    if (!hasOwn) return { mode: 'inherit', value: '' };
    if (raw === null) return { mode: 'none', value: '' };
    return { mode: 'custom', value: raw ?? '' };
  }
  return raw ? { mode: 'custom', value: raw } : { mode: 'none', value: '' };
}

export function skillOverrideFromDraft(scope: ModelScope, draft: SkillDraft): TaskSkillOverrideValue {
  if (scope === 'workstream' && draft.mode === 'inherit') return { mode: 'inherit' };
  if (draft.mode === 'custom') return { mode: 'set', skill: draft.value.trim() };
  return { mode: 'none' };
}

export function skillDraftChanged(
  scope: ModelScope,
  draft: SkillDraft | undefined,
  stored: TaskSkillSettings | GlobalTaskSkillSettings | undefined,
  role: TaskModelRole,
): boolean {
  if (!draft) return false;
  const baseline = skillDraftFrom(scope, stored, role);
  return draft.mode !== baseline.mode || (draft.mode === 'custom' && draft.value.trim() !== baseline.value.trim());
}

/** Every role's own stored choice, null while it inherits. */
export const storedSettings = (settings: AgentModelSettings, kinds: readonly CustomTaskKind[] = []): Record<AgentModelRole, AgentModelSetting | null> =>
  Object.fromEntries(modelRoles(kinds).map((role) => [role, settings[role] ?? null])) as Record<AgentModelRole, AgentModelSetting | null>;

/** Whose settings are edited: one Workstream's own, or the global defaults. */
export type ModelScope = 'workstream' | 'global';

/** Where a role's choice comes from: `inherit` stores nothing, `auto` leaves it to the coordinator. */
export type DraftSource = 'inherit' | 'auto' | 'follow' | 'custom';

/** A CLI, model and effort being edited. */
export interface ModelChoice {
  cliId: AgentDriverId | null;
  model: string;
  effort: string | null;
}

export interface AgentModelDraft extends ModelChoice {
  source: DraftSource;
  mode: AgentModelSetting['mode'];
  /** Without a CLI: no fallback. */
  fallback: ModelChoice;
}

const choiceFrom = (value: Pick<AgentModelSetting, 'cliId' | 'model' | 'effort'> | null | undefined): ModelChoice =>
  ({ cliId: value?.cliId ?? null, model: value?.model ?? '', effort: value?.effort ?? null });

export const cliLabel = (id: string): string => DRIVER_LABELS[id as AgentDriverId] ?? id;

/** The sources a role offers; the first one stores nothing. */
export function sourceOptions(role: AgentModelRole, scope: ModelScope): { value: DraftSource; label: string }[] {
  const custom = { value: 'custom' as const, label: '指定配置' };
  const auto = { value: 'auto' as const, label: '由协调者决定' };
  if (isKindRole(role)) return [{ value: 'inherit', label: '不单独设置' }, auto, custom];
  if (scope === 'global') {
    if (role === 'coordinator') return [{ value: 'inherit', label: '不指定' }, custom];
    if (role === 'task') return [{ value: 'inherit', label: '由协调者决定' }, custom];
    return [{ value: 'inherit', label: '跟随 Task agent' }, auto, custom];
  }
  const inherit = { value: 'inherit' as const, label: '继承全局默认' };
  if (role === 'coordinator') return [inherit, custom];
  if (role === 'task') return [inherit, auto, custom];
  return [inherit, { value: 'follow', label: '跟随 Task agent' }, auto, custom];
}

export function draftFromSetting(role: AgentModelRole, scope: ModelScope, setting: AgentModelSetting | null | undefined): AgentModelDraft {
  const stored: DraftSource = !setting ? 'inherit' : setting.follow ? 'follow' : setting.cliId ? 'custom' : 'auto';
  return {
    source: sourceOptions(role, scope).some((option) => option.value === stored) ? stored : 'inherit',
    ...choiceFrom(setting),
    mode: setting?.cliId ? setting.mode : 'fixed',
    fallback: choiceFrom(setting?.fallback),
  };
}

/** What a draft stores; null removes the role's own choice. */
export function settingFromDraft(role: AgentModelRole, draft: AgentModelDraft): AgentModelSetting | null {
  if (draft.source === 'inherit') return null;
  const empty = { cliId: null, model: null, effort: null, mode: 'default' as const };
  if (draft.source === 'follow') return { ...empty, follow: 'task' };
  if (draft.source === 'auto') return empty;
  const stored = (choice: ModelChoice) => ({ model: choice.model.trim() || null, effort: choice.effort });
  if (role === 'coordinator') return { cliId: draft.cliId, ...stored(draft), mode: 'fixed' };
  const { fallback } = draft;
  return {
    cliId: draft.cliId, ...stored(draft), mode: draft.mode,
    ...(fallback.cliId ? { fallback: { cliId: fallback.cliId, ...stored(fallback) } } : {}),
  };
}

const sameFallback = (a: AgentModelFallback | undefined, b: AgentModelFallback | undefined) =>
  a?.cliId === b?.cliId && a?.model === b?.model && a?.effort === b?.effort;

const sameSetting = (a: AgentModelSetting | null, b: AgentModelSetting | null) => a === b || Boolean(a && b
  && a.cliId === b.cliId && a.model === b.model && a.effort === b.effort && a.mode === b.mode && (a.follow ?? null) === (b.follow ?? null)
  && sameFallback(a.fallback, b.fallback));

export function draftChanged(role: AgentModelRole, draft: AgentModelDraft | undefined, stored: AgentModelSetting | null): boolean {
  return Boolean(draft) && !sameSetting(settingFromDraft(role, draft!), stored);
}

export function harnessProblem(harness: AgentHarness, role: AgentModelRole): string | null {
  return role === 'coordinator' ? harness.coordinatorProblem : harness.agentProblem;
}

export const findModel = (models: readonly CodexModelOption[], model: string) =>
  models.find((entry) => entry.model === model || entry.id === model);

/** Effort levels to offer: the model's own ones, or the CLI's while the model is not in its list. */
export function draftEfforts(harness: AgentHarness | null, provider: ProviderModels | null, model: string): string[] {
  if (!harness?.efforts || !provider) return [];
  const id = model.trim();
  const listed = id ? findModel(provider.models, id) : provider.models.find((entry) => entry.isDefault);
  return listed ? listed.efforts.map((entry) => entry.value) : provider.efforts;
}

/** Research and review agents are usually started read-only, which some CLIs cannot enforce. */
export function readOnlyWarning(role: AgentModelRole, harness: AgentHarness | null, fallback: boolean): string | null {
  if ((role !== 'task:research' && role !== 'task:review') || !harness || harness.agentProblem || harness.readOnly) return null;
  const name = cliLabel(harness.id);
  return `${name} 不能强制只读，而这类 Agent 通常以只读方式派发。${fallback ? '只读的 Agent 不会用到这个备用。' : `派发时它会改在自己的独立 worktree 里运行，并被要求只检查、不改文件；它看不到主检出里未提交的改动。需要强制只读请选 Codex 或 Claude Code。`}`;
}

/** The first reason a draft cannot be saved, or null. */
export function draftProblem(role: AgentModelRole, draft: AgentModelDraft, harnesses: readonly AgentHarness[]): string | null {
  if (draft.source !== 'custom') return null;
  const own = choiceProblem(role, draft, harnesses);
  if (own || role === 'coordinator' || !draft.fallback.cliId) return own;
  if (draft.fallback.cliId === draft.cliId) return `备用 CLI 不能也是 ${cliLabel(draft.cliId)}，请换一个或选「不设置」。`;
  const problem = choiceProblem(role, draft.fallback, harnesses);
  return problem && `备用配置：${problem}`;
}

export function choiceProblem(role: AgentModelRole, choice: ModelChoice, harnesses: readonly AgentHarness[]): string | null {
  const harness = harnesses.find((entry) => entry.id === choice.cliId);
  if (!harness) return choice.cliId ? `${cliLabel(choice.cliId)} 不在可用的 CLI 列表里。` : '请选择一个 CLI。';
  const problem = harnessProblem(harness, role);
  if (problem) return `${cliLabel(harness.id)}：${problem}`;
  const model = choice.model.trim();
  if (model && (model.startsWith('-') || model.length > 128 || /\s/.test(model))) return '模型 ID 不能包含空格，也不能以 - 开头。';
  if (choice.cliId === 'pi' && model) {
    const slash = model.indexOf('/');
    if (slash <= 0 || slash === model.length - 1) return 'Pi 模型 ID 需写作 provider/model（例如 anthropic/claude-sonnet-4-6）。';
  }
  return null;
}

/** Picking another CLI drops the model and effort of the previous one. */
export function withCli<T extends ModelChoice>(choice: T, cliId: AgentDriverId | null): T {
  return cliId === choice.cliId ? choice : { ...choice, cliId, model: '', effort: null };
}

/** `Codex · gpt-5.5 · 思考 高` */
export function modelSummary(setting: Pick<AgentModelSetting, 'cliId' | 'model' | 'effort'>): string {
  if (!setting.cliId) return '由协调者决定';
  return [cliLabel(setting.cliId), setting.model ?? '默认模型', ...(setting.effort ? [`思考 ${effortLabel(setting.effort)}`] : [])].join(' · ');
}

export interface AgentModelRow {
  role: AgentModelRole;
  label: string;
  cliId: string | null;
  value: string;
  /** Where the value comes from. */
  origin: string;
  overridden: boolean;
  /** 固定 / 默认, only for a concrete choice of a sub-agent role. */
  mode: string | null;
  /** Effective SOP skill bound to this task role (optional). */
  skill?: string | null;
  skillOrigin?: string | null;
  /** True when a Workstream explicitly overrides this role's skill (including disabling an inherited global skill). */
  skillOverridden?: boolean;
  /** True when this Workstream explicitly disables an inherited global skill binding. */
  skillDisabled?: boolean;
  note: string | null;
}

const ORIGIN_LABELS: Record<EffectiveAgentModel['source'], string> = { workstream: '本 Workstream', global: '继承全局', none: '未设置' };
const fallbackNote = (setting: AgentModelSetting | null) => (setting?.fallback ? `额度用完时备用：${modelSummary(setting.fallback)}` : null);
const modeLabel = (setting: AgentModelSetting | null) => (setting?.cliId ? (setting.mode === 'fixed' ? '固定' : '默认') : null);

/** The rows of a Workstream's settings tab, from what really applies there. */
export function workstreamModelRows(view: WorkstreamAgentModelsView): AgentModelRow[] {
  return MAIN_ROLES.map((role) => {
    const { setting, source, followsTask } = view.effective[role];
    const overridden = Boolean(view.override[role]);
    const origin = overridden ? ORIGIN_LABELS.workstream : view.global[role] || source === 'global' ? ORIGIN_LABELS.global : ORIGIN_LABELS.none;
    const base = { role, label: ROLE_META[role].label, overridden, origin };
    if (role === 'coordinator') {
      const running = view.orchestrator.cliId;
      const matches = setting?.cliId === running;
      return {
        ...base,
        cliId: running,
        mode: null,
        origin: setting && !matches ? '当前运行' : origin,
        value: setting && matches ? modelSummary(setting) : `${cliLabel(running)} · 沿用对话里的模型`,
        note: setting && !matches
          ? `${overridden ? '这里' : '全局默认'}指定的是 ${modelSummary(setting)}。正在运行的协调者不会自动换 CLI，需要时点「编辑」切换。`
          : null,
      };
    }
    const value = setting ? modelSummary(setting) : '由协调者决定';
    if (followsTask && !overridden && source === 'workstream') base.origin = '跟随';
    const taskSkill = role === 'task' ? view.effectiveSkills?.task : undefined;
    const taskSkillOverridden = role === 'task' && Boolean(view.skillOverride && Object.prototype.hasOwnProperty.call(view.skillOverride, 'task'));
    const taskSkillDisabled = taskSkillOverridden && view.skillOverride?.task === null && Boolean(view.globalSkills?.task);
    return {
      ...base,
      cliId: setting?.cliId ?? null,
      value: followsTask ? `跟随 Task agent（${value}）` : value,
      mode: modeLabel(setting),
      ...(taskSkill?.skill ? { skill: taskSkill.skill, skillOrigin: ORIGIN_LABELS[taskSkill.source] } : {}),
      ...(taskSkillOverridden ? { skillOverridden: true } : {}),
      ...(taskSkillDisabled ? { skillDisabled: true } : {}),
      note: followsTask ? null : fallbackNote(setting),
    };
  });
}

const followValue = (setting: AgentModelSetting | null) => `跟随 Task agent（${setting?.cliId ? modelSummary(setting) : '由协调者决定'}）`;

/** The rows of the task agents' kinds in a Workstream. */
export function workstreamKindRows(view: WorkstreamAgentModelsView): AgentModelRow[] {
  return kindRoles(view.kinds).map((role) => {
    const { setting, followsTask } = view.effective[role];
    const overridden = Boolean(view.override[role]);
    const shadowed = !overridden && view.override.task ? view.global[role] : null;
    const skillInfo = isTaskRole(role) ? view.effectiveSkills?.[role] : undefined;
    const skillOverridden = isTaskRole(role) && Boolean(view.skillOverride && Object.prototype.hasOwnProperty.call(view.skillOverride, role));
    const skillDisabled = skillOverridden && isTaskRole(role) && view.skillOverride?.[role] === null && Boolean(view.globalSkills?.[role]);
    return {
      role,
      label: roleMeta(role, view.kinds).label,
      overridden,
      origin: overridden ? ORIGIN_LABELS.workstream : followsTask ? '跟随' : ORIGIN_LABELS.global,
      cliId: setting?.cliId ?? null,
      value: followsTask ? followValue(setting) : setting ? modelSummary(setting) : '由协调者决定',
      mode: modeLabel(setting),
      ...(skillInfo?.skill ? { skill: skillInfo.skill, skillOrigin: ORIGIN_LABELS[skillInfo.source] } : {}),
      ...(skillOverridden ? { skillOverridden: true } : {}),
      ...(skillDisabled ? { skillDisabled: true } : {}),
      note: shadowed ? `全局默认里这一类是「${modelSummary(shadowed)}」，但当前 Workstream 单独设置了 Task agent，所以在这里不生效。`
        : followsTask ? null : fallbackNote(setting),
    };
  });
}

export function globalKindRows(
  settings: AgentModelSettings, kinds: readonly CustomTaskKind[] = [], skills: GlobalTaskSkillSettings = {},
): AgentModelRow[] {
  return kindRoles(kinds).map((role) => {
    const setting = settings[role] ?? null;
    const skill = isTaskRole(role) ? skills[role] ?? null : null;
    return {
      role,
      label: roleMeta(role, kinds).label,
      overridden: false,
      origin: setting ? '已设置' : '跟随',
      cliId: (setting ?? settings.task)?.cliId ?? null,
      value: setting ? modelSummary(setting) : followValue(settings.task ?? null),
      mode: modeLabel(setting ?? settings.task ?? null),
      ...(skill ? { skill, skillOrigin: '全局' } : {}),
      note: fallbackNote(setting),
    };
  });
}

/**
 * One role's global choice as the card shows and edits it. The default orchestrator CLI itself is a
 * launcher preference (`defaultOrchestratorCli`), so the stored model only counts for that CLI.
 */
export function globalSetting(settings: AgentModelSettings, role: AgentModelRole, defaultCoordinatorCli: string | null): AgentModelSetting | null {
  const setting = settings[role] ?? null;
  if (role !== 'coordinator' || !defaultCoordinatorCli || setting?.cliId === defaultCoordinatorCli) return setting;
  return { cliId: defaultCoordinatorCli as AgentDriverId, model: null, effort: null, mode: 'fixed' };
}

export function globalModelRows(
  settings: AgentModelSettings, defaultCoordinatorCli: string | null, skills: GlobalTaskSkillSettings = {},
): AgentModelRow[] {
  return MAIN_ROLES.map((role) => {
    const setting = globalSetting(settings, role, defaultCoordinatorCli);
    const follows = role === 'swarm' && (!setting || Boolean(setting.follow));
    const unset = role === 'coordinator' ? '自动选择可用的 CLI' : '由协调者决定';
    const hidden = role === 'coordinator' && settings.coordinator?.cliId && settings.coordinator.cliId !== setting?.cliId ? settings.coordinator : null;
    const taskSkill = role === 'task' ? skills.task ?? null : null;
    return {
      role,
      label: ROLE_META[role].label,
      overridden: false,
      origin: setting ? '已设置' : '未设置',
      cliId: setting?.cliId ?? null,
      value: follows ? '跟随 Task agent' : setting?.cliId ? modelSummary(setting) : unset,
      mode: role === 'coordinator' ? null : modeLabel(setting),
      ...(taskSkill ? { skill: taskSkill, skillOrigin: '全局' } : {}),
      note: hidden ? `默认 CLI 已在别处改为 ${cliLabel(setting!.cliId!)}。之前保存的 ${modelSummary(hidden)} 仍用于正在运行 ${cliLabel(hidden.cliId!)} 的协调者，重新保存这一项即可替换。` : fallbackNote(setting),
    };
  });
}
