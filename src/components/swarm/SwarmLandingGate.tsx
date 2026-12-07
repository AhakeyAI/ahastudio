import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, EyeOff, GitBranch, RotateCw, ShieldCheck, TestTube2 } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  resolveVisibleLandingGate,
  summarizeLandingGate,
} from '../../lib/workstream-panel-model';
import type {
  OrchestrationReviewFinding,
  OrchestrationVerificationRecord,
  Workstream,
  WorkstreamAgentView,
  WorkstreamTask,
} from '../../types';

export interface WorkstreamLandingGateContext {
  workstreamId: string;
  workstream: Workstream | null;
  tasks: readonly WorkstreamTask[];
  agents?: readonly WorkstreamAgentView[];
  verifications?: readonly OrchestrationVerificationRecord[];
  selectedTaskId?: string | null;
  readOnly: boolean;
}

const VERIFY_LABELS: Record<string, string> = {
  none: '未运行', queued: '排队中', running: '运行中', passed: '通过', failed: '未通过', error: '无法执行', interrupted: '被中断', stale: '已过期',
};
const BLIND_LABELS: Record<string, string> = { none: '未开始', running: '审查中', passed: '通过', rejected: '驳回', skipped: '已跳过' };
const tone = (status: string) =>
  status === 'passed' ? 'ok' : status === 'failed' || status === 'error' || status === 'rejected' ? 'bad'
    : status === 'running' || status === 'queued' ? 'info' : 'idle';

function Findings({ title, items, kind }: { title: string; items: OrchestrationReviewFinding[]; kind: 'block' | 'advice' }) {
  if (items.length === 0) return null;
  return (
    <div className={`swarm-gate-findings is-${kind}`}>
      <b>{title}</b>
      <ul>
        {items.map((f, i) => (
          <li key={`${f.location}-${i}`}>
            <span className="swarm-sev">{f.severity}</span>
            <div>
              <span className="swarm-gate-finding-title">{f.title}</span>
              <code>{f.location}</code>
              {f.evidence && <p>{f.evidence}</p>}
              {f.fix && <p className="swarm-muted">建议：{f.fix}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Conditional exit gate pinned under the panel (§7.5):
 * - Hidden in Workstream mode unless the active/selected task or nested Swarm has
 *   `deliveryTarget === 'local-main'` with integration branch changes;
 * - Always shown in S2 rollback mode (`!workstreamContext`) when a Swarm is loaded;
 * - Handles both standalone writable tasks (`targetType: 'task'`) and nested Swarms (`targetType: 'swarm'`).
 */
export function SwarmLandingGate({
  detail,
  workstreamContext,
  onNotify,
}: {
  detail?: SwarmDetail | null;
  workstreamContext?: WorkstreamLandingGateContext | null;
  onNotify?: (message: string) => void;
}) {
  const resolved = useMemo(
    () =>
      resolveVisibleLandingGate({
        workstreamMode: Boolean(workstreamContext),
        readOnly: workstreamContext?.readOnly ?? Boolean(detail?.readOnly),
        workstream: workstreamContext?.workstream ?? null,
        tasks: workstreamContext?.tasks ?? [],
        agents: workstreamContext?.agents,
        verifications: workstreamContext?.verifications,
        selectedTaskId: workstreamContext?.selectedTaskId ?? null,
        swarmDetail: detail ?? null,
      }),
    [workstreamContext, detail],
  );

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'verify' | 'confirm' | null>(null);
  const [armed, setArmed] = useState(false);

  const gateHead = resolved?.gate.headCommit ?? null;
  // Include workstreamId so switching between identical TASK-N ids in different Workstreams always disarms (P2-06).
  const gateTargetKey = resolved
    ? `${workstreamContext?.workstreamId ?? 's2'}:${resolved.targetType}:${resolved.targetId}`
    : null;

  // Disarm confirmation whenever the target or headCommit drifts (I6).
  useEffect(() => {
    setArmed(false);
  }, [gateHead, gateTargetKey]);

  const gate = useMemo(() => (resolved ? summarizeLandingGate(resolved) : null), [resolved]);

  if (!resolved || !gate) return null;

  const raw = resolved.gate;
  const record = gate.verification.record;

  const rerun = async () => {
    if (resolved.readOnly) return;
    setBusy('verify');
    try {
      if (workstreamContext) {
        const res = await getWorkstreamTransport().triggerVerification({
          workstreamId: workstreamContext.workstreamId,
          targetType: resolved.targetType,
          targetId: resolved.targetId,
        });
        onNotify?.(res.ok ? '已触发宿主验证' : res.error);
        if (res.ok) {
          void workstreamClient.refreshSpace(workstreamContext.workstreamId);
          void workstreamClient.refresh();
        }
      } else {
        const res = await getSwarmTransport().verify({ swarmId: resolved.targetId, scope: 'integration' });
        onNotify?.(res.ok ? '已排队集成分支宿主验证' : res.error);
      }
    } finally {
      setBusy(null);
    }
  };

  const confirm = async () => {
    if (!raw.headCommit || resolved.readOnly) return;
    if (!armed) {
      setArmed(true);
      return;
    }
    setBusy('confirm');
    try {
      if (workstreamContext) {
        const res = await getWorkstreamTransport().confirmLandingPublish({
          workstreamId: workstreamContext.workstreamId,
          targetType: resolved.targetType,
          targetId: resolved.targetId,
          headCommit: raw.headCommit,
        });
        onNotify?.(res.ok ? `已合入本地 ${resolved.targetBranch}（未推送远端）` : res.error);
        if (res.ok) {
          void workstreamClient.refreshSpace(workstreamContext.workstreamId);
          void workstreamClient.refresh();
        }
      } else {
        const res = await getSwarmTransport().confirmPublish({ swarmId: resolved.targetId, headCommit: raw.headCommit });
        onNotify?.(res.ok ? `已合入本地 ${resolved.targetBranch}（未推送远端）` : res.error);
      }
    } finally {
      setBusy(null);
      setArmed(false);
    }
  };

  return (
    <footer className={`swarm-gate${open ? ' is-open' : ''}${gate.canConfirm ? ' is-ready' : ''}${raw.status === 'published' ? ' is-published' : ''}`}>
      {open && (
        <div className="swarm-gate-detail">
          <section>
            <h5>
              <span className="swarm-gate-heading-label"><GitBranch size={12} /> 集成分支</span>
              {workstreamContext && (
                <span className="swarm-chip swarm-gate-target-chip" title={`${resolved.targetType === 'task' ? '独立任务' : '嵌套 Swarm'} · ${resolved.label}`}>
                  {resolved.targetType === 'task' ? '独立任务' : '嵌套 Swarm'} · {resolved.label}
                </span>
              )}
            </h5>
            <p>
              {gate.integration.branch ?? (resolved.targetType === 'task' && resolved.canVerify ? 'detached HEAD（独立 worktree）' : '还没有成员落盘')}
              {gate.integration.head ? ` @ ${gate.integration.head.slice(0, 10)}` : ''} · 已落盘 {gate.integration.landed} 次 → 目标 {resolved.targetBranch}
            </p>
          </section>
          <section>
            <h5>
              <TestTube2 size={12} /> 宿主验证 <span className={`swarm-pill is-${tone(gate.verification.status)}`}>{VERIFY_LABELS[gate.verification.status] ?? gate.verification.status}</span>
              <span className="swarm-spacer" />
              <button type="button" className="swarm-mini-btn" disabled={busy !== null || !resolved.canVerify || resolved.readOnly} onClick={() => void rerun()}>
                <RotateCw size={11} className={busy === 'verify' ? 'swarm-spin' : ''} /> 重跑
              </button>
            </h5>
            {record ? (
              <ul className="swarm-gate-results">
                {record.results.map((r) => (
                  <li key={r.name} className={r.required && (r.timedOut || r.exitCode !== 0) ? 'is-bad' : 'is-ok'}>
                    <span>{r.required && (r.timedOut || r.exitCode !== 0) ? '✗' : '✓'} {r.name}</span><span className="swarm-muted swarm-tnum">{Math.round(r.durationMs / 1000)}s{r.timedOut ? ' · 超时' : r.exitCode !== null && r.exitCode !== 0 ? ` · exit ${r.exitCode}` : ''}</span>
                    {(r.timedOut || r.exitCode !== 0) && r.outputTail && <pre>{r.outputTail}</pre>}
                  </li>
                ))}
                {record.error && <li className="is-bad">{record.error}</li>}
                {record.results.length === 0 && !record.error && <li className="swarm-muted">快照 {record.snapshotOid.slice(0, 10)} · {VERIFY_LABELS[record.status]}</li>}
              </ul>
            ) : gate.verification.status === 'passed' && raw.verificationId ? (
              <p className="swarm-muted">已通过宿主验证（记录 {raw.verificationId}{gate.integration.head ? ` · 快照 ${gate.integration.head.slice(0, 10)}` : ''}）。</p>
            ) : <p className="swarm-muted">未配置或尚未运行；验证命令只在设置页的「宿主验证」里维护。</p>}
          </section>
          <section>
            <h5><EyeOff size={12} /> 出口跨 CLI 盲审 <span className={`swarm-pill is-${tone(gate.blind.status)}`}>{BLIND_LABELS[gate.blind.status]}</span>
              {gate.blind.cli && <span className="swarm-muted">{gate.blind.cli}{raw.blindReviewSingleCli ? ' · single-cli' : ''}</span>}
            </h5>
            {raw.skipBlindReviewReason && <p className="swarm-muted">跳过理由：{raw.skipBlindReviewReason}</p>}
            {raw.blindReviewSummary && <p>{raw.blindReviewSummary}</p>}
            <Findings title="阻断（P0 / P1）" items={gate.blind.blocking} kind="block" />
            <Findings title="建议（P2，不阻断）" items={gate.blind.advisory} kind="advice" />
          </section>
          {raw.publishSummary && (
            <section>
              <h5><ShieldCheck size={12} /> 本次合入摘要</h5>
              <pre className="swarm-gate-summary">{raw.publishSummary}</pre>
            </section>
          )}
        </div>
      )}
      <div className="swarm-gate-bar">
        <button type="button" className="swarm-gate-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={open ? '收起闸门详情' : '查看闸门详情'}>
          <ShieldCheck size={13} />
          <b>Landing Gate</b>
          {workstreamContext && <span className="swarm-chip">{resolved.targetType === 'task' ? resolved.targetId : 'Swarm'}</span>}
          <span className="swarm-muted">{gate.stage}</span>
          {open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
        </button>
        <span className="swarm-gate-chips">
          <span className={`swarm-pill is-${gate.integration.head ? 'info' : 'idle'}`} title="集成分支改动"><GitBranch size={10} /> {gate.integration.landed}</span>
          <span className={`swarm-pill is-${tone(gate.verification.status)}`} title="宿主验证"><TestTube2 size={10} /> {VERIFY_LABELS[gate.verification.status]}</span>
          <span className={`swarm-pill is-${tone(gate.blind.status)}`} title="出口盲审">
            <EyeOff size={10} /> {BLIND_LABELS[gate.blind.status]}{gate.blind.blocking.length ? ` · P0/P1 ${gate.blind.blocking.length}` : ''}{gate.blind.advisory.length ? ` · P2 ${gate.blind.advisory.length}` : ''}
          </span>
        </span>
        <span className="swarm-spacer" />
        {gate.canConfirm && (
          <button
            type="button"
            className={`swarm-btn is-primary${armed ? ' is-armed' : ''}`}
            disabled={busy !== null || resolved.readOnly}
            title={`按精确集成头 ${raw.headCommit} 合入本地 ${resolved.targetBranch}；HEAD 漂移则拒绝，永不推送远端`}
            onClick={() => void confirm()}
            onBlur={() => setArmed(false)}
          >
            {busy === 'confirm' ? '合入中…' : armed ? `再次点击确认 @ ${raw.headCommit!.slice(0, 8)}` : '确认合入主线'}
          </button>
        )}
        {gate.canConfirm && <span className="swarm-muted swarm-gate-chat-hint">或在主对话里回复确认</span>}
        {raw.status === 'published' && raw.publishedCommit && <span className="swarm-pill is-ok">已合入 {raw.publishedCommit.slice(0, 8)}</span>}
      </div>
    </footer>
  );
}
