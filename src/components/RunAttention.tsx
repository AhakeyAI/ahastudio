import type { OrchestrationSnapshot } from '../types';

export function summarizeRunAttention(snapshot: OrchestrationSnapshot, runId?: string): string {
  if (!runId) return '';
  const human = (snapshot.openApprovals ?? []).filter(a => a.runId === runId).length
    + (snapshot.pendingProposals ?? []).filter(p => p.runId === runId).length;
  const questions = snapshot.questions.filter(q => q.runId === runId && q.status === 'pending').length
    + (snapshot.openNativeQuestions ?? []).filter(q => q.runId === runId && q.status === 'pending').length;
  const review = snapshot.dispatches.filter(d => d.runId === runId && (d.stage === 'needs_reconciliation' || d.stage === 'awaiting_review')).length
    + snapshot.tasks.filter(t => t.runId === runId && t.workerLaunchIntent?.state === 'needs_reconciliation').length;
  const cleanup = (snapshot.cleanupAttention ?? []).filter(c => c.runId === runId).length;
  const queued = snapshot.tasks.filter(t => t.runId === runId && t.queuedLaunch).length;
  return [
    human && `等你授权 ${human}`,
    questions && `待回答 ${questions}`,
    review && `待核对 ${review}`,
    cleanup && `待清理 ${cleanup}`,
    queued && `排队 ${queued}`,
  ].filter(Boolean).join(' · ');
}

export function RunAttention({ snapshot, runId }: { snapshot: OrchestrationSnapshot; runId?: string }) {
  const summary = summarizeRunAttention(snapshot, runId);
  if (!summary) return null;
  return <button type="button" title="打开本轮协作处理待办" onClick={() =>
    window.dispatchEvent(new CustomEvent('aha:open-orchestration-board', { detail: { runId } }))
  }>{summary}</button>;
}
