import { hideRoomAside, roomError } from './room-model';
import { RoomIcon } from './RoomIcon';
import { RoomSidebar } from './RoomSidebar';
import { ArtifactToolbar } from './ArtifactToolbar';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Folder, PanelLeft, Plus, Search, Settings, SquareTerminal } from 'lucide-react';
import type { ArtifactOpen, Workstream, ArtifactDescriptor, SettingsSection } from '../../types';
import { agentSessionClient, isStandaloneSession } from '../../lib/agent-session-client';
import { collectSessionTargets } from '../../lib/agent-prompt-targets';
import { stageWindowStore } from '../../lib/stage-window-store';
import { artifactStore } from '../../lib/artifacts/artifact-store';
import { stageOverlayCoordinator } from '../../lib/artifacts/stage-overlay-coordinator';
import { StageArtifactTab } from './StageArtifactTab';
import { NativePicker } from './NativePicker';
import { RoomInfoBar, RoomInfoBody, RoomFooter, type RoomSummary } from './RoomInfo';
import { roomTabs, type RoomTabs } from '../../lib/room-info-tabs-model';
import { inspectProjectDirectory, useWorkspaceInspect } from '../../hooks/useWorkspaceInspect';
import { workspaceLabel } from '../../lib/quick-start-model';
import { needsFolderChoice, roomPathRelation, roomProducts, type RoomFolder } from '../../lib/room-onboarding-model';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../ui';
import { RoomFolderChoice, RoomOnboardingView, type RoomGuide } from '../onboarding/RoomOnboardingView';
import './room-shell.css';

const api = window.vibeMeet;
const lastEntry = (id: string) => 'aha.room.entry.' + id;
function fileChoices(entries: ArtifactDescriptor[]) {
  return entries.filter((d) => !['terminal-cli', 'native-window', 'mobile-simulator'].includes(d.kind));
}
function RoomArchive({ workstreamId }: { workstreamId: string }) {
  const [snapshotId, select] = useState('');
  const [path, choose] = useState('');
  const [data, set] = useState<Awaited<ReturnType<typeof api.artifacts.roomArchive>>>();
  useEffect(() => {
    let live = true;
    set(undefined);
    void api.artifacts
      .roomArchive({ workstreamId, snapshotId: snapshotId || undefined, path: path || undefined })
      .then((r) => {
        if (live) set(r);
      });
    return () => {
      live = false;
    };
  }, [workstreamId, snapshotId, path]);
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
  const [pendingFolder, setPendingFolder] = useState<RoomFolder>();
  const [choices, setChoices] = useState<ArtifactDescriptor[]>([]);
  const [side, setSide] = useState<'chat' | 'info' | ''>('chat');
  const [wide, setWide] = useState(false);
  const [tabs, setTabs] = useState<RoomTabs>({ extra: [] });
  const [summary, setSummary] = useState<RoomSummary>();
  function setInfo(next: typeof side) {
    if (next !== 'info') setWide(false);
    setSide(next);
  }
  const info = side === 'info';
  const [fold, setFold] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = useRef('');
  const unsavedEntries = useRef(new Map<string, string>());
  const generation = useRef(0);
  const stage = useSyncExternalStore(stageWindowStore.subscribe, stageWindowStore.getSnapshot);
  const win = stage.windows.find((w) => w.id === tab);
  useEffect(() => {
    function reselect(e: Event) {
      if ((e as CustomEvent).detail === win?.instanceId) {
        setTabs((prev) => ({ ...prev, selected: 'screen' }));
        setInfo('info');
      }
    }
    window.addEventListener('room-reselect', reselect);
    return () => window.removeEventListener('room-reselect', reselect);
  }, [win?.instanceId]);
  const instanceId = win?.instanceId;
  const centered = !offline && win?.artifact?.kind === 'room-centered';
  const probe = useSyncExternalStore(artifactStore.subscribe, () => artifactStore.state(instanceId ?? ''));
  const selecting = !offline && probe?.mode === 'area';
  const chat = side === 'chat' || (centered && !info);
  const cancelSelection = () => {
    if (instanceId) void api.artifactView.command({ instanceId, op: 'mode', value: 'operate' });
  };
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
        const { reply, dock, engine, unknown, model } = e.state;
        if (reply && dock && engine && model) setSummary({ reply, dock, engine, model, unknown: !!unknown });
      }),
    [instanceId],
  );
  const cwd = active?.repos[0]?.rootPath;
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getSnapshot);
  const native = win?.artifact && ['native-window', 'mobile-simulator'].includes(win.artifact.kind);
  const options = new Map(choices.map((d) => [d.entry, d.entry]));
  const artifact = win?.artifact;
  if (artifact && !centered && !options.has(artifact.entry))
    options.set(artifact.entry, native || artifact.kind === 'terminal-cli' ? win.title : artifact.entry);
  // A version receipt replaces the descriptor in the same window, even when
  // the snapshot key remains "working". Initial load already populated choices.
  const lastWindow = useRef<string>();
  useEffect(() => {
    const previous = lastWindow.current;
    lastWindow.current = tab;
    if (previous !== tab || !tab || !cwd || !artifact || offline || centered) return;
    const epoch = generation.current;
    let live = true;
    void api.artifacts.detect({ cwd }).then((result) => {
      if (live && generation.current === epoch && result.ok) setChoices(fileChoices(result.artifacts));
    }).catch(() => { /* Keep the last known options and the active entry. */ });
    return () => { live = false; };
  }, [tab, cwd, artifact, offline, centered]);
  const { result: inspection, refresh: inspectAgain } = useWorkspaceInspect(
    !offline && !busy ? cwd : undefined,
  );
  const nav = roomTabs(tabs, inspection?.ok ? inspection.gitState : undefined, !!native, offline);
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
  function close() {
    generation.current++;
    if (current.current) void stageWindowStore.closeWindow(current.current);
    current.current = '';
    setTab('');
    setTabs({ extra: [] });
    setSummary(undefined);
    setInfo('chat');
  }
  async function closeRooms() {
    const result = await api.artifacts.closeRooms();
    if (!result.ok) throw Error(result.error);
  }
  async function load(project: Workstream, input?: ArtifactOpen, guided = false) {
    close();
    const epoch = generation.current;
    const root = project.repos[0].rootPath;
    setOffline(false);
    setBusy(true);
    setError('');
    setChoices([]);
    try {
      await closeRooms();
      if (epoch !== generation.current) return;
      const selected = await api.workstream!.setActive({ workstreamId: project.id });
      if (!selected.ok) throw Error(selected.error);
      if (epoch !== generation.current) return;
      setActive(project);
      const binding = await api.artifacts.roomBinding({ workstreamId: project.id, initialize: true });
      if (epoch !== generation.current) {
        if (binding.ok && binding.detached)
          void api.artifacts.dispose({ instanceId: binding.detached.instanceId });
        return;
      }
      if (!binding.ok) throw Error(binding.error);
      if (!binding.valid) {
        if (guided) {
          if (binding.detached) void api.artifacts.dispose({ instanceId: binding.detached.instanceId });
          throw Error('项目目录已失效，请在原项目检查绑定或重新选择文件夹。');
        }
        setOffline(true);
        if (binding.detached) {
          current.current = artifactStore.register(binding.detached, false);
          const room = await artifactStore.room(binding.detached.instanceId, true);
          if (!room.ok) throw Error(room.error);
          if (epoch === generation.current) setTab(current.current);
        }
        return;
      }
      await api.workspace?.registerRoots({ roots: [root] });
      const found = await api.artifacts.detect({ cwd: root });
      if (!found.ok) throw Error(found.error);
      if (epoch !== generation.current) return;
      const files = fileChoices(found.artifacts);
      setChoices(files);
      // Preflight only listed build entry names. Require the real authorized
      // descriptor on open and never offer a cancelable picker after creation.
      const products = guided ? roomProducts(files) : [];
      if (guided) {
        if (input && !products.some((d) => d.entry === input.entry && d.kind === input.kind))
          throw Error('所选产物已变化，请重新选择文件夹。');
        if (!input && products.length > 1) throw Error('产物列表已变化，请重新选择文件夹。');
      }
      let saved = unsavedEntries.current.get(project.id) ?? null;
      try { saved ??= localStorage.getItem(lastEntry(project.id)); }
      catch { /* Continue with the detected default. */ }
      const first =
        products[0] ??
        files.find((d) => d.entry === saved) ??
        files.find((d) => /^index\.html?$/i.test(d.entry)) ??
        files.find((d) => d.kind === 'web-static') ??
        files.find((d) => d.kind !== 'code-diff');
      const target =
        input ??
        (first
          ? { cwd: root, kind: first.kind, entry: first.entry }
          : { cwd: root, kind: 'room-centered' as const, entry: 'room' });
      const id = await artifactStore.open(target, false);
      if (epoch !== generation.current) {
        void stageWindowStore.closeWindow(id);
        return;
      }
      current.current = id;
      const instanceId = stageWindowStore.getSnapshot().windows.find((w) => w.id === id)?.instanceId;
      if (!instanceId) throw Error('舞台已关闭');
      const room = await artifactStore.room(instanceId, true);
      if (!room.ok) throw Error(room.error);
      if (epoch !== generation.current) return;
      setTab(id);
      if (['native-window', 'mobile-simulator'].includes(target.kind)) {
        setTabs({ extra: [], selected: 'screen' });
        setInfo('info');
      }
      return instanceId;
    } catch (e) {
      if (guided) throw e;
      if (epoch === generation.current) setError(roomError(e));
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  }
  useEffect(() => {
    let live = true;
    void api
      .workstream!.snapshot()
      .then((r) => {
        if (!live) return;
        if (!r.ok) {
          setError(roomError(r.error));
          return;
        }
        const list = r.snapshot.workstreams.filter(
          (w) => !w.isDefault && w.status === 'active' && w.repos.length === 1,
        );
        setProjects(list);
        const chosen = list.find((w) => w.id === r.snapshot.activeWorkstreamId) ?? list[0];
        if (chosen) void load(chosen);
      })
      .catch((e) => {
        if (live) setError(roomError(e));
      });
    return () => {
      live = false;
      generation.current++;
      if (current.current) void stageWindowStore.closeWindow(current.current);
    };
  }, []);
  useLayoutEffect(() => (covered ? stageOverlayCoordinator.acquireHide('room-overlay') : undefined), [covered]);
  useEffect(() => {
    if (
      active &&
      win?.artifact &&
      !['room-centered', 'web-local-server', 'native-window', 'mobile-simulator', 'terminal-cli'].includes(
        win.artifact.kind,
      )
    ) {
      try {
        localStorage.setItem(lastEntry(active.id), win.artifact.entry);
        unsavedEntries.current.delete(active.id);
      } catch {
        unsavedEntries.current.set(active.id, win.artifact.entry);
      }
    }
  }, [active, win]);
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
      setChoices([]);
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
      name, root, kind: workspaceLabel(checked), products: roomProducts(detected.artifacts),
      existing, overlap: overlap?.title,
    };
  }
  async function openFolder(folder: RoomFolder, entry?: ArtifactDescriptor) {
    if (needsFolderChoice(folder)) {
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
    const product = entry ?? folder.products[0];
    if (active?.id === project.id && win && !offline &&
      (product ? product.entry === win.artifact?.entry && product.kind === win.artifact.kind
        : win.artifact?.kind === 'room-centered')) return;
    const opened = await load(project, product && { cwd: folder.root, kind: product.kind, entry: product.entry }, true);
    if (!opened) throw Error('未能打开讨论室，请重新选择文件夹。');
  }
  async function add(entry?: ArtifactDescriptor) {
    if (busy) return;
    const release = stageOverlayCoordinator.acquireHide('create-room');
    setBusy(true);
    setError('');
    try {
      let folder = pendingFolder;
      if (!folder) {
        const path = await api.pickCwd();
        if (!path) return;
        folder = await inspectFolder(path);
        if (needsFolderChoice(folder)) {
          setPendingFolder(folder);
          return;
        }
      }
      setPendingFolder(await openFolder(folder, entry));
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
    if (active) void load(active, input);
  };
  const panel = (
    <>
      {instanceId && (
        <RoomSidebar
          key={instanceId}
          id={instanceId}
          visible={chat && !selecting && !covered}
          ready={!!probe?.ready}
          close={() => setInfo('')}
          settings={onSettings}
          move={move}
        />
      )}
      {info && cwd && active && (
        <div id="info" className="workspace-right-panel" aria-label={centered ? '关联信息栏' : undefined}>
          <RoomInfoBar
            tabs={nav}
            select={(id) => setTabs(nav.open(id))}
            close={(id) => setTabs(nav.close(id))}
            wide={wide}
            toggle={() => setWide(!wide)}
            centered={centered}
            dismiss={() => setInfo(centered ? 'chat' : '')}
          />
          {nav.active === 'archive' ? (
            <div className="room-info-scroll">
              <RoomArchive key={active.id} workstreamId={active.id} />
            </div>
          ) : (
            <RoomInfoBody
              key={active.id}
              project={active}
              tool={nav.active}
              inspection={inspection}
              inspectAgain={inspectAgain}
              open={open}
              tools={() => {
                close();
                onTools();
              }}
              agentTargets={agentTargets}
              select={(id) => setTabs(nav.open(id))}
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
        </div>
      )}
    </>
  );
  return (
    <main className={'room-shell art-room-scope' + (fold ? ' folded' : '')} data-layout="project-surface">
      {pendingFolder && (
        <Dialog open onOpenChange={(open) => { if (!open && !busy) setPendingFolder(undefined); }}>
          <DialogContent busy={busy} className="room-folder-dialog" showCloseButton={false}>
            <DialogTitle>打开项目</DialogTitle>
            <DialogDescription>请确认项目目录和要预览的产物。</DialogDescription>
            <RoomFolderChoice folder={pendingFolder} blocked={busy} enter={(entry) => void add(entry)}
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
          <div id="projects">
            {projects.map((w) => (
              <div key={w.id} className="roomList">
                <button
                  className="projectName"
                  title={w.repos[0].rootPath}
                  disabled={busy}
                  onClick={() => {
                    setInfo('');
                    void load(w);
                  }}
                >
                  <Folder />
                  {w.title}
                </button>
                <button
                  className={'roomItem' + (w.id === active?.id ? ' on' : '')}
                  disabled={busy}
                  onClick={() => void load(w)}
                >
                  项目讨论室
                </button>
              </div>
            ))}
          </div>
          <button disabled={busy} onClick={() => void demo()}>
            体验只读演示房
          </button>
          <div className="treeBottom">
            <button
              title="开发工作台"
              aria-label="开发工作台"
              disabled={busy}
              onClick={() => {
                close();
                onTools();
              }}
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
          <div id="tabs">
            {win && !active ? (
              '只读演示房 · 潮汐音乐节 · 选票'
            ) : win?.artifact && options.size > 1 ? (
              <select
                aria-label="当前产物"
                value={win.artifact.entry}
                onChange={(e) => {
                  const d = choices.find((x) => x.entry === e.target.value);
                  if (d) open({ cwd: d.workspaceRoot, kind: d.kind, entry: d.entry });
                }}
              >
                {Array.from(options, ([entry, label]) => (
                  <option key={entry} value={entry}>{label}</option>
                ))}
              </select>
            ) : (
              <span>{win?.title ?? active?.title ?? '项目室'}</span>
            )}
          </div>
          {selecting ? (
            <button id="cancelSelection" onClick={cancelSelection}>
              {win?.artifact?.kind === 'code-diff' ? '拖动选择代码行' : '拖动圈选'} · Esc 取消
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
        <div id="content">
          <section id="stage">
            {win && !offline ? (
              <StageArtifactTab
                projectRoom
                key={win.id}
                win={win}
                hidden={covered}
                interactive={!covered}
                slot={null}
                actions={{ agentTargets, onAgentPromptSent: () => {}, onClose: close }}
              />
            ) : (
              <div className="room-start">
                {busy ? (
                  '正在打开项目…'
                ) : active ? (
                  <button onClick={() => void load(active)}>重新打开项目</button>
                ) : (
                  <>
                    <b>从一个项目开始讨论</b>
                    <button onClick={() => void add()}>选择或新建文件夹</button>
                  </>
                )}
              </div>
            )}
            {centered && <div className="room-center">{panel}</div>}
          </section>
          {!centered && (instanceId || info) && (
            <aside
              className={info && wide ? 'room-wide' : undefined}
              hidden={hideRoomAside(
                win?.artifact?.kind,
                info && nav.active === 'screen' ? '画面' : side,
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
