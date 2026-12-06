import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, FolderPlus, Layers, MessageSquare, Plus } from 'lucide-react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { folderName } from '../../lib/session-title';
import type { Workstream, WorkstreamSummaryCounts } from '../../types';
import './workstream.css';

function counts(summary: WorkstreamSummaryCounts | undefined) {
  const attention = (summary?.pendingAsks ?? 0) + (summary?.waitingOnYou ?? 0);
  return { inProgress: summary?.inProgress ?? 0, attention };
}

/**
 * Top of the left column: switches the active Workstream (name, tasks in progress, decisions waiting
 * on the person), creates a new one from 1..N repository folders, and opens its Orchestrator.
 */
export function WorkstreamSidebarSwitcher({
  knownFolders,
  pickFolder,
  onOpenOrchestrator,
  onNotify,
}: {
  knownFolders: readonly string[];
  pickFolder: () => Promise<string | null | undefined>;
  onOpenOrchestrator: (sessionId: string, cwd: string) => void;
  onNotify?: (message: string) => void;
}) {
  const state = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [repos, setRepos] = useState<string[]>([]);
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const snapshot = state.snapshot;
  if (!state.available || !snapshot) return null;
  const active: Workstream | undefined = snapshot.workstreams.find((ws) => ws.id === snapshot.activeWorkstreamId);
  const activeCounts = counts(active ? snapshot.summaries[active.id] : undefined);
  const folderChoices = [...knownFolders, ...extraFolders].filter((path, index, list) => list.findIndex((p) => p.toLowerCase() === path.toLowerCase()) === index);

  const choose = async (workstreamId: string) => {
    setOpen(false);
    const error = await workstreamClient.setActive(workstreamId);
    if (error) onNotify?.(error);
  };

  const openOrchestrator = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: active.id });
      if (!res.ok) onNotify?.(res.error);
      else onOpenOrchestrator(res.sessionId, active.orchestratorCwd);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  const addFolder = async () => {
    const picked = await pickFolder();
    if (!picked) return;
    setExtraFolders((list) => (list.includes(picked) ? list : [...list, picked]));
    setRepos((list) => (list.includes(picked) ? list : [...list, picked]));
  };

  const create = async () => {
    if (!title.trim() || repos.length === 0) return;
    setBusy(true);
    try {
      const res = await getWorkstreamTransport().createWorkstream({ title: title.trim(), goal: goal.trim(), repoPaths: repos });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      setCreating(false);
      setOpen(false);
      setTitle('');
      setGoal('');
      setRepos([]);
      await workstreamClient.setActive(res.workstream.id);
      onNotify?.(`已创建 Workstream「${res.workstream.title}」`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ws-ui ws-switcher" ref={rootRef}>
      <button
        type="button"
        className="ws-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title={active?.goal || active?.title}
        onClick={() => setOpen((value) => !value)}
      >
        <Layers size={14} aria-hidden="true" />
        <span className="ws-switcher-title">{active?.title ?? '选择 Workstream'}</span>
        {activeCounts.inProgress > 0 && <span className="ws-badge" title="进行中的任务">{activeCounts.inProgress}</span>}
        {activeCounts.attention > 0 && <span className="ws-badge is-attention" title="待你拍板或处理">{activeCounts.attention}</span>}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="ws-switcher-menu" role="menu">
          {snapshot.workstreams.map((ws) => {
            const c = counts(snapshot.summaries[ws.id]);
            return (
              <button
                key={ws.id}
                type="button"
                role="menuitemradio"
                aria-checked={ws.id === active?.id}
                className={`ws-switcher-item${ws.id === active?.id ? ' is-active' : ''}`}
                onClick={() => void choose(ws.id)}
              >
                <span className="ws-switcher-title">{ws.title}</span>
                <small>{ws.repos.length} 个仓库</small>
                {c.inProgress > 0 && <span className="ws-badge" title="进行中的任务">{c.inProgress}</span>}
                {c.attention > 0 && <span className="ws-badge is-attention" title="待你拍板或处理">{c.attention}</span>}
              </button>
            );
          })}
          <div className="ws-switcher-sep" />
          {creating ? (
            <div className="ws-create">
              <input aria-label="Workstream 标题" placeholder="标题，例如：文档站重写" value={title} onChange={(e) => setTitle(e.target.value)} />
              <textarea aria-label="Workstream 目标" placeholder="长期目标（可选）" value={goal} onChange={(e) => setGoal(e.target.value)} />
              <div className="ws-create-repos" role="group" aria-label="绑定仓库">
                {folderChoices.length === 0 && <p className="ws-create-hint">还没有已知目录，点「添加目录」选择仓库。</p>}
                {folderChoices.map((path) => (
                  <label key={path} title={path}>
                    <input
                      type="checkbox"
                      checked={repos.includes(path)}
                      onChange={(e) => setRepos((list) => (e.target.checked ? [...list, path] : list.filter((p) => p !== path)))}
                    />
                    <span>{folderName(path)}</span>
                  </label>
                ))}
              </div>
              <div className="ws-switcher-actions">
                <button type="button" className="ws-btn is-ghost" onClick={() => void addFolder()}><FolderPlus size={13} /> 添加目录</button>
                <span style={{ flex: 1 }} />
                <button type="button" className="ws-btn" disabled={busy} onClick={() => setCreating(false)}>取消</button>
                <button type="button" className="ws-btn is-primary" disabled={busy || !title.trim() || repos.length === 0} onClick={() => void create()}>创建</button>
              </div>
              <p className="ws-create-hint">至少选择 1 个 Git 仓库；Orchestrator 默认使用 Codex。</p>
            </div>
          ) : (
            <div className="ws-switcher-actions">
              <button type="button" className="ws-btn" onClick={() => setCreating(true)}><Plus size={13} /> 新建 Workstream</button>
              {active && (
                <button type="button" className="ws-btn" disabled={busy || snapshot.readOnly} onClick={() => void openOrchestrator()}>
                  <MessageSquare size={13} /> Orchestrator 对话
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
