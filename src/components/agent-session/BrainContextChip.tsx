import { memo, useState } from 'react';
import { Brain } from 'lucide-react';
import type { SessionBrainContext } from '../../types';
import { brainContextView, type BrainContextRow } from '../../lib/brain-context-model';
import { ComposerPopover } from './ComposerPopover';

/** Local-only view of the project memory a turn carried; nothing here reaches the provider. */
export const BrainContextChip = memo(function BrainContextChip({
  context, onShow, onIrrelevant,
}: {
  context: SessionBrainContext | null | undefined;
  /** Without an id, opens the memory overview. */
  onShow?: (id?: string) => void;
  /** The person says an entry the turn carried had nothing to do with it. */
  onIrrelevant?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const view = brainContextView(context);
  if (!view) return null;
  const [waved, setWaved] = useState<ReadonlySet<string>>(new Set());
  const carried = (item: BrainContextRow) => (
    <div key={item.id} className="asv-brain-row">
      {row(item)}
      {onIrrelevant && (
        <button
          type="button"
          className="asv-brain-wave"
          disabled={waved.has(item.id)}
          title="这条记忆与刚才的话题无关：不改动条目，之后同样相关时排得更靠后"
          onClick={() => { setWaved((old) => new Set(old).add(item.id)); onIrrelevant(item.id); }}
        >
          {waved.has(item.id) ? '已标记' : '不相关'}
        </button>
      )}
    </div>
  );
  function row(item: BrainContextRow) { return (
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
  ); }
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
        {view.included.length ? view.included.map(carried) : <div className="asv-pop-row-desc asv-context-hint">没有附带记忆</div>}
      </div>
      {view.held && (
        <div className="asv-pop-section">
          <div className="asv-pop-heading">相关但未附带（依据待复核或未知）</div>
          {view.withheld.map(row)}
          {view.moreWithheld > 0 && <div className="asv-pop-row-desc asv-context-hint">另有 {view.moreWithheld} 条</div>}
        </div>
      )}
      <div className="asv-pop-row-desc asv-context-hint">仅本地可见，不会发送给模型。点条目在右侧记忆面板查看依据与操作。</div>
      {onShow && (
        <button type="button" className="asv-pop-row" onClick={() => { setOpen(false); onShow(); }}>
          <span className="asv-pop-row-main"><span className="asv-pop-row-title">管理全部项目记忆…</span></span>
        </button>
      )}
    </ComposerPopover>
  );
});
