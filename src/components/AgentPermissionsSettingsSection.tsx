// Settings > CLI 与 Agent: the all-agents permission default, per-CLI overrides, and custom launch
// arguments. Structure and copy adapted from Orca src/renderer/src/components/settings/agents/permissions/
// (AllAgentsPermissionSetting.tsx, AgentRowPermissions.tsx, agent-permission-override-notice.tsx;
// MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, TriangleAlert } from 'lucide-react';
import {
  AGENT_PERMISSION_CHOICES, MAX_CUSTOM_ARGS_LENGTH, PERMISSION_AGENT_LABELS, PERMISSION_CHOICE_LABELS,
  agentArgsSetPermission, agentPermissionSupport, applyAgentPermissionOverrides, applyAllAgentsPermission,
  isUnsandboxedChoice, liftPermissionArgsFromCustomArgs, normalizeAgentPermissionsSettings, overriddenAgents,
  permissionChoiceDescription, resolveAgentPermission,
  type AgentPermissionChoice, type AgentPermissionsSettings, type PermissionAgentId,
} from '../lib/agent-permissions';
import {
  Badge, Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger, Input, Toast,
} from './ui';

const ALL_AGENTS_CHOICES: readonly AgentPermissionChoice[] = ['ask', 'auto', 'full-access', 'own'];
const WITHOUT_AUTO_CHOICES: readonly Exclude<AgentPermissionChoice, 'auto'>[] = ['ask', 'full-access', 'own'];
const FOLLOW = 'default';

interface OverrideNotice {
  defaultChoice: AgentPermissionChoice;
  agents: PermissionAgentId[];
}

export interface AgentPermissionsModel {
  settings: AgentPermissionsSettings | null;
  saving: boolean;
  error: string | null;
  notice: OverrideNotice | null;
  setDefault: (choice: AgentPermissionChoice) => void;
  setWithoutAuto: (choice: Exclude<AgentPermissionChoice, 'auto'>) => void;
  setOverride: (agent: PermissionAgentId, choice: AgentPermissionChoice | typeof FOLLOW) => void;
  setCustomArgs: (agent: PermissionAgentId, args: string, choice?: AgentPermissionChoice) => void;
  followAll: () => void;
  dismissNotice: () => void;
}

/** Agents still on their own choice after the all-agents one changed (auto-less agents skip `auto`). */
export function retainedOverrides(settings: AgentPermissionsSettings): PermissionAgentId[] {
  return overriddenAgents(settings).filter((agent) =>
    settings.defaultChoice !== 'auto' || agentPermissionSupport(agent).permissionModes.includes('auto'));
}

export function useAgentPermissionsSettings(): AgentPermissionsModel {
  const api = window.vibeMeet?.agentPermissions;
  const [settings, setSettings] = useState<AgentPermissionsSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<OverrideNotice | null>(null);

  useEffect(() => {
    if (!api) return;
    let live = true;
    void api.get().then((res) => {
      if (!live) return;
      if (res.ok) setSettings(res.settings);
      else setError(res.error);
    }).catch((cause: unknown) => live && setError(cause instanceof Error ? cause.message : String(cause)));
    const off = api.onChanged((next) => setSettings(next));
    return () => {
      live = false;
      off();
    };
  }, [api]);

  const save = useCallback(async (next: AgentPermissionsSettings): Promise<AgentPermissionsSettings | null> => {
    if (!api) return null;
    setSaving(true);
    setError(null);
    try {
      const res = await api.set(next);
      if (!res.ok) {
        setError(res.error);
        return null;
      }
      setSettings(res.settings);
      return res.settings;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    } finally {
      setSaving(false);
    }
  }, [api]);

  const current = settings ? normalizeAgentPermissionsSettings(settings) : null;
  return {
    settings: current,
    saving,
    error,
    notice,
    setDefault: (choice) => {
      if (!current || choice === current.defaultChoice) return;
      void save(applyAllAgentsPermission(current, choice)).then((saved) => {
        const agents = saved ? retainedOverrides(saved) : [];
        setNotice(saved && agents.length ? { defaultChoice: saved.defaultChoice, agents } : null);
      });
    },
    setWithoutAuto: (choice) => {
      if (!current) return;
      void save(applyAllAgentsPermission(current, current.defaultChoice, choice));
    },
    setOverride: (agent, choice) => {
      if (!current) return;
      setNotice(null);
      void save(applyAgentPermissionOverrides(current, [agent], choice));
    },
    setCustomArgs: (agent, args, choice) => {
      if (!current) return;
      const customArgs = { ...current.customArgs };
      const trimmed = args.trim();
      if (trimmed) customArgs[agent] = trimmed;
      else delete customArgs[agent];
      const base = choice ? applyAgentPermissionOverrides(current, [agent], choice) : current;
      void save({ ...base, customArgs });
    },
    followAll: () => {
      if (!current || !notice) return;
      // Only agents whose own choice is still what the notice listed: a later edit wins.
      const agents = notice.agents.filter((agent) => current.overrides[agent] !== undefined);
      setNotice(null);
      if (current.defaultChoice === notice.defaultChoice && agents.length) {
        void save(applyAgentPermissionOverrides(current, agents, FOLLOW));
      }
    },
    dismissNotice: () => setNotice(null),
  };
}

function ChoiceItem({ value, agent }: { value: AgentPermissionChoice; agent?: string | null }) {
  return (
    <DropdownMenuRadioItem value={value} className="settings-perm-item">
      <span className="settings-perm-item-main">
        <span className={`settings-perm-item-title${isUnsandboxedChoice(value, agent) ? ' is-warning' : ''}`}>
          {PERMISSION_CHOICE_LABELS[value]}
        </span>
        <span className="settings-perm-item-desc">{permissionChoiceDescription(value, agent)}</span>
      </span>
    </DropdownMenuRadioItem>
  );
}

function ChoiceMenu<T extends string>({ label, value, valueLabel, disabled, children, onSelect }: {
  label: string;
  value: T;
  valueLabel: string;
  disabled?: boolean;
  children: React.ReactNode;
  onSelect: (value: T) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button type="button" variant="outline" size="sm" className="settings-perm-trigger" aria-label={label}>
          <span className="settings-perm-trigger-text">{valueLabel}</span>
          <ChevronDown size={13} aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" collisionPadding={8} className="settings-perm-menu">
        <DropdownMenuRadioGroup aria-label={label} value={value} onValueChange={(next) => onSelect(next as T)}>
          {children}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The all-agents default and its override reminder, at the top of the CLI page. */
export function AgentPermissionsSettingsSection({ model }: { model: AgentPermissionsModel }) {
  const { settings, notice } = model;
  if (!window.vibeMeet?.agentPermissions) return null;
  return (
    <section className="settings-card settings-perm-card">
      <div className="settings-card-title">
        <h3>Agent 权限</h3>
        <p>新建对话和终端启动的 CLI 默认使用这里的权限；可以在下方「本机 CLI」的详情里为单个 CLI 单独设置。</p>
      </div>
      {model.error && <div className="settings-error" role="alert">{model.error}</div>}
      <div className="settings-row">
        <div>
          <div className="settings-orchestration-label">所有 Agent 默认权限</div>
          <p className="settings-orchestration-hint">Agent 不需要先问你就能做的事。</p>
        </div>
        {settings ? (
          <ChoiceMenu
            label="所有 Agent 默认权限"
            value={settings.defaultChoice}
            valueLabel={PERMISSION_CHOICE_LABELS[settings.defaultChoice]}
            disabled={model.saving}
            onSelect={model.setDefault}
          >
            {ALL_AGENTS_CHOICES.map((choice) => <ChoiceItem key={choice} value={choice} />)}
          </ChoiceMenu>
        ) : <span className="settings-muted">正在读取…</span>}
      </div>
      {settings?.defaultChoice === 'auto' && (
        <div className="settings-row settings-perm-subrow">
          <div>
            <div className="settings-orchestration-label">不支持智能代审的其他 Agent</div>
            <p className="settings-orchestration-hint">没有智能代审的 Agent 改用这里的权限。</p>
          </div>
          <ChoiceMenu
            label="不支持智能代审的其他 Agent"
            value={settings.withoutAutoChoice}
            valueLabel={PERMISSION_CHOICE_LABELS[settings.withoutAutoChoice]}
            disabled={model.saving}
            onSelect={model.setWithoutAuto}
          >
            {WITHOUT_AUTO_CHOICES.map((choice) => <ChoiceItem key={choice} value={choice} />)}
          </ChoiceMenu>
        </div>
      )}
      {settings && notice && (
        <Toast kind="info" className="settings-perm-notice" onDismiss={model.dismissNotice}>
          <span className="settings-perm-notice-body">
            <span>{notice.agents.length} 个 Agent 仍使用自己的权限设置：</span>
            <span className="settings-perm-notice-list">
              {notice.agents.slice(0, 3).map((agent) => (
                <span key={agent}>
                  {PERMISSION_AGENT_LABELS[agent]} · {PERMISSION_CHOICE_LABELS[settings.overrides[agent] ?? settings.defaultChoice]}
                </span>
              ))}
              {notice.agents.length > 3 && <span>以及另外 {notice.agents.length - 3} 个</span>}
            </span>
            <Button type="button" size="sm" variant="secondary" disabled={model.saving} onClick={model.followAll}>
              一键跟随全局
            </Button>
          </span>
        </Toast>
      )}
    </section>
  );
}

/** One CLI's own permission and custom launch arguments, inside its 本机 CLI row. */
export function AgentPermissionRow({
  agent,
  model,
  platform = typeof window !== 'undefined' ? window.vibeMeet?.windowControls?.platform : undefined,
}: {
  agent: PermissionAgentId;
  model: AgentPermissionsModel;
  platform?: string;
}) {
  const { settings } = model;
  const support = agentPermissionSupport(agent);
  const savedArgs = settings?.customArgs[agent] ?? '';
  const [argsOpen, setArgsOpen] = useState(Boolean(savedArgs));
  const [draft, setDraft] = useState(savedArgs);
  useEffect(() => setDraft(savedArgs), [savedArgs]);
  const argsSetPermission = useMemo(() => agentArgsSetPermission(agent, savedArgs), [agent, savedArgs]);
  const lift = useMemo(
    () => (argsSetPermission ? liftPermissionArgsFromCustomArgs(agent, savedArgs, platform) : null),
    [agent, argsSetPermission, savedArgs, platform],
  );
  if (!settings) return null;
  const override = settings.overrides[agent];
  const followed = resolveAgentPermission(agent, { ...settings, overrides: {} }, support.permissionModes.includes('auto')).choice;
  const choices = AGENT_PERMISSION_CHOICES.filter((choice) => support.permissionModes.includes(choice));
  const liftable = lift?.choice && !lift.readOnly && choices.includes(lift.choice) ? lift.choice : null;
  const commitArgs = () => {
    if (draft.trim() !== savedArgs) model.setCustomArgs(agent, draft);
  };

  return (
    <div className="settings-perm-row">
      <div className="settings-perm-row-line">
        <span className="settings-perm-row-label">权限</span>
        {support.asksNoApprovals ? (
          <Badge tone="warning" title="这个 Agent 不会在执行工具前询问；可以在对话里打开只读保护">无审批提示</Badge>
        ) : (
          <ChoiceMenu
            label={`${PERMISSION_AGENT_LABELS[agent]} 权限`}
            value={override ?? FOLLOW}
            valueLabel={override ? PERMISSION_CHOICE_LABELS[override] : `跟随全局默认（${PERMISSION_CHOICE_LABELS[followed]}）`}
            disabled={model.saving}
            onSelect={(next) => model.setOverride(agent, next as AgentPermissionChoice | typeof FOLLOW)}
          >
            <DropdownMenuRadioItem value={FOLLOW} className="settings-perm-item">
              <span className="settings-perm-item-main">
                <span className="settings-perm-item-title">跟随全局默认</span>
                <span className="settings-perm-item-desc">当前为「{PERMISSION_CHOICE_LABELS[followed]}」</span>
              </span>
            </DropdownMenuRadioItem>
            <DropdownMenuSeparator />
            {choices.map((choice) => <ChoiceItem key={choice} value={choice} agent={agent} />)}
          </ChoiceMenu>
        )}
        {override && !support.asksNoApprovals && <Badge tone="accent">单独设置</Badge>}
        <button
          type="button"
          className="settings-link-button settings-perm-args-toggle"
          aria-expanded={argsOpen}
          onClick={() => setArgsOpen((open) => !open)}
        >
          {argsOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          自定义启动参数{savedArgs && !argsOpen ? '（已设置）' : ''}
        </button>
      </div>
      {argsOpen && (
        <div className="settings-perm-args">
          <Input
            size="sm"
            value={draft}
            maxLength={MAX_CUSTOM_ARGS_LENGTH}
            spellCheck={false}
            placeholder="终端启动时追加的参数，例如 --model xxx"
            aria-label={`${PERMISSION_AGENT_LABELS[agent]} 自定义启动参数`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitArgs}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitArgs();
              if (event.key === 'Escape') setDraft(savedArgs);
            }}
          />
          {argsSetPermission && (
            <div className="settings-perm-args-warning" role="status">
              <TriangleAlert size={13} aria-hidden="true" />
              <span>这些参数自己设置了权限，在终端启动时会代替上面的权限选择。</span>
              {liftable && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={model.saving}
                  onClick={() => model.setCustomArgs(agent, lift!.args, liftable)}
                >
                  改用「{PERMISSION_CHOICE_LABELS[liftable]}」选项
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
