import type { ReactNode } from 'react';
import { Globe, Columns2, Equal, PanelRight, Rows2, Search, SquareSplitHorizontal } from 'lucide-react';
import type { StageWindow, StageWindowOptions, StageWindowType } from '../../lib/stage-window-store';
import { StageTabBar } from '../StageTabBar';
import { WindowControls } from '../shell/WindowControls';
import { TipButton } from './TipButton';

export interface WorkspaceTabHeaderProps {
  windows: StageWindow[];
  activeWindowId: string | null;
  /** The tab in the main stage's secondary split pane. */
  splitWindowId?: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onCreate: (type: StageWindowType, opts?: StageWindowOptions) => void;
  renderTabBadge: (win: StageWindow) => ReactNode;
  onOpenHistory?: () => void;
  onNewConversation: () => void;
  onNewWorkstream: () => void;
  /** Terminal-only controls, shown while a terminal tab is active and no overlay covers it. */
  terminal: null | {
    searchOpen: boolean;
    searchShortcut: string;
    canEqualize: boolean;
    onToggleSearch: () => void;
    onSplit: (direction: 'horizontal' | 'vertical') => void;
    onEqualize: () => void;
  };
  /** Main-stage split toggle (two tabs side by side); null while nothing is shown on the stage. */
  stageSplit: null | {
    open: boolean;
    shortcut: string;
    onToggle: () => void;
  };
  browserOpen?: boolean;
  onBrowser?: () => void;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  toolbarExtra?: ReactNode;
  onDoubleClick: (event: React.MouseEvent<HTMLElement>) => void;
  /**
   * Replaces the folder tab bar: the Workstream strip in Workstream mode, or (standalone) nothing but
   * the drag region, or a back bar while a secondary view is open. Unset keeps the legacy tab bar.
   */
  customStrip?: { node: React.ReactNode };
}

/** Title-bar row: the folder's tabs, terminal split/search actions, the right-panel toggle and window controls. */
export function WorkspaceTabHeader({
  windows, activeWindowId, splitWindowId = null, onSelect, onClose, onCreate, renderTabBadge, onOpenHistory, onNewConversation, onNewWorkstream,
  terminal, stageSplit, browserOpen, onBrowser, rightPanelOpen, onToggleRightPanel, toolbarExtra, onDoubleClick, customStrip,
}: WorkspaceTabHeaderProps) {
  return (
    <div className="terminal-workspace-tabs" onDoubleClick={onDoubleClick} data-strip={customStrip ? 'custom' : undefined}>
      {customStrip ? <div className="stage-strip-host">{customStrip.node}</div> : <StageTabBar
        windows={windows}
        activeWindowId={activeWindowId}
        splitWindowId={splitWindowId}
        onSelect={onSelect}
        onClose={onClose}
        localOnly
        renderTabBadge={renderTabBadge}
        {...(onOpenHistory ? { onOpenHistory } : {})}
        onNewConversation={onNewConversation}
        onNewWorkstream={onNewWorkstream}
        onCreate={onCreate}
      />}
      <div className="terminal-tab-actions">
        {onBrowser && <TipButton label="内置浏览器" className={browserOpen ? 'is-active' : ''} aria-expanded={browserOpen} onClick={onBrowser}><Globe size={15}/></TipButton>}
        {terminal && (
          <>
            <TipButton
              className={terminal.searchOpen ? 'is-active' : ''}
              label={`搜索终端内容 (${terminal.searchShortcut})`}
              onClick={terminal.onToggleSearch}
            >
              <Search size={14} />
            </TipButton>
            <TipButton label="左右分屏 (Ctrl+Shift+D)" onClick={() => terminal.onSplit('horizontal')}>
              <Columns2 size={14} />
            </TipButton>
            <TipButton label="上下分屏 (Ctrl+Shift+E)" onClick={() => terminal.onSplit('vertical')}>
              <Rows2 size={14} />
            </TipButton>
            {terminal.canEqualize && (
              <TipButton label="均分所有窗格" onClick={terminal.onEqualize}>
                <Equal size={14} />
              </TipButton>
            )}
            <span className="terminal-tab-actions-sep" aria-hidden />
          </>
        )}
        {stageSplit && (
          <TipButton
            className={stageSplit.open ? 'is-active' : ''}
            label={`${stageSplit.open ? '关闭分屏对照' : '分屏对照'} (${stageSplit.shortcut})`}
            aria-pressed={stageSplit.open}
            onClick={stageSplit.onToggle}
          >
            <SquareSplitHorizontal size={14} />
          </TipButton>
        )}
        <TipButton
          className={rightPanelOpen ? 'is-active' : ''}
          label="Git、文件与工作树面板 (Ctrl+Shift+G)"
          aria-expanded={rightPanelOpen}
          onClick={onToggleRightPanel}
        >
          <PanelRight size={14} />
        </TipButton>
      </div>
      {toolbarExtra && (
        <div className="terminal-workspace-toolbar-extra">
          {toolbarExtra}
        </div>
      )}
      <WindowControls />
    </div>
  );
}
