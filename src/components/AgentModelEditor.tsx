import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronRight, FolderOpen, Plus, TriangleAlert } from 'lucide-react';
import {
  KIND_LIMITS, MAIN_ROLES, cliLabel, customKindId, customKindRole, draftChanged, draftEfforts, draftFromSetting, draftProblem, findModel, harnessProblem, isKindRole, isTaskRole, kindProblem, kindRoles, mainRole, modelRoles,
  readOnlyWarning, roleMeta, roleName, sameKind, settingFromDraft, skillDraftChanged, skillDraftFrom, skillDraftProblem, skillOverrideFromDraft, skillShortLabel, sourceOptions, withCli,
  type AgentModelDraft, type AgentModelRow, type DraftSource, type ModelChoice, type ModelScope, type SkillDraft,
} from '../lib/agent-model-settings';
import { useAgentHarnesses } from '../hooks/useAgentHarnesses';
import { useProviderModels } from '../hooks/useProviderModels';
import { effortLabel } from '../lib/composer-tokens';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import type {
  AgentDriverId, AgentHarness, AgentModelRole, AgentModelSetting, CustomTaskKind, CustomTaskKindId, DiscoveredSkillOption,
  GlobalTaskSkillSettings, TaskModelRole, TaskSkillOverrideValue, TaskSkillSettings,
} from '../types';
import { TerminalProfileIcon } from './TerminalProfileIcon';
import {
  Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, LoadingSpinner, Segmented, Select,
} from './ui';
import './agent-model-settings.css';

const MANUAL = '::manual';
const CLI_DEFAULT = '::default';
const NO_FALLBACK = '::none';
const SKILL_INHERIT = '::skill-inherit';
const SKILL_NONE = '::skill-none';
const SKILL_MANUAL = '::skill-manual';

/** One row per role: what it runs on and where that comes from. The kinds unfold under the task agents. */
export function AgentModelRows({ rows, kindRows, disabled, onEdit, onAddKind, canAddKind = true }: {
  rows: readonly AgentModelRow[];
  kindRows: readonly AgentModelRow[];
  disabled?: boolean;
  onEdit: (role: AgentModelRole) => void;
  /** Only where kinds are defined (the global defaults). */
  onAddKind?: () => void;
  canAddKind?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const kindsId = useId();
  const own = kindRows.filter((row) => row.origin !== '跟随' || Boolean(row.skill) || Boolean(row.skillOverridden)).length;
  const button = (row: AgentModelRow) => (
    <button type="button" className={isKindRole(row.role) ? 'ams-row is-kind' : 'ams-row'} disabled={disabled} onClick={() => onEdit(row.role)}>
      <span className="ams-row-main">
        <span className="ams-row-label">{row.label}</span>
        <span className="ams-row-value">
          {row.cliId && <TerminalProfileIcon id={row.cliId} size={14} />}
          <span>{row.value}</span>
        </span>
      </span>
      <span className="ams-row-tags">
        {row.skill && (
          <Badge outline title={`绑定 Skill（${row.skillOrigin ?? '已绑定'}）：${row.skill}`}>
            Skill · {skillShortLabel(row.skill)}
          </Badge>
        )}
        {!row.skill && row.skillDisabled && (
          <Badge outline title="本 Workstream 已覆盖关闭全局 Skill 绑定">
            Skill · 已关闭
          </Badge>
        )}
        {row.mode && <Badge outline>{row.mode}</Badge>}
        <Badge tone={row.overridden ? 'accent' : 'neutral'}>{row.origin}</Badge>
      </span>
      {row.note && <span className="ams-row-note">{row.note}</span>}
    </button>
  );
  return (
    <div className="ams-rows">
      {rows.map((row) => (
        <Fragment key={row.role}>
          {button(row)}
          {row.role === 'task' && (
            <>
              <button type="button" className="ams-kinds-toggle" aria-expanded={open} aria-controls={kindsId} onClick={() => setOpen(!open)}>
                <ChevronRight size={13} aria-hidden="true" />
                <span>按任务类型</span>
                <span className="ams-kinds-count">{own ? `${own} 项单独设置` : '都跟随 Task agent'}</span>
              </button>
              <div id={kindsId} className="ams-kinds" hidden={!open}>
                {kindRows.map((kind) => <Fragment key={kind.role}>{button(kind)}</Fragment>)}
                {onAddKind && (
                  <button type="button" className="ams-row is-kind ams-add-kind" disabled={disabled || !canAddKind} onClick={onAddKind}>
                    <Plus size={13} aria-hidden="true" />
                    <span>{canAddKind ? '新增类型' : `最多添加 ${KIND_LIMITS.count} 个自定义类型`}</span>
                  </button>
                )}
              </div>
            </>
          )}
        </Fragment>
      ))}
    </div>
  );
}

/** CLI, model and effort of one configuration; with `fallbackFor` it is optional and must be another CLI. */
export function ModelFields({
  role, value, fallbackFor, harnesses, disabled, onChange,
}: {
  role: AgentModelRole;
  value: ModelChoice;
  fallbackFor?: AgentDriverId;
  harnesses: readonly AgentHarness[] | null;
  disabled: boolean;
  onChange: (next: ModelChoice) => void;
}) {
  const [manual, setManual] = useState<boolean | null>(null);
  const harness = harnesses?.find((entry) => entry.id === value.cliId) ?? null;
  const provider = useProviderModels(value.cliId);
  const efforts = draftEfforts(harness, provider, value.model);
  const warning = readOnlyWarning(role, harness, Boolean(fallbackFor));
  const choice = { cliId: value.cliId, model: value.model, effort: value.effort };
  const labels = fallbackFor
    ? { cli: '备用 CLI', model: '备用模型', effort: '备用思考等级' }
    : { cli: 'Harness（CLI）', model: '模型', effort: '思考等级' };

  const modelOptions = useMemo(() => {
    if (!provider) return [];
    const listed = provider.models.length
      ? provider.models.map((entry) => ({ value: entry.model, label: entry.displayName }))
      : provider.suggestions.map((id) => ({ value: id, label: id }));
    return [{ value: CLI_DEFAULT, label: 'CLI 默认模型' }, ...listed, { value: MANUAL, label: '手动输入模型 ID…' }];
  }, [provider]);
  const listedModel = (provider && findModel(provider.models, value.model)?.model) ?? value.model;
  const typing = manual ?? Boolean(value.model && provider && !modelOptions.some((option) => option.value === listedModel));

  return (
    <>
      <div className="ams-field">
        <span>{labels.cli}</span>
        <Select
          aria-label={labels.cli}
          disabled={disabled || !harnesses}
          placeholder={harnesses ? '选择 CLI' : '正在读取…'}
          value={value.cliId ?? (fallbackFor ? NO_FALLBACK : '')}
          options={[
            ...(fallbackFor ? [{ value: NO_FALLBACK, label: '不设置' }] : []),
            ...(harnesses ?? []).map((entry) => {
              const problem = entry.id === fallbackFor ? '主配置正在使用' : harnessProblem(entry, role);
              return {
                value: entry.id,
                disabled: Boolean(problem),
                label: (
                  <span className="ams-cli">
                    <TerminalProfileIcon id={entry.id} size={14} />
                    <span>{cliLabel(entry.id)}</span>
                    {problem && <small>{problem}</small>}
                  </span>
                ),
              };
            }),
          ]}
          onValueChange={(next) => {
            const cliId = next === NO_FALLBACK ? null : next as AgentDriverId;
            if (cliId !== value.cliId) setManual(null);
            onChange(withCli(choice, cliId));
          }}
        />
      </div>
      {warning && (
        <p className="ams-warning" role="note">
          <TriangleAlert size={13} aria-hidden="true" />
          <span>{warning}</span>
        </p>
      )}
      {value.cliId && (
        <div className="ams-field">
          <span>{labels.model}</span>
          <Select
            aria-label={labels.model}
            disabled={disabled || !provider}
            placeholder="正在读取…"
            value={!provider ? '' : typing ? MANUAL : value.model ? listedModel : CLI_DEFAULT}
            options={modelOptions}
            onValueChange={(next) => {
              setManual(next === MANUAL);
              if (next === MANUAL) return;
              const model = next === CLI_DEFAULT ? '' : next;
              const effort = value.effort && draftEfforts(harness, provider, model).includes(value.effort) ? value.effort : null;
              onChange({ ...choice, model, effort });
            }}
          />
          {typing && (
            <Input
              aria-label={`${labels.model} ID`}
              disabled={disabled}
              spellCheck={false}
              placeholder={value.cliId === 'pi' ? 'provider/model，例如 anthropic/claude-sonnet-4-6' : '模型 ID，和 CLI 的模型参数一致'}
              value={value.model}
              onChange={(event) => onChange({ ...choice, model: event.target.value })}
            />
          )}
        </div>
      )}
      {value.cliId && provider && (efforts.length > 0 || value.effort ? (
        <div className="ams-field">
          <span>{labels.effort}</span>
          <Select
            aria-label={labels.effort}
            disabled={disabled}
            value={value.effort ?? CLI_DEFAULT}
            options={[
              { value: CLI_DEFAULT, label: 'CLI 默认' },
              ...efforts.map((level) => ({ value: level, label: effortLabel(level) })),
              ...(value.effort && !efforts.includes(value.effort) ? [{ value: value.effort, label: `${effortLabel(value.effort)}（不在支持列表里）`, disabled: true }] : []),
            ]}
            onValueChange={(next) => onChange({ ...choice, effort: next === CLI_DEFAULT ? null : next })}
          />
        </div>
      ) : <p className="ams-hint">{harness?.efforts ? '这个模型没有可选的思考等级。' : '这个 CLI 不支持设置思考等级。'}</p>)}
    </>
  );
}

export function AgentModelDialog({
  scope, workstreamId, initialRole, settings, skillSettings, globalSkills, kinds, runningCli, onSave, onDeleteKind, onClose,
}: {
  scope: ModelScope;
  /** Set in `workstream` scope so project skills of that Workstream's repository are listed. */
  workstreamId?: string | null;
  initialRole: AgentModelRole;
  /** What each role stores itself; null while it inherits. */
  settings: Readonly<Record<AgentModelRole, AgentModelSetting | null>>;
  /** Stored skill bindings at this scope (in `workstream` scope: omitted inherits global, null disables). */
  skillSettings?: Readonly<TaskSkillSettings>;
  /** Global skill bindings shown in `workstream` scope for the inherit label. */
  globalSkills?: Readonly<GlobalTaskSkillSettings>;
  /** The kinds the person defined; an `initialRole` of a kind that is not among them adds it. */
  kinds: readonly CustomTaskKind[];
  /** The CLI the Workstream's Orchestrator runs on now. */
  runningCli?: string | null;
  /** Saves one role, with optional kind definition and skill binding; resolves to an error message or null. */
  onSave: (
    role: AgentModelRole,
    setting: AgentModelSetting | null | undefined,
    kind?: CustomTaskKind,
    skill?: TaskSkillOverrideValue,
  ) => Promise<string | null>;
  /** Only where kinds are defined (the global defaults). */
  onDeleteKind?: (id: CustomTaskKindId) => Promise<string | null>;
  onClose: () => void;
}) {
  const [role, setRole] = useState(initialRole);
  const [drafts, setDrafts] = useState<Partial<Record<AgentModelRole, AgentModelDraft>>>({});
  const [skillDrafts, setSkillDrafts] = useState<Partial<Record<TaskModelRole, SkillDraft>>>({});
  const [manualSkillRoles, setManualSkillRoles] = useState<Partial<Record<TaskModelRole, boolean>>>({});
  const [availableSkills, setAvailableSkills] = useState<readonly DiscoveredSkillOption[] | null>(null);
  const [skillProjectRoot, setSkillProjectRoot] = useState<string | null>(null);
  const [kindDrafts, setKindDrafts] = useState<readonly CustomTaskKind[]>(() => {
    const id = customKindId(initialRole);
    return onDeleteKind && id && !kinds.some((kind) => kind.id === id) ? [{ id, name: '', description: '' }] : [];
  });
  /** The kind about to be deleted, with the Workstreams that have their own setting for it (null while loading). */
  const [deleting, setDeleting] = useState<{ id: CustomTaskKindId; workstreams: string[] | 'unknown' | null } | null>(null);
  const deleteRef = useRef<HTMLDivElement>(null);
  // The dialog scrolls in a short window, and the text grows once the Workstreams are known.
  useEffect(() => { if (deleting) deleteRef.current?.scrollIntoView({ block: 'nearest' }); }, [deleting]);
  useEffect(() => {
    let active = true;
    const load = scope === 'workstream' && workstreamId
      ? getWorkstreamTransport().listSkills({ workstreamId }).then((res) => (res.ok ? { skills: res.skills, projectRoot: res.projectRoot } : { skills: [], projectRoot: null }))
      : (window.vibeMeet?.orchestrationSettings?.listSkills?.() ?? Promise.resolve({ ok: true as const, skills: [] }))
        .then((res) => (res.ok ? { skills: res.skills, projectRoot: null } : { skills: [], projectRoot: null }));
    void load.catch(() => ({ skills: [] as DiscoveredSkillOption[], projectRoot: null })).then(({ skills, projectRoot }) => {
      if (!active) return;
      setAvailableSkills(skills);
      setSkillProjectRoot(projectRoot);
    });
    return () => { active = false; };
  }, [scope, workstreamId]);
  const { harnesses, error: harnessError } = useAgentHarnesses();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allKinds = [
    ...kinds.map((kind) => kindDrafts.find((entry) => entry.id === kind.id) ?? kind),
    ...kindDrafts.filter((entry) => !kinds.some((kind) => kind.id === entry.id)),
  ];
  const kindId = customKindId(role);
  const editedKind = kindId && onDeleteKind ? allKinds.find((kind) => kind.id === kindId) ?? null : null;
  const isNewKind = Boolean(editedKind) && !kinds.some((kind) => kind.id === kindId);
  const editKind = (next: CustomTaskKind) => {
    setError(null);
    setKindDrafts((current) => [...current.filter((entry) => entry.id !== next.id), next]);
  };
  const changedKind = (entry: AgentModelRole) => {
    const kind = kindDrafts.find((item) => item.id === customKindId(entry));
    return kind && !sameKind(kind, kinds.find((item) => item.id === kind.id)) ? kind : undefined;
  };
  const roleTitle = (entry: AgentModelRole) => roleName(entry, allKinds);
  const draft = drafts[role] ?? draftFromSetting(role, scope, settings[role]);
  const custom = draft.source === 'custom';
  const edit = (next: AgentModelDraft) => {
    setError(null);
    setDrafts((current) => ({ ...current, [role]: next }));
  };
  const taskRole = isTaskRole(role) ? role : null;
  const skillDraft = taskRole ? (skillDrafts[taskRole] ?? skillDraftFrom(scope, skillSettings, taskRole)) : null;
  const editSkill = (next: SkillDraft) => {
    if (!taskRole) return;
    setError(null);
    setSkillDrafts((current) => ({ ...current, [taskRole]: next }));
  };

  const settingChanged = (entry: AgentModelRole) => draftChanged(entry, drafts[entry], settings[entry] ?? null);
  const skillChanged = (entry: AgentModelRole) => isTaskRole(entry) && skillDraftChanged(scope, skillDrafts[entry], skillSettings, entry);
  const pending = modelRoles(allKinds).filter((entry) => settingChanged(entry) || changedKind(entry) || skillChanged(entry));
  const problems = harnesses ? pending.map((entry) => {
    const kind = changedKind(entry);
    const skillErr = isTaskRole(entry) && skillChanged(entry) ? skillDraftProblem(skillDrafts[entry]!) : null;
    return {
      entry,
      text: (kind && kindProblem(kind, allKinds))
        || (settingChanged(entry) ? draftProblem(entry, drafts[entry]!, harnesses) : null)
        || skillErr,
    };
  }).filter((item) => item.text) : [];
  const ownProblem = problems.find((item) => item.entry === role) ?? problems[0];
  const target = drafts.coordinator?.source === 'custom' ? drafts.coordinator.cliId : null;
  const switchTo = scope === 'workstream' && runningCli && target && target !== runningCli ? target : null;

  const save = async () => {
    if (saving || !harnesses || !pending.length || problems.length) return;
    setSaving(true);
    setError(null);
    // Moving the coordinator to another CLI is the step that can be refused (it must be idle), so it goes last.
    const order = [...pending].sort((a, b) => Number(a === 'coordinator') - Number(b === 'coordinator'));
    for (const entry of order) {
      let problem: string | null;
      try {
        problem = await onSave(
          entry,
          settingChanged(entry) ? settingFromDraft(entry, drafts[entry]!) : undefined,
          changedKind(entry),
          isTaskRole(entry) && skillChanged(entry) ? skillOverrideFromDraft(scope, skillDrafts[entry]!) : undefined,
        );
      } catch (cause) {
        problem = cause instanceof Error ? cause.message : String(cause);
      }
      if (problem) {
        setRole(entry);
        setError(`${roleTitle(entry)}没有保存：${problem}`);
        setSaving(false);
        return;
      }
    }
    setSaving(false);
    onClose();
  };

  const askDelete = () => {
    if (!kindId) return;
    if (isNewKind) {
      setKindDrafts((current) => current.filter((entry) => entry.id !== kindId));
      setDrafts(({ [role]: _dropped, ...rest }) => rest);
      if (taskRole) setSkillDrafts(({ [taskRole]: _droppedSkill, ...rest }) => rest);
      setRole('task');
      return;
    }
    setDeleting({ id: kindId, workstreams: null });
    const load = window.vibeMeet?.orchestrationSettings?.taskKindUsage;
    void (load ? load(kindId).catch(() => null) : Promise.resolve(null)).then((res) => {
      setDeleting((current) => (current?.id === kindId ? { id: kindId, workstreams: res?.ok ? res.workstreams : 'unknown' } : current));
    });
  };
  const confirmDelete = async () => {
    if (!deleting || !onDeleteKind) return;
    setSaving(true);
    setError(null);
    const problem = await onDeleteKind(deleting.id);
    setSaving(false);
    setDeleting(null);
    if (problem) return setError(problem);
    if (!pending.some((entry) => entry !== role)) return onClose();
    setKindDrafts((current) => current.filter((entry) => entry.id !== deleting.id));
    const deletedRole = customKindRole(deleting.id);
    setDrafts(({ [deletedRole]: _dropped, ...rest }) => rest);
    if (isTaskRole(deletedRole)) setSkillDrafts(({ [deletedRole]: _droppedSkill, ...rest }) => rest);
    setRole('task');
  };

  const pickSkillDir = async () => {
    if (!taskRole || saving) return;
    const picker = window.vibeMeet?.orchestrationSettings?.pickSkillDir;
    if (!picker) return;
    setError(null);
    const res = await picker({ defaultPath: skillProjectRoot });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    if (res.canceled) return;
    setManualSkillRoles((current) => ({ ...current, [taskRole]: true }));
    editSkill({ mode: 'custom', value: res.dirPath });
  };

  const skillOptions = useMemo(() => {
    const inheritedSkill = taskRole ? globalSkills?.[taskRole] ?? null : null;
    const base = scope === 'workstream'
      ? [
        { value: SKILL_INHERIT, label: inheritedSkill ? `继承全局（${skillShortLabel(inheritedSkill)}）` : '继承全局（未绑定）' },
        { value: SKILL_NONE, label: '不绑定（覆盖全局）' },
      ]
      : [{ value: SKILL_NONE, label: '不绑定' }];
    const listed = (availableSkills ?? []).map((entry) => ({
      value: entry.name,
      label: `${entry.scope === 'project' ? '[项目]' : '[全局]'} ${entry.name}${entry.referenceCount ? ` (+${entry.referenceCount} 参考)` : ''}`,
    }));
    return [...base, ...listed, { value: SKILL_MANUAL, label: '手动输入 Skill 名称或本地目录…' }];
  }, [availableSkills, globalSkills, scope, taskRole]);

  const skillListedValue = taskRole && skillDraft?.mode === 'custom'
    ? availableSkills?.find((entry) => entry.name.toLowerCase() === skillDraft.value.trim().toLowerCase())?.name ?? null
    : null;
  const skillTyping = Boolean(
    taskRole && skillDraft?.mode === 'custom'
    && (manualSkillRoles[taskRole] || (availableSkills !== null && !skillListedValue)),
  );
  const skillSelectValue = !skillDraft
    ? ''
    : skillDraft.mode === 'inherit' ? SKILL_INHERIT
      : skillDraft.mode === 'none' ? SKILL_NONE
        : skillTyping ? SKILL_MANUAL
          : skillListedValue ?? SKILL_MANUAL;

  // A new kind starts empty; its fields and the disabled button say enough until something is typed.
  const untouched = isNewKind && !editedKind!.name && !editedKind!.description && ownProblem?.entry === role;
  const message = error ?? harnessError ?? (ownProblem && !untouched ? `${ownProblem.entry === role ? '' : `${roleTitle(ownProblem.entry)}：`}${ownProblem.text}` : null);
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent busy={saving} className="ams-dialog">
        <DialogHeader>
          <DialogTitle>{scope === 'global' ? '编辑全局默认模型' : '编辑当前 Workstream 的模型'}</DialogTitle>
          <DialogDescription>
            {scope === 'global' ? '用于没有单独设置的 Workstream。' : '只对当前 Workstream 生效，不影响其他 Workstream 和全局默认。'}
          </DialogDescription>
        </DialogHeader>
        <Segmented
          aria-label="角色"
          value={mainRole(role)}
          options={MAIN_ROLES.map((entry) => ({ value: entry, label: roleMeta(entry).label, disabled: saving }))}
          onValueChange={(next) => { setRole(next); setError(null); setDeleting(null); }}
        />
        <div className="ams-form">
          {mainRole(role) === 'task' && (
            <div className="ams-field">
              <span>任务类型</span>
              <Select
                aria-label="任务类型"
                disabled={saving}
                value={role}
                options={[{ value: 'task', label: '默认（写代码和其他任务）' }, ...kindRoles(allKinds).map((entry) => ({ value: entry, label: roleMeta(entry, allKinds).label }))]}
                onValueChange={(next) => { setRole(next as AgentModelRole); setError(null); setDeleting(null); }}
              />
            </div>
          )}
          {editedKind && (
            <>
              <div className="ams-field">
                <span>类型名称</span>
                <Input
                  aria-label="类型名称"
                  autoFocus={isNewKind}
                  disabled={saving}
                  maxLength={KIND_LIMITS.name * 2}
                  placeholder="例如：写文档"
                  value={editedKind.name}
                  onChange={(event) => editKind({ ...editedKind, name: event.target.value })}
                />
              </div>
              <div className="ams-field">
                <span>什么时候用</span>
                <textarea
                  className="aha-ui-input ams-textarea"
                  aria-label="什么时候用"
                  disabled={saving}
                  rows={2}
                  maxLength={KIND_LIMITS.description * 2}
                  placeholder="例如：主要产出是 README、使用说明或接口文档，不改代码"
                  value={editedKind.description}
                  onChange={(event) => editKind({ ...editedKind, description: event.target.value })}
                />
                <p className="ams-hint">协调者靠这句话判断。写清主要产出，以及和其他类型的区别。所有 Workstream 共用这个类型。</p>
              </div>
            </>
          )}
          <p className="ams-hint">
            {!editedKind && roleMeta(role, allKinds).description.replace(/([^。！？.!?])$/, '$1。')}
            {kindId && !editedKind && '名称和说明在全局设置里修改。'}
            {role !== 'coordinator' ? '改动只影响之后新建的 Agent，正在运行的不变。'
              : scope === 'global' ? '新建的 Workstream 使用这里的 CLI；继承它的协调者从下一轮起使用新的模型和思考等级。'
                : '模型和思考等级从它的下一轮起生效。'}
          </p>
          <div className="ams-field">
            <span>来源</span>
            <Select
              aria-label="来源"
              disabled={saving}
              value={draft.source}
              options={sourceOptions(role, scope)}
              onValueChange={(value) => edit({ ...draft, source: value as DraftSource })}
            />
            {isKindRole(role) && draft.source === 'inherit' && (
              <p className="ams-hint">
                {scope === 'global' ? '使用上面「默认」类型的 Task agent 配置。' : '先用当前 Workstream 的 Task agent 配置；它也没有设置时，再用全局默认。'}
              </p>
            )}
          </div>
          {custom && (
            <ModelFields key={role} role={role} value={draft} harnesses={harnesses} disabled={saving} onChange={(next) => edit({ ...draft, ...next })} />
          )}
          {custom && role !== 'coordinator' && (
            <div className="ams-field">
              <span>分配方式</span>
              <Segmented
                aria-label="分配方式"
                value={draft.mode}
                options={[{ value: 'fixed', label: '固定', disabled: saving }, { value: 'default', label: '默认', disabled: saving }]}
                onValueChange={(mode) => edit({ ...draft, mode })}
              />
              <p className="ams-hint">
                {draft.mode === 'fixed' ? `${draft.fallback.cliId ? '除了因额度改用备用，' : ''}始终使用这个配置，协调者不能改。没有指定的项由协调者决定。` : '协调者没有另外指定时使用，它可以按任务换别的。'}
              </p>
            </div>
          )}
          {custom && role !== 'coordinator' && draft.cliId && (
            <fieldset className="ams-fallback">
              <legend>备用配置</legend>
              <ModelFields
                key={role}
                role={role}
                fallbackFor={draft.cliId}
                value={draft.fallback}
                harnesses={harnesses}
                disabled={saving}
                onChange={(fallback) => edit({ ...draft, fallback })}
              />
              <p className="ams-hint">
                {draft.fallback.cliId
                  ? `${cliLabel(draft.cliId)} 额度用完或被限流时，新建的 Agent 改用备用；恢复后新建的又用回 ${cliLabel(draft.cliId)}。已经建好的不会切换。`
                  : `${cliLabel(draft.cliId)} 额度用完或被限流时，新建的 Agent 会排队等它恢复。`}
              </p>
            </fieldset>
          )}
          {taskRole && skillDraft && (
            <div className="ams-field ams-skill-field">
              <div className="ams-skill-head">
                <span>绑定 Skill（SOP）</span>
                {window.vibeMeet?.orchestrationSettings?.pickSkillDir && (
                  <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void pickSkillDir()}>
                    <FolderOpen size={12} aria-hidden="true" />
                    选择目录…
                  </Button>
                )}
              </div>
              <Select
                aria-label="绑定 Skill"
                disabled={saving}
                placeholder="正在读取…"
                value={availableSkills === null && skillDraft.mode === 'custom' ? '' : skillSelectValue}
                options={skillOptions}
                onValueChange={(next) => {
                  if (next === SKILL_INHERIT) {
                    setManualSkillRoles((current) => ({ ...current, [taskRole]: false }));
                    editSkill({ mode: 'inherit', value: '' });
                  } else if (next === SKILL_NONE) {
                    setManualSkillRoles((current) => ({ ...current, [taskRole]: false }));
                    editSkill({ mode: 'none', value: '' });
                  } else if (next === SKILL_MANUAL) {
                    setManualSkillRoles((current) => ({ ...current, [taskRole]: true }));
                    editSkill({ mode: 'custom', value: skillDraft.mode === 'custom' ? skillDraft.value : '' });
                  } else {
                    setManualSkillRoles((current) => ({ ...current, [taskRole]: false }));
                    editSkill({ mode: 'custom', value: next });
                  }
                }}
              />
              {skillTyping && (
                <Input
                  aria-label="Skill 名称或本地目录"
                  disabled={saving}
                  spellCheck={false}
                  placeholder="输入技能名（如 review）或包含 SKILL.md 的本地目录绝对路径"
                  value={skillDraft.value}
                  onChange={(event) => editSkill({ mode: 'custom', value: event.target.value })}
                />
              )}
              <p className="ams-hint">
                派发这类子 Agent 时，宿主自动读取对应 SKILL.md 与 references/（按预算截断）注入首轮指令，6 款 CLI 统一生效；填技能名时项目目录（.agents/skills 等）优先于全局目录。
              </p>
            </div>
          )}
          {role === 'coordinator' && switchTo && (
            <p className="ams-warning" role="note">
              <TriangleAlert size={13} aria-hidden="true" />
              <span>
                协调者会从 {cliLabel(runningCli!)} 换到 {cliLabel(switchTo)}。聊天记录保留，但新 CLI 从空白上下文开始，靠自动写的交接简报接手，并会自动运行一轮（消耗额度）。只有协调者空闲时才能切换。
              </span>
            </p>
          )}
          {deleting && editedKind && (
            <div ref={deleteRef} className="ams-warning ams-delete" role="alertdialog" aria-label="删除类型">
              <TriangleAlert size={13} aria-hidden="true" />
              <div>
                <p>
                  删除「{roleMeta(role, kinds).label}」？{deleting.workstreams === null ? '正在查找单独设置过它的 Workstream…'
                    : deleting.workstreams === 'unknown' ? '没能查到哪些 Workstream 单独设置过它，有的话会一起清除。'
                    : deleting.workstreams.length ? `${deleting.workstreams.length} 个 Workstream 单独设置过它，这些设置会一起清除：${deleting.workstreams.join('、')}。`
                      : '没有 Workstream 单独设置过它。'}已经建好的 Agent 继续运行，之后按普通 Task agent 处理。
                </p>
                <div className="ams-delete-actions">
                  <Button variant="secondary" size="sm" disabled={saving} onClick={() => setDeleting(null)}>不删除</Button>
                  <Button variant="destructive" size="sm" disabled={saving || deleting.workstreams === null} onClick={() => void confirmDelete()}>确认删除</Button>
                </div>
              </div>
            </div>
          )}
          {message && <p className="ams-error" role="alert">{message}</p>}
        </div>
        <DialogFooter>
          {editedKind && !deleting && (
            <Button variant="ghost" className="ams-delete-kind" disabled={saving} onClick={askDelete}>{isNewKind ? '放弃这个类型' : '删除类型'}</Button>
          )}
          <Button variant="secondary" disabled={saving} onClick={onClose}>取消</Button>
          <Button disabled={saving || !harnesses || !pending.length || problems.length > 0} onClick={() => void save()}>
            {saving && <LoadingSpinner size={12} />}
            {switchTo ? '切换并保存' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
