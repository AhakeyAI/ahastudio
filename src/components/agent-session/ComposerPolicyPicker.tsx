import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronUp, Eye, ShieldCheck, Zap } from 'lucide-react';
import { POLICY_LABELS } from '../../lib/agent-session-client';
import type { AgentSessionPolicy } from '../../types';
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

/** Custom upward popover replacing the native <select> for switching session execution policy. */
export function ComposerPolicyPicker({
  policy,
  choices,
  disabled,
  defaultOpen = false,
  onChange,
}: {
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
      align="end"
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
