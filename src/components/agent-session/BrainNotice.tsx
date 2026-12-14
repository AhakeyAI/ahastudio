import { useState } from 'react';
import { Brain, X } from 'lucide-react';
import type { BrainTarget } from '../../types';
import { brainNotices, type BrainNotice } from '../../lib/brain-panel-model';
import { openBrainPanel } from '../../lib/brain-panel-events';
import { useBrainOverview } from '../brain/useBrainOverview';

// Runtime only: a dismissed notice returns after a restart or when a new entry joins its queue.
const dismissedByTarget = new Map<string, Set<string>>();

/** Nudges above the composer: new model candidates, and confirmed memory whose evidence moved. */
export function BrainNoticeBar({ target, onFallback }: { target: BrainTarget | null; onFallback: (command: string) => void }) {
  const owner = target ? JSON.stringify(target) : '';
  const { overview } = useBrainOverview(typeof window !== 'undefined' && window.vibeMeet?.brainOverview ? target : null);
  const [, setEpoch] = useState(0);
  const dismissed = dismissedByTarget.get(owner) ?? new Set<string>();
  const notices = brainNotices(overview, dismissed);
  if (!owner || notices.length === 0) return null;
  const dismiss = (notice: BrainNotice) => {
    const set = dismissedByTarget.get(owner) ?? new Set<string>();
    notice.keys.forEach((key) => set.add(key));
    dismissedByTarget.set(owner, set);
    setEpoch((n) => n + 1);
  };
  const open = (notice: BrainNotice) => {
    dismiss(notice);
    if (!openBrainPanel(notice.entryId, notice.filter)) {
      onFallback(notice.entryId ? '/brain show ' + notice.entryId : notice.filter === 'pending' ? '/brain list pending' : '/brain list all');
    }
  };
  return (
    <div className="brain-notices" role="status">
      {notices.map((notice) => (
        <div key={notice.kind} className={`brain-notice is-${notice.kind}`}>
          <Brain size={14} aria-hidden />
          <div className="brain-notice-text">
            <strong>{notice.title}</strong>
            <span>{notice.detail}</span>
          </div>
          <button type="button" className="brain-notice-go" onClick={() => open(notice)}>{notice.action}</button>
          <button type="button" className="brain-notice-close" aria-label="稍后再说" title="稍后再说" onClick={() => dismiss(notice)}>
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
