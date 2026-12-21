import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronUp, Eye, FilePen, Settings2, ShieldCheck, Sparkles, TriangleAlert, Zap } from 'lucide-react';
import {
  AGENT_PERMISSION_CHOICES, PERMISSION_CHOICE_LABELS, READ_ONLY_DESCRIPTION, READ_ONLY_LABEL, isUnsandboxedChoice,
  permissionChoiceDescription, permissionRuntimeNotes, toLegacySessionPolicy, type DriverPermissionSupport,
} from '../../lib/agent-permissions';
import { POLICY_LABELS } from '../../lib/agent-session-client';
import type { AgentPermissionChoice, AgentPermissionState, AgentSessionPolicy, EffectivePermissionState } from '../../types';
import { ComposerPopover } from './ComposerPopover';

const POLICY_DESCRIPTIONS: Record<AgentSessionPolicy, string> = {
  'read-only': '仅阅读代码和运行只读命令，不改动文件',
  'workspace-write': '可编辑工作区，高风险操作前弹窗确认',
  'full-auto': '自动执行读写与命令，无需逐项确认',
};

function PolicyIcon({ policy, size = 13 }: { policy: AgentSessionPolicy; size?: number }) {
  if (policy === 'read-only') return <Eye size={size} aria-hidden="true" />;
  if (policy === 'full-auto') return <Zap size={size} aria-hidden="true" />;
  return <ShieldCheck size={size} aria-hidden="true" />;
}

/** Legacy three-tier picker, still used by headless Workers whose drivers report only `policies`. */
export function ComposerPolicyPicker({
  policy,
  choices,
  disabled,
  defaultOpen = false,
  onChange,
  align = 'end',
}: {
  /** Which edge of the trigger the popover lines up with. */
  align?: 'start' | 'end';
  policy: AgentSessionPolicy;
  choices: readonly AgentSessionPolicy[];
  disabled: boolean;
  defaultOpen?: boolean;
  onChange: (policy: AgentSessionPolicy) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const handleSelect = (next: AgentSessionPolicy) => {
    setOpen(false);
    if (next !== policy) onChange(next);
    triggerRef.current?.focus();
  };

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    if (!buttons || buttons.length === 0) return;
    const current = [...buttons].indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex = current < 0 ? 0 : (current + step + buttons.length) % buttons.length;
      buttons[nextIndex]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  const single = choices.length <= 1;
  const triggerDisabled = disabled || single;

  return (
    <ComposerPopover
      open={open && !triggerDisabled}
      onClose={close}
      align={align}
      className="asv-policy-pop"
      trigger={(
        <button
          ref={triggerRef}
          type="button"
          className={`asv-chip asv-policy asv-composer-ctrl is-policy-${policy}${open ? ' is-open' : ''}`}
          disabled={triggerDisabled}
          aria-label="权限"
          aria-haspopup="listbox"
          aria-expanded={open && !triggerDisabled}
          data-policy={policy}
          data-policy-choices={choices.join(',')}
          title={disabled ? `本轮结束后可切换权限（当前：${POLICY_LABELS[policy]}）` : '权限：下一条消息起生效'}
          onClick={() => setOpen((value) => !value)}
        >
          <PolicyIcon policy={policy} size={13} />
          <span>{POLICY_LABELS[policy]}</span>
          {!single && <ChevronUp size={11} className="asv-policy-caret" aria-hidden="true" />}
        </button>
      )}
    >
      <div className="asv-pop-section">
        <div className="asv-pop-heading">执行权限</div>
        <div
          ref={listRef}
          className="asv-pop-list"
          role="listbox"
          aria-label="权限"
          onKeyDown={handleListKeyDown}
        >
          {choices.map((value) => {
            const selected = value === policy;
            return (
              <button
                key={value}
                type="button"
                role="option"
                aria-selected={selected}
                className={`asv-pop-row asv-policy-option${selected ? ' is-selected' : ''}`}
                onClick={() => handleSelect(value)}
              >
                <span className={`asv-policy-option-icon is-policy-${value}`}>
                  <PolicyIcon policy={value} size={14} />
                </span>
                <span className="asv-pop-row-main">
                  <span className="asv-pop-row-title">{POLICY_LABELS[value]}</span>
                  <span className="asv-pop-row-desc">{POLICY_DESCRIPTIONS[value]}</span>
                </span>
                {selected && <Check size={14} className="asv-policy-check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </div>
      <div className="asv-pop-foot">切换后从下一条消息起生效</div>
    </ComposerPopover>
  );
}

export interface ComposerPermissionControl {
  provider: string;
  providerLabel: string;
  /** The session's stored pick. */
  state: AgentPermissionState;
  support: DriverPermissionSupport;
  effective: EffectivePermissionState | null;
  /** Every permission change restarts the process (the driver sets permissions only at launch). */
  policyNeedsRelaunch: boolean;
  onChange: (next: AgentPermissionState) => void;
}

function permissionTone(state: AgentPermissionState): AgentSessionPolicy {
  return toLegacySessionPolicy(state.permissionMode, state.readOnly);
}

function PermissionIcon({ choice, size = 13 }: { choice: AgentPermissionChoice; size?: number }) {
  if (choice === 'full-access') return <Zap size={size} aria-hidden="true" />;
  if (choice === 'auto') return <Sparkles size={size} aria-hidden="true" />;
  if (choice === 'accept-edits') return <FilePen size={size} aria-hidden="true" />;
  if (choice === 'own') return <Settings2 size={size} aria-hidden="true" />;
  return <ShieldCheck size={size} aria-hidden="true" />;
}

/**
 * The 5-choice permission picker for direct conversations: only the modes this driver enforces, a
 * separate 只读保护 toggle when it has one, and the running state when it differs from the pick.
 */
export function ComposerPermissionPicker({ control, disabled, defaultOpen = false, hideReadOnlyChip = false, align = 'end' }: {
  /** Which edge of the trigger the popover lines up with. */
  align?: 'start' | 'end';
  control: ComposerPermissionControl;
  disabled: boolean;
  defaultOpen?: boolean;
  hideReadOnlyChip?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const { state, support, provider } = control;
  const choices = AGENT_PERMISSION_CHOICES.filter((choice) => support.permissionModes.includes(choice));
  const notes = permissionRuntimeNotes({
    provider, providerLabel: control.providerLabel, requested: state, effective: control.effective,
    support, policyNeedsRelaunch: control.policyNeedsRelaunch,
  });
  const warning = notes.find((note) => note.kind === 'fallback') ?? null;
  const pending = notes.find((note) => note.kind === 'pending') ?? null;
  const reported = notes.find((note) => note.kind === 'reported') ?? null;

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const select = (choice: AgentPermissionChoice) => {
    setOpen(false);
    if (choice !== state.permissionMode) control.onChange({ ...state, permissionMode: choice });
    triggerRef.current?.focus();
  };

  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="option"]');
    if (!buttons || buttons.length === 0) return;
    const current = [...buttons].indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      buttons[current < 0 ? 0 : (current + step + buttons.length) % buttons.length]?.focus();
    }
  };

  const readOnlyChip = support.supportsReadOnly && !hideReadOnlyChip ? (
    <button
      type="button"
      className={`asv-chip asv-chip-toggle asv-composer-ctrl asv-readonly-chip${state.readOnly ? ' is-on' : ''}`}
      disabled={disabled}
      aria-pressed={state.readOnly}
      title={state.readOnly
        ? `${READ_ONLY_LABEL}已开启：${READ_ONLY_DESCRIPTION}${support.readOnlyNeedsRelaunch ? '（切换会重启会话进程）' : ''}`
        : `打开${READ_ONLY_LABEL}：${READ_ONLY_DESCRIPTION}${support.readOnlyNeedsRelaunch ? '（切换会重启会话进程）' : ''}`}
      onClick={() => control.onChange({ ...state, readOnly: !state.readOnly })}
    >
      <Eye size={12} aria-hidden="true" />
      <span>{READ_ONLY_LABEL}</span>
    </button>
  ) : null;

  const badges = (
    <>
      {pending && (
        <span className="asv-perm-badge is-pending" role="status" title={pending.text}>待生效</span>
      )}
      {warning && (
        <span className="asv-perm-badge is-fallback" role="status" title={warning.text}>
          <TriangleAlert size={11} aria-hidden="true" />
          已降级
        </span>
      )}
    </>
  );

  if (support.asksNoApprovals) {
    return (
      <>
        <span
          className="asv-chip asv-policy asv-composer-ctrl is-policy-full-auto is-static"
          title={`${control.providerLabel} 执行工具前不会询问${support.supportsReadOnly ? `；可以打开${READ_ONLY_LABEL}限制它` : ''}`}
          data-permission-mode={state.permissionMode}
        >
          <Zap size={13} aria-hidden="true" />
          <span>无审批提示</span>
        </span>
        {readOnlyChip}
        {badges}
      </>
    );
  }

  const single = choices.length <= 1;
  const label = PERMISSION_CHOICE_LABELS[state.permissionMode];
  const triggerDisabled = disabled || single;
  return (
    <>
      <ComposerPopover
        open={open && !triggerDisabled}
        onClose={close}
        align={align}
        className="asv-policy-pop asv-permission-pop"
        trigger={(
          <button
            ref={triggerRef}
            type="button"
            className={`asv-chip asv-policy asv-composer-ctrl is-policy-${permissionTone({ ...state, readOnly: false })}${open ? ' is-open' : ''}`}
            disabled={triggerDisabled}
            aria-label="权限"
            aria-haspopup="listbox"
            aria-expanded={open && !triggerDisabled}
            data-permission-mode={state.permissionMode}
            data-permission-choices={choices.join(',')}
            title={[`权限：${label}`, ...notes.map((note) => note.text)].join('\n')}
            onClick={() => setOpen((value) => !value)}
          >
            <PermissionIcon choice={state.permissionMode} size={13} />
            <span>{label}</span>
            {!single && <ChevronUp size={11} className="asv-policy-caret" aria-hidden="true" />}
          </button>
        )}
      >
        <div className="asv-pop-section">
          <div className="asv-pop-heading">执行权限</div>
          <div ref={listRef} className="asv-pop-list" role="listbox" aria-label="权限" onKeyDown={onListKeyDown}>
            {choices.map((value) => {
              const selected = value === state.permissionMode;
              const unsandboxed = isUnsandboxedChoice(value, provider);
              return (
                <button
                  key={value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`asv-pop-row asv-policy-option${selected ? ' is-selected' : ''}${unsandboxed ? ' is-unsandboxed' : ''}`}
                  onClick={() => select(value)}
                >
                  <span className={`asv-policy-option-icon is-policy-${permissionTone({ permissionMode: value, readOnly: false })}`}>
                    <PermissionIcon choice={value} size={14} />
                  </span>
                  <span className="asv-pop-row-main">
                    <span className="asv-pop-row-title">{PERMISSION_CHOICE_LABELS[value]}</span>
                    <span className="asv-pop-row-desc">{permissionChoiceDescription(value, provider)}</span>
                  </span>
                  {selected && <Check size={14} className="asv-policy-check" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </div>
        <div className="asv-pop-foot">
          {reported && <div className="asv-perm-note">{reported.text}</div>}
          {pending && <div className="asv-perm-note">{pending.text}</div>}
          {warning && <div className="asv-perm-note is-warning">{warning.text}</div>}
          {!pending && (control.policyNeedsRelaunch ? '切换后会重启会话进程，并接着当前对话' : '空闲时立即生效；回合进行中则从下一条消息起生效')}
        </div>
      </ComposerPopover>
      {readOnlyChip}
      {badges}
    </>
  );
}
