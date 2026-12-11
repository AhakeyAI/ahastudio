import type { SessionContextUsage } from '../types';

export type ContextWatermarkLevel = 'ok' | 'warn' | 'alert';

export const CONTEXT_WATERMARK_WARN = 0.75;
export const CONTEXT_WATERMARK_ALERT = 0.85;

export interface ContextWatermarkView {
  percent: number;
  level: ContextWatermarkLevel;
  label: string;
  tooltip: string;
}

function formatTokens(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

/** The composer chip for a session's context occupancy; null when the window or usage is unknown. */
export function contextWatermarkView(usage: SessionContextUsage | null | undefined): ContextWatermarkView | null {
  if (!usage) return null;
  const { usedTokens, contextWindow } = usage;
  if (!Number.isFinite(usedTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0 || usedTokens <= 0) return null;
  const ratio = Number.isFinite(usage.ratio) ? Math.min(1, Math.max(0, usage.ratio)) : Math.min(1, usedTokens / contextWindow);
  const percent = Math.round(ratio * 100);
  const level: ContextWatermarkLevel = ratio >= CONTEXT_WATERMARK_ALERT ? 'alert' : ratio >= CONTEXT_WATERMARK_WARN ? 'warn' : 'ok';
  const source = usage.source === 'provider' ? '窗口由 CLI 上报' : '窗口按模型表估算';
  return {
    percent,
    level,
    label: `上下文 ${percent}%`,
    tooltip: `已用 ${formatTokens(usedTokens)} / 窗口 ${formatTokens(contextWindow)} tokens · ${source}`,
  };
}

export type OrchestratorMaintenanceMode = 'compact' | 'rollover';

/** Why the person cannot compact / roll over the Orchestrator right now; null when they can. */
export function orchestratorMaintenanceBlock(state: {
  running: boolean;
  readOnly: boolean;
  archived: boolean;
  closed?: boolean;
  missing?: boolean;
}): string | null {
  if (state.readOnly) return '工作流数据为只读，无法操作';
  if (state.archived) return '工作流已归档';
  if (state.missing) return 'Orchestrator 尚未启动';
  if (state.closed) return 'Orchestrator 会话已关闭';
  if (state.running) return 'Orchestrator 正在执行，等这一轮结束后再操作';
  return null;
}

/** Why the Orchestrator's driver cannot compact (capabilities say so); null when it can or is unknown. */
export function orchestratorCompactBlock(capabilities: { compact?: boolean } | null | undefined): string | null {
  return capabilities?.compact === false ? '当前 Orchestrator 驱动不支持压缩上下文，请改用「重置上下文（注入简报）」' : null;
}

export const ORCHESTRATOR_MAINTENANCE_STARTED: Record<OrchestratorMaintenanceMode, string> = {
  compact: '已开始压缩 Orchestrator 上下文',
  rollover: '已为 Orchestrator 开启新上下文，并注入工作流简报',
};
