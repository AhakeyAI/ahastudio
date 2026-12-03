import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Image as ImageIcon, RefreshCw, X } from 'lucide-react';
import type {
  OrchestrationBoardAsset,
  OrchestrationCleanupAttention,
  OrchestrationRunOverview,
  RunOverviewLifecycle,
  RunOverviewMember,
  RunOverviewScreenshot,
} from '../types';
import { getOrchestrationTransport, type TransportResult } from '../lib/orchestration-transport';
import {
  CLEANUP_KIND_LABELS,
  describeFact,
  groupMembersByLifecycle,
  LIFECYCLE_LABELS,
  memberLifecycleDetail,
  screenshotLabels,
  threadChips,
  verificationChip,
} from '../lib/orchestration-overview-model';
import './orchestration-board-overview.css';

type AssetResult = TransportResult<{ asset: OrchestrationBoardAsset }>;
const MAX_CACHED_ASSETS = 48;
const assetCache = new Map<string, Promise<AssetResult>>();

// Screenshots are immutable per (run, post, index), so a small shared cache spares repeat reads.
function loadAsset(runId: string, assetId: string): Promise<AssetResult> {
  const key = `${runId}:${assetId}`;
  let hit = assetCache.get(key);
  if (hit) {
    assetCache.delete(key);
  } else {
    hit = getOrchestrationTransport().boardAsset({ runId, assetId });
    void hit.then((res) => { if (!res.ok) assetCache.delete(key); });
  }
  assetCache.set(key, hit);
  while (assetCache.size > MAX_CACHED_ASSETS) assetCache.delete(assetCache.keys().next().value!);
  return hit;
}

function timeLabel(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function AssetThumb({ runId, shot, label, onOpen }: {
  runId: string;
  shot: RunOverviewScreenshot;
  label: string;
  onOpen: (asset: OrchestrationBoardAsset | null, error: string | null) => void;
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [state, setState] = useState<{ asset: OrchestrationBoardAsset | null; error: string | null }>({ asset: null, error: null });
  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: '120px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void loadAsset(runId, shot.assetId).then((res) => {
      if (!cancelled) setState(res.ok ? { asset: res.asset, error: null } : { asset: null, error: res.error });
    });
    return () => { cancelled = true; };
  }, [visible, runId, shot.assetId]);
  return (
    <button
      ref={ref}
      type="button"
      className={`obp-overview-thumb ${state.error ? 'is-error' : ''}`}
      title={state.error ?? (shot.caption || shot.path)}
      onClick={() => onOpen(state.asset, state.error)}
    >
      {state.asset ? <img src={state.asset.dataUrl} alt={shot.caption || shot.path} /> : (
        <span className="obp-overview-thumb-placeholder"><ImageIcon size={14} />{state.error ? '无法显示' : '加载中'}</span>
      )}
      {label && <span className="obp-overview-thumb-label">{label}</span>}
    </button>
  );
}

function MemberRow({ member, busyId, canRetire, onRetire, onRelease, onFocus }: {
  member: RunOverviewMember;
  busyId: string | null;
  canRetire: boolean;
  onRetire: (member: RunOverviewMember) => void;
  onRelease: (member: RunOverviewMember) => void;
  onFocus: (member: RunOverviewMember) => void;
}) {
  const meta = [member.cliId, member.model].filter(Boolean).join('/');
  const tone = member.lifecycle === 'working' ? 'accent'
    : member.failed ? 'error'
      : member.standby === 'dormant' ? 'warn'
        : member.lifecycle === 'standby' ? 'ok' : 'muted';
  return (
    <div className="obp-overview-member">
      <button type="button" className="obp-overview-member-main" onClick={() => onFocus(member)}>
        <span className={`obp-status-dot tone-${tone}`} />
        <strong>@{member.role}</strong>
        {meta && <span className="obp-overview-dim">{meta}</span>}
        {member.reviewer && <span className="obp-stage-pill">评审</span>}
        <span className={`obp-stage-pill tone-${tone}`}>{memberLifecycleDetail(member)}</span>
        {member.branch && <span className="obp-overview-dim obp-overview-mono">{member.branch}</span>}
      </button>
      {member.canRetire && canRetire && (
        <button type="button" className="wrp-btn obp-btn-sm" disabled={busyId === `retire:${member.dispatchId}`} onClick={() => onRetire(member)}>
          退休
        </button>
      )}
      {member.canRelease && (
        <button type="button" className="wrp-btn obp-btn-sm" disabled={busyId === `rel:${member.dispatchId}`} onClick={() => onRelease(member)}>
          释放
        </button>
      )}
    </div>
  );
}

function CleanupRow({ entry, busyId, canResolve, onResolve }: {
  entry: OrchestrationCleanupAttention;
  busyId: string | null;
  canResolve: boolean;
  onResolve: (entry: OrchestrationCleanupAttention, action: 'recheck' | 'dismiss') => void;
}) {
  const busy = busyId === `cleanup:${entry.id}`;
  return (
    <div className="obp-overview-alert">
      <div className="obp-overview-alert-head">
        <strong>{CLEANUP_KIND_LABELS[entry.kind] ?? entry.kind}</strong>
        <span className={`obp-stage-pill tone-${entry.status === 'pending' ? 'accent' : 'warn'}`}>
          {entry.status === 'pending' ? '持续重试中' : '需要人工处理'}
        </span>
        <span className="obp-overview-dim">已尝试 {entry.attempts} 次</span>
        {canResolve && (
          <span className="obp-overview-alert-actions">
            <button type="button" className="wrp-btn obp-btn-sm" disabled={busy} onClick={() => onResolve(entry, 'recheck')}>
              <RefreshCw size={11} /> 重新检查
            </button>
            <button type="button" className="wrp-btn is-danger obp-btn-sm" disabled={busy} onClick={() => onResolve(entry, 'dismiss')}>
              放弃清理
            </button>
          </span>
        )}
      </div>
      <div className="obp-overview-mono obp-overview-dim">{entry.worktreePath}{entry.branch ? ` · ${entry.branch}` : ''}</div>
      {entry.lastError && <div className="obp-overview-error">{entry.lastError}</div>}
    </div>
  );
}

export interface OrchestrationBoardOverviewProps {
  runId: string;
  overview: OrchestrationRunOverview | null;
  error: string | null;
  busyId: string | null;
  canRetire: boolean;
  canResolveCleanup: boolean;
  canVerify?: boolean;
  onVerify?: (target: { dispatchId: string; role: string | null } | { run: true }) => void;
  onRetire: (member: RunOverviewMember) => void;
  onRelease: (member: RunOverviewMember) => void;
  onResolveCleanup: (entry: OrchestrationCleanupAttention, action: 'recheck' | 'dismiss') => void;
  onFocusMember: (member: RunOverviewMember) => void;
  onJumpToPost: (seq: number) => void;
}

/** The run at a glance: goal, delivery threads, member lifecycle, cleanup alerts and visual changes. */
export function OrchestrationBoardOverview(props: OrchestrationBoardOverviewProps) {
  const { runId, overview, error, busyId } = props;
  const [showRetired, setShowRetired] = useState(false);
  const [lightbox, setLightbox] = useState<{
    seq: number;
    shot: RunOverviewScreenshot;
    asset: OrchestrationBoardAsset | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    if (!lightbox || lightbox.asset || lightbox.error) return;
    let cancelled = false;
    void loadAsset(runId, lightbox.shot.assetId).then((res) => {
      if (cancelled) return;
      setLightbox((prev) => prev && prev.shot.assetId === lightbox.shot.assetId
        ? { ...prev, asset: res.ok ? res.asset : null, error: res.ok ? null : res.error }
        : prev);
    });
    return () => { cancelled = true; };
  }, [lightbox, runId]);
  useEffect(() => {
    if (!lightbox) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setLightbox(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  if (!overview) {
    return (
      <div className="obp-overview-view">
        <div className="obp-feed-empty">{error ? `总览加载失败：${error}` : '正在加载总览…'}</div>
      </div>
    );
  }
  const groups = groupMembersByLifecycle(overview.members);
  const order: RunOverviewLifecycle[] = ['working', 'standby', 'retired'];
  const alerts = overview.cleanupAttention.length + overview.handoffAttention.length;

  return (
    <div className="obp-overview-view">
      <section className="obp-overview-goal">
        <div className="obp-overview-section-title">目标</div>
        <p>{overview.objective || '（未填写目标）'}</p>
        <div className="obp-overview-counts">
          {order.map((lifecycle) => (
            <span key={lifecycle} className={`obp-overview-count is-${lifecycle}`}>
              <strong>{overview.counts[lifecycle]}</strong> {LIFECYCLE_LABELS[lifecycle]}
            </span>
          ))}
          {overview.headSeq > 0 && <span className="obp-overview-dim">看板 #{overview.headSeq}</span>}
        </div>
        {(overview.runVerification.status !== 'none' || overview.integrationStatus === 'active') && (
          <div className="obp-overview-chips">
            {(() => {
              const chip = verificationChip(overview.runVerification, 'Run 级验证');
              return chip ? <span className={`obp-stage-pill tone-${chip.tone}`}>{chip.label}</span> : <span className="obp-overview-dim">Run 级验证：未运行</span>;
            })()}
            {props.canVerify && overview.integrationStatus === 'active' && (
              <button type="button" className="wrp-btn obp-btn-sm" disabled={busyId === 'verify:run'} onClick={() => props.onVerify?.({ run: true })}>
                验证集成分支
              </button>
            )}
          </div>
        )}
      </section>

      {alerts > 0 && (
        <section className="obp-overview-section">
          <div className="obp-overview-section-title">需要处理 · {alerts}</div>
          {overview.cleanupAttention.map((entry) => (
            <CleanupRow key={entry.id} entry={entry} busyId={busyId} canResolve={props.canResolveCleanup} onResolve={props.onResolveCleanup} />
          ))}
          {overview.handoffAttention.map((handoff) => (
            <div key={handoff.id} className="obp-overview-alert">
              <div className="obp-overview-alert-head">
                <strong>接力中断 {handoff.fromCli} → {handoff.toCli}</strong>
                <span className="obp-stage-pill tone-warn">未自动续跑</span>
              </div>
              <div className="obp-overview-mono obp-overview-dim">{handoff.cwd}</div>
              {handoff.reason && <div className="obp-overview-error">{handoff.reason}</div>}
            </div>
          ))}
        </section>
      )}

      <section className="obp-overview-section">
        <div className="obp-overview-section-title">交付线程 · {overview.threads.length}</div>
        {overview.threads.length === 0 && <div className="obp-overview-dim">还没有派发任务。</div>}
        {overview.threads.map((thread) => (
          <div key={thread.taskId} className="obp-overview-thread">
            <div className="obp-overview-thread-head">
              <strong className="obp-overview-thread-title">{thread.title}</strong>
              {thread.role && <span className="obp-overview-dim">@{thread.role}</span>}
              {thread.lastPostSeq !== null && (
                <button type="button" className="obp-overview-link" onClick={() => props.onJumpToPost(thread.lastPostSeq!)}>
                  #{thread.lastPostSeq}
                </button>
              )}
            </div>
            <div className="obp-overview-chips">
              {threadChips(thread).map((chip) => (
                <span key={chip.label} className={`obp-stage-pill tone-${chip.tone}`}>{chip.label}</span>
              ))}
              {thread.reviewerRoles.length > 0 && (
                <span className="obp-overview-dim">评审 {thread.reviewerRoles.map((r) => `@${r}`).join(' ')}</span>
              )}
              {thread.screenshots > 0 && <span className="obp-overview-dim"><ImageIcon size={10} /> {thread.screenshots}</span>}
              {props.canVerify && thread.dispatchId && thread.taskStatus === 'completed' && thread.integrationStatus !== 'merged' && (
                <button type="button" className="wrp-btn obp-btn-sm" disabled={busyId === `verify:${thread.dispatchId}`}
                  onClick={() => props.onVerify?.({ dispatchId: thread.dispatchId!, role: thread.role })}>
                  {thread.verification.status === 'none' ? '验证' : '重新验证'}
                </button>
              )}
            </div>
          </div>
        ))}
      </section>

      <section className="obp-overview-section">
        <div className="obp-overview-section-title">成员</div>
        {overview.members.length === 0 && <div className="obp-overview-dim">暂无 Worker。</div>}
        {order.map((lifecycle) => {
          const members = groups[lifecycle];
          if (!members.length) return null;
          const collapsed = lifecycle === 'retired' && !showRetired;
          return (
            <div key={lifecycle} className="obp-overview-group">
              {lifecycle === 'retired' ? (
                <button type="button" className="obp-overview-group-title is-toggle" onClick={() => setShowRetired((v) => !v)}>
                  {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />} {LIFECYCLE_LABELS[lifecycle]} · {members.length}
                </button>
              ) : (
                <div className="obp-overview-group-title">{LIFECYCLE_LABELS[lifecycle]} · {members.length}</div>
              )}
              {!collapsed && members.map((member) => (
                <MemberRow
                  key={member.dispatchId}
                  member={member}
                  busyId={busyId}
                  canRetire={props.canRetire}
                  onRetire={props.onRetire}
                  onRelease={props.onRelease}
                  onFocus={props.onFocusMember}
                />
              ))}
            </div>
          );
        })}
      </section>

      {overview.visuals.length > 0 && (
        <section className="obp-overview-section">
          <div className="obp-overview-section-title">视觉变更 · {overview.visuals.length}</div>
          <ol className="obp-overview-visuals">
            {overview.visuals.map((post) => {
              const labels = screenshotLabels(post.shots.length);
              return (
                <li key={post.boardSeq} className="obp-overview-visual">
                  <div className="obp-overview-visual-head">
                    <button type="button" className="obp-overview-link" onClick={() => props.onJumpToPost(post.boardSeq)}>#{post.boardSeq}</button>
                    <strong>@{post.role}</strong>
                    <span className="obp-overview-dim">{timeLabel(post.createdAt)}</span>
                    <span className="obp-overview-visual-subject">{post.subject}</span>
                  </div>
                  <div className="obp-overview-thumbs">
                    {post.shots.map((shot, i) => (
                      <figure key={shot.assetId} className="obp-overview-shot">
                        <AssetThumb
                          runId={runId}
                          shot={shot}
                          label={labels[i] ?? ''}
                          onOpen={(asset, err) => setLightbox({ seq: post.boardSeq, shot, asset, error: err })}
                        />
                        {shot.caption && <figcaption>{shot.caption}</figcaption>}
                      </figure>
                    ))}
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {overview.facts.length > 0 && (
        <section className="obp-overview-section">
          <div className="obp-overview-section-title">最近事件</div>
          <ul className="obp-overview-facts">
            {overview.facts.map((fact) => (
              <li key={fact.seq}>
                <span className="obp-overview-dim">{timeLabel(fact.at)}</span>
                {fact.role && <strong>@{fact.role}</strong>}
                <span>{describeFact(fact)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {lightbox && (
        <div className="aha-modal-backdrop" role="dialog" aria-modal="true" aria-label="截图预览" onClick={() => setLightbox(null)}>
          <div className="obp-overview-lightbox-body" onClick={(event) => event.stopPropagation()}>
            <div className="obp-overview-lightbox-head">
              <span>{lightbox.shot.caption || '截图'}</span>
              <button
                type="button"
                className="obp-overview-link"
                onClick={() => { setLightbox(null); props.onJumpToPost(lightbox.seq); }}
              >
                跳到 #{lightbox.seq}
              </button>
              <button type="button" className="wrp-icon-btn" aria-label="关闭" onClick={() => setLightbox(null)}><X size={12} /></button>
            </div>
            {lightbox.asset ? <img src={lightbox.asset.dataUrl} alt={lightbox.shot.caption || lightbox.shot.path} /> : (
              <div className="obp-overview-error">{lightbox.error ?? '截图仍在加载'}</div>
            )}
            <div className="obp-overview-mono obp-overview-dim">{lightbox.shot.path}</div>
          </div>
        </div>
      )}
    </div>
  );
}
