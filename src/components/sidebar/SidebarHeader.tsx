// Single-row composite sidebar header (inline filter + project scope + view switch + new)
// plus the compact single-row Activity & Code Review navigation strip.
// Composite header anatomy adapted from T3 Code
// (apps/web/src/components/sidebar/SidebarThreadHeader.tsx, MIT, Copyright (c) 2026 T3 Tools Inc.).

import type { KeyboardEvent, RefObject } from 'react';
import { FolderTree, GitPullRequest, Inbox, List, LoaderCircle, Search, SquarePen, X } from 'lucide-react';
import { useOffscreenAnimationRef } from '../../hooks/useOffscreenAnimationRef';
import type { SidebarGrouping } from '../../lib/sidebar-layout';
import { projectKey } from '../../lib/sidebar-layout';
import { ACTIVITY_SHORTCUT, describeActivityBadge, type ActivityEntryProps } from '../activity/ActivityEntry';
import { CODE_REVIEW_SHORTCUT, type CodeReviewEntryProps } from '../forge/CodeReviewEntry';
import { formatShortcut, ShortcutChip, Tooltip, TooltipContent, TooltipTrigger } from '../ui';
import { SidebarProjectScopeMenu } from './SidebarProjectScopeMenu';

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export interface SidebarHeaderProps {
  searchInputRef: RefObject<HTMLInputElement>;
  query: string;
  onQueryChange: (value: string) => void;
  onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onOpenQuickJump: () => void;
  onNewConversation: () => void;
  grouping: SidebarGrouping;
  onChangeGrouping: (next: SidebarGrouping) => void;
  folders: readonly string[];
  pinnedProjects: ReadonlySet<string>;
  projectOrder: readonly string[];
  projectScopeKeys: readonly string[];
  onSetScopeKeys: (keys: string[]) => void;
  onToggleScopeKey: (path: string) => void;
  onTogglePinProject: (path: string) => void;
  onAddFolder: () => void;
  activity?: ActivityEntryProps;
  codeReview?: CodeReviewEntryProps;
}

export function SidebarHeader({
  searchInputRef,
  query,
  onQueryChange,
  onSearchKeyDown,
  onOpenQuickJump,
  onNewConversation,
  grouping,
  onChangeGrouping,
  folders,
  pinnedProjects,
  projectOrder,
  projectScopeKeys,
  onSetScopeKeys,
  onToggleScopeKey,
  onTogglePinProject,
  onAddFolder,
  activity,
  codeReview,
}: SidebarHeaderProps) {
  const scopeLabels = projectScopeKeys.map((key) => {
    const match = folders.find((path) => projectKey(path) === key);
    return match ? folderName(match) : key;
  });

  const activityRunning = Boolean(
    activity && activity.badge.count === 0 && activity.badge.errors === 0 && activity.badge.tone === 'running',
  );
  const runningSpinnerRef = useOffscreenAnimationRef<HTMLSpanElement>(activityRunning);

  const nextGrouping: SidebarGrouping = grouping === 'time' ? 'project' : 'time';
  const viewSwitchLabel = grouping === 'time' ? '切换为按项目分组' : '切换为活跃流卡片';
  const newChatLabel = `新建对话 (${formatShortcut(['Mod', 'N'])})`;

  const activityLabel = activity ? describeActivityBadge(activity.badge) : '';

  return (
    <div className="sb-header">
      <div className="sb-header-row">
        <div className="sb-search-box">
          <Search size={14} className="sb-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            className="sb-search-input"
            value={query}
            placeholder="筛选…"
            aria-label="筛选侧栏会话与项目"
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={onSearchKeyDown}
          />
          {query ? (
            <button
              type="button"
              className="sb-search-clear"
              aria-label="清空筛选"
              onClick={() => {
                onQueryChange('');
                searchInputRef.current?.focus();
              }}
            >
              <X size={12} aria-hidden="true" />
            </button>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="sb-search-jump"
                  aria-label="打开全局快速跳转"
                  onClick={onOpenQuickJump}
                >
                  <ShortcutChip keys={['Mod', 'K']} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">全局快速跳转</TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="sb-header-actions">
          {folders.length > 0 && (
            <SidebarProjectScopeMenu
              folders={folders}
              pinnedProjects={pinnedProjects}
              projectOrder={projectOrder}
              projectScopeKeys={projectScopeKeys}
              onSetScopeKeys={onSetScopeKeys}
              onToggleScopeKey={onToggleScopeKey}
              onTogglePinProject={onTogglePinProject}
              onAddFolder={onAddFolder}
            />
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="sb-icon-btn"
                aria-label={viewSwitchLabel}
                onClick={() => onChangeGrouping(nextGrouping)}
              >
                {grouping === 'time' ? <FolderTree size={15} aria-hidden="true" /> : <List size={15} aria-hidden="true" />}
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{viewSwitchLabel}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="sb-icon-btn"
                aria-label={newChatLabel}
                onClick={onNewConversation}
              >
                <SquarePen size={15} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{newChatLabel}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {scopeLabels.length > 0 && (
        <div className="sb-scope-bar">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="sb-scope-pill"
                aria-label="清除项目范围筛选，显示全部项目"
                onClick={() => onSetScopeKeys([])}
              >
                <span>{scopeLabels.join('、')}</span>
                <X size={12} aria-hidden="true" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">显示全部项目</TooltipContent>
          </Tooltip>
        </div>
      )}

      {(activity || codeReview) && (
        <div className={`sb-nav-strip${activity && codeReview ? '' : ' is-single'}`}>
          {activity && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={`sb-nav-pill activity-entry${activity.open ? ' is-active' : ''}`}
                  aria-pressed={activity.open}
                  aria-label={activityLabel}
                  onClick={activity.onToggle}
                >
                  <Inbox size={14} aria-hidden="true" />
                  <span className="sb-nav-pill-label">活动中心</span>
                  {activity.badge.count > 0 ? (
                    <span className="activity-entry-badge is-needs" aria-hidden="true">
                      {activity.badge.count > 99 ? '99+' : activity.badge.count}
                      {activity.badge.errors > 0 && <span className="activity-entry-subdot" />}
                    </span>
                  ) : activity.badge.errors > 0 ? (
                    <span className="activity-entry-dot is-error" aria-hidden="true" />
                  ) : activityRunning ? (
                    <span ref={runningSpinnerRef} className="activity-entry-running" aria-hidden="true">
                      <LoaderCircle size={12} />
                    </span>
                  ) : null}
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                活动中心 ({formatShortcut(ACTIVITY_SHORTCUT)})
              </TooltipContent>
            </Tooltip>
          )}
          {codeReview && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className={`sb-nav-pill code-review-entry${codeReview.open ? ' is-active' : ''}`}
                  aria-pressed={codeReview.open}
                  onClick={codeReview.onToggle}
                >
                  <GitPullRequest size={14} aria-hidden="true" />
                  <span className="sb-nav-pill-label">代码审查</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                代码审查 ({formatShortcut(CODE_REVIEW_SHORTCUT)})
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
}
