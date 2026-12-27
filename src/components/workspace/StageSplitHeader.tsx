import { ArrowLeftRight, ChevronDown, Columns2, MessagesSquare, Rows2, SquareTerminal, Terminal, X } from 'lucide-react';
import type { StageWindow } from '../../lib/stage-window-store';
import type { StageSplitDirection } from '../../lib/stage-split-model';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui';
import { StageFileIcon } from './StageFileIcon';
import { TipButton } from './TipButton';

/** Tab icon of a stage window, matching the tab bar. */
export function StageWindowIcon({ win, size = 14 }: { win: StageWindow; size?: number }) {
  if (win.type === 'file' || win.type === 'artifact') return <StageFileIcon win={win} size={size} />;
  if (win.localCliId) return <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={size} />;
  return win.type === 'agent-session' ? <MessagesSquare size={size} aria-hidden="true" /> : <Terminal size={size} aria-hidden="true" />;
}

/**
 * Compact bar above the secondary split pane: which tab it shows (and a switcher to any other open
 * tab here), swap, stack / side-by-side, and close. Closing only ends the split; the tab stays open.
 */
export function StageSplitHeader({
  win,
  primaryId,
  candidates,
  direction,
  stacked,
  onPick,
  onNewTerminal,
  onSwap,
  onToggleDirection,
  onClose,
}: {
  win: StageWindow;
  primaryId: string | null;
  /** Tabs the secondary pane may show (the current folder / Workstream). */
  candidates: readonly StageWindow[];
  /** The person's preference. */
  direction: StageSplitDirection;
  /** The panes are stacked right now (preference, or a narrow stage). */
  stacked: boolean;
  onPick: (id: string) => void;
  onNewTerminal: () => void;
  /** Omitted while the primary pane shows something that is not a tab (a center-stage sub-agent). */
  onSwap?: () => void;
  onToggleDirection: () => void;
  onClose: () => void;
}) {
  return (
    <div className="stage-split-header" role="toolbar" aria-label="分屏副窗格">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="stage-split-switcher" aria-label={`副窗格：${win.title}，点击切换`} title="切换副窗格显示的标签页">
            <span className="stage-split-switcher-icon"><StageWindowIcon win={win} /></span>
            <span className="stage-split-switcher-title">{win.title}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="stage-split-menu">
          <DropdownMenuLabel>在副窗格中显示</DropdownMenuLabel>
          {candidates.map((item) => (
            <DropdownMenuItem key={item.id} disabled={item.id === win.id} onSelect={() => onPick(item.id)}>
              <span className="stage-split-menu-icon"><StageWindowIcon win={item} /></span>
              <span className="stage-split-menu-title">{item.title}</span>
              {item.id === primaryId && <span className="stage-split-menu-hint">主窗格</span>}
              {item.id === win.id && <span className="stage-split-menu-hint">当前</span>}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onNewTerminal}>
            <span className="stage-split-menu-icon"><SquareTerminal size={14} aria-hidden="true" /></span>
            <span className="stage-split-menu-title">在副窗格中新建终端</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <span className="stage-split-header-spacer" />
      {onSwap && (
        <TipButton label={stacked ? '交换上下窗格' : '交换左右窗格'} onClick={onSwap}>
          <ArrowLeftRight size={13} />
        </TipButton>
      )}
      <TipButton
        label={direction === 'horizontal' ? (stacked ? '改为上下分屏（窗口较窄时已自动上下排列）' : '改为上下分屏') : '改为左右分屏'}
        onClick={onToggleDirection}
      >
        {direction === 'horizontal' ? <Rows2 size={13} /> : <Columns2 size={13} />}
      </TipButton>
      <TipButton label="关闭分屏（标签页保留）" onClick={onClose}>
        <X size={14} />
      </TipButton>
    </div>
  );
}
