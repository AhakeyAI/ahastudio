import { memo, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import type { StageWindow } from '../../lib/stage-window-store';
import type { PaneLayoutNode, SplitDirection, SplitNodePath } from '../../lib/terminal-pane-tree';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { RemoteWorkerStage } from '../RemoteWorkerStage';
import { RemoteTerminalStage } from '../RemoteTerminalStage';
import { AgentSessionView } from '../AgentSessionView';
import { SplitPaneContainer } from '../SplitPaneContainer';
import type { AgentPromptDelivery, AgentPromptTarget } from '../PanelPreview';
import { RetainedStageHost } from './RetainedStageHost';
import { StagePreviewTab } from './StagePreviewTab';

/** Stable callbacks a terminal tab needs; the workspace keeps one object for its lifetime. */
export interface TerminalStageActions {
  focusPane(windowId: string, leafId: string): void;
  splitPane(windowId: string, leafId: string, direction: SplitDirection): void;
  closePane(windowId: string, leafId: string): void;
  resizeRatio(windowId: string, path: SplitNodePath, ratio: number, persist: boolean): void;
  cwdChange(windowId: string, leafId: string, cwd: string): void;
  openSearch(): void;
  closeSearch(): void;
  notify(message: string): void;
}

const EMPTY_PANES: NonNullable<StageWindow['panes']> = {};
const PAUSED_SUBSCRIPTION = () => () => {};

const RetainedSessionTab = memo(function RetainedSessionTab({
  win, hidden, interactive, onNotify,
}: {
  win: StageWindow;
  hidden: boolean;
  interactive: boolean;
  onNotify: (message: string) => void;
}) {
  return <AgentSessionView win={win} hidden={hidden} interactive={interactive} onNotify={onNotify} />;
});

const RetainedTerminalTab = memo(function RetainedTerminalTab({
  win, activeLeafId, leafCount, hidden, searchOpen, actions,
}: {
  win: StageWindow;
  activeLeafId: string;
  leafCount: number;
  hidden: boolean;
  searchOpen: boolean;
  actions: TerminalStageActions;
}) {
  // Pane headers show each leaf's OSC state; subscribe here so the workspace re-render can skip this tab.
  // A hidden tab pauses the subscription: swapping back to the real one on reveal makes React read
  // the latest snapshot and re-render once, so other terminals' heartbeats never wake hidden tabs.
  useSyncExternalStore(hidden ? PAUSED_SUBSCRIPTION : terminalSessionStore.subscribe, terminalSessionStore.getSnapshot);
  const callbacks = useMemo(() => ({
    onFocusPane: (leafId: string) => actions.focusPane(win.id, leafId),
    onSplitPane: (leafId: string, direction: SplitDirection) => actions.splitPane(win.id, leafId, direction),
    onClosePane: (leafId: string) => actions.closePane(win.id, leafId),
    onResizeRatio: (path: SplitNodePath, ratio: number, persist: boolean) => actions.resizeRatio(win.id, path, ratio, persist),
    onCwdChange: (leafId: string, cwd: string) => actions.cwdChange(win.id, leafId, cwd),
    onOpenSearch: () => actions.openSearch(),
    onCloseSearch: () => actions.closeSearch(),
    onNotify: (message: string) => actions.notify(message),
  }), [actions, win.id]);
  const node: PaneLayoutNode = win.splitTree ?? { type: 'leaf', id: win.id };
  return (
    <SplitPaneContainer
      node={node}
      activeLeafId={activeLeafId}
      panes={win.panes ?? EMPTY_PANES}
      fallbackCwd={win.cwd}
      fallbackCliId={win.localCliId}
      fallbackShellId={win.shellId}
      fallbackTitle={win.title}
      leafCount={leafCount}
      stageHidden={hidden}
      searchOpen={searchOpen && !hidden}
      {...callbacks}
    />
  );
});

/** What a main-stage file / diff preview tab needs from the workspace. */
export interface StagePreviewActions {
  agentTargets: readonly AgentPromptTarget[];
  onAgentPromptSent: (target: AgentPromptTarget, delivery: AgentPromptDelivery) => void;
  onClose: (windowId: string) => void;
}

/** Main stage: the retained conversation / terminal / preview tabs, or the landing when nothing is open here. */
export function WorkspaceStage({
  windows,
  activeId,
  overlayOpen,
  searchOpen,
  getActiveLeafId,
  getLeafCount,
  terminalActions,
  previewActions,
  onNotify,
  landing,
  agentView,
  children,
}: {
  /** Every CLI tab across folders; switching folders keeps the other folders' tabs retained. */
  windows: readonly StageWindow[];
  activeId: string | null;
  overlayOpen: boolean;
  searchOpen: boolean;
  getActiveLeafId: (win: StageWindow) => string;
  getLeafCount: (windowId: string) => number;
  terminalActions: TerminalStageActions;
  previewActions: StagePreviewActions;
  onNotify: (message: string) => void;
  /** Shown when the current folder has no tab to show. */
  landing: ReactNode;
  /** A center-stage sub-agent tab; it covers the retained tabs, which stay mounted underneath. */
  agentView?: ReactNode;
  /** Floating panels over the stage (history, close confirmation). */
  children?: ReactNode;
}) {
  return (
    <main className="local-terminal-body">
      <RetainedStageHost
        items={windows}
        activeId={agentView ? null : activeId}
        overlayOpen={overlayOpen}
        renderItem={(win, { hidden, interactive }) => (win.type === 'agent-session'
          ? <RetainedSessionTab win={win} hidden={hidden} interactive={interactive} onNotify={onNotify} />
          : win.remote ? (hidden ? null : win.remote.mode === 'headless'
            ? <RemoteWorkerStage key={win.remote.attemptId} win={win} ended={win.remote.ended === true} onNotify={onNotify} />
            : win.remote.availability ? <div role="status">{win.remote.availability === 'revoked'
              ? '共享项目授权已撤销。' : '正在等待 Hub 重新连接…'}</div> : <RemoteTerminalStage key={win.remote.attemptId} win={win} />)
          : win.type === 'file' ? (
            <StagePreviewTab
              win={win}
              hidden={hidden}
              agentTargets={previewActions.agentTargets}
              onAgentPromptSent={previewActions.onAgentPromptSent}
              onClose={previewActions.onClose}
            />
          ) : (
            <RetainedTerminalTab
              win={win}
              activeLeafId={getActiveLeafId(win)}
              leafCount={getLeafCount(win.id)}
              hidden={hidden}
              searchOpen={!hidden && searchOpen}
              actions={terminalActions}
            />
          ))}
      />
      {agentView ?? (activeId === null && landing)}
      {children}
    </main>
  );
}
