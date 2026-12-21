import { memo, useState } from 'react';
import { Brain } from 'lucide-react';
import type { SessionBrainContext } from '../../types';
import { brainContextView, type BrainContextRow } from '../../lib/brain-context-model';
import { ComposerPopover } from './ComposerPopover';

/** Local-only view of the memory files this thread loaded; nothing here reaches the provider. */
export const BrainContextChip = memo(function BrainContextChip({
  context, use, onShow,
}: {
  context: SessionBrainContext | null | undefined;
  use?: { reads: number; writes: number } | null;
  /** Opens the memory panel (optionally focusing the clicked file's scope). */
  onShow?: (id?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const view = brainContextView(context, use);
  if (!view) return null;
  function row(item: BrainContextRow) {
    return (
      <button
        key={item.id}
        type="button"
        className="asv-pop-row"
        disabled={!onShow}
        title={onShow ? '在右侧记忆面板查看与编辑' : undefined}
        onClick={() => { setOpen(false); onShow?.(item.id); }}
      >
        <span className="asv-pop-row-main">
          <span className="asv-pop-row-title">{item.title}</span>
          {item.note && <span className="asv-pop-row-desc">{item.note}</span>}
          {item.lines.map((line, index) => <span key={index} className="asv-pop-row-desc asv-brain-line" title={line}>{line}</span>)}
        </span>
      </button>
    );
  }
  return (
    <ComposerPopover
      open={open}
      onClose={() => setOpen(false)}
      align="end"
      className="asv-brain-pop"
      trigger={(
        <button
          type="button"
          className="asv-chip asv-composer-ctrl asv-brain-chip"
          title={view.tooltip}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <Brain size={12} aria-hidden="true" />
          <span>{view.label}</span>
        </button>
      )}
    >
      {view.included.length > 0 && (
        <div className="asv-pop-section">
          <div className="asv-pop-heading">本会话已加载的记忆</div>
          {view.included.map(row)}
        </div>
      )}
      {view.use && <div className="asv-pop-row-desc asv-context-hint">{view.use}</div>}
      <div className="asv-pop-row-desc asv-context-hint">仅本地可见。后续回合同步外部修改，并按你的消息带入相关记忆。</div>
      {onShow && (
        <button type="button" className="asv-pop-row" onClick={() => { setOpen(false); onShow(); }}>
          <span className="asv-pop-row-main"><span className="asv-pop-row-title">打开记忆面板…</span></span>
        </button>
      )}
    </ComposerPopover>
  );
});
