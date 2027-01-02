import { useCallback, useState, type CSSProperties } from 'react';
import { Check, ChevronUp } from 'lucide-react';
import { effortLabel } from '../../lib/composer-tokens';
import type { CodexModelOption } from '../../types';
import { ComposerPopover } from './ComposerPopover';

/** Discrete reasoning-effort slider: one stop per level the model supports, lowest on the left. */
export function EffortSlider({ model, effort, onEffortChange }: {
  model: Pick<CodexModelOption, 'efforts' | 'defaultEffort'>;
  effort: string | null;
  onEffortChange: (effort: string) => void;
}) {
  const { efforts } = model;
  const found = efforts.findIndex((option) => option.value === effort);
  const fallback = efforts.findIndex((option) => option.value === model.defaultEffort);
  const index = found >= 0 ? found : Math.max(fallback, 0);
  const current = efforts[index]!;
  const last = efforts.length - 1;
  const percent = last > 0 ? (index / last) * 100 : 0;
  return (
    <div className="asv-pop-section asv-effort-section">
      {last > 0 && (
        <div className="asv-effort-slider" style={{ '--asv-effort-pct': `${percent}%` } as CSSProperties}>
          <div className="asv-effort-track" aria-hidden="true">
            <div className="asv-effort-fill" />
            {efforts.map((option, stop) => (
              <span
                key={option.value}
                className={`asv-effort-stop${stop <= index ? ' is-filled' : ''}`}
                style={{ left: `${(stop / last) * 100}%` }}
              />
            ))}
          </div>
          <input
            type="range"
            className="asv-effort-input"
            min={0}
            max={last}
            step={1}
            value={index}
            aria-label="推理强度"
            aria-valuetext={effortLabel(current.value)}
            onChange={(event) => {
              const next = efforts[Number(event.target.value)];
              if (next && next.value !== effort) onEffortChange(next.value);
            }}
          />
        </div>
      )}
      <div className="asv-effort-meta" title={current.description || undefined}>
        <span>推理强度</span>
        <span className="asv-effort-value">{effortLabel(current.value)}</span>
      </div>
    </div>
  );
}

/** Model list with the chosen model's reasoning levels below it; changes apply from the next message. */
export function ComposerModelPicker({
  models, model, fallbackLabel, effort, notice, disabled, open: controlledOpen, onOpenChange, onModelChange, onEffortChange, align = 'start',
}: {
  align?: 'start' | 'end';
  models: readonly CodexModelOption[];
  notice?: string;
  model: CodexModelOption | null;
  /** Shown when the session uses a model the catalog does not list. */
  fallbackLabel: string | null;
  effort: string | null;
  disabled: boolean;
  /** Controlled open state so `/model` can open the picker directly. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onModelChange: (model: CodexModelOption) => void;
  onEffortChange: (effort: string) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback((next: boolean | ((value: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(open) : next;
    if (onOpenChange) onOpenChange(resolved);
    else setUncontrolledOpen(resolved);
  }, [open, onOpenChange]);
  const close = useCallback(() => setOpen(false), [setOpen]);
  const label = model?.displayName ?? fallbackLabel ?? '默认模型';
  return (
    <ComposerPopover
      open={open}
      onClose={close}
      align={align}
      className="asv-model-pop"
      trigger={(
        <button
          type="button"
          className={`asv-tool-btn${open ? ' is-open' : ''}`}
          disabled={disabled || (!onOpenChange && models.length === 0)}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={disabled
            ? '本轮结束后可以切换模型'
            : models.length === 0 ? (onOpenChange ? '打开并获取可用模型列表' : '发送消息恢复会话后将载入可用模型列表') : '模型与推理强度：下一条消息起生效'}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="asv-tool-label">{label}</span>
          {effort && <span className="asv-tool-sub">{effortLabel(effort)}</span>}
          <ChevronUp size={12} aria-hidden="true" />
        </button>
      )}
    >
      <div className="asv-pop-section">
        <div className="asv-pop-heading">模型</div>
        <div className="asv-pop-list" role="listbox" aria-label="模型">
          {!models.length && <div className="asv-pop-row-desc" role="status">{notice ?? '尚无可用列表，可关闭后重新打开获取。'}</div>}
          {models.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="option"
              aria-selected={entry.id === model?.id}
              className={`asv-pop-row${entry.id === model?.id ? ' is-selected' : ''}`}
              onClick={() => onModelChange(entry)}
            >
              <span className="asv-pop-row-main">
                <span className="asv-pop-row-title">
                  {entry.displayName}
                  {entry.isDefault && <span className="asv-pop-badge">默认</span>}
                </span>
                {entry.description && <span className="asv-pop-row-desc">{entry.description}</span>}
              </span>
              {entry.id === model?.id && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
        </div>
      </div>
      {model && model.efforts.length > 0 && (
        <EffortSlider model={model} effort={effort} onEffortChange={onEffortChange} />
      )}
    </ComposerPopover>
  );
}
