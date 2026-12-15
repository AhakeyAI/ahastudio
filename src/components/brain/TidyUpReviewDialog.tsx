// Ported from stablyai/orca (9632b2a32d1) src/renderer/src/components/bots/BotTidyUpReview.tsx — MIT.
// See THIRD_PARTY_NOTICES.md. The last tidy-up: what it learned as expandable rows, what else it
// tidied, and a quiet, confirmed "撤回本次整理".
import { useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { MemoryTidyUpView } from '../../types';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui';
import { memoryClock, tidiedLines, tidyUpChangeCount } from '../../lib/memory-panel-model';

type Run = NonNullable<MemoryTidyUpView['last']>;
const ROW_LIMIT = 5;

function ReviewRow({ text, expanded, muted = false, onToggle }: { text: string; expanded: boolean; muted?: boolean; onToggle: () => void }) {
  return (
    <button type="button" aria-expanded={expanded} title={expanded ? undefined : text}
      className={`mtr-row${muted ? ' is-muted' : ''}${expanded ? ' is-open' : ''}`} onClick={onToggle}>
      <span className="mtr-row-text">{text}</span>
      <ChevronRight size={12} aria-hidden="true" className="mtr-row-chevron" />
    </button>
  );
}

function Body({ run, doneRef, onClose, onUndo }: { run: Run; doneRef: React.RefObject<HTMLButtonElement>; onClose: () => void; onUndo: () => void }) {
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const [tidiedOpen, setTidiedOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const learned = run.learned;
  const tidiedCount = tidyUpChangeCount(run) - learned.length;
  const tidied = tidiedCount > 0 ? tidiedLines(run) : [];
  const canUndo = !run.undone && run.rowId !== null;
  const rowCount = learned.length + (tidied.length > 0 ? 1 : 0);
  const collapsed = !showAll && rowCount > ROW_LIMIT;
  const title = learned.length > 0 ? `学到了 ${learned.length} 条` : '没有学到新内容';
  const meta = run.undone ? '已撤回 · MEMORY.md 已恢复原样' : run.chats > 0 ? `来自 ${run.chats} 个会话 · ${memoryClock(run.at)}` : memoryClock(run.at);
  const toggle = (index: number) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    return next;
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{meta}</DialogDescription>
      </DialogHeader>
      {rowCount > 0 && (
        <ul className={`mtr-list${rowCount > ROW_LIMIT ? ' is-scroll' : ''}`}>
          {(collapsed ? learned.slice(0, ROW_LIMIT) : learned).map((text, index) => (
            <li key={`${index}:${text}`}><ReviewRow text={text} expanded={expanded.has(index)} onToggle={() => toggle(index)} /></li>
          ))}
          {tidied.length > 0 && !collapsed && (
            <li>
              <ReviewRow text={learned.length > 0 ? `另外整理了 ${tidiedCount} 行` : `整理了 ${tidiedCount} 行`} expanded={tidiedOpen} muted
                onToggle={() => setTidiedOpen((open) => !open)} />
              {tidiedOpen && <ul className="mtr-tidied">{tidied.map((text, index) => <li key={index}>{text}</li>)}</ul>}
            </li>
          )}
        </ul>
      )}
      {collapsed && <button type="button" className="mtr-more" onClick={() => setShowAll(true)}>显示全部（{rowCount}）</button>}
      {run.skipped && run.skipped.length > 0 && !collapsed && <p className="mtr-note">跳过了 {run.skipped.length} 个不适用的操作。</p>}
      {confirming && canUndo ? (
        <DialogFooter className="mtr-footer">
          <span className="mtr-note">MEMORY.md 会回到整理前的样子。</span>
          <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>取消</Button>
          <Button size="sm" onClick={() => { setConfirming(false); onUndo(); }}>撤回</Button>
        </DialogFooter>
      ) : (
        <DialogFooter className="mtr-footer">
          {canUndo && (
            <Button variant="ghost" size="sm" title="把 MEMORY.md 恢复到这次整理之前；主题文件和归档里的副本保留。" onClick={() => setConfirming(true)}>
              撤回本次整理
            </Button>
          )}
          <Button ref={doneRef} size="sm" onClick={onClose}>完成</Button>
        </DialogFooter>
      )}
    </>
  );
}

export function TidyUpReviewDialog({ run, open, onOpenChange, onUndo }: { run: Run; open: boolean; onOpenChange: (open: boolean) => void; onUndo: () => void }) {
  const doneRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm" className="memory-tidy-review"
        // 完成, not 撤回: opening the summary should never leave a whole-run Undo one key away.
        onOpenAutoFocus={(event) => { event.preventDefault(); doneRef.current?.focus({ preventScroll: true }); }}>
        <Body key={run.at} run={run} doneRef={doneRef} onClose={() => onOpenChange(false)} onUndo={onUndo} />
      </DialogContent>
    </Dialog>
  );
}
