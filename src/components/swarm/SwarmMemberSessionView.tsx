import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { ArrowDown, Folder, GitBranch, Network, RefreshCw, Send } from 'lucide-react';
import { useTimelineScroll } from '../../hooks/useTimelineScroll';
import type { SwarmDetail } from '../../lib/swarm-client';
import { getSwarmTransport } from '../../lib/swarm-transport';
import { ACTIVITY_LABELS, memberActivity, postHeadline } from '../../lib/swarm-view-model';
import { selectTurnAnswerItemIds } from '../../lib/session-turn-model';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { applyWorkerTimelinePatch } from '../../lib/worker-timeline-model';
import type { GitStatusResult, SwarmMemberView, WorkerTimelinePatch, WorkerTimelineSnapshot } from '../../types';
import { TurnView } from '../agent-session/SessionTurnView';
import { AgentSessionContext } from '../agent-session/session-context';
import {
  SessionDisclosureContext,
  SessionReplyRevealsContext,
  useSessionDisclosures,
  useSessionReplyReveals,
} from '../agent-session/session-disclosure-store';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { SwarmAvatar } from './SwarmAvatar';
import '../agent-session-view.css';

/** A member's live timeline straight from `electron/swarm/`, kept current by `swarm:member-timeline-patch`. */
function useSwarmMemberTimeline(swarmId: string, member: SwarmMemberView, reloadKey: number) {
  const [state, setState] = useState<{ timeline: WorkerTimelineSnapshot | null; loading: boolean; error: string | null }>({
    timeline: null, loading: true, error: null,
  });
  useEffect(() => {
    let cancelled = false;
    let loaded = false;
    let current: WorkerTimelineSnapshot | null = null;
    const buffered: WorkerTimelinePatch[] = [];
    const transport = getSwarmTransport();
    const off = transport.onMemberTimelinePatch((patch) => {
      if (patch.workerHandle !== member.timelineHandle) return;
      if (!loaded) {
        buffered.push(patch);
        return;
      }
      current = applyWorkerTimelinePatch(current, patch);
      setState({ timeline: current, loading: false, error: null });
    });
    setState((prev) => ({ ...prev, loading: true }));
    void transport.memberTimeline({ swarmId, memberId: member.id }).then((res) => {
      if (cancelled) return;
      loaded = true;
      if (!res.ok) {
        setState({ timeline: null, loading: false, error: res.error });
        return;
      }
      current = res.timeline;
      for (const patch of buffered.splice(0)) current = applyWorkerTimelinePatch(current, patch);
      setState({ timeline: current, loading: false, error: null });
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [swarmId, member.id, member.timelineHandle, reloadKey]);
  return state;
}

function WorktreeDiff({ member }: { member: SwarmMemberView }) {
  const cwd = member.worktreePath ?? member.cwd;
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [diff, setDiff] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    const git = window.vibeMeet?.git;
    if (!git) return;
    setLoading(true);
    try {
      const [s, d] = await Promise.all([git.status({ cwd }), git.diff({ cwd, contextLines: 3 })]);
      setStatus(s);
      setDiff(d.ok ? d.diff : d.error);
    } finally {
      setLoading(false);
    }
  }, [cwd]);
  useEffect(() => {
    void load();
  }, [load, member.updatedAt]);
  const entries = status?.ok ? status.entries : [];
  return (
    <div className="swarm-diff">
      <div className="swarm-diff-head">
        <GitBranch size={12} />
        <span>{member.branch ?? (member.readOnly ? '只读工作区' : 'worktree')}</span>
        <span className="swarm-muted">{entries.length} 个文件有改动</span>
        <span className="swarm-spacer" />
        <button type="button" className="swarm-mini-btn" onClick={() => void load()} disabled={loading}><RefreshCw size={11} className={loading ? 'swarm-spin' : ''} /> 刷新</button>
      </div>
      {entries.length > 0 && (
        <ul className="swarm-diff-files">
          {entries.map((e) => (
            <li key={e.path}><code className={`is-${(e.worktreeStatus + e.indexStatus).trim()[0] ?? 'M'}`}>{(e.indexStatus + e.worktreeStatus).trim() || 'M'}</code>{e.path}</li>
          ))}
        </ul>
      )}
      {diff.trim() ? (
        <pre className="swarm-diff-body">
          {diff.split('\n').map((line, i) => (
            <span key={i} className={line.startsWith('+') && !line.startsWith('+++') ? 'is-add' : line.startsWith('-') && !line.startsWith('---') ? 'is-del' : line.startsWith('@@') ? 'is-hunk' : line.startsWith('diff ') ? 'is-file' : ''}>{line}{'\n'}</span>
          ))}
        </pre>
      ) : <div className="swarm-empty">{entries.length > 0 ? '只有新文件，尚无已跟踪文件的差异。' : '工作区没有改动。'}</div>}
    </div>
  );
}

/**
 * A Swarm member's session opened in the right panel: the same timeline rows as AgentSessionView
 * (turns, tools, approvals answered by the host policy) plus its worktree diff. The person steers it
 * on the board (`@name …`), so the coordinator conversation in the middle column is never interrupted.
 */
export function SwarmMemberSessionView({
  detail, member, onNotify, onBackToSwarm,
}: { detail: SwarmDetail; member: SwarmMemberView; onNotify?: (message: string) => void; onBackToSwarm: () => void }) {
  const [view, setView] = useState<'timeline' | 'diff'>('timeline');
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const { timeline, loading, error } = useSwarmMemberTimeline(detail.session.id, member, reloadKey);
  const appearance = useSyncExternalStore(terminalSessionStore.subscribe, terminalSessionStore.getAppearance);
  const disclosures = useSessionDisclosures();
  const scroll = useTimelineScroll({ lastTurnKey: timeline?.turns.at(-1)?.key ?? null, composerInset: 12 });
  const activity = memberActivity(member);
  const cwd = member.worktreePath ?? member.cwd;
  const { rowKeys, loadedIds, latestResponseKey } = useMemo(() => {
    const keys: string[] = [];
    let latest: string | null = null;
    for (const turn of timeline?.turns ?? []) {
      const answers = selectTurnAnswerItemIds(turn.items);
      for (const item of turn.items) {
        if (item.kind !== 'message' || item.role !== 'assistant') continue;
        const key = `${turn.key}:${item.id}`;
        keys.push(key);
        if (turn.status !== 'running' && item.status !== 'running' && answers.has(item.id) && item.text.trim()) latest = key;
      }
    }
    return { rowKeys: keys, loadedIds: new Set(keys), latestResponseKey: latest };
  }, [timeline?.turns]);
  const reveals = useSessionReplyReveals(rowKeys, loadedIds, !loading && timeline !== null);
  const session = useMemo(() => ({ cwd, appearance, onNotify, scrollElementToTop: scroll.scrollElementToTop }), [cwd, appearance, onNotify, scroll.scrollElementToTop]);
  const retired = member.state === 'killed';

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      const res = await getSwarmTransport().post({ swarmId: detail.session.id, text: text.startsWith(`@${member.name}`) ? text : `@${member.name} ${text}` });
      if (!res.ok) onNotify?.(res.error);
      else {
        setDraft('');
        onNotify?.(res.woke.includes(member.name) ? `已唤醒 @${member.name}` : `已发到看板 #${res.seq}`);
      }
    } finally {
      setSending(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <AgentSessionContext.Provider value={session}>
      <SessionDisclosureContext.Provider value={disclosures}>
        <SessionReplyRevealsContext.Provider value={reveals}>
          <div className="swarm-member-session agent-session-view" data-running={activity === 'working' || undefined}>
            <header className="swarm-ms-head">
              <SwarmAvatar name={member.name} size={26} activity={activity} retired={retired} />
              <div className="swarm-ms-title">
                <b>Swarm Worker (@{member.name})</b>
                <span>
                  <TerminalProfileIcon id={member.cliId} size={11} /> {member.cliId}{member.model ? ` · ${member.model}` : ''}
                  <span className="swarm-ms-chip" title={cwd}><Folder size={10} /> {cwd.split(/[\\/]/).filter(Boolean).at(-1)}</span>
                </span>
              </div>
              <span className="swarm-spacer" />
              <span className={`swarm-state is-${activity}`}><i />{ACTIVITY_LABELS[activity]}</span>
              <button type="button" className="swarm-mini-btn" onClick={onBackToSwarm} title="切回 Swarm 面板"><Network size={12} /> Swarm</button>
            </header>
            <div className="swarm-segmented swarm-ms-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={view === 'timeline'} className={view === 'timeline' ? 'is-active' : ''} onClick={() => setView('timeline')}>执行过程</button>
              <button type="button" role="tab" aria-selected={view === 'diff'} className={view === 'diff' ? 'is-active' : ''} onClick={() => setView('diff')}>Worktree Diff</button>
            </div>
            {(member.lastOutcomeUnknown || member.pendingConflicts.length > 0) && (
              <div className="swarm-ms-alert">
                {member.lastOutcomeUnknown ? `上一轮结果未知：${member.lastError ?? '进程中途退出'}。宿主不会重发，只有你或协调者 @ 它才会续做。` : `同步冲突：${member.pendingConflicts.join(', ')}`}
              </div>
            )}
            {view === 'diff' ? <WorktreeDiff member={member} /> : (
              <>
                <div className="asv-scroll" ref={scroll.scrollerRef} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture}>
                  <div className="asv-content" ref={scroll.contentRef} style={{ paddingBottom: 24 }}>
                    <div className="swarm-ms-brief"><b>任务简报</b><p>{postHeadline(member.brief, 600)}</p></div>
                    {loading && !timeline && <div className="asv-empty">正在加载成员过程…</div>}
                    {error && <div className="asv-empty">{error}<button type="button" className="asv-btn" onClick={() => setReloadKey((k) => k + 1)}>重试</button></div>}
                    {!loading && !error && !timeline?.turns.length && (
                      <div className="asv-empty">{retired ? '这个成员已退场；进程记录只保留在本次应用运行期间。' : '成员还没有开始本次运行中的回合。被 @ 唤醒后，执行过程会实时出现在这里。'}</div>
                    )}
                    {timeline?.turns.map((turn) => (
                      <TurnView key={turn.key} turn={turn} minHeight={turn.key === scroll.anchoredTurnKey ? scroll.anchoredMinHeight : undefined} latestResponseKey={latestResponseKey} />
                    ))}
                  </div>
                </div>
                {!scroll.following && (
                  <button type="button" className="asv-to-bottom" style={{ bottom: 96 }} onClick={scroll.scrollToEnd} aria-label="回到底部" title="回到底部"><ArrowDown size={14} /></button>
                )}
              </>
            )}
            {!retired && (
              <div className="swarm-ms-composer">
                <textarea
                  rows={2}
                  value={draft}
                  disabled={detail.readOnly}
                  placeholder={`在看板上 @${member.name} 插话纠偏（Enter 发送；正在工作时会排到本轮结束后）`}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onKeyDown}
                />
                <button type="button" className="swarm-btn is-primary" disabled={!draft.trim() || sending || detail.readOnly} onClick={() => void send()}><Send size={12} /> 发送</button>
              </div>
            )}
          </div>
        </SessionReplyRevealsContext.Provider>
      </SessionDisclosureContext.Provider>
    </AgentSessionContext.Provider>
  );
}
