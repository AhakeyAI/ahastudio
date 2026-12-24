import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileArchive, FileImage, FileText, MessageSquare, Search, X } from 'lucide-react';
import { docsViewStore, type DocsSortMode, type DocsViewState } from '../../lib/workstream-docs-state';
import {
  buildDocTreeGroups,
  formatCompactRelativeTime,
  formatSpaceActorLabel,
  sortDocsByRecent,
  type DocTreeGroup,
  type DocTreeItem,
} from '../../lib/workstream-panel-model';
import { TASK_STATUS_LABELS, TASK_STATUS_TONES } from '../../lib/workstream-ui-model';
import type { SharedDocComment, SharedSpaceDocument, WorkstreamAgentView, WorkstreamTask } from '../../types';
import { Segmented } from '../ui';

const SORT_OPTIONS: ReadonlyArray<{ value: DocsSortMode; label: string }> = [
  { value: 'tree', label: '目录' },
  { value: 'recent', label: '最近' },
];

function DocIcon({ mime }: { mime: string }) {
  const Icon = mime.startsWith('image/') ? FileImage : mime === 'application/zip' || mime === 'application/pdf' ? FileArchive : FileText;
  return <Icon size={13} aria-hidden />;
}

export function WorkstreamDocsList({ workstreamId, docs, comments, tasks, agents, activePath, view, hidden, onSelect, onOpenTask }: {
  workstreamId: string;
  docs: readonly SharedSpaceDocument[];
  comments: readonly SharedDocComment[];
  tasks: readonly WorkstreamTask[];
  agents: readonly WorkstreamAgentView[];
  activePath: string | null;
  view: DocsViewState;
  hidden: boolean;
  onSelect: (path: string) => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => buildDocTreeGroups(docs, comments, tasks, query), [docs, comments, tasks, query]);
  const recent = useMemo(() => {
    const items = new Map(groups.flatMap((group) => group.items).map((item) => [item.doc.id, item]));
    return sortDocsByRecent([...items.values()].map((item) => item.doc)).map((doc) => items.get(doc.id)!);
  }, [groups]);
  const searching = query.trim() !== '';
  const isCollapsed = (group: DocTreeGroup) => !searching && (view.collapsed[group.key] ?? group.defaultCollapsed);

  // A document opened from a link or a chip shows up in the list even when its folder was folded.
  const groupsRef = useRef(groups);
  groupsRef.current = groups;
  useEffect(() => {
    if (!activePath) return;
    const owner = groupsRef.current.find((group) => group.items.some((item) => item.doc.path === activePath));
    if (owner && (docsViewStore.get(workstreamId).collapsed[owner.key] ?? owner.defaultCollapsed)) {
      docsViewStore.setCollapsed(workstreamId, owner.key, false);
    }
    const frame = requestAnimationFrame(() => {
      listRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [activePath, workstreamId, view.sort, hidden]);

  const now = Date.now();
  const renderItem = (item: DocTreeItem, flat: boolean) => {
    const { doc } = item;
    const active = doc.path === activePath;
    const slash = doc.path.lastIndexOf('/');
    return (
      <li key={doc.id}>
        <button
          type="button"
          className={`ws-docs-item${active ? ' is-active' : ''}`}
          aria-current={active || undefined}
          onClick={() => onSelect(doc.path)}
          title={`${doc.path}\nv${doc.version} · ${formatSpaceActorLabel(doc.updatedByAgentId, agents)} 更新于 ${new Date(doc.updatedAt).toLocaleString()}`}
        >
          <DocIcon mime={doc.mime} />
          <span className="ws-docs-item-name">{item.name}</span>
          {flat && slash > 0 && <span className="ws-docs-item-dir">{doc.path.slice(0, slash)}</span>}
          {item.openComments > 0 && (
            <span className="swarm-chip is-warn swarm-tnum" aria-label={`${item.openComments} 条未解决评论`}>
              <MessageSquare size={9} aria-hidden /> {item.openComments}
            </span>
          )}
          <span className="ws-docs-item-time swarm-tnum">{formatCompactRelativeTime(doc.updatedAt, now)}</span>
        </button>
      </li>
    );
  };

  return (
    <aside className="ws-docs-nav" aria-label="共享文档" hidden={hidden}>
      <div className="ws-docs-nav-tools">
        <label className="ws-search">
          <Search size={13} aria-hidden />
          <input value={query} aria-label="搜索文档" placeholder="搜索文档…" onChange={(e) => setQuery(e.target.value)} />
          {query && <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={12} /></button>}
        </label>
        <Segmented
          size="sm"
          aria-label="文档排列方式"
          value={view.sort}
          options={SORT_OPTIONS}
          onValueChange={(sort) => docsViewStore.update(workstreamId, { sort })}
        />
      </div>
      <div className="ws-docs-tree scrollbar-sidebar" ref={listRef}>
        {groups.length === 0 && <div className="ws-group-empty">没有匹配「{query.trim()}」的文档</div>}
        {view.sort === 'recent' ? (
          recent.length > 0 && <ul className="ws-docs-list">{recent.map((item) => renderItem(item, true))}</ul>
        ) : groups.map((group) => {
          const collapsed = isCollapsed(group);
          return (
            <section key={group.key} className="ws-docs-group">
              <div className="ws-group-head is-agents">
                <button
                  type="button"
                  className="ws-group-toggle ws-docs-group-toggle"
                  aria-expanded={!collapsed}
                  title={group.taskTitle ? `${group.label} · ${group.taskTitle}` : undefined}
                  onClick={() => docsViewStore.setCollapsed(workstreamId, group.key, !collapsed)}
                >
                  <ChevronRight size={14} aria-hidden />
                  <span className="ws-group-label">{group.label}{group.taskTitle && <span className="ws-docs-group-title"> {group.taskTitle}</span>}</span>
                  <span className="ws-group-count">{group.items.length}</span>
                </button>
                {group.taskId && group.taskStatus && (
                  <button
                    type="button"
                    className={`ws-status ws-tone-${TASK_STATUS_TONES[group.taskStatus]} ws-docs-task-pill`}
                    onClick={() => onOpenTask?.(group.taskId!)}
                    title={`打开任务 ${group.taskId}`}
                  >
                    <span className="ws-dot" aria-hidden="true" />
                    {TASK_STATUS_LABELS[group.taskStatus]}
                  </button>
                )}
              </div>
              {!collapsed && (
                <ul className="ws-docs-list">
                  {group.items.map((item, i) => (item.dir && item.dir !== group.items[i - 1]?.dir
                    ? [<li key={`dir:${item.dir}`} className="ws-docs-dir" title={item.dir}>{item.dir}</li>, renderItem(item, false)]
                    : renderItem(item, false)))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </aside>
  );
}
