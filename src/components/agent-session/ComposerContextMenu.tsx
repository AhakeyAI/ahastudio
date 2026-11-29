import { useCallback, useRef, useState } from 'react';
import { AtSign, Folder, Image, Paperclip, Plus, Sparkles, SquareTerminal } from 'lucide-react';
import { ComposerPopover } from './ComposerPopover';

export interface ComposerContextMenuProps {
  imagesAllowed: boolean;
  canPickFolder: boolean;
  canSkills: boolean;
  canSlash: boolean;
  onPickImages: () => void;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onInsertTrigger: (sigil: '@' | '$' | '/') => void;
}

/** Compact categorized menu for adding images, files, folders, mentions, skills, and commands. */
export function ComposerContextMenu({
  imagesAllowed,
  canPickFolder,
  canSkills,
  canSlash,
  onPickImages,
  onPickFiles,
  onPickFolder,
  onInsertTrigger,
}: ComposerContextMenuProps) {
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);

  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = listRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]');
    if (!items || items.length === 0) return;
    const index = [...items].indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = index < 0 ? 0 : (index + step + items.length) % items.length;
      items[next]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <ComposerPopover
      open={open}
      onClose={close}
      className="asv-context-pop"
      trigger={(
        <button
          type="button"
          className={`asv-tool-btn is-icon${open ? ' is-open' : ''}`}
          aria-label="添加上下文"
          aria-haspopup="menu"
          aria-expanded={open}
          title="添加图片、文件、文件夹或引用（也可粘贴或拖入）"
          onClick={() => setOpen((value) => !value)}
        >
          <Plus size={15} />
        </button>
      )}
    >
      <div className="asv-pop-heading">添加上下文</div>
      <div ref={listRef} className="asv-context-list" role="menu" aria-label="添加上下文" onKeyDown={handleKeyDown}>
        <button
          type="button"
          role="menuitem"
          className="asv-context-row"
          title={imagesAllowed ? '上传图片（PNG / JPG / GIF / WebP）' : '当前模型不支持看图，图片将作为文件附加'}
          onClick={() => choose(onPickImages)}
        >
          <Image size={15} aria-hidden="true" />
          <span>图片</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="asv-context-row"
          onClick={() => choose(onPickFiles)}
        >
          <Paperclip size={15} aria-hidden="true" />
          <span>文件</span>
        </button>
        {canPickFolder && (
          <button
            type="button"
            role="menuitem"
            className="asv-context-row"
            onClick={() => choose(onPickFolder)}
          >
            <Folder size={15} aria-hidden="true" />
            <span>文件夹</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className="asv-context-row"
          onClick={() => choose(() => onInsertTrigger('@'))}
        >
          <AtSign size={15} aria-hidden="true" />
          <span>引用文件</span>
          <kbd className="asv-context-key">@</kbd>
        </button>
        {canSkills && (
          <button
            type="button"
            role="menuitem"
            className="asv-context-row"
            onClick={() => choose(() => onInsertTrigger('$'))}
          >
            <Sparkles size={15} aria-hidden="true" />
            <span>技能</span>
            <kbd className="asv-context-key">$</kbd>
          </button>
        )}
        {canSlash && (
          <button
            type="button"
            role="menuitem"
            className="asv-context-row"
            onClick={() => choose(() => onInsertTrigger('/'))}
          >
            <SquareTerminal size={15} aria-hidden="true" />
            <span>快捷命令</span>
            <kbd className="asv-context-key">/</kbd>
          </button>
        )}
      </div>
    </ComposerPopover>
  );
}
