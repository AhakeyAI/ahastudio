import { ArrowLeft, Bot, Brain, Layers, MoreHorizontal, X } from 'lucide-react';
import type { OrchestratorMaintenanceMode } from '../../lib/context-watermark-model';
import type { StageWindow } from '../../lib/stage-window-store';
import type { WorkstreamLifecycleActions } from '../../lib/workstream-ui-model';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui';
import { WorkstreamGlyph, WorkstreamMenuItems } from '../workstream/WorkstreamSidebarSwitcher';
import { StageFileIcon } from './StageFileIcon';

export type StageStripStatus = 'running' | 'waiting' | 'error' | 'idle';

export interface StageStripTab {
  key: string;
  kind: 'agent' | 'preview';
  label: string;
  title: string;
  status?: StageStripStatus;
  previewWin?: StageWindow;
}

const STATUS_LABELS: Record<StageStripStatus, string> = {
  running: '运行中',
  waiting: '等你处理',
  error: '出错',
  idle: '空闲',
};

/**
 * Workstream mode top strip: the pinned `[◎ title ···]` Orchestrator tab, then this Workstream's
 * sub-agent and file / diff preview tabs. Closing a tab only closes the view, never the agent.
 */
export function WorkstreamStageStrip({
  workstream,
  actions,
  pinnedActive,
  live,
  tabs,
  activeKey,
  onSelectPinned,
  onSelect,
  onClose,
  maintenance,
}: {
  workstream: { id: string; title: string };
  actions: WorkstreamLifecycleActions;
  /** Orchestrator context maintenance; omitted hides 压缩上下文 / 重置上下文. */
  maintenance?: { disabledReason: string | null; compactDisabledReason?: string | null; onRun: (mode: OrchestratorMaintenanceMode) => void };
  pinnedActive: boolean;
  live: boolean;
  tabs: readonly StageStripTab[];
  activeKey: string | null;
  onSelectPinned: () => void;
  onSelect: (key: string) => void;
  onClose: (key: string) => void;
}) {
  return (
    <div className="ws-stage-strip" role="tablist" aria-label={`${workstream.title} 的标签`}>
      <div className={`ws-stage-pin${pinnedActive ? ' is-active' : ''}`}>
        <button
          type="button"
          role="tab"
          aria-selected={pinnedActive}
          className="ws-stage-pin-main"
          title={`${workstream.title} · Orchestrator`}
          onClick={onSelectPinned}
        >
          <WorkstreamGlyph live={live} />
          <span className="ws-stage-pin-title">{workstream.title}</span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="ws-stage-pin-more" aria-label={`${workstream.title} 的更多操作`} title="更多操作">
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="terminal-project-menu">
            {maintenance && (
              <>
                <DropdownMenuItem disabled={Boolean(maintenance.disabledReason || maintenance.compactDisabledReason)} onSelect={() => maintenance.onRun('compact')}>
                  <Layers size={14} aria-hidden="true" />
                  压缩上下文
                </DropdownMenuItem>
                <DropdownMenuItem disabled={Boolean(maintenance.disabledReason)} onSelect={() => maintenance.onRun('rollover')}>
                  <Brain size={14} aria-hidden="true" />
                  重置上下文（注入简报）
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <WorkstreamMenuItems kit="dropdown" workstreamId={workstream.id} actions={actions} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {tabs.map((tab, index) => {
        const selected = tab.key === activeKey;
        const previous = index === 0 ? null : tabs[index - 1]!;
        // Dividers sit between inactive neighbours, as in the Factory strip.
        const divider = index > 0 && !selected && previous?.key !== activeKey;
        return (
          <div key={tab.key} className="ws-stage-tab-slot">
            {divider && <span className="ws-stage-divider" aria-hidden="true" />}
            <div className={`ws-stage-tab${selected ? ' is-active' : ''}`}>
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                className="ws-stage-tab-main"
                title={tab.status ? `${tab.title} · ${STATUS_LABELS[tab.status]}` : tab.title}
                onClick={() => onSelect(tab.key)}
              >
                {tab.kind === 'preview' && tab.previewWin
                  ? <StageFileIcon win={tab.previewWin} />
                  : <Bot size={14} aria-hidden="true" className="ws-stage-tab-icon" />}
                <span className="ws-stage-tab-label">{tab.label}</span>
                {tab.status && tab.status !== 'idle' && (
                  <span className={`ws-stage-dot is-${tab.status}`} aria-label={STATUS_LABELS[tab.status]} />
                )}
              </button>
              <button
                type="button"
                className="ws-stage-tab-close"
                aria-label={`关闭 ${tab.label}`}
                title="关闭标签（不会停止 Agent）"
                onClick={() => onClose(tab.key)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Standalone mode: no tab strip; a back bar shows only while a secondary view covers the conversation. */
export function StageBackBar({
  backLabel,
  title,
  onBack,
  onClose,
}: {
  backLabel: string | null;
  title: string;
  onBack: (() => void) | null;
  onClose: () => void;
}) {
  return (
    <div className="stage-back-bar">
      {onBack && backLabel && (
        <button type="button" className="stage-back-btn" title={`返回 ${backLabel}`} onClick={onBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{backLabel}</span>
        </button>
      )}
      <span className="stage-back-title" title={title}>{title}</span>
      <button type="button" className="stage-back-close" aria-label="关闭" title="关闭" onClick={onClose}>
        <X size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
