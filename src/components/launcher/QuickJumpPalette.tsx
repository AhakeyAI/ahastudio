// QuickJumpPalette — Ctrl/Cmd+K switcher for Workstreams, project folders, open tabs and commands.
// Built on cmdk inside the Radix Dialog primitive; grouping and row anatomy adapted from Orca
// src/renderer/src/components/worktree-jump/WorktreeJumpPalette.tsx and worktree-jump-palette-surface.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { Command } from 'cmdk';
import { Activity, FolderOpen, FolderPlus, Globe, Layers, MessageSquarePlus, PanelRight, Rocket, Search } from 'lucide-react';
import { quickJumpWorkstreams } from '../../lib/new-conversation-model';
import { folderName } from '../../lib/session-title';
import type { StageWindow } from '../../lib/stage-window-store';
import type { Workstream } from '../../types';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { StageFileIcon } from '../workspace/StageFileIcon';
import { Badge, Dialog, DialogContent, DialogTitle, ShortcutChip } from '../ui';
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
  onOpenWorkstream: (workstream: Workstream) => void;
  onSelectFolder: (path: string) => void;
  onSelectTab: (id: string) => void;
  onNewWorkstream: () => void;
  onNewSession: () => void;
  onAddFolder: () => void;
  onToggleRightPanel: () => void;
  onQuickStart?: () => void;
}

function TabIcon({ win }: { win: StageWindow }) {
  if (win.type === 'activity') return <Activity size={14} aria-hidden="true" />;
  if (win.type === 'browser') return <Globe size={14} aria-hidden="true" />;
  if (win.type === 'file') return <StageFileIcon win={win} />;
  return <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={14} />;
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
  onOpenWorkstream,
  onSelectFolder,
  onSelectTab,
  onNewWorkstream,
  onNewSession,
  onAddFolder,
  onToggleRightPanel,
  onQuickStart,
}: QuickJumpPaletteProps) {
  const run = (action: () => void) => () => {
    onOpenChange(false);
    action();
  };
  const visibleWorkstreams = quickJumpWorkstreams(workstreams);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent size="md" className="qjp" showCloseButton={false} aria-describedby={undefined}>
          <DialogTitle className="qjp-sr">快速跳转</DialogTitle>
          <Command label="快速跳转" loop className="qjp-command">
            <div className="qjp-input">
              <Search size={15} aria-hidden="true" />
              <Command.Input autoFocus placeholder="搜索 Workstream、项目、标签页或命令…" />
            </div>
            <Command.List className="qjp-list">
              <Command.Empty className="qjp-empty">没有匹配的结果</Command.Empty>
              {visibleWorkstreams.length > 0 && (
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
                      <span className="qjp-item-meta">{ws.repos.length} 个仓库</span>
                      {ws.id === activeWorkstreamId && <Badge tone="accent">当前</Badge>}
                      <span className="qjp-item-hint">进入编排对话</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              {tabs.length > 0 && (
                <Command.Group heading="已打开的标签页">
                  {tabs.map((win) => {
                    const folder = tabFolder(win);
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
                        {folder && <span className="qjp-item-meta">{folderName(folder)}</span>}
                        {win.id === activeTabId && <Badge>当前</Badge>}
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              )}
              {folders.length > 0 && (
                <Command.Group heading="项目目录">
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
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading="命令">
                <Command.Item value="command:new-workstream" keywords={['新建编排', 'workstream', 'orchestrator']} onSelect={run(onNewWorkstream)} className="qjp-item">
                  <Layers size={14} aria-hidden="true" />
                  <span className="qjp-item-label">新建 Workstream 编排</span>
                </Command.Item>
                <Command.Item value="command:new-session" keywords={['新建单聊', '新建对话', 'agent', 'session']} onSelect={run(onNewSession)} className="qjp-item">
                  <MessageSquarePlus size={14} aria-hidden="true" />
                  <span className="qjp-item-label">新建单 Agent 对话</span>
                </Command.Item>
                <Command.Item value="command:add-folder" keywords={['添加目录', '项目', 'folder']} onSelect={run(onAddFolder)} className="qjp-item">
                  <FolderPlus size={14} aria-hidden="true" />
                  <span className="qjp-item-label">添加项目目录</span>
                </Command.Item>
                <Command.Item value="command:right-panel" keywords={['切换右侧面板', 'git', '文件', 'changes']} onSelect={run(onToggleRightPanel)} className="qjp-item">
                  <PanelRight size={14} aria-hidden="true" />
                  <span className="qjp-item-label">切换右侧面板</span>
                  <ShortcutChip keys={['Ctrl', 'Shift', 'G']} />
                </Command.Item>
                {onQuickStart && (
                  <Command.Item value="command:quick-start" keywords={['快速开始', '引导', '检测', 'onboarding', 'welcome']} onSelect={run(onQuickStart)} className="qjp-item">
                    <Rocket size={14} aria-hidden="true" />
                    <span className="qjp-item-label">快速开始</span>
                    <span className="qjp-item-meta">检查本机工具，选择项目后开始</span>
                  </Command.Item>
                )}
              </Command.Group>
            </Command.List>
          </Command>
        </DialogContent>
      )}
    </Dialog>
  );
}
