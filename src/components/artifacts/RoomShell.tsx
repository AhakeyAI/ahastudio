import type { RoomMemberConfig } from '../../../electron/artifacts/room-config';
import { RoomTree, ProductDialog, type ProductChoice } from './RoomTree';
import type { RoomProject, DirectoryCommand, DiscussionRoom } from '../../../electron/artifacts/room-directory';
import { gitDeliveryClient } from '../../lib/git-delivery-client';
import { launcherPrefs } from '../../lib/launcher-catalog';
import { hideRoomAside, roomError } from './room-model';
import { RoomIcon } from './RoomIcon';
import { useRoomStage } from './RoomAgents';
import { workstreamClient, OPEN_WORKSTREAM_TASK_EVENT } from '../../lib/workstream-client';
import { RoomSidebar } from './RoomSidebar';
import { ArtifactToolbar } from './ArtifactToolbar';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PanelLeft, Plus, Search, Settings, SquareTerminal } from 'lucide-react';
import type { ArtifactOpen, Workstream, ArtifactDescriptor, SettingsSection } from '../../types';
import { agentSessionClient, isStandaloneSession } from '../../lib/agent-session-client';
import { collectSessionTargets } from '../../lib/agent-prompt-targets';
import { stageWindowStore } from '../../lib/stage-window-store';
import { artifactStore } from '../../lib/artifacts/artifact-store';
import { stageOverlayCoordinator } from '../../lib/artifacts/stage-overlay-coordinator';
import type { ReadingPosition } from './DocumentView';
import { StageArtifactTab } from './StageArtifactTab';
import { NativePicker } from './NativePicker';
import { RoomInfoPanel, RoomInfoBar, RoomInfoBody, RoomFooter, type RoomSummary } from './RoomInfo';
import { roomTabs, initialTabs, switchTo, closeCatalog, readSlots, saveSlots, type RoomTabs } from '../../lib/room-info-tabs-model';
import { inspectProjectDirectory, useWorkspaceInspect } from '../../hooks/useWorkspaceInspect';
import { workspaceLabel } from '../../lib/quick-start-model';
import { roomPathRelation, roomProducts, type RoomFolder } from '../../lib/room-onboarding-model';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../ui';
import { RoomFolderChoice, RoomOnboardingView, type RoomGuide } from '../onboarding/RoomOnboardingView';
import './room-shell.css';

const api = window.vibeMeet;
function selectionHint(kind?: string, converted?: boolean) {
  if (kind === 'office-excel') return '单击单元格或拖选范围';
  if (kind === 'office-word' && !converted) return '点击一个段落';
  if (kind === 'office-ppt' && !converted) return '拖动框选幻灯片对象';
  if (kind === 'office-pdf' || converted) return '在页内拖动框选';
  return kind === 'code-diff' ? '拖动选择代码行' : '拖动圈选';
}
function sameProduct(a: Pick<ArtifactOpen, 'kind' | 'entry'> | undefined, b: Pick<ArtifactOpen, 'kind' | 'entry'>) {
  return a?.kind === b.kind && a.entry === b.entry;
}
function fileChoices(entries: ArtifactDescriptor[]) {
  return entries.filter((d) => !['terminal-cli', 'native-window', 'mobile-simulator'].includes(d.kind));
}
function RoomArchive({ workstreamId, roomId }: { workstreamId: string; roomId: string }) {
  const [snapshotId, select] = useState('');
  const [path, choose] = useState('');
  const [data, set] = useState<Awaited<ReturnType<typeof api.artifacts.roomArchive>>>();
  useEffect(() => {
    let live = true;
    set(undefined);
    void api.artifacts
      .roomArchive({ workstreamId, roomId, snapshotId: snapshotId || undefined, path: path || undefined })
      .then((r) => {
        if (live) set(r);
      });
    return () => {
      live = false;
    };
  }, [workstreamId, roomId, snapshotId, path]);
  return (
    <section className="room-archive">
      <b>原绑定目录 · 只读归档</b>
      {!data ? (
        '正在读取…'
      ) : !data.ok ? (
        data.error
      ) : (
        <>
          <select
            value={snapshotId}
            aria-label="原目录快照"
            onChange={(e) => {
              select(e.target.value);
              choose('');
            }}
          >
            <option value="">讨论历史</option>
            {data.versions.map((v) => (
              <option key={v.id} value={v.id}>
                {v.id.slice(0, 7)} · {v.label}
              </option>
            ))}
          </select>
          {!snapshotId ? (
            data.rows.map((r, i) => (
              <p key={i}>
                <strong>{r.name}</strong>
                <br />
                {r.text}
              </p>
            ))
          ) : (
            <>
              <select aria-label="历史文件" value={path} onChange={(e) => choose(e.target.value)}>
                <option value="">查看快照文件</option>
                {data.files.map((file) => (
                  <option key={file}>{file}</option>
                ))}
              </select>
              <pre>
                {data.content}
                {data.truncated ? '…（内容已截断）' : ''}
              </pre>
            </>
          )}
        </>
      )}
    </section>
  );
}
export function RoomShell({
  onTools,
  onSearch,
  onSettings,
  covered,
  onboarding,
}: {
  onTools: () => void;
  onSearch?: () => void;
  onSettings: (section?: SettingsSection, toolId?: string) => void;
  covered: boolean;
  onboarding?: RoomGuide | null;
}) {
  const [projects, setProjects] = useState<Workstream[]>([]);
  const [active, setActive] = useState<Workstream>();
  const [tab, setTab] = useState('');
  const [folderMain, setFolderMain] = useState<RoomMemberConfig>();
  const [pendingFolder, setPendingFolder] = useState<RoomFolder>();
  const [directory, setDirectory] = useState<RoomProject[]>([]);
  const [roomId, setRoomId] = useState('');
  const activeRoom = directory.find(p => p.id === active?.id)?.rooms.find(r => r.id === roomId);
  const [choice, setChoice] = useState<ProductChoice>();
  const parked = useRef(new Map<string, string>());
  const dictationDrafts = useRef(new Map<string, string>());
  const reading = useRef(new Map<string, ReadingPosition>());
  const positionFor = (entry?: string) => {
    if (!roomId || !entry) return;
    const key = JSON.stringify([active?.id, roomId, entry]);
    let position = reading.current.get(key);
    if (!position) reading.current.set(key, position = {});
    return position;
  };
  const [side, setSide] = useState<'chat' | 'info' | ''>('chat');
  const [wide, setWide] = useState(false);
  const [tabs, setTabs] = useState<RoomTabs>(() => initialTabs());
  useEffect(() => { readSlots(true); }, []);
  function updateTabs(next: RoomTabs) {
    if (next.saved !== tabs.saved) saveSlots(next.saved);
    if (taskRequest && next.selected !== tabs.selected) setTaskRequest(undefined);
    setTabs(next);
  }
  const [summary, setSummary] = useState<RoomSummary>();
  function setInfo(next: typeof side) {
    if (next !== 'info') {
      setWide(false);
      setTaskRequest(undefined);
      setTabs(closeCatalog);
    }
    setSide(next);
  }
  const info = side === 'info';
  const [fold, setFold] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = useRef('');
  const generation = useRef(0);
  const stage = useSyncExternalStore(stageWindowStore.subscribe, stageWindowStore.getSnapshot);
  const win = stage.windows.find((w) => w.id === tab);
  useEffect(() => {
    function reselect(e: Event) {
      if ((e as CustomEvent).detail === win?.instanceId) {
        setTabs(prev => switchTo(prev, 'screen'));
        setInfo('info');
      }
    }
    window.addEventListener('room-reselect', reselect);
    return () => window.removeEventListener('room-reselect', reselect);
  }, [win?.instanceId]);
  const instanceId = win?.instanceId;
  const [taskRequest, setTaskRequest] = useState<{ id: string; task: string }>();
  const coordination = summary?.coordination;
  const enabled = !!active && !offline && !busy && !!instanceId && coordination?.workstreamId === active.id && coordination.roomId === roomId && !!coordination.enabled;

  const cancelSelection = async () => {
    if (!surfaceId || !selecting) return true;
    const epoch = generation.current;
    const result = await api.artifactView.command({ instanceId: surfaceId, op: 'mode', value: 'operate' });
    if (!result.ok) setError(roomError(result.error));
    return result.ok && epoch === generation.current;
  };
  const agents = useRoomStage(active?.id, roomId, enabled, cancelSelection, setError, win);
  const surfaceId = agents.reference?.instanceId ?? instanceId;
  const probe = useSyncExternalStore(artifactStore.subscribe, () => artifactStore.state(surfaceId ?? ''));
  const selecting = !offline && probe?.mode === 'area';
  const empty = !offline && win?.artifact?.kind === 'room-centered';
  const centered = empty && !agents.showing;
  const chat = side === 'chat' || (centered && !info);
  const showTeam = () => {
    setTabs(prev => switchTo(prev, 'agents'));
    setInfo('info');
  };
  useEffect(() => {
    const open = (event: Event) => {
      const { workstreamId, taskId } = (event as CustomEvent).detail;
      if (!enabled || workstreamId !== active?.id || !taskId ||
          !workstreamClient.spaceSnapshot(workstreamId)?.tasks.some(t => t.id === taskId)) return;
      setTaskRequest({ id: workstreamId, task: taskId });
      setTabs(prev => switchTo(prev, 'list'));
      setInfo('info');
    };
    window.addEventListener(OPEN_WORKSTREAM_TASK_EVENT, open);
    return () => window.removeEventListener(OPEN_WORKSTREAM_TASK_EVENT, open);
  }, [active?.id, enabled]);
  useEffect(() => {
    if (!selecting) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelSelection();
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [instanceId, selecting]);
  useEffect(() => {
    if (!instanceId || busy) return;
    void api.artifacts.roomSide({ instanceId, side: chat ? 'chat' : info ? 'info' : '', selecting });
  }, [instanceId, busy, chat, info, selecting, offline]);
  useEffect(
    () =>
      api.artifacts.onRoom((e) => {
        if (e.instanceId !== instanceId) return;
        if (e.state.open) setInfo('chat');
        if (e.state.choosePrimary && active && activeRoom && !choice && !busy) {
          void api.artifacts.roomAction({ instanceId: e.instanceId, op: 'choosePrimary' });
          choose(active, activeRoom, { ...e.state.choosePrimary, cwd: active.repos[0].rootPath });
        }
        const { reply, dock, engine, unknown, model } = e.state;
        if (reply && dock && engine && model) setSummary({ reply, dock, engine, model, unknown: !!unknown, coordination: e.state.coordination });
      }),
    [instanceId, activeRoom, busy, choice],
  );
  const cwd = active?.repos[0]?.rootPath;
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getSnapshot);
  const native = win?.artifact && ['native-window', 'mobile-simulator'].includes(win.artifact.kind);
  const artifact = win?.artifact;
  const label = win && !active ? '只读演示房 · 潮汐音乐节 · 选票' :
    empty ? (activeRoom?.primary && ['native-window', 'mobile-simulator'].includes(activeRoom.primary.kind)
      ? '画面 · 采集已结束' : activeRoom?.primary?.entry ?? '讨论室') :
    native || artifact?.kind === 'terminal-cli' ? win?.title : artifact?.entry ?? active?.title ?? '项目室';
  const { result: inspection, refresh: inspectAgain } = useWorkspaceInspect(
    !offline && !busy ? cwd : undefined,
  );
  const nav = roomTabs(tabs, { gitReady: !!inspection?.ok && inspection.gitState === 'ready', offline });
  const agentTargets = collectSessionTargets({
    sessions: sessions.filter(
      (s) =>
        !!cwd &&
        s.cwd === cwd &&
        isStandaloneSession(s.id) &&
        s.capabilities?.supportsReadOnly &&
        s.capabilities.images,
    ),
    windows: stage.windows,
    folderWindowIds: new Set(stage.windows.filter((w) => w.cwd === cwd).map((w) => w.id)),
    workTabId: null,
    folder: cwd,
    workstream: null,
  });
  function discard(id: string) {
    if (id) void stageWindowStore.closeWindow(id);
  }
  function close() {
    generation.current++;
    discard(current.current);
    for (const id of parked.current.values()) discard(id);
    parked.current.clear();
    current.current = '';
    setTab('');
    setRoomId('');
    setTabs(prev => initialTabs(prev.saved));
    setSummary(undefined);
    setTaskRequest(undefined);
    setInfo('chat');
  }
  async function tools() {
    if (busy) return;
    setBusy(true);
    const result = await api.artifacts.leaveRooms();
    setBusy(false);
    if (!result.ok) return setError(roomError(result.error));
    close();
    gitDeliveryClient.clearRoomViews();
    workstreamClient.roomScope();
    onTools();
  }
  async function closeRooms() {
    const result = await api.artifacts.closeRooms();
    if (!result.ok) throw Error(result.error);
  }
  async function directoryUpdate(command: DirectoryCommand = { op: 'list' }) {
    const result = await api.artifacts.roomDirectory(command);
    if (!result.ok) throw Error(result.error);
    setDirectory(result.projects);
    return result.projects;
  }
  async function manage(command: DirectoryCommand) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await directoryUpdate(command);
      if (command.op !== 'delete') return;
      for (const key of command.rooms) {
        discard(parked.current.get(key) ?? '');
        parked.current.delete(key);
        agents.forget(key);
      }
      if (!command.rooms.includes(roomId)) return;
      discard(current.current);
      current.current = '';
      const ws = projects.find(w => w.id === active?.id && next.some(p => p.id === w.id && !p.hidden && p.rooms.length)) ??
        projects.find(w => next.some(p => p.id === w.id && !p.hidden && p.rooms.length));
      if (ws) await load(ws, undefined, undefined, next);
      else {
        close();
        setActive(undefined);
        setOffline(false);
      }
    } catch (e) { setError(roomError(e)); }
    finally { setBusy(false); }
  }
  async function picker(project: Workstream, room?: DiscussionRoom) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const root = project.repos[0].rootPath;
      const result = await api.artifacts.detect({ cwd: root });
      if (!result.ok) throw Error(result.error);
      const files = fileChoices(result.artifacts).map(({ kind, entry }) => ({ cwd: root, kind, entry }));
      if (!files.length && room) setError('暂未找到产物。请先开始讨论，或从关联信息中选择文件、终端或画面。');
      else setChoice({ project, room, files });
    } catch (e) { setError(roomError(e)); }
    finally { setBusy(false); }
  }
  function choose(project: Workstream, room?: DiscussionRoom, input?: ArtifactOpen, sharedWith?: string[], initialMain?: RoomMemberConfig) {
    if (busy) return;
    const p = directory.find(p => p.id === project.id);
    if (input && !sharedWith) {
      const matches = p?.rooms.filter(r => sameProduct(r.primary, input)) ?? [];
      if (matches.length) return setChoice({ project, room, shared: { input, matches } });
    }
    setChoice(undefined);
    void load(project, room?.id ?? 'new', input, directory, sharedWith, false, initialMain);
  }
  async function load(project: Workstream, requested?: string, input?: ArtifactOpen,
    list = directory, sharedWith?: string[], guided = false, initialMain?: RoomMemberConfig) {
    const root = project.repos[0].rootPath;
    const entry = list.find(p => p.id === project.id && !p.hidden);
    const next = requested ?? entry?.selected;
    if (!next) return picker(project);
    const primary = entry?.rooms.find(r => r.id === next)?.primary;
    if (primary && input && !sameProduct(primary, input))
      return setError('主产物已固定，请在左侧切换或新建讨论室。');
    const epoch = ++generation.current;
    const live = () => epoch === generation.current;
    setBusy(true);
    setError('');
    setChoice(undefined);
    let opened = '';
    let unavailable: true | undefined;
    try {
      const sameProject = active?.id === project.id && !offline;
      if (!sameProject) {
        await closeRooms();
        if (!live()) return;
        discard(current.current);
        for (const value of parked.current.values()) discard(value);
        parked.current.clear();
      } else if (current.current && instanceId) {
        const held = await api.artifacts.parkRoom({ instanceId });
        if (!held.ok) throw Error(held.error);
        if (!live()) return;
        if (held.keep && next !== roomId) parked.current.set(roomId, current.current);
        else discard(current.current);
      }
      current.current = '';
      gitDeliveryClient.clearRoomViews();
      workstreamClient.roomScope('');
      setTab('');
      setRoomId('');
      setTabs(prev => initialTabs(prev.saved));
      setSummary(undefined);
      setTaskRequest(undefined);
      setInfo('chat');
      setOffline(false);
      setActive(project);
      const selected = await api.workstream!.setActive({ workstreamId: project.id });
      if (!selected.ok) throw Error(selected.error);
      if (!live()) return;
      const binding = await api.artifacts.roomBinding({ workstreamId: project.id, initialize: true });
      if (!live()) {
        if (binding.ok && binding.detached) void api.artifacts.dispose({ instanceId: binding.detached.instanceId });
        return;
      }
      if (!binding.ok) throw Error(binding.error);
      if (!binding.valid) {
        if (guided || next === 'new' || !binding.detached) {
          if (binding.detached) void api.artifacts.dispose({ instanceId: binding.detached.instanceId });
          throw Error('项目目录已失效，请在原项目检查绑定或重新选择文件夹。');
        }
        setOffline(true);
        opened = artifactStore.register(binding.detached, false);
      } else {
        await api.workspace?.registerRoots({ roots: [root] });
        if (!live()) return;
        const cached = parked.current.get(next);
        parked.current.delete(next);
        if (cached && !input) {
          opened = cached;
          if (primary && stageWindowStore.getSnapshot().windows.find(w => w.id === cached)?.artifact?.kind === 'room-centered')
            unavailable = true;
        }
        else {
          if (cached) discard(cached);
          const target: ArtifactOpen = input ?? (primary
            ? { ...primary, cwd: root }
            : { cwd: root, kind: 'room-centered', entry: 'room' });
          if (target.cwd !== root) throw Error('请选择本项目中的产物。');
          if (guided && input) {
            const found = await api.artifacts.detect({ cwd: root });
            if (!found.ok || !roomProducts(found.artifacts).some(d => sameProduct(d, input)))
              throw Error('所选产物已变化，请重新选择文件夹。');
          }
          if (!live()) return;
          try {
            // Window grants are single-use. Reopening history must never resume capture.
            if (!input && primary && ['native-window', 'mobile-simulator'].includes(primary.kind))
              throw Error('原画面授权已结束，未恢复采集。');
            opened = await artifactStore.open(target, false);
          } catch (error) {
            if (!primary || input || !live()) throw error;
            unavailable = true;
            opened = await artifactStore.open({cwd: root, kind: 'room-centered', entry: 'room'}, false);
            setError(roomError(error) + ' 原主产物绑定已保留，可只读讨论。');
          }
        }
      }
      if (!live()) return;
      const mounted = stageWindowStore.getSnapshot().windows.find(w => w.id === opened);
      if (!mounted?.instanceId) throw Error('舞台已关闭');
      const room = await api.artifacts.enterRoom({ instanceId: mounted.instanceId,
        preferredCli: launcherPrefs.getSnapshot().defaultOrchestratorCli,
        disabledClis: launcherPrefs.getSnapshot().disabledClis,
        selection: { workstreamId: project.id, roomId: next, sharedWith, unavailable, initialMain } });
      if (!room.ok) throw Error(room.error);
      if (!live()) return;
      setDirectory(room.projects);
      current.current = opened;
      opened = '';
      setRoomId(room.address.roomId);
      gitDeliveryClient.clearRoomViews();
      workstreamClient.roomScope(room.address.roomId, project.id);
      setTab(current.current);
      if (['native-window', 'mobile-simulator'].includes(mounted.artifact!.kind) ||
          (unavailable && primary && ['native-window', 'mobile-simulator'].includes(primary.kind))) {
        setTabs(prev => switchTo(prev, 'screen'));
        setInfo('info');
      }
      return mounted.instanceId;
    } catch (e) {
      if (guided) throw e;
      if (live()) setError(roomError(e));
    } finally {
      discard(opened);
      if (live()) setBusy(false);
    }
  }
  function enter(project: Workstream, room?: DiscussionRoom) {
    if (busy) return;
    setChoice(undefined);
    if (!room) return void picker(project);
    if (room.id === roomId && win && !offline && (summary?.dock.busy || summary?.coordination?.plan ||
        probe?.packet || choice || native || selecting)) return;
    void load(project, room.id);
  }
  useEffect(() => {
    let live = true;
    void Promise.all([api.workstream!.snapshot(), api.artifacts.roomDirectory({ op: 'list' })])
      .then(([r, result]) => {
        if (!live) return;
        if (!r.ok) throw Error(r.error);
        if (!result.ok) throw Error(result.error);
        const list = r.snapshot.workstreams.filter(
          w => !w.isDefault && w.status === 'active' && w.repos.length === 1,
        );
        setProjects(list);
        setDirectory(result.projects);
        const available = list.filter(w => result.projects.some(p => !p.hidden && w.id === p.id && p.rooms.length));
        const chosen = available.find(w => w.id === r.snapshot.activeWorkstreamId) ?? available[0];
        if (chosen) void load(chosen, undefined, undefined, result.projects);
      })
      .catch(e => { if (live) setError(roomError(e)); });
    return () => {
      live = false;
      generation.current++;
      discard(current.current);
      for (const id of parked.current.values()) discard(id);
    };
  }, []);
  useLayoutEffect(() => (covered ? stageOverlayCoordinator.acquireHide('room-overlay') : undefined), [covered]);
  useEffect(() => {
    if (artifact && !empty && active && activeRoom && !activeRoom.primary) void directoryUpdate().catch(e => setError(roomError(e)));
  }, [roomId, artifact, empty]);
  useEffect(() => {
    if (!active || busy || offline) return;
    let live = true;
    const timer = setInterval(() => {
      void api.artifacts.roomBinding({ workstreamId: active.id, initialize: false }).then((r) => {
        if (live && r.ok && !r.valid) {
          live = false;
          void load(active);
        }
      });
    }, 1200);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [active, busy, offline]);
  async function move() {
    if (!active || busy) return;
    const release = stageOverlayCoordinator.acquireHide('room-relocate');
    setBusy(true);
    setError('');
    try {
      await closeRooms();
      const r = await api.artifacts.roomRelocate({ workstreamId: active.id });
      if (!r.ok) throw Error(r.error);
      const ws = r.workstream;
      if (!ws) await load(active);
      if (ws) {
        setProjects((list) => list.map((w) => (w.id === ws.id ? ws : w)));
        await load(ws);
      }
    } catch (e) {
      setError(roomError(e));
    } finally {
      release();
      setBusy(false);
    }
  }
  async function demo(guided = false) {
    setBusy(true);
    setError('');
    try {
      if (launcherPrefs.getSnapshot().disabledClis.includes('codex')) throw Error('请先在设置中启用 Codex，再体验演示房。');
      const r = await api.artifacts.roomDemo({});
      if (!r.ok) throw Error(r.error);
      try {
        await closeRooms();
      } catch (e) {
        void api.artifacts.dispose({ instanceId: r.instanceId });
        throw e;
      }
      close();
      setOffline(false);
      setActive(undefined);

      current.current = artifactStore.register(r, false);
      const opened = await artifactStore.room(r.instanceId, true);
      if (!opened.ok) throw Error(opened.error);
      setTab(current.current);
    } catch (e) {
      if (guided) throw e;
      setError(roomError(e));
    } finally {
      setBusy(false);
    }
  }
  async function createProject(path: string) {
    const created = await api.workstream!.createWorkstream({
      title: path.split(/[\\/]/).at(-1)!,
      goal: '项目讨论室',
      repoPaths: [path],
    });
    if (!created.ok) throw Error(created.error);
    setProjects((list) => [created.workstream, ...list]);
    return created.workstream;
  }
  async function inspectFolder(path: string): Promise<RoomFolder> {
    const checked = await inspectProjectDirectory(path);
    const { root, name } = checked;
    if (!root) throw Error(checked.error ?? '无法检查所选文件夹，请重试。');
    const relation = (other: string) => roomPathRelation(root, other, api.windowControls?.platform);
    if (checked.kind === 'git' && relation(path) !== 'same')
      throw Error('所选文件夹位于 Git 仓库内，请直接选择仓库根目录。');
    const snapshot = await api.workstream!.snapshot();
    if (!snapshot.ok) throw Error(snapshot.error);
    const all = snapshot.snapshot.workstreams.filter((w) => !w.isDefault);
    const existing = all.find((w) => w.repos.some((r) => relation(r.rootPath) === 'same'));
    if (existing && (existing.status !== 'active' || existing.repos.length !== 1))
      throw Error('此文件夹已绑定工作台项目，请在开发工作台中打开原项目。');
    const overlap = all.find((w) => w.repos.some((r) => relation(r.rootPath) === 'nested'));
    const detected = await api.artifacts.detect({ cwd: root, folderChoice: true });
    if (!detected.ok) throw Error(detected.error);
    return {
      name, root, kind: workspaceLabel(checked), products: existing && !directory.find(p => p.id === existing.id)?.hidden ? [] : roomProducts(detected.artifacts),
      existing, overlap: overlap?.title,
    };
  }
  async function openFolder(folder: RoomFolder, entry?: ArtifactDescriptor, initialMain?: RoomMemberConfig) {
    {
      // A dialog can outlive the original directory or project snapshot.
      const latest = await inspectFolder(folder.root);
      if (latest.root !== folder.root || latest.kind !== folder.kind)
        throw Error('所选目录已变化，请重新选择文件夹。');
      if (latest.existing?.id !== folder.existing?.id || latest.overlap !== folder.overlap ||
          (entry && !latest.products.some((d) => d.entry === entry.entry && d.kind === entry.kind)) ||
          (!entry && latest.products.length > 1)) return latest;
      folder = latest;
    }
    // Use the binding from the inspected snapshot, including projects created
    // after this shell mounted. A retry may also have created one locally.
    const project = folder.existing ?? projects.find((w) => roomPathRelation(
      w.repos[0].rootPath, folder.root, api.windowControls?.platform,
    ) === 'same') ?? await createProject(folder.root);
    const initial = await directoryUpdate();
    const prior = initial.find(p => p.id === project.id);
    const list = prior?.hidden ? await directoryUpdate({ op: 'reopen', workstreamId: project.id }) : initial;
    const product = folder.existing && !prior?.hidden ? undefined : entry ?? folder.products[0];
    if (active?.id === project.id && win && !offline) return;
    if (!list.find(p => p.id === project.id)?.rooms.length) {
      setActive(project);
      close();
      await closeRooms();
      setOffline(false);
      return;
    }
    const opened = await load(project, undefined, product && { cwd: folder.root, kind: product.kind, entry: product.entry }, list, undefined, true, initialMain);
    if (!opened) throw Error('未能打开讨论室，请重新选择文件夹。');
  }
  async function add(entry?: ArtifactDescriptor, initialMain?: RoomMemberConfig) {
    if (busy) return;
    const release = stageOverlayCoordinator.acquireHide('create-room');
    setBusy(true);
    setError('');
    try {
      let folder = pendingFolder;
      if (!folder) {
        const path = await api.pickCwd();
        if (!path) return;
        setFolderMain(undefined);
        setPendingFolder(await inspectFolder(path));
        return;
      }
      setPendingFolder(await openFolder(folder, entry, initialMain));
    } catch (e) {
      setPendingFolder(undefined);
      setError(roomError(e));
    } finally {
      release();
      setBusy(false);
    }
  }
  useLayoutEffect(() => pendingFolder ? stageOverlayCoordinator.acquireHide('room-folder') : undefined, [pendingFolder]);
  const open = (input: ArtifactOpen) => {
    if (!active || !activeRoom || busy || offline || input.cwd !== cwd) return;
    if (activeRoom.primary) {
      if (!sameProduct(activeRoom.primary, input)) {
        if (['terminal-cli','native-window','mobile-simulator','web-local-server'].includes(input.kind)) return choose(active,undefined,input);
        setError('');
        return void agents.openFile(input);
      }
      agents.primary();
      if (win && input.snapshotId && artifact?.snapshotId !== input.snapshotId)
        void artifactStore.switchVersion(win, input.snapshotId).catch(e => setError(roomError(e)));
      return;
    }
    if (summary?.dock.busy) return setError('请等待当前回复完成后再选择主产物。');
    choose(active, activeRoom, input);
  };
  const panel = (
    <>
      {instanceId && (
        <RoomSidebar
          key={instanceId}
          id={instanceId}
          draftMemory={roomId && active ? { key: JSON.stringify([active.id, roomId]), entries: dictationDrafts.current } : undefined}
          visible={chat && !selecting && !covered}
          ready={!!probe?.ready}
          close={() => setInfo('')}
          settings={onSettings}
          onTeam={showTeam}
          move={move}
        />
      )}
      {info && cwd && active && (
        <RoomInfoPanel key={JSON.stringify([active.id, roomId, cwd])}
          cwd={nav.ctx.gitReady ? cwd : undefined} centered={centered}>
          <RoomInfoBar
            tabs={nav}
            counts={agents.counts}
            update={updateTabs}
            wide={wide}
            toggle={() => setWide(!wide)}
            centered={centered}
            dismiss={() => setInfo(centered ? 'chat' : '')}
          />
          {nav.visibleTool === 'archive' ? (
            <div className="room-info-scroll">
              <RoomArchive key={roomId} workstreamId={active.id} roomId={roomId} />
            </div>
          ) : (
            <RoomInfoBody
              key={roomId}
              project={active}
              enabled={enabled}
              runMode={coordination?.runMode ?? 'confirm'}
              setRunMode={async value => {
                if (!instanceId) return;
                const res = await api.artifacts.roomAction({ instanceId, op: 'runMode', value });
                if (!res.ok) setError(roomError(res.error));
              }}
              taskRequest={taskRequest?.id === active.id ? taskRequest : undefined}
              view={agents.open}
              tool={nav.visibleTool}
              more={nav.more}
              inspection={inspection}
              inspectAgain={inspectAgain}
              open={open}
              tools={() => void tools()}
              agentTargets={agentTargets}
              select={id => setTabs(prev => switchTo(prev, id === 'tasks' ? 'list' : id))}
              signal={summary?.dock.version + String(summary?.dock.busy)}
              screen={
                <>
                  {summary?.model.images === false && (
                    <p className="wrp-hint">OpenCode 不支持原生图像输入，仅传递临时图片路径与文字定位。</p>
                  )}
                  {native && probe && win && (
                    <ArtifactToolbar
                      key={win.id}
                      room
                      win={win}
                      state={probe}
                      actions={{ agentTargets, onAgentPromptSent: () => {}, onClose: close }}
                    />
                  )}
                  <NativePicker key={cwd} cwd={cwd} onOpen={open} />
                </>
              }
            />
          )}
          <RoomFooter
            key={cwd}
            cwd={cwd}
            offline={offline}
            instanceId={instanceId}
            summary={summary}
            move={move}
            settings={() => onSettings('voice-input')}
          />
        </RoomInfoPanel>
      )}
    </>
  );
  return (
    <main className={'room-shell art-room-scope' + (fold ? ' folded' : '')} data-layout="project-surface">
      {choice && <ProductDialog manage={id => onSettings('cli-agents', id)} choice={choice} busy={busy} cancel={() => setChoice(undefined)}
        choose={(input, sharedWith, config) => choose(choice.project, choice.room, input, sharedWith, config)}
        enter={r => enter(choice.project, r)} />}
      {pendingFolder && (
        <Dialog open={!covered} onOpenChange={(open) => { if (!open && !busy) setPendingFolder(undefined); }}>
          <DialogContent busy={busy} className="room-folder-dialog" showCloseButton={false}>
            <DialogTitle>打开项目</DialogTitle>
            <DialogDescription>请确认项目目录和要预览的产物。</DialogDescription>
            <RoomFolderChoice initial={folderMain} setInitial={setFolderMain}
              manage={id => onSettings('cli-agents', id)} folder={pendingFolder} blocked={busy} enter={(entry, config) => void add(entry, config)}
              cancel={() => setPendingFolder(undefined)} cancelLabel="取消" />
          </DialogContent>
        </Dialog>
      )}
      {onboarding && (
        <RoomOnboardingView
          {...onboarding}
          busy={busy}
          onConfigure={(id) => onSettings('cli-agents', id)}
          inspectFolder={inspectFolder}
          openFolder={openFolder}
          openDemo={() => demo(true)}
        />
      )}
      {!fold && (
        <nav id="tree" aria-label="项目导航">
          <div className="windowbar">
            <button aria-label="收起项目栏" onClick={() => setFold(true)}>
              <PanelLeft />
            </button>
          </div>
          <div className="brand">
            <span className="monogram">A</span>AhaStudio
          </div>
          <div className="tree-title">
            项目
            <button disabled={busy} aria-label="新建项目" onClick={() => void add()}>
              <Plus />
              新建项目
            </button>
          </div>
          <RoomTree projects={projects} directory={directory} active={roomId} busy={busy}
            manage={manage} enter={enter} create={project => void picker(project)} />
          <button disabled={busy} onClick={() => void demo()}>
            体验只读演示房
          </button>
          <div className="treeBottom">
            <button
              title="开发工作台"
              aria-label="开发工作台"
              disabled={busy}
              onClick={() => void tools()}
            >
              <SquareTerminal />
            </button>
            {onSearch && (
              <button title="全局搜索 (⌘/Ctrl + K)" aria-label="全局搜索" onClick={onSearch}>
                <Search />
              </button>
            )}
            <button title="设置" aria-label="设置" onClick={() => onSettings()}>
              <Settings />
            </button>
          </div>
        </nav>
      )}
      <div id="workspace">
        <header className="room-bar">
          {fold && (
            <button aria-label="展开项目栏" onClick={() => setFold(false)}>
              <PanelLeft />
            </button>
          )}
          <div id="tabs" aria-label="主舞台">
            <div className="room-primary" data-active={!agents.showing}>
              {agents.showing
                ? <button onClick={agents.primary} aria-label="返回主产物" title={label}>{label}</button>
                : <span title={label}>{label}</span>}
            </div>
            {agents.strip}
            {agents.reference?.artifact && !agents.view && active &&
              <button title="以此文件新开讨论室" onClick={() => {
                const {kind,entry} = agents.reference!.artifact!;
                choose(active,undefined,{kind,entry,cwd:active.repos[0].rootPath});
              }}>以此文件新开讨论室</button>}
          </div>
          {selecting ? (
            <button id="cancelSelection" onClick={cancelSelection}>
              {selectionHint((agents.reference ?? win)?.artifact?.kind, probe?.converted)} · Esc 取消
            </button>
          ) : (
            <div className="sideButtons">
              <button
                id="chatToggle"
                aria-label="讨论室"
                title="讨论室"
                aria-pressed={!!win && chat}
                disabled={!win || busy}
                onClick={() => setInfo(chat && !centered ? '' : 'chat')}
              >
                <RoomIcon name="chat" />
              </button>
              <button
                id="infoToggle"
                title="关联信息"
                aria-label="关联信息"
                aria-pressed={!!info}
                disabled={!active || busy}
                onClick={() => setInfo(info ? (centered ? 'chat' : '') : 'info')}
              >
                <RoomIcon name="right" />
                {!!(agents.counts.waiting || agents.counts.asks) && <i className="room-dot" title="有待审批或待回答事项"/>}
              </button>
            </div>
          )}
        </header>
        {offline && (
          <div role="alert">
            绑定目录不可用，已暂停工作区操作。只读讨论使用独立空目录，不关联项目源码。
            {!info && (
              <button disabled={busy} onClick={move}>
                重定位文件夹
              </button>
            )}
          </div>
        )}
        {error && <div role="alert">{error}</div>}
        {enabled && agents.pendingGit && !agents.showing && <div className="room-pending-git">
          当前预览主目录 · 子任务改动在独立工作树中，待合入
          {agents.gitApprovals > 0 && <button onClick={() => {
            setTabs(prev => switchTo(prev, 'worktrees'));
            setInfo('info');
          }}>待审批 {agents.gitApprovals}</button>}
          <button onClick={showTeam}>查看代理</button>
        </div>}
        <div id="content">
          <section id="stage">
            {win && !offline ? (
              <div className="room-surface" hidden={agents.showing}>
              <StageArtifactTab
                projectRoom
                key={win.id}
                readingPosition={positionFor(win.artifact?.entry)}
                win={win}
                hidden={covered || agents.showing}
                interactive={!covered && !agents.showing}
                slot={null}
                actions={{ agentTargets, onAgentPromptSent: () => {}, onClose: close }}
              />
              </div>
            ) : (
              <div className="room-start">
                {busy ? (
                  '正在打开项目…'
                ) : active ? (
                  <button onClick={() => void load(active)}>{directory.find(p => p.id === active.id)?.rooms.length ? '重新打开项目' : '新建讨论室'}</button>
                ) : (
                  <>
                    <b>从一个项目开始讨论</b>
                    <button onClick={() => void add()}>选择或新建文件夹</button>
                  </>
                )}
              </div>
            )}
            {agents.references.map(ref => {
              const hidden = !!agents.view || ref !== agents.reference;
              return <div className="room-surface" key={ref.id} hidden={hidden}>
                <StageArtifactTab projectRoom readingPosition={positionFor(ref.artifact?.entry)} win={ref} hidden={covered || hidden} interactive={!covered && !hidden} slot={null}
                  actions={{agentTargets, onAgentPromptSent: () => {}, onClose: close}} />
              </div>;
            })}
            {agents.view}
            {centered && <div className={info && wide ? 'room-center room-wide' : 'room-center'}>
              {active && activeRoom && !info && !activeRoom.primary && <button className="choose-primary"
                disabled={busy || summary?.dock.busy} onClick={() => void picker(active, activeRoom)}>选择主产物</button>}
              {panel}
            </div>}
          </section>
          {!centered && (instanceId || info) && (
            <aside
              className={info && wide ? 'room-wide' : undefined}
              hidden={hideRoomAside(
                win?.artifact?.kind,
                info && nav.visibleTool === 'screen' ? '画面' : side,
                selecting,
              )}
              aria-label={chat ? '讨论室侧栏' : '关联信息栏'}
            >
              {panel}
            </aside>
          )}
        </div>
      </div>
    </main>
  );
}
