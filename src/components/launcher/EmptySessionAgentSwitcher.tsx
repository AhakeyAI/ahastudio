import { createContext, useContext, useState } from 'react';
import { ChevronDown, Folder, FolderPlus, GitBranch, Monitor } from 'lucide-react';
import type { LauncherAgent } from '../../lib/launcher-catalog';
import { DRIVER_LABELS } from '../../lib/session-capabilities';
import type { AgentDriverId } from '../../types';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { folderName } from '../../lib/session-title';
import { useFolderBranches } from '../../hooks/useFolderBranches';
import { projectKey } from '../../lib/sidebar-layout';
import { isSamePath } from '../../lib/git-panel-model';
import { Dialog, DialogContent, DialogTitle, DialogDescription, DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, Popover, PopoverContent, PopoverTrigger } from '../ui';
import { AgentLaunchPicker } from './AgentLaunchPicker';
import './launcher.css';

export const ConversationFolders = createContext<{
  folders: readonly string[];
  pick: (cwd: string) => Promise<string | null>;
  select: (path: string) => void;
} | null>(null);

function FolderChoice({ cwd, busy, onChange }: {
  cwd: string;
  busy: boolean;
  onChange: (path: string) => void;
}) {
  const workspace = useContext(ConversationFolders);
  const branch = useFolderBranches([cwd]).get(projectKey(cwd));
  if (!workspace) return null;
  const browse = async () => {
    const path = await workspace.pick(cwd);
    if (path && !isSamePath(path, cwd)) onChange(path);
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="esas-trigger" disabled={busy} title={cwd} aria-label={`选择工作文件夹，当前为 ${cwd}`}>
            <Folder size={14} /><span>{folderName(cwd)}</span><ChevronDown size={13} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="esas-folders">
          <DropdownMenuItem onSelect={() => void browse()}><FolderPlus size={14} />选择其他文件夹…</DropdownMenuItem>
          {workspace.folders.filter((path) => !isSamePath(path, cwd)).map((path) => (
            <DropdownMenuItem key={path} title={path} onSelect={() => onChange(path)}>
              <Folder size={14} /><span>{folderName(path)}<small>{path}</small></span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {branch && <span className="esas-meta" title={branch}><GitBranch size={14} /><span>{branch}</span></span>}
    </>
  );
}

export function TerminalStart({ agent, initialPath, onLaunch, onClose }: {
  agent: LauncherAgent;
  initialPath: string;
  onLaunch: (path: string) => Promise<void>;
  onClose: () => void;
}) {
  const [cwd, setCwd] = useState(initialPath);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <DialogTitle>在终端中打开 {agent.label}</DialogTitle>
        <DialogDescription>选择工作文件夹后，在终端里输入任务。</DialogDescription>
        <div className="esas-row"><FolderChoice cwd={cwd} busy={busy} onChange={setCwd} /></div>
        <button type="button" className="esas-trigger" disabled={busy} onClick={() => {
          setBusy(true);
          void onLaunch(cwd).finally(() => setBusy(false));
        }}>打开终端</button>
      </DialogContent>
    </Dialog>
  );
}

export function EmptySessionAgentSwitcher({ provider, busy, onSwitch, onTerminal, cwd, onFolder }: {
  provider: AgentDriverId;
  cwd: string;
  onTerminal: (agent: LauncherAgent) => void;
  onFolder: (path: string, select: (path: string) => void) => void;
  busy: boolean;
  onSwitch: (agent: LauncherAgent) => void;
}) {
  const workspace = useContext(ConversationFolders);
  const [open, setOpen] = useState(false);
  return (
    <div className="esas-row">
      <span className="esas-meta"><Monitor size={14} />本机</span>
      {workspace && <FolderChoice cwd={cwd} busy={busy} onChange={(path) => onFolder(path, workspace.select)} />}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className="esas-trigger" disabled={busy} aria-label={`当前 Agent：${DRIVER_LABELS[provider]}，点击更换`}>
            <TerminalProfileIcon id={provider} size={14} />
            <span>{busy ? '正在切换…' : DRIVER_LABELS[provider]}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent flush align="center" sideOffset={6} className="esas-popover">
          <AgentLaunchPicker
            mode="session"
            onLaunchTerminal={(agent) => { setOpen(false); onTerminal(agent); }}
            autoFocus
            value={provider}
            ariaLabel="换成另一个 Agent"
            onSelect={(agent) => {
              setOpen(false);
              if (agent.driverId !== provider) onSwitch(agent);
            }}
            className="esas-picker"
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}
