// Isolated searchable project scope dropdown built on Radix Popover.
// Adapted from T3 Code (apps/web/src/components/sidebar/SidebarProjectScopeMenu.tsx, MIT,
// Copyright (c) 2026 T3 Tools Inc.).

import { useMemo, useState, type MouseEvent } from 'react';
import { Check, FolderPlus, Layers, ListFilter, Pin, Search } from 'lucide-react';
import { normalizeSearchQuery, scoreQueryMatch } from '../../lib/search-ranking';
import { orderProjectFolders, projectKey } from '../../lib/sidebar-layout';
import { projectMonogram } from '../../lib/sidebar-status';
import { Popover, PopoverContent, PopoverTrigger, Tooltip, TooltipContent, TooltipTrigger } from '../ui';

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export interface SidebarProjectScopeMenuProps {
  folders: readonly string[];
  pinnedProjects: ReadonlySet<string>;
  projectOrder: readonly string[];
  projectScopeKeys: readonly string[];
  onSetScopeKeys: (keys: string[]) => void;
  onToggleScopeKey: (path: string) => void;
  onTogglePinProject: (path: string) => void;
  onAddFolder: () => void;
}

export function SidebarProjectScopeMenu({
  folders,
  pinnedProjects,
  projectOrder,
  projectScopeKeys,
  onSetScopeKeys,
  onToggleScopeKey,
  onTogglePinProject,
  onAddFolder,
}: SidebarProjectScopeMenuProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const orderedFolders = useMemo(
    () => (open ? orderProjectFolders(folders, pinnedProjects, projectOrder) : []),
    [open, folders, pinnedProjects, projectOrder],
  );

  const filteredFolders = useMemo(() => {
    if (!open) return [];
    const norm = normalizeSearchQuery(query);
    if (!norm) return orderedFolders;
    const scored: { path: string; score: number }[] = [];
    for (const path of orderedFolders) {
      const name = folderName(path).toLowerCase();
      const score = scoreQueryMatch({
        value: name,
        query: norm,
        exactBase: 0,
        prefixBase: 10,
        boundaryBase: 25,
        includesBase: 45,
        fuzzyBase: 80,
      });
      if (score !== null) scored.push({ path, score });
    }
    scored.sort((a, b) => a.score - b.score);
    return scored.map((entry) => entry.path);
  }, [open, orderedFolders, query]);

  const scopeSet = useMemo(() => new Set(projectScopeKeys), [projectScopeKeys]);
  const isFiltered = projectScopeKeys.length > 0;

  const tooltipLabel = isFiltered
    ? `项目范围：已选 ${projectScopeKeys.length} 个项目`
    : '按项目筛选';

  const handleSelectProject = (event: MouseEvent<HTMLButtonElement>, path: string) => {
    if (event.shiftKey) {
      onToggleScopeKey(path);
      return;
    }
    const key = projectKey(path);
    if (projectScopeKeys.length === 1 && projectScopeKeys[0] === key) {
      onSetScopeKeys([]);
    } else {
      onSetScopeKeys([key]);
    }
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="sb-icon-btn"
              aria-label={tooltipLabel}
              data-active={isFiltered ? 'true' : undefined}
            >
              <ListFilter size={15} aria-hidden="true" />
              {isFiltered && <span className="sb-btn-dot" aria-hidden="true" />}
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{tooltipLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent align="start" flush className="sb-scope-popover">
        <div className="sb-scope-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            value={query}
            placeholder="筛选项目…"
            aria-label="筛选项目"
            autoFocus
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="sb-scope-list scrollbar-sidebar" role="listbox" aria-label="项目范围">
          {!query.trim() && (
            <button
              type="button"
              role="option"
              aria-selected={!isFiltered}
              className={`sb-scope-item${!isFiltered ? ' is-selected' : ''}`}
              onClick={() => {
                onSetScopeKeys([]);
                setOpen(false);
              }}
            >
              <Layers size={14} aria-hidden="true" />
              <span className="sb-scope-item-name">全部项目</span>
              {!isFiltered && <Check size={13} aria-hidden="true" />}
            </button>
          )}
          {filteredFolders.map((path) => {
            const name = folderName(path);
            const key = projectKey(path);
            const selected = scopeSet.has(key);
            const pinned = pinnedProjects.has(key);
            return (
              <div key={path} className={`sb-scope-item${selected ? ' is-selected' : ''}`} style={{ padding: 0 }}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="sb-scope-item"
                  style={{ flex: 1, background: 'transparent' }}
                  title={path}
                  onClick={(event) => handleSelectProject(event, path)}
                >
                  <span className="sb-monogram" aria-hidden="true">{projectMonogram(name)}</span>
                  <span className="sb-scope-item-name">{name}</span>
                  {selected && <Check size={13} aria-hidden="true" />}
                </button>
                <button
                  type="button"
                  className={`sb-scope-item-pin${pinned ? ' is-pinned' : ''}`}
                  aria-label={pinned ? `取消置顶 ${name}` : `置顶 ${name}`}
                  title={pinned ? '取消置顶' : '置顶项目'}
                  onClick={(event) => {
                    event.stopPropagation();
                    onTogglePinProject(path);
                  }}
                >
                  <Pin size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}
          {filteredFolders.length === 0 && (
            <div className="sb-empty" style={{ padding: '12px 8px' }}>没有匹配的项目</div>
          )}
        </div>
        <div className="sb-scope-foot">
          <span>Shift+点击可多选</span>
          <button
            type="button"
            className="sb-section-toggle"
            onClick={() => {
              setOpen(false);
              onAddFolder();
            }}
          >
            <FolderPlus size={12} aria-hidden="true" />
            <span>添加目录</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
