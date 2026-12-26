import { useCallback, useEffect, useState } from 'react';
import { Check, ChevronUp } from 'lucide-react';
import { useProviderModels } from '../../hooks/useProviderModels';
import { cliLabel } from '../../lib/agent-model-settings';
import { effortLabel } from '../../lib/composer-tokens';
import {
  draftEffortLevels, draftModelProblem, modelDraft, modelDraftChanged, runsOnLabel, withModel, type SubAgentModelDraft,
} from '../../lib/sub-agent-composer';
import type { AgentDriverId, WorkstreamAgentView } from '../../types';
import { ComposerPopover } from '../agent-session/ComposerPopover';
import { TerminalProfileIcon } from '../TerminalProfileIcon';

export interface RunsOn { cliId: string; model: string | null; effort?: string | null; effectiveModel?: string; effectiveEffort?: string }

/** CLI, model id and effort as plain text (Swarm members, or an agent whose model cannot change now). */
export function RunsOnText({ value }: { value: RunsOn }) {
  const label = runsOnLabel(value);
  return (
    <>
      <TerminalProfileIcon id={value.cliId} size={13} />
      <span className="asv-tool-label">{label.model}</span>
      {label.effort && <span className="asv-tool-sub" title="推理强度">{label.effort}</span>}
    </>
  );
}

/** The composer's model control: always names what the agent runs on, and opens once the agent is paused or idle. */
export function SubAgentModelPicker({
  agent, availableClis, lock, busy, onApply,
}: {
  agent: WorkstreamAgentView;
  availableClis: readonly string[];
  lock: string | null;
  busy: boolean;
  /** Resolves to true once the change was accepted. */
  onApply: (draft: SubAgentModelDraft) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => modelDraft(agent));
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (lock) setOpen(false);
  }, [lock]);

  const provider = useProviderModels(open ? draft.cliId as AgentDriverId : null);
  const label = runsOnLabel(agent);
  const clis = [agent.cliId, ...availableClis.filter((cli) => cli !== agent.cliId)];
  const switching = draft.cliId !== agent.cliId;
  const rows = provider?.models.length
    ? provider.models.map((entry) => ({ id: entry.model, title: entry.displayName, detail: entry.displayName === entry.model ? entry.description : entry.model, isDefault: entry.isDefault }))
    : (provider?.suggestions ?? []).map((id) => ({ id, title: id, detail: '', isDefault: false }));
  const efforts = draftEffortLevels(provider, draft.model);
  const problem = draftModelProblem(draft, agent);
  const changed = modelDraftChanged(draft, agent);
  const pickedInList = rows.some((row) => row.id === draft.model);

  const apply = async () => {
    if (await onApply({ ...draft, model: draft.model.trim() })) setOpen(false);
  };

  return (
    <ComposerPopover
      open={open}
      onClose={close}
      align="end"
      className="sam-pop"
      trigger={(
        <button
          type="button"
          className={`asv-tool-btn sam-trigger${open ? ' is-open' : ''}`}
          aria-disabled={Boolean(lock) || undefined}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={`${cliLabel(agent.cliId)} · ${label.model}${label.effort ? ` · 推理强度 ${label.effort}` : ''}\n${lock ?? '点击切换模型或推理强度，下一轮开始生效'}`}
          onClick={() => {
            if (lock || busy) return;
            setDraft(modelDraft(agent));
            setOpen((value) => !value);
          }}
        >
          <RunsOnText value={agent} />
          {!lock && <ChevronUp size={12} aria-hidden="true" />}
        </button>
      )}
    >
      {clis.length > 1 && (
        <div className="asv-pop-section">
          <div className="asv-pop-heading">CLI</div>
          <div className="sam-chips" role="radiogroup" aria-label="CLI">
            {clis.map((cli) => (
              <button
                key={cli}
                type="button"
                role="radio"
                aria-checked={cli === draft.cliId}
                className={cli === draft.cliId ? 'is-selected' : ''}
                onClick={() => setDraft(cli === agent.cliId ? modelDraft(agent) : { cliId: cli, model: '', effort: null })}
              >
                <TerminalProfileIcon id={cli} size={12} /> {cliLabel(cli)}
              </button>
            ))}
          </div>
          {switching && <div className="asv-pop-note is-warn">将开启新会话，通过交接摘要延续任务；工作区和分支不变。</div>}
        </div>
      )}
      <div className="asv-pop-section">
        <div className="asv-pop-heading">模型</div>
        <div className="asv-pop-list sam-models" role="listbox" aria-label="模型">
          {(switching || !agent.model) && (
            <button type="button" role="option" aria-selected={!draft.model} className={`asv-pop-row${draft.model ? '' : ' is-selected'}`} onClick={() => setDraft((prev) => withModel(prev, '', provider))}>
              <span className="asv-pop-row-main"><span className="asv-pop-row-title">CLI 默认模型</span></span>
              {!draft.model && <Check size={14} aria-hidden="true" />}
            </button>
          )}
          {rows.map((row) => (
            <button key={row.id} type="button" role="option" aria-selected={row.id === draft.model} className={`asv-pop-row${row.id === draft.model ? ' is-selected' : ''}`} onClick={() => setDraft((prev) => withModel(prev, row.id, provider))}>
              <span className="asv-pop-row-main">
                <span className="asv-pop-row-title">{row.title}{row.isDefault && <span className="asv-pop-badge">默认</span>}</span>
                {row.detail && <span className="asv-pop-row-desc">{row.detail}</span>}
              </span>
              {row.id === draft.model && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
          {!provider && <div className="asv-pop-note">正在读取模型列表…</div>}
        </div>
        <input
          className="sam-input"
          value={pickedInList ? '' : draft.model}
          placeholder="或手动输入模型 ID"
          aria-label="手动输入模型 ID"
          spellCheck={false}
          onChange={(event) => setDraft((prev) => ({ ...prev, model: event.target.value }))}
        />
      </div>
      {efforts.length > 0 && (
        <div className="asv-pop-section">
          <div className="asv-pop-heading">推理强度</div>
          <div className="sam-chips" role="radiogroup" aria-label="推理强度">
            {[null, ...efforts].map((effort) => (
              <button
                key={effort ?? 'default'}
                type="button"
                role="radio"
                aria-checked={effort === draft.effort}
                className={effort === draft.effort ? 'is-selected' : ''}
                title={effort ?? '使用 CLI 自己的默认强度'}
                onClick={() => setDraft((prev) => ({ ...prev, effort }))}
              >
                {effortLabel(effort)}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="asv-pop-foot sam-foot">
        <span className={problem && changed ? 'is-bad' : ''}>{problem && changed ? problem : '下一轮开始生效，协调者不能再改'}</span>
        <button type="button" className="swarm-btn is-primary" disabled={!changed || Boolean(problem) || busy} onClick={() => void apply()}>
          {busy ? '切换中…' : switching ? '切换 CLI' : '应用'}
        </button>
      </div>
    </ComposerPopover>
  );
}
