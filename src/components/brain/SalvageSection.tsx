// The salvage card under 「已记住」: status lines a tidy-up moved out of MEMORY.md that read as the
// person's own decisions, offered back once a week. The person answers in this card's reply box only
// (all / none / numbers); a chat message never answers it.
import { useEffect, useRef, useState } from 'react';
import type { BrainTarget, MemorySalvageView } from '../../types';
import { Button } from '../ui';
import { memoryLineText, salvageAnswerSummary, salvageDueLabel } from '../../lib/memory-panel-model';
import { toast } from '../../lib/toast';

export function SalvageSection({ target, view, onChanged, focusNonce }: {
  target: BrainTarget | null;
  view: MemorySalvageView;
  onChanged: () => void;
  focusNonce?: number;
}) {
  const [reply, setReply] = useState('');
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusNonce) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [focusNonce]);
  const send = async (text: string) => {
    const api = window.vibeMeet?.memory;
    if (!target || !api || sending || !text.trim()) return;
    setSending(true);
    try {
      const result = await api.salvageAnswer({ target, id: view.id, text: text.trim() });
      if (!result.ok) { toast.error(result.error); return; }
      toast.success(salvageAnswerSummary(result.answered));
      setReply('');
    } finally {
      setSending(false);
      onChanged();
    }
  };
  return (
    <section ref={ref} className="mp-upkeep mp-salvage" aria-label="可能要保留的决定">
      <div className="mp-upkeep-head">
        <div>
          <strong>可能要保留的决定</strong>
          <span>整理时移出了 {view.lines.length} 条像是你做过的决定 · {salvageDueLabel(view.expiresAt)}</span>
        </div>
      </div>
      <ol className="mp-salvage-list">
        {view.lines.map(({ n, line, note }) => (
          <li key={n}>
            <span className="mp-num mp-salvage-n">{n}</span>
            <div>
              <span className="mp-salvage-line">{memoryLineText(line)}</span>
              {note && <span className="mp-salvage-note">可能已被后来的一行取代：{memoryLineText(note)}</span>}
            </div>
          </li>
        ))}
      </ol>
      <p className="mp-hint">回复 all 全部放回、none 都不要，或写要放回的编号（如 1 3 5）。放回的行原样写回 MEMORY.md，可在历史里撤回；没选的不会再提。</p>
      <div className="mp-quick mp-salvage-reply">
        <input type="text" aria-label="回复这份提议" placeholder="all / none / 1 3 5" value={reply} readOnly={sending}
          onChange={(e) => setReply(e.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void send(reply); }
          }} />
        <Button size="sm" disabled={sending || !reply.trim() || !target} onClick={() => void send(reply)}>回复</Button>
      </div>
      <div className="mp-salvage-quick">
        <Button variant="outline" size="sm" disabled={sending || !target} onClick={() => void send('all')}>全部放回</Button>
        <Button variant="ghost" size="sm" disabled={sending || !target} onClick={() => void send('none')}>都不要</Button>
      </div>
    </section>
  );
}
