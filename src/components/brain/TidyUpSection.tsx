// Ported from stablyai/orca (9632b2a32d1) src/renderer/src/components/settings/bots/BotTidyUpSection.tsx — MIT.
// See THIRD_PARTY_NOTICES.md. 定期整理: the schedule, the last run with its review, and 立即整理.
import { useState } from 'react';
import type { BrainTarget, MemoryTidyUpView } from '../../types';
import { Button, Switch, SelectBox } from '../ui';
import { TIDY_UP_HALF_HOURS, tidyUpChangeCount, tidyUpRunMeta } from '../../lib/memory-panel-model';
import { toast } from '../../lib/toast';
import { TidyUpReviewDialog } from './TidyUpReviewDialog';

export function TidyUpSection({ target, view, onChanged, reviewOpen, onReviewOpenChange }: {
  target: BrainTarget | null;
  view: MemoryTidyUpView;
  onChanged: () => void;
  reviewOpen?: boolean;
  onReviewOpenChange?: (open: boolean) => void;
}) {
  const [ownReview, setOwnReview] = useState(false);
  const reviewing = reviewOpen ?? ownReview;
  const setReviewing = onReviewOpenChange ?? setOwnReview;
  const [saving, setSaving] = useState(false);
  const { setting, last } = view;
  const change = async (patch: Partial<MemoryTidyUpView['setting']>) => {
    setSaving(true);
    try {
      const saved = await window.vibeMeet?.orchestrationSettings?.set({ memoryTidyUp: patch });
      if (saved && !saved.ok) toast.error(saved.error);
    } finally {
      setSaving(false);
      onChanged();
    }
  };
  const tidyNow = async () => {
    if (!target) return;
    const result = await window.vibeMeet?.memory?.tidyNow({ target });
    if (result && !result.ok) toast.error(result.error);
    else if (result?.refused === 'busy') toast.info('这个项目有会话正在运行，等它结束后再整理');
    else if (result?.refused) toast.info('整理正在进行中');
    onChanged();
  };
  const undo = async (rowId: string) => {
    const result = await window.vibeMeet?.memory?.undo({ target, scope: 'project', rowId });
    if (result && !result.ok) toast.error(result.error);
    else if (result && !result.undone) toast.info('没有可撤回的内容：这些行之后又改过了。');
    onChanged();
  };
  const times = TIDY_UP_HALF_HOURS.includes(setting.at) ? TIDY_UP_HALF_HOURS : [...TIDY_UP_HALF_HOURS, setting.at].sort();
  return (
    <section className="mp-upkeep" aria-label="定期整理">
      <div className="mp-upkeep-head">
        <div>
          <strong>定期整理</strong>
          <span>{setting.on ? '有新对话时整理记忆' : '已关闭'}</span>
        </div>
        <Switch checked={setting.on} size="sm" disabled={saving} aria-label="定期整理" onCheckedChange={(on) => void change({ on })} />
      </div>
      {(view.turnedOff || !setting.on) && (
        <p className="mp-hint">
          {view.turnedOff
            ? `连续 10 次整理失败，已自动关闭。最后一次：${view.turnedOff}`
            : '合并重复、标记已变化的事实、把细节移入主题文件、把旧行移入 memory/archive.md。只改记忆文件，不执行命令、不碰代码。'}
        </p>
      )}
      {setting.on && (
        <>
          <div className="mp-upkeep-row">
            <span className="mp-upkeep-label">频率</span>
            <div className="mp-upkeep-controls">
              <SelectBox value={setting.every} disabled={saving} aria-label="重复" onChange={(e) => void change({ every: e.target.value === 'week' ? 'week' : 'night' })}>
                <option value="night">每天</option>
                <option value="week">每 7 天</option>
              </SelectBox>
              <span className="mp-muted">之后</span>
              <SelectBox value={setting.at} disabled={saving} aria-label="开始时间" onChange={(e) => void change({ at: e.target.value })}>
                {times.map((time) => <option key={time} value={time}>{time}</option>)}
              </SelectBox>
            </div>
          </div>
          <div className="mp-upkeep-row">
            <div className="mp-upkeep-last">
              <span className="mp-upkeep-label">上次整理</span>
              <span className="mp-muted">
                {last ? (
                  <>
                    {tidyUpRunMeta(last, false)} · {tidyUpChangeCount(last)} 处变更 ·{' '}
                    <button type="button" className="mp-link" onClick={() => setReviewing(true)}>查看</button>
                  </>
                ) : '还没有。有新对话后会在下一次整理时开始。'}
                {view.error && !view.turnedOff && <><br /><span className="mp-error">{view.error}</span></>}
              </span>
            </div>
            <Button variant="outline" size="sm" disabled={view.running || !target} onClick={() => void tidyNow()}>
              {view.running ? '整理中…' : '立即整理'}
            </Button>
          </div>
        </>
      )}
      {last && <TidyUpReviewDialog run={last} open={reviewing} onOpenChange={setReviewing} onUndo={() => last.rowId && void undo(last.rowId)} />}
    </section>
  );
}
