import { ArrowLeft, Inbox, LoaderCircle, X } from 'lucide-react';
import { useOffscreenAnimationRef } from '../../hooks/useOffscreenAnimationRef';
import type { ActivityBadge } from '../../lib/activity-center-model';
import { formatShortcut } from '../ui';
import { TipButton } from '../workspace/TipButton';
import './activity-entry.css';

export interface ActivityEntryProps {
  open: boolean;
  badge: ActivityBadge;
  onToggle: () => void;
}

export const ACTIVITY_SHORTCUT = ['Ctrl', 'Shift', 'A'] as const;

export function describeActivityBadge(badge: ActivityBadge): string {
  const parts: string[] = [];
  if (badge.count > 0) parts.push(`${badge.count} 项待处理`);
  if (badge.errors > 0) parts.push(`${badge.errors} 项异常`);
  if (!parts.length && badge.tone === 'running') parts.push('有 Agent 正在运行');
  return parts.length ? `活动中心，${parts.join('，')}` : '活动中心';
}

/** Sidebar row: the global activity & to-do center. The number counts only what waits on the person. */
export function ActivityEntry({ open, badge, onToggle }: ActivityEntryProps) {
  const label = describeActivityBadge(badge);
  const runningSpinnerRef = useOffscreenAnimationRef<HTMLSpanElement>(badge.count === 0 && badge.errors === 0 && badge.tone === 'running');
  return (
    <button
      type="button"
      className={`activity-entry${open ? ' is-active' : ''}`}
      aria-pressed={open}
      aria-label={label}
      title={`${label} (${formatShortcut(ACTIVITY_SHORTCUT)})`}
      onClick={onToggle}
    >
      <Inbox size={15} aria-hidden />
      <span>活动中心</span>
      {badge.count > 0 ? (
        <span className="activity-entry-badge is-needs" aria-hidden>
          {badge.count > 99 ? '99+' : badge.count}
          {badge.errors > 0 && <span className="activity-entry-subdot" />}
        </span>
      ) : badge.errors > 0 ? (
        <span className="activity-entry-dot is-error" aria-hidden />
      ) : badge.tone === 'running' ? (
        <span ref={runningSpinnerRef} className="activity-entry-running" aria-hidden><LoaderCircle size={12} /></span>
      ) : null}
    </button>
  );
}

/** Title-bar way back to the page (and what the person left there) after jumping to a conversation. */
export function ReturnPill({ page, count = 0, shortcut, onReturn, onDismiss }: {
  page: string;
  /** What still waits for the person there. */
  count?: number;
  shortcut: readonly string[];
  onReturn: () => void;
  onDismiss: () => void;
}) {
  const label = `返回${page}${count > 0 ? `，还有 ${count} 项待处理` : ''} (${formatShortcut(shortcut)})`;
  return (
    <div className="activity-return" role="group" aria-label={`返回${page}`}>
      <TipButton className="activity-return-main" label={label} onClick={onReturn}>
        <ArrowLeft size={13} aria-hidden />
        <span>{page}</span>
        {count > 0 && <span className="activity-return-count">{count > 99 ? '99+' : count}</span>}
      </TipButton>
      <TipButton className="activity-return-close" label="隐藏返回按钮" onClick={onDismiss}>
        <X size={12} aria-hidden />
      </TipButton>
    </div>
  );
}

/** Title-bar button for when the sidebar is collapsed. */
export function ActivityToolbarButton({ open, badge, onToggle }: ActivityEntryProps) {
  const label = describeActivityBadge(badge);
  const tone = badge.count > 0 ? 'needs' : badge.errors > 0 ? 'error' : null;
  return (
    <TipButton
      className={`activity-toolbar-btn${open ? ' is-active' : ''}`}
      label={`${label} (${formatShortcut(ACTIVITY_SHORTCUT)})`}
      aria-pressed={open}
      onClick={onToggle}
    >
      <Inbox size={16} />
      {tone && <span className={`activity-toolbar-dot is-${tone}`} aria-hidden />}
    </TipButton>
  );
}
