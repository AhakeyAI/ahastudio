import { StageArtifactTab } from '../artifacts/StageArtifactTab';
import { observeRect, stageOverlayCoordinator } from '../../lib/artifacts/stage-overlay-coordinator';
import { memo, useLayoutEffect, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { StageWindow } from '../../lib/stage-window-store';
import {
  effectiveStageSplitDirection,
  stageSplitRatioAt,
  stageSplitRatioForKey,
  type StageSplitDirection,
  type StageSplitSlot,
} from '../../lib/stage-split-model';
import type { PaneLayoutNode, SplitDirection, SplitNodePath } from '../../lib/terminal-pane-tree';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { AgentSessionView } from '../AgentSessionView';
import { SplitPaneContainer } from '../SplitPaneContainer';
import type { AgentPromptDelivery, AgentPromptTarget } from '../PanelPreview';
import { RetainedStageHost } from './RetainedStageHost';
import { StagePreviewTab } from './StagePreviewTab';
import { StageSplitHeader } from './StageSplitHeader';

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

/** Stable callbacks of the main-stage split; the workspace keeps one object for its lifetime. */
export interface StageSplitActions {
  focus(slot: StageSplitSlot): void;
  setRatio(ratio: number): void;
  pick(windowId: string): void;
  newTerminal(): void;
  swap(): void;
  toggleDirection(): void;
  close(): void;
}

/** The split as the stage shows it: a resolved secondary (never the primary, never a dead tab). */
export interface StageSplitView {
  secondaryId: string | null;
  direction: StageSplitDirection;
  ratio: number;
  focused: StageSplitSlot;
  /** Tabs the secondary pane's switcher offers. */
  candidates: readonly StageWindow[];
  actions: StageSplitActions;
}

const SLOT_ORDER: Record<StageSplitSlot, number> = { primary: 0, secondary: 2 };

function slotFlex(slot: StageSplitSlot): CSSProperties {
  return { order: SLOT_ORDER[slot], flex: `var(--stage-split-${slot === 'primary' ? 'a' : 'b'}) 1 0` };
}

/** Width of the stage, for stacking side-by-side panes when it gets narrow. */
function useElementWidth(ref: React.RefObject<HTMLElement>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      // A display:none stage measures 0; keep the last real width.
      if (next > 0) setWidth((prev) => (prev === next ? prev : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Draggable bar between the split panes: pointer drag, arrow keys, double-click for 50 / 50. */
function StageSplitDivider({
  containerRef, direction, ratio, onCommit,
}: {
  containerRef: React.RefObject<HTMLDivElement>;
  direction: StageSplitDirection;
  ratio: number;
  onCommit: (ratio: number) => void;
}) {
  const dragRef = useRef<{ pointerId: number; ratio: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const preview = (next: number) => {
    // Live drag updates the CSS variables only; the workspace re-renders once on release.
    const el = containerRef.current;
    if (!el) return;
    el.style.setProperty('--stage-split-a', String(next));
    el.style.setProperty('--stage-split-b', String(1 - next));
  };
  const ratioAt = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = containerRef.current;
    if (!el) return ratio;
    const rect = el.getBoundingClientRect();
    const bar = direction === 'horizontal' ? event.currentTarget.offsetWidth : event.currentTarget.offsetHeight;
    return direction === 'horizontal'
      ? stageSplitRatioAt(event.clientX - rect.left - bar / 2, rect.width - bar)
      : stageSplitRatioAt(event.clientY - rect.top - bar / 2, rect.height - bar);
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (commit) onCommit(drag.ratio);
    else preview(ratio);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = stageSplitRatioForKey(ratio, event.key, direction);
    if (next === null) return;
    event.preventDefault();
    onCommit(next);
  };
  return (
    <div
      className="stage-split-divider"
      role="separator"
      aria-orientation={direction === 'horizontal' ? 'vertical' : 'horizontal'}
      aria-label="调整分屏大小"
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(ratio * 100)}
      tabIndex={0}
      title="拖拽调整分屏大小，双击均分"
      data-dragging={dragging || undefined}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { pointerId: event.pointerId, ratio };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        drag.ratio = ratioAt(event);
        preview(drag.ratio);
      }}
      onPointerUp={(event) => end(event, true)}
      onPointerCancel={(event) => end(event, false)}
      onLostPointerCapture={(event) => end(event, true)}
      onDoubleClick={() => onCommit(0.5)}
      onKeyDown={onKeyDown}
    />
  );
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
  split,
  sideOverlaySlot,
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
  /** A center-stage sub-agent tab; it takes the primary pane, the retained tabs stay mounted underneath. */
  agentView?: ReactNode;
  /** A second tab shown beside the primary one. */
  split?: StageSplitView;
  /** Floating panels over the stage (history, close confirmation). */
  sideOverlaySlot?: ReactNode;
  children?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => observeRect(containerRef.current!,rect=>stageOverlayCoordinator.publish(rect)),[sideOverlaySlot]);
  useLayoutEffect(() => overlayOpen ? stageOverlayCoordinator.acquireHide('stage') : undefined,[overlayOpen]);
  const width = useElementWidth(containerRef);
  const [room,setRoom]=useState<string>();
  useEffect(()=>window.vibeMeet.artifactView.onState(s=>{
    if(s.roomOpen!==undefined)setRoom(old=>s.roomOpen?s.instanceId:old===s.instanceId?undefined:old);
  }),[]);
  const exclusive=room && windows.find(w=>w.instanceId===room)?.id;
  const primaryId = exclusive || (agentView ? null : activeId);
  const secondaryId = !exclusive && split?.secondaryId && split.secondaryId !== activeId && (activeId || agentView) ? split.secondaryId : null;
  const splitOn = Boolean(split && secondaryId);
  const direction = split ? effectiveStageSplitDirection(split.direction, width) : 'horizontal';
  const ratio = split?.ratio ?? 0.5;
  const style = splitOn ? ({ '--stage-split-a': String(ratio), '--stage-split-b': String(1 - ratio) } as CSSProperties) : undefined;
  return (
    <main className="local-terminal-body" style={sideOverlaySlot ? {flexDirection:"row"} : undefined}>
      <div
        ref={containerRef}
        className="workspace-stage-split"
        data-split={splitOn ? 'on' : undefined}
        data-direction={splitOn ? direction : undefined}
        style={style}
      >
        <RetainedStageHost
          items={windows}
          activeId={primaryId}
          secondaryId={secondaryId}
          overlayOpen={overlayOpen}
          {...(split ? { focused: split.focused, onFocusSlot: split.actions.focus } : {})}
          slotStyle={slotFlex}
          renderSecondaryHeader={(win) => (split ? (
            <StageSplitHeader
              win={win}
              primaryId={primaryId}
              candidates={split.candidates}
              direction={split.direction}
              stacked={direction === 'vertical'}
              onPick={split.actions.pick}
              onNewTerminal={split.actions.newTerminal}
              // A center-stage sub-agent holds the primary pane; swapping would pull the hidden tab under it.
              {...(agentView ? {} : { onSwap: split.actions.swap })}
              onToggleDirection={split.actions.toggleDirection}
              onClose={split.actions.close}
            />
          ) : null)}
          renderItem={(win, { hidden, interactive, slot }) => (win.type === 'agent-session'
            ? <RetainedSessionTab win={win} hidden={hidden} interactive={interactive} onNotify={onNotify} />
            : win.type === 'artifact' ? (
              <StageArtifactTab win={win} hidden={hidden} interactive={interactive} slot={slot} actions={previewActions} />
            ) : win.type === 'file' ? (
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
                // Terminal search follows the primary (active) tab only.
                searchOpen={!hidden && slot === 'primary' && searchOpen}
                actions={terminalActions}
              />
            ))}
        />
        {splitOn && split && (
          <StageSplitDivider containerRef={containerRef} direction={direction} ratio={ratio} onCommit={split.actions.setRatio} />
        )}
        {!exclusive && agentView ? (
          <div
            className="workspace-stage-agent"
            data-split-slot={splitOn ? 'primary' : undefined}
            data-split-focused={splitOn && split?.focused === 'primary' ? true : undefined}
            style={splitOn ? slotFlex('primary') : undefined}
            onMouseDownCapture={splitOn ? () => split?.actions.focus('primary') : undefined}
          >
            {agentView}
          </div>
        ) : (!exclusive && activeId === null && landing)}
      </div>
      {sideOverlaySlot && <aside className="art-side">{sideOverlaySlot}</aside>}
      {children}
    </main>
  );
}
