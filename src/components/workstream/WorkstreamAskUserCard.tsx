import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, MessageCircleQuestion } from 'lucide-react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { SessionMarkdown } from '../agent-session/SessionMarkdown';
import {
  askCardAsker,
  askCardCounter,
  askCardHint,
  askCardNotice,
  askDetailToggleLabel,
  buildAskAnswers,
  hasAskDetailedContext,
  isRecommendedOption,
  pendingAskCards,
  toggleAskOption,
  type AskDraft,
} from '../../lib/workstream-ui-model';
import './workstream.css';

const EMPTY_DRAFT: AskDraft = { picked: {}, custom: {} };

/**
 * Non-blocking AskUser queue above the Orchestrator composer (I7): the Orchestrator keeps working
 * while the cards wait, and the composer below is never locked. Option chips and the custom answer
 * follow `WorkerNativeQuestionCard`'s visual language.
 */
export function WorkstreamAskUserCard({ workstreamId, onNotify }: { workstreamId: string; onNotify?: (message: string) => void }) {
  const subscribeSpace = useCallback((listener: () => void) => workstreamClient.subscribeSpace(workstreamId, listener), [workstreamId]);
  const snapshot = useSyncExternalStore(subscribeSpace, () => workstreamClient.spaceSnapshot(workstreamId));
  // The conversation's own Workstream: switching the sidebar never hides these cards.
  useEffect(() => workstreamClient.watchSpace(workstreamId), [workstreamId]);
  const cards = useMemo(() => pendingAskCards(snapshot?.askUserQueue ?? []), [snapshot?.askUserQueue]);
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, AskDraft>>({});
  const [busy, setBusy] = useState(false);
  const [openDetails, setOpenDetails] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (index >= cards.length) setIndex(Math.max(0, cards.length - 1));
  }, [cards.length, index]);
  const item = cards[Math.min(index, cards.length - 1)];
  if (!item || snapshot?.readOnly) return null;
  const draft = drafts[item.id] ?? EMPTY_DRAFT;
  const asker = askCardAsker(item, snapshot?.agents ?? []);
  const answers = buildAskAnswers(item, draft);
  const setDraft = (next: AskDraft) => setDrafts((all) => ({ ...all, [item.id]: next }));

  const submit = async (skip: boolean) => {
    setBusy(true);
    try {
      const res = await getWorkstreamTransport().answerAskUser({ workstreamId, askId: item.id, answers: skip ? null : answers });
      if (!res.ok) onNotify?.(res.error);
      else onNotify?.(askCardNotice(asker, skip));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="ws-ui ws-ask" role="group" aria-label="待你拍板的问题">
      <div className="ws-ask-head">
        <MessageCircleQuestion size={13} aria-hidden="true" />
        <strong>{askCardCounter(index, cards.length)}</strong>
        {asker.kind === 'agent' && (
          <span className="ws-ask-asker" title={asker.title}>@{asker.handle}{asker.taskId ? ` · ${asker.taskId}` : ''}</span>
        )}
        <span>{askCardHint(asker)}</span>
        {cards.length > 1 && (
          <span className="ws-ask-nav">
            <button type="button" className="ws-btn is-ghost" aria-label="上一组" disabled={index === 0} onClick={() => setIndex((i) => i - 1)}><ChevronLeft size={13} /></button>
            <button type="button" className="ws-btn is-ghost" aria-label="下一组" disabled={index >= cards.length - 1} onClick={() => setIndex((i) => i + 1)}><ChevronRight size={13} /></button>
          </span>
        )}
      </div>
      {item.questions.map((question, qi) => {
        const selected = draft.picked[qi] ?? [];
        return (
          <div className="ws-ask-q" key={qi}>
            <div>
              {question.header && <span className="ws-chip-header">{question.header}</span>}
              <span className="ws-ask-question">{question.question}</span>
              {question.multiSelect && <span className="ws-ask-context">（可多选）</span>}
            </div>
            {question.context && <p className="ws-ask-context">{question.context}</p>}
            {hasAskDetailedContext(question) && (() => {
              const key = `${item.id}:${qi}`;
              const open = Boolean(openDetails[key]);
              return (
                <div className="ws-ask-detail">
                  <button
                    type="button"
                    className="ws-ask-detail-toggle"
                    aria-expanded={open}
                    onClick={() => setOpenDetails((all) => ({ ...all, [key]: !open }))}
                  >
                    {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                    {askDetailToggleLabel(open)}
                  </button>
                  {open && (
                    <div className="ws-ask-detail-body">
                      <SessionMarkdown text={question.detailedContext!} variant="muted" />
                    </div>
                  )}
                </div>
              );
            })()}
            <div className="ws-ask-options">
              {question.options.map((option) => {
                const recommended = isRecommendedOption(option);
                const isSelected = selected.includes(option.label);
                return (
                  <button
                    key={option.label}
                    type="button"
                    title={option.description || undefined}
                    aria-pressed={isSelected}
                    disabled={busy}
                    className={`ws-option${recommended ? ' is-recommended' : ''}${isSelected ? ' is-selected' : ''}`}
                    onClick={() => setDraft(toggleAskOption(draft, qi, option.label, question.multiSelect))}
                  >
                    {option.label}{recommended && <small>(推荐)</small>}
                  </button>
                );
              })}
            </div>
            <input
              className="ws-ask-custom"
              type="text"
              placeholder="或输入其他答复…"
              aria-label={`${question.header || question.question} 的自定义答复`}
              disabled={busy}
              value={draft.custom[qi] ?? ''}
              onChange={(event) => setDraft({ ...draft, custom: { ...draft.custom, [qi]: event.target.value } })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && answers && !busy) {
                  event.preventDefault();
                  void submit(false);
                }
              }}
            />
          </div>
        );
      })}
      <div className="ws-ask-actions">
        <button type="button" className="ws-btn" disabled={busy} onClick={() => void submit(true)}>跳过</button>
        <button type="button" className="ws-btn is-primary" disabled={busy || !answers} onClick={() => void submit(false)}>答复</button>
      </div>
    </section>
  );
}
