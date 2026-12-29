// QuickJumpPalette — Ctrl/Cmd+K switcher: conversations, past records, pages, settings and actions,
// filtered by category tabs (Tab cycles them) and a time range.
// Built on cmdk inside the Radix Dialog primitive; grouping and row anatomy adapted from Orca
// src/renderer/src/components/worktree-jump/WorktreeJumpPalette.tsx and worktree-jump-palette-surface.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { useEffect, useState } from 'react';
import { Command } from 'cmdk';
import { Activity, FolderOpen, FolderPlus, GitPullRequest, Globe, History, Inbox, Layers, MessageSquarePlus, PanelLeft, PanelRight, Rocket, Search, Settings, SquareTerminal } from 'lucide-react';
import { agentSessionClient } from '../../lib/agent-session-client';
import { quickJumpWorkstreams } from '../../lib/new-conversation-model';
import {
  QUICK_JUMP_CATEGORIES,
  QUICK_JUMP_RANGES,
  QUICK_JUMP_RANGE_KEY,
  nextQuickJumpCategory,
  readQuickJumpRange,
  showsQuickJumpCategory,
  withinQuickJumpRange,
  type QuickJumpCategory,
  type QuickJumpRange,
} from '../../lib/quick-jump-model';
import { folderName } from '../../lib/session-title';
import { stageWindowStore, type StageWindow } from '../../lib/stage-window-store';
import { formatRelativeTime } from '../../lib/workstream-ui-model';
import type { AgentSessionInfo, CodexThreadSummary, SettingsSection, Workstream } from '../../types';
import { SETTINGS_SECTIONS } from '../../lib/settings-sections';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { StageFileIcon } from '../workspace/StageFileIcon';
import { Dialog, DialogContent, DialogTitle, Segmented, ShortcutChip } from '../ui';
import './launcher.css';

export interface QuickJumpPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workstreams: readonly Workstream[];
  activeWorkstreamId: string | null;
  folders: readonly string[];
  tabs: readonly StageWindow[];
  activeTabId: string | null;
  tabFolder: (win: StageWindow) => string | undefined;
  /** Conversations, for their creation time (the footer's time range). */
  sessions?: readonly AgentSessionInfo[];
  /** Folder whose past conversations fill the 「记录」 group. */
  historyCwd?: string;
  onOpenWorkstream: (workstream: Workstream) => void;
  onSelectFolder: (path: string) => void;
  onSelectTab: (id: string) => void;
  onNewWorkstream: () => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  onAddFolder: () => void;
  onToggleRightPanel: () => void;
  onToggleSidebar?: () => void;
  onToggleActivity?: () => void;
  onToggleCodeReview?: () => void;
  onOpenSettings?: (section: SettingsSection) => void;
  onQuickStart?: () => void;
  onNotify?: (message: string) => void;
}

function TabIcon({ win }: { win: StageWindow }) {
  if (win.type === 'activity') return <Activity size={14} aria-hidden="true" />;
  if (win.type === 'browser') return <Globe size={14} aria-hidden="true" />;
  if (win.type === 'file') return <StageFileIcon win={win} />;
  return <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={14} />;
}

/** Trailing ↵ chip, visible only on the selected row. */
function EnterHint() {
  return <kbd className="aha-ui-shortcut qjp-item-enter" aria-hidden="true">↵</kbd>;
}

export function QuickJumpPalette({
  open,
  onOpenChange,
  workstreams,
  activeWorkstreamId,
  folders,
  tabs,
  activeTabId,
  tabFolder,
  sessions = [],
  historyCwd,
  onOpenWorkstream,
  onSelectFolder,
  onSelectTab,
  onNewWorkstream,
  onNewSession,
  onOpenTerminal,
  onAddFolder,
  onToggleRightPanel,
  onToggleSidebar,
  onToggleActivity,
  onToggleCodeReview,
  onOpenSettings,
  onQuickStart,
  onNotify,
}: QuickJumpPaletteProps) {
  const [category, setCategory] = useState<QuickJumpCategory>('all');
  const [range, setRange] = useState<QuickJumpRange>(() => readQuickJumpRange(localStorage));
  const [threads, setThreads] = useState<CodexThreadSummary[]>([]);
  const now = Date.now();

  useEffect(() => {
    if (open) setCategory('all');
  }, [open]);

  // Past conversations of the current folder, for the 「记录」 group.
  useEffect(() => {
    const api = window.vibeMeet?.agentSessions;
    if (!open || !historyCwd || !api?.history) {
      setThreads([]);
      return;
    }
    let live = true;
    void api.history({ cwd: historyCwd }).then((res) => {
      if (live && res.ok) setThreads(res.threads);
    }).catch(() => {});
    return () => { live = false; };
  }, [open, historyCwd]);

  const run = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };
  const changeRange = (next: QuickJumpRange) => {
    localStorage.setItem(QUICK_JUMP_RANGE_KEY, next);
    setRange(next);
  };
  const openThread = async (thread: CodexThreadSummary) => {
    const res = await agentSessionClient.openHistory(thread.id);
    if (!res.ok) return onNotify?.(res.error);
    // Switches to the session's tab when it is already open.
    await stageWindowStore.createWindow('agent-session', {
      workerId: res.session.id, cwd: res.session.cwd, localCliId: 'codex', title: res.session.title || 'Codex 会话',
    });
  };

  const shows = (group: Exclude<QuickJumpCategory, 'all'>) => showsQuickJumpCategory(category, group);
  const visibleWorkstreams = quickJumpWorkstreams(workstreams);
  const sessionTime = (win: StageWindow) => (win.workerId ? sessions.find((item) => item.id === win.workerId)?.createdAt : null);
  const openIds = new Set(sessions.map((item) => item.providerSessionId).filter(Boolean));
  const visibleTabs = tabs.filter((win) => win.id === activeTabId || withinQuickJumpRange(sessionTime(win), range, now));
  const visibleThreads = threads.filter((thread) => !openIds.has(thread.id) && withinQuickJumpRange(thread.updatedAt, range, now));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent size="md" className="qjp" showCloseButton={false} aria-describedby={undefined}>
          <DialogTitle className="qjp-sr">快速跳转</DialogTitle>
          <Command
            label="快速跳转"
            loop
            className="qjp-command"
            onKeyDown={(event) => {
              if (event.key !== 'Tab' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              setCategory((current) => nextQuickJumpCategory(current, event.shiftKey ? -1 : 1));
            }}
          >
            <div className="qjp-input">
              <Search size={15} aria-hidden="true" />
              <Command.Input autoFocus placeholder="搜索会话、记录、页面、设置或操作…" />
              <kbd className="aha-ui-shortcut qjp-esc" aria-hidden="true">esc</kbd>
            </div>
            <div className="qjp-tabs" role="tablist" aria-label="结果分类">
              {QUICK_JUMP_CATEGORIES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  tabIndex={-1}
                  aria-selected={category === item.id}
                  className="qjp-tab"
                  onClick={() => setCategory(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <Command.List className="qjp-list">
              <Command.Empty className="qjp-empty">没有匹配的结果</Command.Empty>
              {shows('sessions') && visibleWorkstreams.length > 0 && (
                <Command.Group heading="Workstream">
                  {visibleWorkstreams.map((ws) => (
                    <Command.Item
                      key={ws.id}
                      value={`workstream:${ws.id}`}
                      keywords={[ws.title, ws.goal, ...ws.repos.map((repo) => repo.label)]}
                      onSelect={run(() => onOpenWorkstream(ws))}
                      className="qjp-item"
                    >
                      <Layers size={14} aria-hidden="true" />
                      <span className="qjp-item-label">{ws.title}</span>
                      <span className="qjp-item-meta">{ws.repos.length} 个仓库{ws.id === activeWorkstreamId ? ' · 当前' : ''}</span>
                      <EnterHint />
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              {shows('sessions') && visibleTabs.length > 0 && (
                <Command.Group heading="最近会话">
                  {visibleTabs.map((win) => {
                    const folder = tabFolder(win);
                    const age = formatRelativeTime(sessionTime(win), now);
                    return (
                      <Command.Item
                        key={win.id}
                        value={`tab:${win.id}`}
                        keywords={[win.title, folder ? folderName(folder) : '']}
                        onSelect={run(() => onSelectTab(win.id))}
                        className="qjp-item"
                      >
                        <TabIcon win={win} />
                        <span className="qjp-item-label">{win.title}</span>
                        <span className="qjp-item-meta">{[folder ? folderName(folder) : '', win.id === activeTabId ? '当前' : ''].filter(Boolean).join(' · ')}</span>
                        {age && <span className="qjp-item-age tnum">{age}</span>}
                        <EnterHint />
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              )}
              {shows('records') && visibleThreads.length > 0 && (
                <Command.Group heading="历史记录">
                  {visibleThreads.map((thread) => (
                    <Command.Item
                      key={thread.id}
                      value={`record:${thread.id}`}
                      keywords={[thread.title, thread.preview]}
                      onSelect={run(() => void openThread(thread))}
                      className="qjp-item"
                    >
                      <History size={14} aria-hidden="true" />
                      <span className="qjp-item-label">{thread.title || thread.preview || '未命名会话'}</span>
                      <span className="qjp-item-meta">{folderName(thread.cwd)}</span>
                      <span className="qjp-item-age tnum">{formatRelativeTime(thread.updatedAt, now)}</span>
                      <EnterHint />
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              {shows('pages') && (
                <Command.Group heading="页面">
                  {folders.map((path) => (
                    <Command.Item
                      key={path}
                      value={`folder:${path}`}
                      keywords={[folderName(path), path]}
                      onSelect={run(() => onSelectFolder(path))}
                      className="qjp-item"
                    >
                      <FolderOpen size={14} aria-hidden="true" />
                      <span className="qjp-item-label">{folderName(path)}</span>
                      <span className="qjp-item-meta is-path">{path}</span>
                      <EnterHint />
                    </Command.Item>
                  ))}
                  {onToggleActivity && (
                    <Command.Item value="page:activity" keywords={['活动中心', '待办', 'activity', 'inbox']} onSelect={run(onToggleActivity)} className="qjp-item">
                      <Inbox size={14} aria-hidden="true" />
                      <span className="qjp-item-label">活动中心</span>
                      <span className="qjp-item-meta">等你处理的授权、提问和结果</span>
                      <ShortcutChip keys={['Ctrl', 'Shift', 'A']} />
                    </Command.Item>
                  )}
                  {onToggleCodeReview && (
                    <Command.Item value="page:code-review" keywords={['代码审查', 'pr', 'pull request', 'github', 'review']} onSelect={run(onToggleCodeReview)} className="qjp-item">
                      <GitPullRequest size={14} aria-hidden="true" />
                      <span className="qjp-item-label">代码审查</span>
                      <span className="qjp-item-meta">浏览 GitHub 上的 PR 和改动</span>
                      <ShortcutChip keys={['Ctrl', 'Shift', 'R']} />
                    </Command.Item>
                  )}
                  {onQuickStart && (
                    <Command.Item value="command:quick-start" keywords={['快速开始', '引导', '检测', 'onboarding', 'welcome']} onSelect={run(onQuickStart)} className="qjp-item">
                      <Rocket size={14} aria-hidden="true" />
                      <span className="qjp-item-label">快速开始</span>
                      <span className="qjp-item-meta">检查本机工具，选择项目后开始</span>
                      <EnterHint />
                    </Command.Item>
                  )}
                </Command.Group>
              )}
              {shows('settings') && onOpenSettings && (
                <Command.Group heading="设置">
                  {SETTINGS_SECTIONS.map((section) => (
                    <Command.Item
                      key={section.id}
                      value={`settings:${section.id}`}
                      keywords={['设置', 'settings', section.label, ...section.keywords]}
                      onSelect={run(() => onOpenSettings(section.id))}
                      className="qjp-item"
                    >
                      <Settings size={14} aria-hidden="true" />
                      <span className="qjp-item-label">{section.label}</span>
                      <EnterHint />
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              {shows('actions') && (
                <Command.Group heading="操作">
                  <Command.Item value="command:new-session" keywords={['新建单聊', '新建会话', 'agent', 'session']} onSelect={run(onNewSession)} className="qjp-item">
                    <MessageSquarePlus size={14} aria-hidden="true" />
                    <span className="qjp-item-label">新建对话</span>
                    <ShortcutChip keys={['Mod', 'N']} />
                  </Command.Item>
                  <Command.Item value="command:new-workstream" keywords={['新建编排', '模板', 'workstream', 'orchestrator']} onSelect={run(onNewWorkstream)} className="qjp-item">
                    <Layers size={14} aria-hidden="true" />
                    <span className="qjp-item-label">新建 Workstream</span>
                    <EnterHint />
                  </Command.Item>
                  <Command.Item value="command:open-terminal" keywords={['终端', 'shell', 'terminal']} onSelect={run(onOpenTerminal)} className="qjp-item">
                    <SquareTerminal size={14} aria-hidden="true" />
                    <span className="qjp-item-label">打开终端</span>
                    <EnterHint />
                  </Command.Item>
                  <Command.Item value="command:add-folder" keywords={['添加目录', '项目', 'folder']} onSelect={run(onAddFolder)} className="qjp-item">
                    <FolderPlus size={14} aria-hidden="true" />
                    <span className="qjp-item-label">添加项目目录</span>
                    <EnterHint />
                  </Command.Item>
                  <Command.Item value="command:right-panel" keywords={['切换右侧面板', 'git', '文件', 'changes']} onSelect={run(onToggleRightPanel)} className="qjp-item">
                    <PanelRight size={14} aria-hidden="true" />
                    <span className="qjp-item-label">切换右侧面板</span>
                    <ShortcutChip keys={['Ctrl', 'Shift', 'G']} />
                  </Command.Item>
                  {onToggleSidebar && (
                    <Command.Item value="command:sidebar" keywords={['切换侧栏', '收起侧栏', 'sidebar']} onSelect={run(onToggleSidebar)} className="qjp-item">
                      <PanelLeft size={14} aria-hidden="true" />
                      <span className="qjp-item-label">切换左侧栏</span>
                      <ShortcutChip keys={['Mod', 'B']} />
                    </Command.Item>
                  )}
                </Command.Group>
              )}
            </Command.List>
            <div className="qjp-footer">
              <Segmented size="sm" aria-label="时间范围" value={range} options={QUICK_JUMP_RANGES} onValueChange={changeRange} />
              <span className="qjp-legend" aria-hidden="true">
                <span><kbd>↑↓</kbd>移动</span>
                <span><kbd>↵</kbd>选择</span>
                <span><kbd>tab</kbd>筛选</span>
                <span><kbd>esc</kbd>关闭</span>
              </span>
            </div>
          </Command>
        </DialogContent>
      )}
    </Dialog>
  );
}
