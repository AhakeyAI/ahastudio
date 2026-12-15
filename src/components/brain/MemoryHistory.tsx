// Ported from stablyai/orca (9632b2a32d1) src/renderer/src/components/settings/bots/BotMemoryHistory.tsx — MIT.
// See THIRD_PARTY_NOTICES.md. Every change to a memory file, newest first, grouped by day, with Undo.
import { useEffect, useState } from 'react';
import { ChevronRight, Download, Minus, Pencil, Plus, RotateCcw, Sparkles, Undo2 } from 'lucide-react';
import type { BrainTarget, MemoryHistoryRow, MemoryScope } from '../../types';
import { Button } from '../ui';
import { groupByDay, memoryHistoryAuthor, memoryHistoryKind, memoryHistoryLine, memoryHistorySummary, type MemoryHistoryKind } from '../../lib/memory-panel-model';
import { toast } from '../../lib/toast';

const ICONS: Record<MemoryHistoryKind, JSX.Element> = {
  'tidy-up': <Sparkles size={10} />, undo: <RotateCcw size={10} />, edit: <Pencil size={10} />,
  forget: <Minus size={10} />, add: <Plus size={10} />, import: <Download size={10} />,
};

function Row({ row, open, onToggle, onUndo }: { row: MemoryHistoryRow; open: boolean; onToggle: () => void; onUndo: () => void }) {
  const at = new Date(row.at);
  const time = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  return (
    <div className="mp-row mp-history-row">
      <button type="button" aria-expanded={open} className="mp-history-head" onClick={onToggle}>
        <span className="mp-history-icon">{ICONS[memoryHistoryKind(row)]}</span>
        <span className="mp-history-main">
          <span className="mp-history-summary">{memoryHistorySummary(row)}</span>
          <span className="mp-history-meta"><span className="mp-history-author">{memoryHistoryAuthor(row)}</span><span>{time}</span></span>
        </span>
        <ChevronRight size={13} className={`mp-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="mp-history-body">
          <div className="mp-diff">
            {row.change.removed.map((entry, index) => <div key={`-${index}`} className="is-removed"><span aria-hidden>−</span><span>{memoryHistoryLine(entry)}</span></div>)}
            {row.change.added.map((entry, index) => <div key={`+${index}`} className="is-added"><span aria-hidden>+</span><span>{memoryHistoryLine(entry)}</span></div>)}
          </div>
          {row.undoable && <div className="mp-history-actions"><Button variant="ghost" size="sm" onClick={onUndo}><Undo2 size={12} />撤回</Button></div>}
        </div>
      )}
    </div>
  );
}

export function MemoryHistory({ target, scope, version, onChanged }: { target: BrainTarget | null; scope: MemoryScope; version: string; onChanged: () => void }) {
  const [loaded, setLoaded] = useState<{ rows: MemoryHistoryRow[]; now: Date; error?: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [undone, setUndone] = useState(0);
  useEffect(() => {
    let current = true;
    void window.vibeMeet?.memory?.history({ target, scope }).then((result) => {
      if (!current) return;
      setLoaded(result.ok ? { rows: result.rows, now: new Date() } : { rows: [], now: new Date(), error: result.error });
    });
    return () => { current = false; };
  }, [target, scope, version, undone]);
  const undo = async (rowId: string) => {
    const result = await window.vibeMeet?.memory?.undo({ target, scope, rowId });
    if (result && !result.ok) toast.error(result.error);
    else if (result && !result.undone) toast.info('没有可撤回的内容：这些行之后又改过了。');
    setUndone((count) => count + 1);
    onChanged();
  };
  if (!loaded) return null;
  if (loaded.error) return <p className="mp-empty">{loaded.error}</p>;
  if (loaded.rows.length === 0) return <p className="mp-empty">还没有修改记录。</p>;
  return (
    <div className="mp-groups">
      {groupByDay(loaded.rows, loaded.now).map((group) => (
        <section key={group.day} className="mp-group">
          <header className="mp-group-head">{group.day}</header>
          <div className="mp-card">
            {group.rows.map((row) => (
              <Row key={row.id} row={row} open={open === row.id} onToggle={() => setOpen(open === row.id ? null : row.id)} onUndo={() => void undo(row.id)} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
