// OS folder drag-and-drop wrapper for the sidebar.
// Portal filtering and global dragend cleanup adapted from T3 Code
// (apps/web/src/components/sidebar/SidebarFolderDrop.tsx & Sidebar.logic.ts, MIT,
// Copyright (c) 2026 T3 Tools Inc.).

import { useEffect, useState, type DragEvent, type ReactNode } from 'react';
import { FolderPlus } from 'lucide-react';
import { toast } from '../../lib/toast';

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function isSidebarFileDrag(event: DragEvent<HTMLElement>): boolean {
  return (
    Array.from(event.dataTransfer?.types ?? []).includes('Files') &&
    event.currentTarget.contains(event.target as Node)
  );
}

export function SidebarFolderDrop({
  onFolderAdded,
  children,
}: {
  onFolderAdded: (path: string) => void;
  children: ReactNode;
}) {
  const [dropActive, setDropActive] = useState(false);

  // Escape or a drop outside the window never sends dragleave to the last entered target.
  useEffect(() => {
    if (!dropActive) return;
    const clear = () => setDropActive(false);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, [dropActive]);

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!isSidebarFileDrag(event)) return;
    if (event.defaultPrevented) {
      if (dropActive) setDropActive(false);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dropActive) setDropActive(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!isSidebarFileDrag(event)) return;
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDropActive(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!isSidebarFileDrag(event)) return;
    if (event.defaultPrevented) {
      setDropActive(false);
      return;
    }
    event.preventDefault();
    setDropActive(false);
    const api = window.vibeMeet;
    const entries = Array.from(event.dataTransfer.items ?? []).map((item, index) => ({
      directory: item.webkitGetAsEntry?.()?.isDirectory ?? null,
      file: item.getAsFile() ?? event.dataTransfer.files[index] ?? null,
    }));
    const folders = entries.filter((entry) => entry.directory !== false && entry.file);
    if (!folders.length) {
      toast.info('请拖入文件夹');
      return;
    }
    if (!api?.getPathForFile || !api.addDroppedFolder) {
      toast.error('当前环境不支持拖入文件夹');
      return;
    }
    void (async () => {
      let added = 0;
      for (const entry of folders) {
        const path = entry.file ? api.getPathForFile!(entry.file) : null;
        if (!path) continue;
        const res = await api.addDroppedFolder!(path);
        if (res.ok) {
          onFolderAdded(res.path);
          added += 1;
        } else if (res.reason === 'not-directory') {
          toast.info('请拖入文件夹');
        } else if (res.reason !== 'cancelled') {
          toast.error(`无法添加 ${folderName(path)}`);
        }
      }
      if (added > 1) toast.success(`已添加 ${added} 个项目文件夹`);
    })();
  };

  return (
    <div
      className="sb-drop-host"
      data-drop-active={dropActive || undefined}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {children}
      {dropActive && (
        <div className="sidebar-drop-zone" aria-hidden="true">
          <FolderPlus size={18} />
          <span>松开以添加项目文件夹</span>
        </div>
      )}
    </div>
  );
}
