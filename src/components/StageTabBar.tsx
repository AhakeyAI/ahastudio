import { agentSessionClient } from '../lib/agent-session-client';
import { useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { Activity, Globe, Terminal, FileText, X, Plus, SquareArrowOutUpRight, MessagesSquare, History, Layers, MessageSquarePlus, Search, SquareTerminal } from 'lucide-react';
import type { StageWindow, StageWindowType, StageWindowOptions } from '../lib/stage-window-store';
import { filterLauncherAgents, isCliEnabled, launcherAgents, launcherCatalog, launcherPrefs, resolveSessionSurface, type LauncherAgent } from '../lib/launcher-catalog';
import { sessionTabStatus } from '../lib/session-tab-status';
import { terminalSessionStore } from '../lib/terminal-session-store';
import { TerminalProfileIcon } from './TerminalProfileIcon';
import { StageFileIcon } from './workspace/StageFileIcon';
import { Badge, Popover, PopoverContent, PopoverTrigger, ShortcutChip, Tooltip, TooltipContent, TooltipTrigger } from './ui';

interface StageTabBarProps {
  windows: StageWindow[];
  activeWindowId: string | null;
  /** The tab shown in the main stage's secondary split pane, marked beside the active one. */
  splitWindowId?: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onCreate: (type: StageWindowType, opts?: StageWindowOptions) => void;
  onPopOut?: (id: string) => void;
  localOnly?: boolean;
  /** Extra status shown after a tab title (e.g. agent lifecycle). */
  renderTabBadge?: (win: StageWindow) => ReactNode;
  /** Shows the folder's past Codex conversations; without it the menu does not offer them. */
  onOpenHistory?: () => void;
  /** Top rows of the + menu: a conversation with the default agent, or the Workstream template dialog. */
  onNewConversation?: () => void;
  onNewWorkstream?: () => void;
}

const ACTIVITY_TAB_ID = 'activity-default';
const PHASE_LABELS = { starting: '启动中', running: '运行中', exited: '已退出', error: '错误', closing: '关闭中' };

const ICON_MAP: Record<StageWindowType, typeof Globe> = {
  activity: Activity,
  browser: Globe,
  terminal: Terminal,
  file: FileText,
  'agent-session': MessagesSquare,
  'remote-worker': MessagesSquare,
};

const matchesQuery = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());

export function StageTabBar({
  windows,
  activeWindowId,
  splitWindowId = null,
  onSelect,
  onClose,
  onCreate,
  onPopOut,
  localOnly = false,
  renderTabBadge,
  onOpenHistory,
  onNewConversation,
  onNewWorkstream,
}: StageTabBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [query, setQuery] = useState('');
  useSyncExternalStore(terminalSessionStore.subscribeOverview, terminalSessionStore.getOverviewSnapshot);
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  // The catalog is cached app-wide, so the menu opens with the last lists while a rescan runs.
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);

  const setOpen = (open: boolean) => {
    setMenuOpen(open);
    if (open) {
      setQuery('');
      launcherCatalog.warm();
      void launcherCatalog.refresh();
    }
  };

  const handleCreate = (type: StageWindowType, opts?: StageWindowOptions) => {
    setMenuOpen(false);
    onCreate(type, { ...(catalog.defaultCwd ? { cwd: catalog.defaultCwd } : {}), ...opts });
  };
  const desktopAvailable = agentSessionClient.available();
  const sessionAgents = launcherAgents(catalog, 'session')
    .filter((agent) => agent.installed && isCliEnabled(agent.id, prefs) && (agent.terminal || (desktopAvailable && agent.desktop)));
  const agents = filterLauncherAgents(sessionAgents, query);
  const shells = catalog.shells.filter((shell) => matchesQuery(`${shell.label} ${shell.command} ${shell.id}`, query));
  const showNew = Boolean(onNewConversation) && matchesQuery('新建对话 单聊 new chat', query);
  const showNewWorkstream = Boolean(onNewWorkstream) && matchesQuery('新建 workstream 编排 模板 new', query);
  const showHistory = Boolean(onOpenHistory && desktopAvailable) && sessionAgents.some((agent) => agent.id === 'codex' && agent.desktop)
    && matchesQuery('codex 历史 history 从历史打开', query);
  const showBrowser = !localOnly && matchesQuery('新建浏览器 browser', query);

  const openAgent = (agent: LauncherAgent, surface: 'desktop' | 'terminal') => {
    if (surface === 'desktop' && agent.driverId) {
      handleCreate('agent-session', { localCliId: agent.driverId, title: `${agent.label} 会话` });
    } else {
      handleCreate('terminal', { localCliId: agent.id, title: agent.label });
    }
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-menu-row]:not(:disabled)')];
    if (!rows.length) return;
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const down = event.key === 'ArrowDown';
      const next = index < 0 ? (down ? 0 : rows.length - 1) : (index + (down ? 1 : -1) + rows.length) % rows.length;
      rows[next].focus();
    } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      rows[0].click();
    }
  };

  const nothing = !showNew && !showNewWorkstream && !agents.length && !shells.length && !showHistory && !showBrowser;

  return (
    <div className="stage-tab-bar">
      <div className="stage-tab-list" role="tablist" aria-label="工作区标签页">
        {windows.map((win) => {
          const Icon = ICON_MAP[win.type];
          const isActivity = win.id === ACTIVITY_TAB_ID;
          const isSession = win.type === 'agent-session';
          const state = win.localCliId && !isSession ? terminalSessionStore.getState(win.id) : null;
          const sessionStatus = isSession && win.workerId
            ? sessionTabStatus(sessions.find((item) => item.id === win.workerId))
            : null;
          return (
            <div
              key={win.id}
              className={`stage-tab ${win.id === activeWindowId ? 'stage-tab-active' : ''}${splitWindowId && win.id === splitWindowId ? ' stage-tab-split' : ''}`}
              onClick={() => onSelect(win.id)}
              role="tab"
              aria-selected={win.id === activeWindowId}
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault();
                  onSelect(win.id);
                }
              }}
            >
              <span className="stage-tab-icon">
                {win.type === 'file' ? <StageFileIcon win={win} /> : win.localCliId ? <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={14} /> : <Icon size={14} />}
              </span>
              <span className="stage-tab-title">{win.title}</span>
              {renderTabBadge?.(win)}
              {sessionStatus && (
                <span className={`stage-tab-status is-session is-${sessionStatus.tone}`} role="img" aria-label={sessionStatus.label} title={sessionStatus.label}>
                  {sessionStatus.label}
                </span>
              )}
              {state && <span className={`stage-tab-status is-${state.error ? 'error' : state.phase}`}
                aria-label={state.error ? '错误' : PHASE_LABELS[state.phase]}
                title={state.error ?? (state.phase === 'exited' ? `退出码：${state.exitCode ?? '未知'}` : PHASE_LABELS[state.phase])}>
                {state.error ? '错误' : PHASE_LABELS[state.phase]}
              </span>}
              {!isActivity && !win.localCliId && onPopOut && (
                <button
                  type="button"
                  className="stage-tab-popout"
                  onClick={(e) => { e.stopPropagation(); onPopOut(win.id); }}
                  aria-label="独立窗口打开"
                  title="在新窗口中打开"
                >
                  <SquareArrowOutUpRight size={11} />
                </button>
              )}
              {!isActivity && (
                <button
                  type="button"
                  className="stage-tab-close"
                  onClick={(e) => { e.stopPropagation(); onClose(win.id); }}
                  aria-label="关闭"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="stage-tab-add">
        <Popover open={menuOpen} onOpenChange={setOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <button type="button" className="stage-tab-add-btn" aria-label="新建对话或终端" aria-haspopup="menu">
                  <Plus size={16} />
                </button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent>新建对话或终端</TooltipContent>
          </Tooltip>
          <PopoverContent flush align="start" sideOffset={5} className="stm" aria-label="新建对话或终端" onKeyDown={onMenuKeyDown}>
            <label className="stm-search">
              <Search size={14} aria-hidden="true" />
              <input autoFocus aria-label="搜索 Agent 或 Shell" placeholder="搜索 Agent 或 Shell…"
                value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <div className="stm-list" role="menu" aria-label="新建">
              {showNew && (
                <button type="button" role="menuitem" data-menu-row className="stm-row is-primary"
                  onClick={() => { setMenuOpen(false); onNewConversation?.(); }}>
                  <MessageSquarePlus size={15} aria-hidden="true" />
                  <span className="stm-row-label">新建对话</span>
                  <ShortcutChip keys={['Mod', 'N']} />
                </button>
              )}
              {showNewWorkstream && (
                <button type="button" role="menuitem" data-menu-row className="stm-row"
                  onClick={() => { setMenuOpen(false); onNewWorkstream?.(); }}>
                  <Layers size={15} aria-hidden="true" />
                  <span className="stm-row-label">新建 Workstream…</span>
                </button>
              )}
              {showBrowser && (
                <button type="button" role="menuitem" data-menu-row className="stm-row" onClick={() => handleCreate('browser')}>
                  <Globe size={14} aria-hidden="true" />
                  <span className="stm-row-label">新建浏览器</span>
                </button>
              )}
              {(agents.length > 0 || showHistory) && <div className="stm-section" role="presentation">Agent</div>}
              {agents.map((agent) => {
                const primarySurface = resolveSessionSurface(agent, prefs, desktopAvailable);
                const desktop = primarySurface === 'desktop';
                const canAlt = desktop ? agent.terminal : (desktopAvailable && agent.desktop);
                return (
                  <div className="stm-agent" key={agent.id} role="none">
                    <button type="button" role="menuitem" data-menu-row className="stm-row"
                      onClick={() => openAgent(agent, primarySurface)}>
                      <TerminalProfileIcon id={agent.id} />
                      <span className="stm-row-label">{agent.label}</span>
                      {desktop ? <span className="stm-row-meta">桌面对话</span> : agent.desktop ? <span className="stm-row-meta">终端 CLI</span> : <Badge>仅终端</Badge>}
                    </button>
                    {canAlt && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button type="button" role="menuitem" data-menu-row className="stm-row-action"
                            aria-label={desktop ? `在终端中打开 ${agent.label} CLI` : `以桌面对话打开 ${agent.label}`}
                            onClick={() => openAgent(agent, desktop ? 'terminal' : 'desktop')}>
                            {desktop ? <SquareTerminal size={14} aria-hidden="true" /> : <MessagesSquare size={14} aria-hidden="true" />}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="right">{desktop ? '以终端 CLI 打开' : '以桌面对话打开'}</TooltipContent>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
              {showHistory && (
                <button type="button" role="menuitem" data-menu-row className="stm-row"
                  onClick={() => { setMenuOpen(false); onOpenHistory?.(); }}>
                  <History size={14} aria-hidden="true" />
                  <span className="stm-row-label">从历史打开 Codex 会话…</span>
                </button>
              )}
              {shells.length > 0 && <div className="stm-section" role="presentation">本地 Shell</div>}
              {shells.map((shell) => (
                <button type="button" role="menuitem" data-menu-row className="stm-row" key={shell.id}
                  onClick={() => handleCreate('terminal', { localCliId: 'shell', shellId: shell.id, title: shell.label })}>
                  <TerminalProfileIcon id={shell.id} />
                  <span className="stm-row-label">{shell.label}</span>
                  <span className="stm-row-meta is-mono">{shell.command}</span>
                </button>
              ))}
              {!catalog.loaded && <div className="stm-hint" role="status">正在检测本机 Agent 和 Shell…</div>}
              {catalog.loaded && nothing && <div className="stm-hint">{query ? '没有匹配的 Agent 或 Shell' : '未检测到可用的 Agent 或 Shell'}</div>}
              {catalog.error && <div className="stm-hint is-error" role="alert">{catalog.error}</div>}
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );
}
