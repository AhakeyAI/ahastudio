import type { ComponentType, ReactNode } from 'react';
import { Copy, FolderMinus, Link2, MessageSquare, Pin, PinOff, SquareTerminal, Unlink2, Users } from 'lucide-react';
import type { LauncherAgent } from '../../lib/launcher-catalog';
import type { ProjectBindAction } from '../../lib/sidebar-layout';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../ui';

export interface ProjectMenuModel {
  defaultAgent: LauncherAgent | null;
  /** Agents that can launch here, for the 「选择 Agent」 submenu. */
  agents: readonly LauncherAgent[];
  bind: ProjectBindAction;
  pinned?: boolean;
  onTogglePin?: () => void;
  onQuickChat: (agent: LauncherAgent) => void;
  onOpenTerminal: () => void;
  onBind: () => void;
  onUnbind: () => void;
  onCopyPath: () => void;
  onForget: () => void;
}

interface MenuKit {
  Item: ComponentType<{ onSelect?: (event: Event) => void; disabled?: boolean; variant?: 'default' | 'destructive'; children?: ReactNode }>;
  Separator: ComponentType<object>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ children?: ReactNode; disabled?: boolean }>;
  SubContent: ComponentType<{ children?: ReactNode }>;
}

const DROPDOWN_KIT: MenuKit = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
};

const CONTEXT_KIT: MenuKit = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
};

function ProjectMenuItems({ kit, model }: { kit: MenuKit; model: ProjectMenuModel }) {
  const { Item, Separator, Sub, SubTrigger, SubContent } = kit;
  const { defaultAgent } = model;
  return (
    <>
      <Item disabled={!defaultAgent} onSelect={() => { if (defaultAgent) model.onQuickChat(defaultAgent); }}>
        <MessageSquare size={14} aria-hidden="true" />
        快速对话{defaultAgent ? `（${defaultAgent.label}）` : ''}
      </Item>
      <Sub>
        <SubTrigger disabled={!model.agents.length}>
          <Users size={14} aria-hidden="true" />
          选择 Agent 对话
        </SubTrigger>
        <SubContent>
          {model.agents.map((agent) => (
            <Item key={agent.id} onSelect={() => model.onQuickChat(agent)}>
              <TerminalProfileIcon id={agent.id} size={14} />
              {agent.label}
              {!agent.desktop && <span className="aha-ui-menu-shortcut">终端</span>}
            </Item>
          ))}
        </SubContent>
      </Sub>
      <Item onSelect={model.onOpenTerminal}>
        <SquareTerminal size={14} aria-hidden="true" />
        在此打开终端
      </Item>
      {model.bind && <Separator />}
      {model.bind?.kind === 'bind' && (
        <Item onSelect={model.onBind}>
          <Link2 size={14} aria-hidden="true" />
          绑定到「{model.bind.title}」
        </Item>
      )}
      {model.bind?.kind === 'unbind' && (
        <Item onSelect={model.onUnbind}>
          <Unlink2 size={14} aria-hidden="true" />
          从「{model.bind.title}」解绑
        </Item>
      )}
      <Separator />
      {model.onTogglePin && (
        <Item onSelect={model.onTogglePin}>
          {model.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
          {model.pinned ? '取消置顶项目' : '置顶项目'}
        </Item>
      )}
      <Item onSelect={model.onCopyPath}>
        <Copy size={14} aria-hidden="true" />
        复制路径
      </Item>
      <Item variant="destructive" onSelect={model.onForget}>
        <FolderMinus size={14} aria-hidden="true" />
        从列表移除
      </Item>
    </>
  );
}

export function ProjectDropdownItems({ model }: { model: ProjectMenuModel }) {
  return <ProjectMenuItems kit={DROPDOWN_KIT} model={model} />;
}

export function ProjectContextItems({ model }: { model: ProjectMenuModel }) {
  return <ProjectMenuItems kit={CONTEXT_KIT} model={model} />;
}
