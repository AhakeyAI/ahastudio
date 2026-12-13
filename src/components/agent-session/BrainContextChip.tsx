import { memo, useState } from 'react';
import { Brain } from 'lucide-react';
import type { SessionBrainContext } from '../../types';
import { brainContextView, type BrainContextRow } from '../../lib/brain-context-model';
import { ComposerPopover } from './ComposerPopover';

/** Local-only view of the project memory a turn carried; nothing here reaches the provider. */
export const BrainContextChip = memo(function BrainContextChip({
  context, onShow,
}: {
  context: SessionBrainContext | null | undefined;
  onShow?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const view = brainContextView(context);
  if (!view) return null;
  const row = (item: BrainContextRow) => (
    <button
      key={item.id}
      type="button"
      className="asv-pop-row"
      disabled={!onShow}
      title={onShow ? '查看依据与操作' : undefined}
      onClick={() => { setOpen(false); onShow?.(item.id); }}
    >
      <span className="asv-pop-row-main">
        <span className="asv-pop-row-title">{item.title}</span>
        <span className="asv-pop-row-desc">{item.note}</span>
      </span>
    </button>
  );
  return (
    <ComposerPopover
      open={open}
      onClose={() => setOpen(false)}
      align="end"
      className="asv-brain-pop"
      trigger={(
        <button
          type="button"
          className={`asv-chip asv-composer-ctrl asv-brain-chip${view.held ? ' is-held' : ''}`}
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
      <div className="asv-pop-section">
        <div className="asv-pop-heading">最近一次附带的项目记忆</div>
        {view.included.length ? view.included.map(row) : <div className="asv-pop-row-desc asv-context-hint">没有附带记忆</div>}
      </div>
      {view.held && (
        <div className="asv-pop-section">
          <div className="asv-pop-heading">相关但未附带（依据待复核或未知）</div>
          {view.withheld.map(row)}
          {view.moreWithheld > 0 && <div className="asv-pop-row-desc asv-context-hint">另有 {view.moreWithheld} 条</div>}
        </div>
      )}
      <div className="asv-pop-row-desc asv-context-hint">仅本地可见，不会发送给模型。点条目或输入 /brain show 短 ID 查看依据。</div>
    </ComposerPopover>
  );
});
