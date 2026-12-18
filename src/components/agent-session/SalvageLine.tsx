// A quiet line above the composer while a salvage proposal waits for the person: clicking it opens
// the proposal in the memory panel, where the answer is given. Dismissed per proposal, on this device only.
import { useEffect, useState } from 'react';
import { Undo2, X } from 'lucide-react';
import type { BrainTarget } from '../../types';
import { openBrainPanel } from '../../lib/brain-panel-events';
import { useMemoryOverview } from '../brain/useMemoryOverview';
import './memory-receipt.css';

const SEEN_KEY = 'aha:memory-salvage-seen';

function seenId(key: string): string | null {
  try { return (JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, string>)[key] ?? null; } catch { return null; }
}
function markSeen(key: string, id: string) {
  try {
    const all = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, string>;
    localStorage.setItem(SEEN_KEY, JSON.stringify({ ...all, [key]: id }));
  } catch { /* Storage may be unavailable; the line just shows again. */ }
}

export function SalvageLine({ target }: { target: BrainTarget | null }) {
  const { overview } = useMemoryOverview(target, Boolean(target));
  const [, setEpoch] = useState(0);
  const salvage = overview?.salvage;
  const key = overview?.project?.key;
  useEffect(() => { setEpoch((n) => n + 1); }, [key]);
  if (!salvage || !key || !overview.enabled || seenId(key) === salvage.id) return null;
  const dismiss = () => { markSeen(key, salvage.id); setEpoch((n) => n + 1); };
  return (
    <div className="memory-tidy-line" role="status">
      <button type="button" className="memory-tidy-line-main" onClick={() => openBrainPanel({ tab: 'facts', scope: 'project', salvage: true })}>
        <Undo2 size={12} aria-hidden="true" />
        <span>整理时移出了 {salvage.lines.length} 条可能是你做的决定 · 要放回吗？</span>
      </button>
      <button type="button" className="memory-tidy-line-close" aria-label="知道了" title="知道了" onClick={dismiss}><X size={12} /></button>
    </div>
  );
}
