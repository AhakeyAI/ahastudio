import { GitPullRequest } from 'lucide-react';
import { formatShortcut } from '../ui';
import { TipButton } from '../workspace/TipButton';
import '../activity/activity-entry.css';

export interface CodeReviewEntryProps {
  open: boolean;
  onToggle: () => void;
}

export const CODE_REVIEW_SHORTCUT = ['Ctrl', 'Shift', 'R'] as const;
const label = () => `代码审查 (${formatShortcut(CODE_REVIEW_SHORTCUT)})`;

export function CodeReviewEntry({ open, onToggle }: CodeReviewEntryProps) {
  return (
    <button type="button" className={`code-review-entry${open ? ' is-active' : ''}`} aria-pressed={open} title={label()} onClick={onToggle}>
      <GitPullRequest size={15} aria-hidden />
      <span>代码审查</span>
    </button>
  );
}

/** Title-bar button for when the sidebar is collapsed. */
export function CodeReviewToolbarButton({ open, onToggle }: CodeReviewEntryProps) {
  return (
    <TipButton className={`activity-toolbar-btn${open ? ' is-active' : ''}`} label={label()} aria-pressed={open} onClick={onToggle}>
      <GitPullRequest size={16} />
    </TipButton>
  );
}
