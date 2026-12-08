import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { LauncherAgent } from '../../lib/launcher-catalog';
import { DRIVER_LABELS } from '../../lib/session-capabilities';
import type { AgentDriverId } from '../../types';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { Popover, PopoverContent, PopoverTrigger } from '../ui';
import { AgentLaunchPicker } from './AgentLaunchPicker';
import './launcher.css';

/**
 * Agent chip on a new, still empty desktop conversation: picking another agent replaces the
 * conversation before its first turn, keeping the tab and the draft.
 */
export function EmptySessionAgentSwitcher({ provider, busy, onSwitch }: {
  provider: AgentDriverId;
  busy: boolean;
  onSwitch: (agent: LauncherAgent) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="esas-trigger" disabled={busy} aria-label={`当前 Agent：${DRIVER_LABELS[provider]}，点击更换`}>
          <TerminalProfileIcon id={provider} size={14} />
          <span>{busy ? '正在切换…' : DRIVER_LABELS[provider]}</span>
          <span className="esas-hint">换一个 Agent</span>
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent flush align="center" sideOffset={6} className="esas-popover">
        <AgentLaunchPicker
          mode="session"
          desktopOnly
          autoFocus
          exclude={[provider]}
          ariaLabel="换成另一个 Agent"
          onSelect={(agent) => {
            setOpen(false);
            onSwitch(agent);
          }}
          className="esas-picker"
        />
      </PopoverContent>
    </Popover>
  );
}
