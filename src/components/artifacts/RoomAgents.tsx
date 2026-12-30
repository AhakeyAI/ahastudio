import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { workstreamClient } from '../../lib/workstream-client';
import { gitDeliveryClient } from '../../lib/git-delivery-client';
import { swarmClient } from '../../lib/swarm-client';
import { isAgentWaitingOnYou } from '../../lib/workstream-panel-model';
import { activateStageTab, openArtifactTab, closeStageTab, contextTabs, EMPTY_STAGE_TABS, openAgentTab, resolveStageFocus,
  upgradeAgentTab, watchedStageTargets, type StageAgentTarget, type StageTabsState } from '../../lib/workstream-stage-tabs-model';
import { StageAgentView } from '../workspace/StageAgentView';
import { WorkstreamAskUserCard } from '../workstream/WorkstreamAskUserCard';
import { SwarmSessionDock } from '../swarm/SwarmSessionDock';
import { useGitDelivery } from '../GitDeliverySettings';
import type { RoomState } from './room-model';

import type { ArtifactOpen } from '../../types';
import { artifactStore } from '../../lib/artifacts/artifact-store';
import { stageWindowStore, type StageWindow } from '../../lib/stage-window-store';

function referenceTarget(raw: string, cwd: string): ArtifactOpen | undefined {
  try {
    const [kind, entry] = JSON.parse(raw);
    if (typeof entry === 'string' && entry.length && entry.length <= 2048 &&
        ['web-static','code-diff','markdown','image','office-word','office-ppt','office-pdf','office-excel','media','unknown'].includes(kind))
      return { cwd, kind, entry };
  } catch { /* Ignore stale records. */ }
}

// Only this versioned, room-addressed namespace belongs to the room shell.
// Unaddressed workbench tabs and task references are left intact.
const storageKey = (roomId: string) => 'aha.discussion.tabs.v1.' + roomId;
function readTabs(key: string, id?: string) {
  let state = EMPTY_STAGE_TABS;
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey(key)) ?? 'null');
    if (!id || !key || raw?.workstreamId !== id || raw.roomId !== key || !Array.isArray(raw.tabs)) return state;
    for (const tab of raw.tabs) {
      if (tab?.kind === 'artifact' && referenceTarget(tab.windowId, '')) {
        state = openArtifactTab(state, key, tab.windowId, false);
        continue;
      }
      const t = tab?.target;
      if (tab?.kind !== 'agent' || t?.workstreamId !== id) continue;
      if (t.kind === 'workstream-agent' && typeof t.agentId === 'string' ||
          t.kind === 'swarm-member' && typeof t.swarmId === 'string' && typeof t.memberId === 'string')
        state = openAgentTab(state, key, t);
    }
    state = activateStageTab(state, key, null);
    if (typeof raw.activeKey === 'string') state = activateStageTab(state, key, raw.activeKey);
  } catch { /* Non-writable storage still permits in-memory tabs. */ }
  return state;
}
export function useRoomStage(id: string | undefined, key: string, enabled: boolean, cancel: () => Promise<boolean>,
  notify: (s: string) => void, pinned?: StageWindow) {
  const caches = useRef(new Map<string, Map<string, string>>());
  const [current, setCurrent] = useState<{owner: string; id: string}>();
  const mounted = pinned && caches.current.get(pinned.id);
  const windows = stageWindowStore.getSnapshot().windows;
  const references = windows.filter(w => mounted && [...mounted.values()].includes(w.id));
  const reference = current?.owner === pinned?.id ? references.find(w => w.id === current?.id) : undefined;
  const switching = useRef(false);
  const owner = useRef(pinned);
  owner.current = pinned;
  useEffect(() => {
    for (const [parent, cache] of caches.current) if (!windows.some(w => w.id === parent)) {
      caches.current.delete(parent);
      for (const windowId of cache.values()) void stageWindowStore.closeWindow(windowId);
    }
  }, [windows]);
  // Persist only logical file addresses. Never restore another room’s live instance or absolute root.
  async function show(raw?: string, snapshotId?: string) {
    if (!pinned?.instanceId || !pinned.cwd || switching.current) return false;
    switching.current = true;
    let opened: string | undefined;
    try {
      if (!await cancel() || owner.current?.id !== pinned.id) return false;
      const cache = caches.current.get(pinned.id) ?? new Map<string, string>();
      caches.current.set(pinned.id, cache);
      const input = raw && referenceTarget(raw, pinned.cwd);
      if (raw && !input) throw Error('请选择项目中的文件');
      let windowId = raw ? cache.get(raw) : pinned.id;
      if (!windowId && input) opened = windowId = await artifactStore.open({ ...input, snapshotId }, false);
      const next = stageWindowStore.getSnapshot().windows.find(w => w.id === windowId);
      if (!next?.instanceId || owner.current?.id !== pinned.id) return false;
      const result = await window.vibeMeet.artifacts.roomAction({instanceId: pinned.instanceId, op: 'reference', value: next.instanceId});
      if (!result.ok) throw Error(result.error);
      if (raw) cache.set(raw, next.id);
      opened = undefined;
      if (owner.current?.id !== pinned.id) return false;
      setCurrent(raw ? {owner:pinned.id,id:next.id} : undefined);
      if (snapshotId && snapshotId !== next.artifact?.snapshotId) await artifactStore.switchVersion(next, snapshotId);
      return true;
    } catch (e) {
      if (owner.current?.id === pinned.id) notify(e instanceof Error ? e.message : '文件预览不可用');
      return false;
    } finally {
      if (opened) void stageWindowStore.closeWindow(opened);
      switching.current = false;
    }
  }
  const [memory, remember] = useState<Record<string, StageTabsState>>({});
  const tabs = memory[key] ?? (key ? readTabs(key, id) : EMPTY_STAGE_TABS);
  const set = (change: (prev: StageTabsState) => StageTabsState) => {
    if (!key || !id) return;
    const next = change(tabs);
    remember(prev => ({ ...prev, [key]: next }));
    try { localStorage.setItem(storageKey(key), JSON.stringify({ workstreamId: id, roomId: key, ...contextTabs(next, key) })); }
    catch { /* Keep this window's tabs. */ }
  };
  const forget = (room: string) => {
    try { localStorage.removeItem(storageKey(room)); } catch { /* A deleted UUID is never reused. */ }
    remember(prev => { const next = { ...prev }; delete next[room]; return next; });
  };
  const entry = contextTabs(tabs, key);
  const focus = resolveStageFocus(entry, null);
  useEffect(()=>{
    const strip=document.getElementById('tabs');
    const current=strip?.querySelector<HTMLElement>('.room-agent-tab[data-active=true]');
    if(!strip)return;
    if(!current){strip.scrollLeft=0;return;}
    const start=strip.querySelector('.room-primary')?.getBoundingClientRect().right ?? strip.getBoundingClientRect().left;
    const rect=current.getBoundingClientRect();
    if(rect.left<start)strip.scrollLeft+=rect.left-start;
    else if(rect.right>strip.getBoundingClientRect().right)strip.scrollLeft+=rect.right-strip.getBoundingClientRect().right;
  },[entry.activeKey,reference?.id]);
  useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const teams = useSyncExternalStore(swarmClient.subscribe, swarmClient.getSnapshot);
  useEffect(() => id ? workstreamClient.watchSpace(id) : undefined, [id]);
  const watched = watchedStageTargets(tabs).swarmIds.join(',');
  useEffect(() => {
    const off = watched ? watched.split(',').map(s => swarmClient.watch(s)) : [];
    return () => off.forEach(f => f());
  }, [watched]);
  const space = workstreamClient.spaceSnapshot(id);
  const agents = space?.agents.filter(a => !a.archived && a.role !== 'orchestrator') ?? [];
  const valid = (t: StageAgentTarget) => t.workstreamId === id && !!space && space.roomId === key &&
    agents.some(a => t.kind === 'workstream-agent' ? a.id === t.agentId :
      a.swarmSessionId === t.swarmId && a.swarmMemberId === t.memberId);
  const selected = enabled && focus.kind === 'agent' && valid(focus.tab.target) ? focus.tab : null;
  const repo = space?.workstreams.find(w => w.id === id)?.repos[0];
  const git = useGitDelivery(id && repo?.gitState === 'ready' ? { kind: 'workstream', id } : null)?.snapshot;
  useEffect(() => {
    if (id && repo?.gitState === 'ready') void gitDeliveryClient.refresh({ kind: 'workstream', id });
  }, [id, space, repo?.gitState]);
  const pendingGit = agents.some(a => a.worktreePath && !a.readOnly &&
    !git?.integration?.sources.some(s => s.agentId === a.id && ['merged_target', 'pushed'].includes(s.status)));
  const waiting = agents.filter(isAgentWaitingOnYou).length + (git?.approvals?.length ?? 0);
  const counts = {
    waiting, running: agents.filter(a => a.status === 'running').length,
    tasks: space?.tasks.filter(t => !['done', 'canceled'].includes(t.status)).length ?? 0,
    asks: (id && space?.summaries[id]?.pendingAsks) || space?.askUserQueue.length || 0,
  };
  const primary = async () => {
    if (!reference || await show()) set(prev => activateStageTab(prev, key, null));
  };
  const openFile = async ({kind, entry, snapshotId}: ArtifactOpen) => {
    const raw = JSON.stringify([kind, entry]);
    if (await show(raw, snapshotId)) set(prev => openArtifactTab(prev,key,raw,true));
  };
  useEffect(() => {
    if (!pinned || !key) return;
    const active = entry.tabs.find(t => t.key === entry.activeKey);
    if (active?.kind === 'artifact') void show(active.windowId);
    else if (mounted?.size) void show();
  }, [key,pinned?.id]);
  const close = async (tab: typeof entry.tabs[number]) => {
    const next = closeStageTab(tabs, key, tab.key);
    const target = contextTabs(next.state, key).tabs.find(t => t.key === next.activeKey);
    const remove = tab.kind === 'artifact' && mounted?.get(tab.windowId);
    if ((tab.key === entry.activeKey || remove && reference?.id === remove) &&
        !await show(target?.kind === 'artifact' ? target.windowId : undefined)) return;
    if (remove && tab.kind === 'artifact') {
      mounted?.delete(tab.windowId);
      void stageWindowStore.closeWindow(remove);
    }
    set(() => next.state);
  };
  const open = async (target: StageAgentTarget) => {
    if (!enabled || !id || !valid(target)) return notify('请切回可写工作区查看代理会话。');
    if (await cancel() && workstreamClient.spaceSnapshot(id)?.roomId === key) set(prev => openAgentTab(prev, key, target));
  };
  const label = (t: StageAgentTarget) => t.kind === 'swarm-member'
    ? teams.details[t.swarmId]?.members.find(m => m.id === t.memberId)?.name ?? '团队成员'
    : space?.agents.find(a => a.id === t.agentId)?.handle ?? t.handle ?? '代理';
  const strip = entry.tabs.map(tab => {
    if (tab.kind === 'artifact' && pinned?.cwd) {
      const input = referenceTarget(tab.windowId, pinned.cwd);
      if (!input) return null;
      const title = input.entry.split('/').at(-1);
      const active = tab.key === entry.activeKey && !!reference;
      return <span className="room-agent-tab" key={tab.key} data-active={active}>
        <button title={input.entry} aria-pressed={active} onClick={() => void openFile(input)}>{title}</button>
        <button aria-label={'关闭 ' + title} onClick={() => void close(tab)}><X size={12}/></button>
      </span>;
    }
    if (!enabled) return null;
    if (tab.kind !== 'agent' || !valid(tab.target)) return null;
    const title = '@' + label(tab.target);
    return <span key={tab.key} className="room-agent-tab" data-active={selected?.key === tab.key}>
      <button aria-pressed={selected?.key === tab.key} title={title} onClick={() => void open(tab.target)}>{title}</button>
      <button aria-label={'关闭 ' + title} onClick={() => void close(tab)}><X size={12}/></button>
    </span>;
  });
  const view = selected && <StageAgentView key={key + selected.key} target={selected.target}
    backLabel={{ label: '返回产物', title: '返回主产物' }} onBack={primary} onNotify={notify}
    onUpgrade={target => set(prev => upgradeAgentTab(prev, selected.key, target))} />;
  return { strip, view, primary, open, openFile, reference, references, forget, counts, pendingGit, gitApprovals: git?.approvals?.length ?? 0, showing: !!selected || !!reference };
}

export function RoomCards({ state, send, notify, onTeam }: {
  state: RoomState;
  send: (op: string, value?: string) => Promise<boolean>;
  notify: (text: string) => void;
  onTeam?: () => void;
}) {
  useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const c = state.coordination;
  if (!c) return null;
  const ws = workstreamClient.spaceSnapshot(c.workstreamId);
  if (c.roomId && c.roomId !== ws?.roomId) return null;
  const teams = Object.values(ws?.swarms ?? {}).filter(team => team.phase !== 'completed');
  if (c.needsRelocation && !state.detached && !state.readOnly) return <div className="room-cards">
    <button onClick={() => send('resumeCoordination')}>核对重定位目录并恢复队列</button>
  </div>;
  if (!c.enabled) return state.model.provider === 'opencode' && c.pending > 0
    ? <p className="room-wake-hint">有任务汇报。切回可写引擎后由林夏汇总。</p> : null;
  const plan = c.plan;
  return <div className="room-cards">
    {plan && <section className="room-plan" aria-label="编排计划">
      <strong>编排计划 · 待确认</strong>
      <p>{plan.summary}</p>
      <ol>{plan.tasks.map((task, i) => <li key={i}>
        <b>{task.title}</b>
        <small>{task.role} · {task.writes ? '写盘' : '只读'} · {task.dependsOn.length ? '依赖 ' + task.dependsOn.join('、') : '可先开始'}</small>
      </li>)}</ol>
      <div><button onClick={() => send('cancelPlan', plan.id)}>取消计划</button>
        <button disabled={state.dock.busy} onClick={() => send('approvePlan', plan.id)}>确认并启动</button></div>
    </section>}
    <WorkstreamAskUserCard workstreamId={c.workstreamId} onNotify={notify}/>
    {teams.map(team => <SwarmSessionDock key={team.id} swarmId={team.id} sessionId={team.coordinatorSessionId ?? ''}
      onOpen={onTeam} onNotify={notify}/>)}
  </div>;
}
