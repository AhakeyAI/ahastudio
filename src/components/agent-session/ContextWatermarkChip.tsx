import { memo, useState } from 'react';
import { Archive, Brain, Layers } from 'lucide-react';
import type { SessionContextUsage } from '../../types';
import { contextWatermarkView } from '../../lib/context-watermark-model';
import { ComposerPopover } from './ComposerPopover';

export interface ContextMaintenanceControl {
  /** Why compacting or rolling over is unavailable right now (busy, archived, read-only). */
  disabledReason?: string | null;
  /** Why compacting alone is unavailable (the driver cannot compact). */
  compactDisabledReason?: string | null;
  onCompact: () => void;
  onRollover: () => void;
}

/** Context-window occupancy in the composer footer; for an Orchestrator it also opens compact / rollover. */
export const ContextWatermarkChip = memo(function ContextWatermarkChip({
  usage, maintenance,
}: {
  usage: SessionContextUsage | null | undefined;
  maintenance?: ContextMaintenanceControl;
}) {
  const [open, setOpen] = useState(false);
  const view = contextWatermarkView(usage);
  if (!view) return null;
  const className = `asv-chip asv-context-chip is-${view.level}`;
  if (!maintenance) {
    return <span className={className} title={view.tooltip} aria-label={view.tooltip}>{view.label}</span>;
  }
  const disabled = Boolean(maintenance.disabledReason);
  return (
    <ComposerPopover
      open={open}
      onClose={() => setOpen(false)}
      align="end"
      className="asv-context-pop"
      trigger={(
        <button
          type="button"
          className={`${className} asv-composer-ctrl`}
          title={view.tooltip}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <Layers size={12} aria-hidden="true" />
          <span>{view.label}</span>
        </button>
      )}
    >
      <div className="asv-pop-section">
        <div className="asv-pop-heading">上下文</div>
        <div className="asv-overflow-stat"><span>{view.tooltip}</span></div>
        <button
          type="button"
          className="asv-pop-row"
          disabled={disabled || Boolean(maintenance.compactDisabledReason)}
          title={maintenance.disabledReason ?? maintenance.compactDisabledReason ?? '让 Orchestrator 压缩当前对话上下文'}
          onClick={() => { setOpen(false); maintenance.onCompact(); }}
        >
          <Archive size={14} aria-hidden="true" />
          <span className="asv-pop-row-main">
            <span className="asv-pop-row-title">压缩上下文</span>
            <span className="asv-pop-row-desc">保留同一对话，由 CLI 压缩历史</span>
          </span>
        </button>
        <button
          type="button"
          className="asv-pop-row"
          disabled={disabled}
          title={maintenance.disabledReason ?? '在新上下文中重启 Orchestrator，并带上工作流现状'}
          onClick={() => { setOpen(false); maintenance.onRollover(); }}
        >
          <Brain size={14} aria-hidden="true" />
          <span className="asv-pop-row-main">
            <span className="asv-pop-row-title">重置上下文（注入简报）</span>
            <span className="asv-pop-row-desc">开新上下文，注入目标、任务、Agent 与文档清单的简报（旧对话细节不保留）</span>
          </span>
        </button>
        {maintenance.disabledReason && <div className="asv-pop-row-desc asv-context-hint">{maintenance.disabledReason}</div>}
      </div>
    </ComposerPopover>
  );
});
