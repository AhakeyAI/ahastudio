// Ported from stablyai/orca (9632b2a32d1) src/renderer/src/components/native-chat/NativeChatMemoryUpdatedRow.tsx
// — MIT. See THIRD_PARTY_NOTICES.md. One collapsed line under a reply when that turn changed memory;
// opened, each line it added or removed, values hidden where they look secret, and 打开记忆.
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { memoryUpdatedRows, memoryUpdatedSummary } from '../../lib/memory-panel-model';
import { openBrainPanel } from '../../lib/brain-panel-events';
import './memory-receipt.css';

const LABELS = { added: '新增', removed: '移出', noteChanged: '主题文件', restored: '放回', keptOut: '拦下' } as const;

export function MemoryUpdatedRow({ note }: { note: { added: string[]; removed: string[]; topics: string[]; restored?: string[]; keptOut?: string[] } }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="memory-receipt" data-asv-row>
      <button type="button" className="memory-receipt-head" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span>{memoryUpdatedSummary(note)}</span>
        <ChevronRight size={13} aria-hidden="true" className={`memory-receipt-chevron${open ? ' is-open' : ''}`} />
      </button>
      {open && (
        <div className="memory-receipt-body">
          {memoryUpdatedRows(note).map((row) => (
            <p key={row.key}>
              <span className="memory-receipt-label">{LABELS[row.change]}</span>
              {row.change === 'removed' || row.change === 'keptOut' ? <s>{row.text}</s> : row.change === 'noteChanged' ? <code>{row.text}</code> : row.text}
            </p>
          ))}
          <div className="memory-receipt-actions">
            <button type="button" onClick={() => openBrainPanel({ tab: 'facts' })}>打开记忆</button>
            <button type="button" onClick={() => openBrainPanel({ tab: 'history' })}>撤回…</button>
          </div>
        </div>
      )}
    </div>
  );
}
