import type { CodexModelOption, ProviderModels, WorkstreamAgentView } from '../types';
import { effortLabel } from './composer-tokens';

type ComposerAgent = Pick<WorkstreamAgentView,
  'remoteDeviceId' | 'remoteTaskId' | 'role' | 'status' | 'waitingOn' | 'archived' | 'lastOutcomeUnknown' | 'pendingMessageCount' | 'pausedByPerson' | 'workspaceMode' | 'worktreePath' | 'integrationId'>;

export interface SubAgentControls {
  paused: boolean;
  /** Shown while a turn, a queue or an approval is under way. */
  canPause: boolean;
  canResume: boolean;
  /** Why the model cannot be changed right now, or null. */
  modelLock: string | null;
  /** The line beside the buttons, or null. */
  hint: string | null;
}

export function subAgentControls(agent: ComposerAgent, readOnly: boolean): SubAgentControls {
  if (agent.remoteDeviceId || agent.remoteTaskId) {
    return { paused: false, canPause: false, canResume: false, modelLock: '远端 Agent 不支持本地切换模型', hint: null };
  }
  const standalone = agent.role === 'task-agent' || agent.role === 'listener';
  const preparing = standalone && agent.workspaceMode === 'worktree' && !agent.worktreePath && !agent.integrationId;
  const usable = standalone && !agent.archived && !readOnly && !preparing;
  const paused = Boolean(agent.pausedByPerson) && !agent.archived;
  const busy = agent.status !== 'idle' || agent.waitingOn === 'permission';
  return {
    paused,
    canPause: usable && !paused && busy && !agent.lastOutcomeUnknown,
    canResume: usable && paused && !agent.lastOutcomeUnknown,
    modelLock: readOnly ? '当前快照只读'
      : !standalone ? 'Swarm 成员的模型由 Swarm 管理'
        : agent.archived ? '已归档的 Agent 不能切换模型'
          : preparing ? '工作区还在创建，建好后可以切换'
            : agent.lastOutcomeUnknown ? '先确认上一轮结果，再切换模型'
              : busy && !paused ? '先暂停再切换'
                : null,
    hint: paused
      ? `已暂停${agent.pendingMessageCount > 0 ? ` · ${agent.pendingMessageCount} 条排队` : ''}`
      : null,
  };
}

/** The round buttons, by the coordinator's rule: while it works 暂停 takes the place of 发送 until there is text; while paused 继续 does. */
export function composerButtons(controls: SubAgentControls | null, hasText: boolean): { pause: boolean; resume: boolean; send: boolean } {
  const pause = Boolean(controls?.canPause);
  // Sending resumes as well, but nothing can be sent before an unknown outcome is confirmed.
  const resume = Boolean(controls?.paused) && (!hasText || !controls!.canResume);
  return { pause, resume, send: !resume && (!pause || hasText) };
}

/** The one driver that takes no effort at all (`driverCapabilities(...).efforts`). */
const hasEfforts = (cliId: string) => cliId !== 'opencode';

/** What the agent runs on, as the composer names it: the chosen values, or what the CLI's defaults turned out to be. */
export function runsOnLabel(value: { cliId: string; model: string | null; effort?: string | null; effectiveModel?: string; effectiveEffort?: string }): { model: string; effort: string | null } {
  return {
    model: value.model ?? (value.effectiveModel ? `${value.effectiveModel}（默认）` : '默认模型'),
    effort: !hasEfforts(value.cliId) ? null : value.effort ? effortLabel(value.effort) : value.effectiveEffort ? `${effortLabel(value.effectiveEffort)}（默认）` : effortLabel(null),
  };
}

export interface SubAgentModelDraft { cliId: string; model: string; effort: string | null }

export const modelDraft = (agent: Pick<WorkstreamAgentView, 'cliId' | 'model' | 'effort'>): SubAgentModelDraft =>
  ({ cliId: agent.cliId, model: agent.model ?? '', effort: agent.effort ?? null });

const listedModel = (models: readonly CodexModelOption[], model: string) => models.find((entry) => entry.model === model || entry.id === model);

/** The levels the draft's model supports; an unlisted model gets the CLI's own ones, a CLI without efforts none. */
export function draftEffortLevels(provider: ProviderModels | null, model: string): string[] {
  if (!provider) return [];
  const id = model.trim();
  const listed = id ? listedModel(provider.models, id) : provider.models.find((entry) => entry.isDefault);
  return listed ? listed.efforts.map((entry) => entry.value) : provider.efforts;
}

/** Another model keeps the effort only when it supports it. */
export function withModel(draft: SubAgentModelDraft, model: string, provider: ProviderModels | null): SubAgentModelDraft {
  return { ...draft, model, effort: draft.effort && draftEffortLevels(provider, model).includes(draft.effort) ? draft.effort : null };
}

export function draftModelProblem(draft: SubAgentModelDraft, agent: Pick<WorkstreamAgentView, 'cliId' | 'model'>): string | null {
  const model = draft.model.trim();
  if (model.startsWith('-') || model.length > 128 || /\s/.test(model)) return '模型 ID 不能包含空格，也不能以 - 开头。';
  if (!model && draft.cliId === agent.cliId && agent.model) return '请选择一个模型。';
  return null;
}

export function modelDraftChanged(draft: SubAgentModelDraft, agent: Pick<WorkstreamAgentView, 'cliId' | 'model' | 'effort'>): boolean {
  return draft.cliId !== agent.cliId || draft.model.trim() !== (agent.model ?? '') || draft.effort !== (agent.effort ?? null);
}
