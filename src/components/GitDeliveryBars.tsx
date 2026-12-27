import { useState } from 'react';
import { GitCommitHorizontal, GitMerge, Hand, Play, RotateCcw, ShieldCheck, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { useSharedNow } from '../hooks/useSharedNow';
import {
  GIT_APPROVAL_DECISION_LABELS,
  GIT_APPROVAL_HINT,
  SESSION_TRUST_HINT,
  SESSION_TRUST_LABEL,
  gitApprovalFacts,
  gitApprovalOutcomeText,
  gitApprovalTitle,
  gitApprovalTrust,
  pendingKindLabel,
  pendingSteps,
  settleOutcomeLabel,
  shortOid,
  type PendingStep,
} from '../lib/git-delivery-ui-model';
import { gitDeliveryClient, type GitScopeId } from '../lib/git-delivery-client';
import type { IntegrationProgress } from '../lib/git-worktrees-outcome-model';
import type { GitApprovalDecision, GitApprovalOutcome, GitDeliveryApprovalView, GitDeliverySnapshot } from '../types';
import { LoadingSpinner } from './ui';

/** Action callbacks; the harness swaps in fakes. */
export interface GitDeliveryActions {
  takeover: (scope: GitScopeId) => Promise<{ ok: true } | { ok: false; error: string }>;
  resume: (scope: GitScopeId) => Promise<{ ok: true } | { ok: false; error: string }>;
  settle: (scope: GitScopeId, mode: 'reconcile' | 'discard', actorId?: string | null) => Promise<{ ok: true; result: { outcome: string } } | { ok: false; error: string }>;
  respondApproval: (scope: GitScopeId, approvalId: string, decision: GitApprovalDecision) => Promise<{ ok: true; outcome: GitApprovalOutcome } | { ok: false; error: string }>;
  revokeTrust: (scope: GitScopeId) => Promise<{ ok: true; revoked: boolean } | { ok: false; error: string }>;
}

export const liveGitDeliveryActions: GitDeliveryActions = {
  takeover: (scope) => gitDeliveryClient.takeover(scope),
  resume: (scope) => gitDeliveryClient.resume(scope),
  settle: (scope, mode, actorId) => gitDeliveryClient.settle(scope, mode, actorId),
  respondApproval: (scope, approvalId, decision) => gitDeliveryClient.respondApproval(scope, approvalId, decision),
  revokeTrust: (scope) => gitDeliveryClient.revokeTrust(scope),
};

/** Progress, target / integration branch and the person's pause / takeover / resume controls. */
export function GitIntegrationBar({
  scope,
  progress,
  takeoverInFlight,
  onTakeoverInFlight,
  actions = liveGitDeliveryActions,
}: {
  scope: GitScopeId;
  progress: IntegrationProgress;
  takeoverInFlight: boolean;
  onTakeoverInFlight: (value: boolean) => void;
  actions?: GitDeliveryActions;
}) {
  const [error, setError] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const controls = progress.controls;

  const stop = async () => {
    setError(null);
    onTakeoverInFlight(true);
    const res = await actions.takeover(scope);
    onTakeoverInFlight(false);
    if (!res.ok) setError(res.error);
  };
  const resume = async () => {
    setError(null);
    setResuming(true);
    const res = await actions.resume(scope);
    setResuming(false);
    if (!res.ok) setError(`恢复失败：${res.error}`);
  };

  return (
    <section className={`gdb-integration is-${controls.tone}`} aria-label="整合进度">
      <div className="gdb-row">
        <GitMerge size={13} />
        <strong className="gdb-progress-label">{progress.label}</strong>
        <span className={`gdb-state is-${controls.tone}`}>
          {(controls.state === 'stopping' || controls.state === 'running') && <LoadingSpinner size={10} />}
          {controls.label}
        </span>
      </div>
      <div className="gdb-bar" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.merged}>
        <span style={{ width: `${Math.round(progress.ratio * 100)}%` }} />
      </div>
      <div className="gdb-branches">
        <span title="最终目标">目标 <code>{progress.targetBranch}</code></span>
        <span title="整合分支">整合 <code>{progress.integrationBranch}</code></span>
      </div>
      {progress.conflictFiles.length > 0 && (
        <div className="gdb-conflicts">
          <TriangleAlert size={12} />
          <span>冲突文件 {progress.conflictFiles.length} 个：</span>
          <ul>
            {progress.conflictFiles.slice(0, 8).map((file) => <li key={file}><code>{file}</code></li>)}
            {progress.conflictFiles.length > 8 && <li>…</li>}
          </ul>
        </div>
      )}
      <div className="gdb-actions">
        {controls.canRetryStop && (
          <button type="button" className="wrp-btn is-danger" onClick={() => void stop()}>
            <RotateCcw size={12} /> 重试停止
          </button>
        )}
        {controls.canTakeover && (
          <button type="button" className="wrp-btn" onClick={() => void stop()}>
            <Hand size={12} /> 暂停并人工接管
          </button>
        )}
        {controls.canResume && (
          <button type="button" className="wrp-btn is-primary" disabled={resuming} onClick={() => void resume()}>
            {resuming ? <LoadingSpinner size={12} /> : <Play size={12} />} 恢复整合
          </button>
        )}
        {!controls.canResume && controls.resumeBlocked && controls.state !== 'stopping' && (
          <small className="gdb-muted">{controls.resumeBlocked}</small>
        )}
      </div>
      {error && <p className="wrp-inline-error">{error}</p>}
    </section>
  );
}

const ageText = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`);

/** Write-ahead steps that never finished: reconcile against Git, or discard by hand. */
export function GitPendingBar({
  scope,
  snapshot,
  now,
  actions = liveGitDeliveryActions,
}: {
  scope: GitScopeId;
  snapshot: GitDeliverySnapshot;
  now?: number;
  actions?: GitDeliveryActions;
}) {
  const hasPendingActions = Boolean(
    snapshot.integration?.pendingAction ||
    snapshot.agents?.some((a) => Boolean(a.pendingAction)) ||
    snapshot.members?.some((m) => Boolean(m.pendingAction)),
  );
  const sharedNow = useSharedNow(15_000, now === undefined && hasPendingActions);
  const steps = pendingSteps(snapshot, now ?? (sharedNow || Date.now())).filter((step) => step.stuck);
  if (!steps.length) return null;
  return (
    <section className="gdb-pending" aria-label="未完成的 Git 步骤">
      {steps.map((step) => (
        <PendingRow key={`${step.scope}:${step.actorId ?? ''}:${step.action.operationId}`} scope={scope} step={step} actions={actions} />
      ))}
    </section>
  );
}

function PendingRow({ scope, step, actions }: { scope: GitScopeId; step: PendingStep; actions: GitDeliveryActions }) {
  const [busy, setBusy] = useState<'reconcile' | 'discard' | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const run = async (mode: 'reconcile' | 'discard') => {
    setBusy(mode);
    setError(null);
    setOutcome(null);
    const res = await actions.settle(scope, mode, step.actorId);
    setBusy(null);
    setConfirmDiscard(false);
    if (res.ok) setOutcome(settleOutcomeLabel(res.result.outcome));
    else setError(res.error);
  };
  return (
    <div className="gdb-pending-row">
      <div className="gdb-row">
        <TriangleAlert size={12} />
        <span>
          <strong>{step.actorLabel}</strong> 的「{pendingKindLabel(step.action.kind)}」未完成（{ageText(step.ageMs)}前开始）
          {step.action.branch ? <> · <code>{step.action.branch}</code></> : null}
          {step.action.expectedSourceOid ? <> · {shortOid(step.action.expectedSourceOid)}</> : null}
        </span>
      </div>
      <div className="gdb-actions">
        <button type="button" className="wrp-btn" disabled={busy !== null} onClick={() => void run('reconcile')}>
          {busy === 'reconcile' ? <LoadingSpinner size={12} /> : <RotateCcw size={12} />} 重新核对
        </button>
        {confirmDiscard ? (
          <>
            <button type="button" className="wrp-btn is-danger" disabled={busy !== null} onClick={() => void run('discard')}>
              {busy === 'discard' ? <LoadingSpinner size={12} /> : <Trash2 size={12} />} 确认丢弃
            </button>
            <button type="button" className="wrp-btn" disabled={busy !== null} onClick={() => setConfirmDiscard(false)}>取消</button>
          </>
        ) : (
          <button
            type="button"
            className="wrp-btn"
            disabled={busy !== null || !step.canDiscard}
            title={step.discardBlocked ?? '只清除待定记录，不改动 Git'}
            onClick={() => setConfirmDiscard(true)}
          >
            <Trash2 size={12} /> 人工丢弃
          </button>
        )}
      </div>
      {!step.canDiscard && step.discardBlocked && <small className="gdb-muted">丢弃不可用：{step.discardBlocked}</small>}
      {outcome && <p className="gdb-outcome" role="status">{outcome}</p>}
      {error && <p className="wrp-inline-error">{error}</p>}
    </div>
  );
}

/** The exact operation of one ASK approval (shared by the Activity Center and the Worktrees panel). */
export function GitApprovalFacts({ view, variant }: { view: GitDeliveryApprovalView; variant: 'activity' | 'panel' }) {
  const facts = gitApprovalFacts(view);
  const shown = view.paths.slice(0, 20);
  return (
    <div className={`gda-facts is-${variant}`}>
      <dl>
        {facts.map((fact) => (
          <div key={fact.label} className="gda-fact">
            <dt>{fact.label}</dt>
            <dd className={fact.mono ? 'is-mono' : undefined} title={fact.title}>{fact.value}</dd>
          </div>
        ))}
      </dl>
      {view.tool === 'GitCommit' && view.paths.length > 0 && (
        <div className="gda-paths">
          <span>文件（{view.paths.length}）</span>
          <ul>
            {shown.map((path) => <li key={path}><code>{path}</code></li>)}
            {view.paths.length > shown.length && <li>…还有 {view.paths.length - shown.length} 个</li>}
          </ul>
        </div>
      )}
      <p className="gda-hint">{view.reason}。{GIT_APPROVAL_HINT}</p>
    </div>
  );
}

/** Sub-agent GitCommit / GitPush requests waiting for the person, and the session-trust pill. */
export function GitApprovalBar({
  scope,
  snapshot,
  actions = liveGitDeliveryActions,
}: {
  scope: GitScopeId;
  snapshot: GitDeliverySnapshot;
  actions?: GitDeliveryActions;
}) {
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const approvals = snapshot.approvals ?? [];
  const trusted = snapshot.sessionTrusted === true;
  if (!approvals.length && !trusted) return null;
  const revoke = async () => {
    setError(null);
    setRevoking(true);
    const res = await actions.revokeTrust(scope);
    setRevoking(false);
    if (!res.ok) setError(`撤销失败：${res.error}`);
  };
  return (
    <section className="gdb-approvals" aria-label="Git 审批">
      {trusted && (
        <div className="gdb-trust-pill" role="status" title={SESSION_TRUST_HINT}>
          <ShieldCheck size={12} />
          <span>{SESSION_TRUST_LABEL}</span>
          <button type="button" className="wrp-btn" disabled={revoking || snapshot.readOnly} onClick={() => void revoke()}>
            {revoking ? <LoadingSpinner size={12} /> : null} 撤销信任
          </button>
        </div>
      )}
      {error && <p className="wrp-inline-error">{error}</p>}
      {approvals.map((view) => (
        <ApprovalCard key={view.id} scope={scope} view={view} readOnly={snapshot.readOnly} actions={actions} />
      ))}
    </section>
  );
}

function ApprovalCard({ scope, view, readOnly, actions }: {
  scope: GitScopeId;
  view: GitDeliveryApprovalView;
  readOnly: boolean;
  actions: GitDeliveryActions;
}) {
  const [busy, setBusy] = useState<GitApprovalDecision | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (decision: GitApprovalDecision) => {
    setBusy(decision);
    setError(null);
    const res = await actions.respondApproval(scope, view.id, decision);
    setBusy(null);
    if (res.ok) setOutcome(gitApprovalOutcomeText(res.outcome));
    else setError(res.error);
  };
  const Icon = view.tool === 'GitCommit' ? GitCommitHorizontal : Upload;
  return (
    <div className="gdb-approval-card">
      <div className="gdb-row">
        <Icon size={13} />
        <strong className="gdb-progress-label">{gitApprovalTitle(view)}</strong>
        <span className="gdb-state is-warn">等待审批</span>
      </div>
      <GitApprovalFacts view={view} variant="panel" />
      <div className="gdb-actions">
        <button type="button" className="wrp-btn is-primary" disabled={busy !== null || readOnly} onClick={() => void run('allow-once')}>
          {busy === 'allow-once' ? <LoadingSpinner size={12} /> : null} {GIT_APPROVAL_DECISION_LABELS['allow-once']}
        </button>
        <button type="button" className="wrp-btn" disabled={busy !== null || readOnly} title={gitApprovalTrust(view).hint} onClick={() => void run('allow-session')}>
          {busy === 'allow-session' ? <LoadingSpinner size={12} /> : null} {gitApprovalTrust(view).label}
        </button>
        <button type="button" className="wrp-btn is-danger" disabled={busy !== null || readOnly} onClick={() => void run('deny')}>
          {busy === 'deny' ? <LoadingSpinner size={12} /> : null} {GIT_APPROVAL_DECISION_LABELS.deny}
        </button>
      </div>
      {outcome && <p className="gdb-outcome" role="status">{outcome}</p>}
      {error && <p className="wrp-inline-error">{error}</p>}
    </div>
  );
}
