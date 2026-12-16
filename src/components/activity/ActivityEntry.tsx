import { Inbox, LoaderCircle } from 'lucide-react';
import { formatShortcut } from '../ui';
import { TipButton } from '../workspace/TipButton';

export interface ActivityEntryProps {
  open: boolean;
  badge: { count: number; tone: 'needs' | 'error' | 'running' | 'idle' };
  onToggle: () => void;
}

const BADGE_LABEL: Record<'needs' | 'error' | 'running', string> = {
  needs: '项待处理',
  error: '项异常',
  running: '个正在运行',
};

export const ACTIVITY_SHORTCUT = ['Ctrl', 'Shift', 'A'] as const;

function describe({ badge }: Pick<ActivityEntryProps, 'badge'>) {
  const tone = badge.count > 0 && badge.tone !== 'idle' ? badge.tone : null;
  const label = tone ? `活动中心，${badge.count} ${BADGE_LABEL[tone]}` : '活动中心';
  return { tone, label, count: badge.count > 99 ? '99+' : String(badge.count) };
}

/** Sidebar row: the global activity & to-do center with a live count. */
export function ActivityEntry({ open, badge, onToggle }: ActivityEntryProps) {
  const { tone, label, count } = describe({ badge });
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
      {tone && (
        <span className={`activity-entry-badge is-${tone}`} aria-hidden>
          {tone === 'running' && <LoaderCircle size={12} />}
          {count}
        </span>
      )}
    </button>
  );
}

/** Title-bar button for when the sidebar is collapsed. */
export function ActivityToolbarButton({ open, badge, onToggle }: ActivityEntryProps) {
  const { tone, label } = describe({ badge });
  return (
    <TipButton
      className={`activity-toolbar-btn${open ? ' is-active' : ''}`}
      label={`${label} (${formatShortcut(ACTIVITY_SHORTCUT)})`}
      aria-pressed={open}
      onClick={onToggle}
    >
      <Inbox size={16} />
      {tone && tone !== 'running' && <span className={`activity-toolbar-dot is-${tone}`} aria-hidden />}
    </TipButton>
  );
}
