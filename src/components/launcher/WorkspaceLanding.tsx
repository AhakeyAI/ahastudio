// WorkspaceLanding — what the workspace shows when the folder has no open tab. Layout (brand,
// stacked primary actions, shortcut list) adapted from Orca
// src/renderer/src/components/onboarding/landing/Landing.tsx and landing-layout.tsx
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import type { ReactNode } from 'react';
import { ArrowRight, FolderPlus, Layers, MessageSquarePlus, SquareTerminal } from 'lucide-react';
import { Button, ShortcutChip } from '../ui';
import './launcher.css';

export interface WorkspaceLandingProps {
  /** Selected project folder name, if any. */
  folder: string | null;
  /** The active Workstream when its Orchestrator can be opened (not read-only). */
  workstream: { title: string } | null;
  busy?: boolean;
  onEnterOrchestrator: () => void;
  onNewWorkstream: () => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  onAddFolder: () => void;
  /** Reopens the quick start; absent where there is none. */
  onQuickStart?: () => void;
  /** First-run setup never finished: offer to continue it instead of a plain link. */
  setupPending?: boolean;
}

function LandingAction({ icon, title, detail, shortcut, onClick }: {
  icon: ReactNode;
  title: string;
  detail: string;
  shortcut?: readonly string[];
  onClick: () => void;
}) {
  return (
    <button type="button" className="wl-action" onClick={onClick}>
      <span className="wl-action-icon" aria-hidden="true">{icon}</span>
      <span className="wl-action-text">
        <span className="wl-action-title">{title}</span>
        <span className="wl-action-detail">{detail}</span>
      </span>
      {shortcut && <ShortcutChip keys={shortcut} />}
    </button>
  );
}

const SHORTCUTS: Array<{ keys: readonly string[]; label: string }> = [
  { keys: ['Mod', 'N'], label: '新建对话' },
  { keys: ['Mod', 'K'], label: '快速跳转' },
  { keys: ['Ctrl', 'Shift', 'G'], label: 'Git 与文件面板' },
];

export function WorkspaceLanding({
  folder,
  workstream,
  busy = false,
  onEnterOrchestrator,
  onNewWorkstream,
  onNewSession,
  onOpenTerminal,
  onAddFolder,
  onQuickStart,
  setupPending = false,
}: WorkspaceLandingProps) {
  return (
    <div className="wl" role="region" aria-label="开始工作">
      <div className="wl-inner">
        <div className="wl-brand">
          <span className="wl-brand-mark" aria-hidden="true"><Layers size={20} /></span>
          <h1 className="wl-title">{folder ? <>在 <span className="wl-folder">{folder}</span> 开始工作</> : '开始工作'}</h1>
          <p className="wl-subtitle">直接和一个 Agent 对话，或者用 Workstream 让多个 Agent 分工。</p>
        </div>

        {workstream && (
          <Button className="wl-primary" disabled={busy} onClick={onEnterOrchestrator}>
            <span className="wl-primary-text">进入当前编排对话</span>
            <span className="wl-primary-meta">{workstream.title}</span>
            <ArrowRight size={15} aria-hidden="true" />
          </Button>
        )}

        <div className="wl-actions">
          <LandingAction
            icon={<MessageSquarePlus size={16} />}
            title="新建对话"
            detail="用默认 Agent 直接开始"
            onClick={onNewSession}
          />
          <LandingAction
            icon={<Layers size={16} />}
            title="新建 Workstream"
            detail="按工作类型选模板，由协调者拆分任务"
            onClick={onNewWorkstream}
          />
          <LandingAction
            icon={<SquareTerminal size={16} />}
            title="打开终端"
            detail="在当前文件夹打开本地 Shell"
            onClick={onOpenTerminal}
          />
          <LandingAction
            icon={<FolderPlus size={16} />}
            title="添加项目目录"
            detail="加入左侧项目列表"
            onClick={onAddFolder}
          />
        </div>

        {onQuickStart && (
          <p className="wl-quick-start">
            <span>{setupPending ? '还没有完成首次设置。' : '想重新检查本机工具或换个起点？'}</span>
            <button type="button" className="wl-link" onClick={onQuickStart}>
              {setupPending ? '继续设置' : '打开快速开始'}
            </button>
          </p>
        )}

        <ul className="wl-shortcuts" aria-label="快捷键">
          {SHORTCUTS.map((item) => (
            <li key={item.label}>
              <span>{item.label}</span>
              <ShortcutChip keys={item.keys} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
