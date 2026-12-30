import { TriangleAlert, Wrench } from 'lucide-react';
import { useState } from 'react';
import { RELATION_LABELS, type FixItem, type FixTarget } from '../../lib/fix-model';
import { failureText } from '../../lib/forge-model';
import type { ForgeFailure } from '../../types';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, LoadingSpinner, Select } from '../ui';

/** Picks what goes into a request and who gets it. It lands in a composer; the person sends it. */
export function RequestDialog({ title, description, note, groups, items, picked: initial, targets, preferred, ready, step, failure, canSubmit, submitLabel, onSubmit, onClose }: {
  title: string;
  description: string;
  /** What goes along whatever is picked. */
  note?: string;
  groups: readonly { label: string; kinds: readonly FixItem['kind'][] }[];
  items: readonly FixItem[];
  picked: readonly string[];
  targets: readonly FixTarget[];
  preferred: FixTarget['key'];
  /** The conversations in the repository are known. */
  ready: boolean;
  step: string | null;
  failure: ForgeFailure | null;
  canSubmit: (count: number) => boolean;
  submitLabel: (count: number) => string;
  onSubmit: (chosen: readonly FixItem[], target: FixTarget) => void;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(initial));
  const [choice, setChoice] = useState<string | null>(null);
  const target = targets.find(({ key }) => key === choice) ?? targets.find(({ key }) => key === preferred)!;
  const chosen = items.filter(({ id }) => picked.has(id));
  const toggle = (id: string) => setPicked((last) => {
    const next = new Set(last);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size="lg" className="fixd" busy={step !== null}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {note && <p className="fixd-about">{note}</p>}
        {items.length > 0 && <div className="fixd-items">
          {groups.map(({ label, kinds }) => {
            const rows = items.filter(({ kind }) => kinds.includes(kind));
            const all = rows.every(({ id }) => picked.has(id));
            return rows.length > 0 && (
              <fieldset key={label} disabled={step !== null}>
                <legend>{label}</legend>
                {rows.length > 1 && (
                  <button
                    type="button" className="fixd-all"
                    onClick={() => setPicked((last) => new Set(all ? [...last].filter((id) => !rows.some((row) => row.id === id)) : [...last, ...rows.map(({ id }) => id)]))}
                  >
                    {all ? '取消全选' : '全选'}
                  </button>
                )}
                {rows.map((row) => (
                  <label key={row.id} className="fixd-item">
                    <input type="checkbox" checked={picked.has(row.id)} onChange={() => toggle(row.id)} />
                    <span>
                      <span className="fixd-item-head">
                        <strong>{row.title}</strong>
                        {row.author && <small data-outside={row.relation === 'outside' || undefined}>{row.author}{row.relation && row.relation !== 'self' ? ` · ${RELATION_LABELS[row.relation]}` : ''}</small>}
                      </span>
                      {row.excerpt && <span className="fixd-excerpt">{row.excerpt}</span>}
                    </span>
                  </label>
                ))}
              </fieldset>
            );
          })}
        </div>}
        <div className="fixd-target">
          <span id="fixd-target">交给</span>
          <Select
            aria-label="交给" value={ready ? target.key : ''} placeholder="正在查找对话…" disabled={step !== null || !ready} onValueChange={setChoice}
            options={targets.map(({ key, label, hint }) => ({ value: key, label: <span className="fixd-choice"><span>{label}</span><small>{hint}</small></span> }))}
          />
          {ready && target.warning && <p className="fixd-warning" role="status"><TriangleAlert size={13} aria-hidden="true" />{target.warning}</p>}
        </div>
        {failure && <p className="fixd-error" role="alert">{failureText(failure)}</p>}
        <DialogFooter>
          <span className="fixd-note">{step ? <><LoadingSpinner size={12} /> {step}</> : '只填入输入框，由你检查后发送'}</span>
          <Button variant="outline" size="sm" disabled={step !== null} onClick={onClose}>取消</Button>
          <Button size="sm" disabled={step !== null || !ready || !canSubmit(chosen.length)} onClick={() => onSubmit(chosen, target)}>
            <Wrench size={13} aria-hidden="true" />{submitLabel(chosen.length)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
