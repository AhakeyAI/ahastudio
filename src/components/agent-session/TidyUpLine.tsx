// Ported from stablyai/orca (9632b2a32d1) src/renderer/src/components/bots/BotTidyUpLine.tsx — MIT.
// See THIRD_PARTY_NOTICES.md. A quiet line after a background tidy-up changed this project's memory;
// clicking it opens the review with its one-click Undo. Dismissed per run, on this device only.
import { useEffect, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import type { BrainTarget } from '../../types';
import { openBrainPanel } from '../../lib/brain-panel-events';
import { tidyUpChangeCount } from '../../lib/memory-panel-model';
import { useMemoryOverview } from '../brain/useMemoryOverview';
import './memory-receipt.css';

const SEEN_KEY = 'aha:memory-tidy-up-seen';
const RECENT_MS = 3 * 24 * 60 * 60 * 1000;

function seen(key: string): number {
  try { return Number((JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, number>)[key] ?? 0); } catch { return 0; }
}
function markSeen(key: string, at: number) {
  try {
    const all = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, number>;
    localStorage.setItem(SEEN_KEY, JSON.stringify({ ...all, [key]: at }));
  } catch { /* Storage may be unavailable; the line just shows again. */ }
}

export function TidyUpLine({ target }: { target: BrainTarget | null }) {
  const { overview } = useMemoryOverview(target, Boolean(target));
  const [, setEpoch] = useState(0);
  const last = overview?.tidyUp?.last;
  const key = overview?.project?.key;
  useEffect(() => { setEpoch((n) => n + 1); }, [key]);
  if (!last || !key || last.undone || Date.now() - last.at > RECENT_MS || seen(key) >= last.at) return null;
  const dismiss = () => { markSeen(key, last.at); setEpoch((n) => n + 1); };
  return (
    <div className="memory-tidy-line" role="status">
      <button type="button" className="memory-tidy-line-main" onClick={() => { dismiss(); openBrainPanel({ review: true }); }}>
        <Sparkles size={12} aria-hidden="true" />
        <span>已整理记忆 · {tidyUpChangeCount(last)} 处变更</span>
      </button>
      <button type="button" className="memory-tidy-line-close" aria-label="知道了" title="知道了" onClick={dismiss}><X size={12} /></button>
    </div>
  );
}
