import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FolderInput,
  FolderPlus,
  GitBranch,
  GitFork,
  Lock,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Wrench,
  X } from 'lucide-react';
import {
  isPathInside,
  joinHostPath,
  sanitizeBranchForPath,
  suggestWorktreePath,
  validateBranchName,
} from '../lib/git-panel-model';
import type { GitBranchInfo, GitWorktreeEntry } from '../types';
import { IconButton } from './GitChangesPanel';
import { LoadingSpinner } from './ui';

export interface WorktreeHostActions {
  openTerminal: (path: string) => void;
  selectProject: (path: string) => void;
  /** Terminal panes whose cwd is inside `path`. */
  countTerminalsIn: (path: string) => number;
  /** Close every terminal pane inside `path`; resolves once their PTYs are gone. */
  releaseTerminalsIn: (path: string) => Promise<number>;
  forgetProject: (path: string) => void;
  pickDirectory: (initial?: string) => Promise<string | null>;
}

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function GitWorktreesPanel({
  cwd,
  rootPath,
  currentPath,
  refreshSignal,
  onNotify,
  onChanged,
  actions,
}: {
  cwd: string;
  rootPath: string;
  /** Directory the workspace is focused on; used to mark the current worktree. */
  currentPath: string;
  refreshSignal: number;
  onNotify: (message: string) => void;
  onChanged: () => void;
  actions: WorktreeHostActions;
}) {
  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<GitWorktreeEntry | null>(null);
  const api = window.vibeMeet.git;

  const load = useCallback(async () => {
    if (!api) {
      setError('Git 接口不可用');
      return;
    }
    setLoading(true);
    try {
      const res = await api.listWorktrees({ cwd });
      if (res.ok) {
        setWorktrees(res.worktrees);
        setError(null);
      } else {
        setError(res.error);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [api, cwd]);

  useEffect(() => {
    setConfiguring(false);
    setCreating(false);
    setWorktrees(null);
    setAdding(false);
    setRemoving(null);
  }, [cwd]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const mainWorktree = worktrees?.find((w) => w.isMainWorktree) ?? null;
  const currentWorktreePath = useMemo(() => {
    let best: string | null = null;
    for (const w of worktrees ?? []) {
      if (isPathInside(w.path, currentPath) && (!best || w.path.length > best.length)) best = w.path;
    }
    return best;
  }, [worktrees, currentPath]);

  const occupiedBranches = useMemo(
    () => new Set((worktrees ?? []).flatMap((w) => (w.branch ? [w.branch] : []))),
    [worktrees],
  );

  return (
    <div className="wrp-worktrees">
      <div className="wrp-subbar">
        <span className="wrp-subbar-title">工作树{worktrees ? ` (${worktrees.length})` : ''}</span>
        {loading && <LoadingSpinner size={12} />}
        <IconButton label="工作树自动初始化" disabled={adding} className={configuring ? 'is-active' : ''} onClick={() => setConfiguring((v) => !v)}>
          <Wrench size={13} />
        </IconButton>
        <IconButton label="新建工作树" disabled={configuring || creating} className={adding ? 'is-active' : ''} onClick={() => setAdding((v) => !v)}>
          <Plus size={14} />
        </IconButton>
        <IconButton label="刷新工作树" onClick={() => void load()}>
          <RefreshCw size={13} />
        </IconButton>
      </div>

      {configuring && (
        <SetupForm key={cwd} cwd={cwd} onClose={() => setConfiguring(false)} onNotify={onNotify} />
      )}

      {adding && (
        <AddWorktreeForm
          key={cwd}
          busy={creating}
          setBusy={setCreating}
          cwd={cwd}
          rootPath={mainWorktree?.path ?? rootPath}
          occupiedBranches={occupiedBranches}
          pickDirectory={actions.pickDirectory}
          onCancel={() => setAdding(false)}
          onFailed={(retained) => {
            if (retained) {
              setAdding(false);
              onNotify(retained);
              onChanged();
            }
            void load();
          }}
          onCreated={(path, openTerminal) => {
            setAdding(false);
            onNotify(`已创建工作树 ${folderName(path)}`);
            actions.selectProject(path);
            if (openTerminal) actions.openTerminal(path);
            void load();
            onChanged();
          }}
        />
      )}

      {removing && (
        <RemoveWorktreeConfirm
          key={removing.path}
          worktree={removing}
          cwd={mainWorktree?.path ?? cwd}
          terminalCount={actions.countTerminalsIn(removing.path)}
          releaseTerminals={actions.releaseTerminalsIn}
          onCancel={() => setRemoving(null)}
          onRemoved={(path) => {
            setRemoving(null);
            onNotify(`已删除工作树 ${folderName(path)}`);
            actions.forgetProject(path);
            if (currentWorktreePath && isPathInside(path, currentPath) && mainWorktree) {
              actions.selectProject(mainWorktree.path);
            }
            void load();
            onChanged();
          }}
        />
      )}

      {error && <p className="wrp-inline-error">{error}</p>}

      <div className="wrp-wt-list">
        {!worktrees && !error && (
          <p className="wrp-hint">
            <LoadingSpinner size={12} /> 加载中…
          </p>
        )}
        {worktrees?.map((w) => {
          const isCurrent = currentWorktreePath === w.path;
          return (
            <div key={w.path} className={`wrp-wt-item ${isCurrent ? 'is-current' : ''}`}>
              <div className="wrp-wt-head">
                <GitFork size={14} />
                <strong title={w.path}>{folderName(w.path)}</strong>
                {w.isMainWorktree && <span className="wrp-chip">主工作树</span>}
                {isCurrent && <span className="wrp-chip is-accent">当前</span>}
                {w.locked && (
                  <span className="wrp-chip is-warn" title={w.lockReason ?? '已锁定'}>
                    <Lock size={10} /> 锁定
                  </span>
                )}
                {w.prunable && (
                  <span className="wrp-chip is-warn" title={w.prunableReason ?? '目录已不存在'}>
                    可清理
                  </span>
                )}
              </div>
              <div className="wrp-wt-meta">
                <GitBranch size={12} />
                <span>{w.isBare ? '(bare)' : w.detached ? `分离 @ ${w.head.slice(0, 7)}` : (w.branch ?? '?')}</span>
                <small>{w.head.slice(0, 7)}</small>
              </div>
              <div className="wrp-wt-path" title={w.path}>
                {w.path}
              </div>
              <div className="wrp-wt-actions">
                <button type="button" className="wrp-btn" disabled={w.prunable} onClick={() => actions.openTerminal(w.path)}>
                  <Terminal size={12} /> 打开终端
                </button>
                <button
                  type="button"
                  className="wrp-btn"
                  disabled={w.prunable || isCurrent}
                  onClick={() => actions.selectProject(w.path)}
                  title="在左侧项目中选中此工作树"
                >
                  <FolderInput size={12} /> 切换到此
                </button>
                {!w.isMainWorktree && (
                  <IconButton label="删除工作树" className="is-danger" onClick={() => setRemoving(w)}>
                    <Trash2 size={13} />
                  </IconButton>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SetupForm({ cwd, onClose, onNotify }: { cwd: string; onClose: () => void; onNotify: (message: string) => void }) {
  const api = window.vibeMeet.git!;
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    void api.worktreeSetup({ cwd }).then((result) => {
      if (!current) return;
      if (result.ok) setCommand(result.command);
      else setError(result.error);
    }).catch((err) => { if (current) setError(errorText(err)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [api, cwd]);

  async function save() {
    setBusy(true);
    try {
      const result = await api.worktreeSetup({ cwd, command });
      if (!result.ok) return setError(result.error);
      onNotify(result.command ? '已启用工作树自动初始化' : '已关闭工作树自动初始化');
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="wrp-wt-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="wrp-wt-form-head">
        <strong>工作树自动初始化</strong>
        <IconButton label="关闭初始化设置" onClick={onClose}><X size={13} /></IconButton>
      </div>
      <label className="wrp-field">
        <span>本机命令 · 留空保存可关闭</span>
        <input disabled={busy} value={command} maxLength={2048} placeholder="例如 npm ci" spellCheck={false}
          onChange={(event) => setCommand(event.target.value)} />
      </label>
      <p className="wrp-hint">本仓库新建工作树后、启动 Agent 前执行。首次运行或版本变更时需确认。限时 10 分钟，请勿填写密钥。</p>
      {error && <p className="wrp-inline-error">{error}</p>}
      <button type="submit" className="wrp-btn is-primary" disabled={busy}>保存</button>
    </form>
  );
}

function AddWorktreeForm({
  busy,
  setBusy,
  cwd,
  rootPath,
  occupiedBranches,
  pickDirectory,
  onCancel,
  onFailed,
  onCreated,
}: {
  cwd: string;
  rootPath: string;
  occupiedBranches: Set<string>;
  pickDirectory: (initial?: string) => Promise<string | null>;
  onCancel: () => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
  onFailed: (retained?: string) => void;
  onCreated: (path: string, openTerminal: boolean) => void;
}) {
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [newBranch, setNewBranch] = useState('');
  const [existing, setExisting] = useState('');
  const [startPoint, setStartPoint] = useState('');
  const [path, setPath] = useState('');
  const [pathEdited, setPathEdited] = useState(false);
  const [openTerminal, setOpenTerminal] = useState(true);
  const [branches, setBranches] = useState<GitBranchInfo[]>([]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [error, setError] = useState<string | null>(null);
  const api = window.vibeMeet.git;

  useEffect(() => {
    let cancelled = false;
    void api
      ?.branches({ cwd })
      .then((res) => {
        if (!cancelled && res.ok) setBranches(res.branches.filter((b) => b.kind === 'local'));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, cwd]);

  const available = branches.filter((b) => !occupiedBranches.has(b.name));
  const branchName = mode === 'new' ? newBranch.trim() : existing;

  useEffect(() => {
    if (!pathEdited) setPath(branchName ? suggestWorktreePath(rootPath, branchName) : '');
  }, [branchName, pathEdited, rootPath]);

  const branchError = mode === 'new' && newBranch.trim() ? validateBranchName(newBranch) : null;
  const canSubmit = !busy && Boolean(branchName) && !branchError && Boolean(path.trim());

  const browse = async () => {
    const parent = await pickDirectory(rootPath);
    if (!parent) return;
    setPathEdited(true);
    setPath(joinHostPath(parent, `${folderName(rootPath)}-${sanitizeBranchForPath(branchName) || 'worktree'}`));
  };

  const submit = async () => {
    if (!api || !canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.addWorktree({
        cwd,
        worktreePath: path.trim(),
        ...(mode === 'new'
          ? { newBranch: newBranch.trim(), ...(startPoint.trim() ? { startPoint: startPoint.trim() } : {}) }
          : { branch: existing }),
      });
      if (!mounted.current) return;
      if (!res.ok) {
        setError(res.error);
        onFailed(res.setupFailed ? res.error : undefined);
        return;
      }
      onCreated(res.path, openTerminal);
    } catch (err) {
      setError(errorText(err));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (busy) return (
    <div className="wrp-wt-form" role="status">
      <strong><LoadingSpinner size={12} /> 正在创建并准备环境…</strong>
      <span className="wrp-hint">{branchName}</span>
    </div>
  );

  return (
    <form
      className="wrp-wt-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="wrp-wt-form-head">
        <strong>新建工作树</strong>
        <IconButton label="取消" onClick={onCancel}>
          <X size={13} />
        </IconButton>
      </div>
      <div className="wrp-segmented" role="radiogroup" aria-label="分支来源">
        <button type="button" role="radio" aria-checked={mode === 'new'} className={mode === 'new' ? 'is-on' : ''} onClick={() => setMode('new')}>
          新分支
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={mode === 'existing'}
          className={mode === 'existing' ? 'is-on' : ''}
          onClick={() => setMode('existing')}
        >
          已有分支
        </button>
      </div>
      {mode === 'new' ? (
        <>
          <label className="wrp-field">
            <span>分支名</span>
            <input autoFocus value={newBranch} placeholder="feature/my-task" onChange={(e) => setNewBranch(e.target.value)} />
          </label>
          {branchError && <small className="wrp-error-text">{branchError}</small>}
          <label className="wrp-field">
            <span>起点（可选）</span>
            <input value={startPoint} placeholder="默认为当前 HEAD" onChange={(e) => setStartPoint(e.target.value)} />
          </label>
        </>
      ) : (
        <label className="wrp-field">
          <span>分支</span>
          <select value={existing} onChange={(e) => setExisting(e.target.value)}>
            <option value="">{available.length ? '选择分支…' : '没有可用分支（均已被检出）'}</option>
            {available.map((b) => (
              <option key={b.refName} value={b.name}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="wrp-field">
        <span>目录</span>
        <span className="wrp-field-row">
          <input
            value={path}
            placeholder="工作树目录（必须不存在或为空）"
            onChange={(e) => {
              setPathEdited(true);
              setPath(e.target.value);
            }}
          />
          <IconButton label="选择父目录" onClick={() => void browse()}>
            <FolderPlus size={13} />
          </IconButton>
        </span>
      </label>
      <label className="wrp-check">
        <input type="checkbox" checked={openTerminal} onChange={(e) => setOpenTerminal(e.target.checked)} />
        创建后在新终端中打开
      </label>
      {error && <p className="wrp-inline-error">{error}</p>}
      <div className="wrp-form-actions">
        <button type="button" className="wrp-btn" onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="wrp-btn is-primary" disabled={!canSubmit}>
          <Plus size={12} /> 创建
        </button>
      </div>
    </form>
  );
}

function RemoveWorktreeConfirm({
  worktree,
  cwd,
  terminalCount,
  releaseTerminals,
  onCancel,
  onRemoved,
}: {
  worktree: GitWorktreeEntry;
  cwd: string;
  terminalCount: number;
  releaseTerminals: (path: string) => Promise<number>;
  onCancel: () => void;
  onRemoved: (path: string) => void;
}) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const api = window.vibeMeet.git;

  const remove = async () => {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    try {
      const closed = await releaseTerminals(worktree.path);
      // Windows keeps directory handles briefly after a shell exits.
      if (closed > 0) await delay(400);
      let res = await api.removeWorktree({ cwd, worktreePath: worktree.path, force: force || undefined });
      if (!res.ok && closed > 0 && /permission denied|busy|being used|resource/i.test(res.error)) {
        await delay(1200);
        res = await api.removeWorktree({ cwd, worktreePath: worktree.path, force: force || undefined });
      }
      if (!res.ok) {
        setError(
          /modified or untracked|contains modified|untracked files/i.test(res.error) && !force
            ? `${res.error}\n工作树中有未提交的更改，可勾选“强制删除”后重试。`
            : res.error,
        );
        return;
      }
      onRemoved(res.path);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wrp-confirm is-block" role="alertdialog" aria-label="确认删除工作树">
      <span>
        删除工作树 <strong>{folderName(worktree.path)}</strong>
        {worktree.branch ? `（分支 ${worktree.branch} 会保留）` : ''}。
        {terminalCount > 0 && ` 将先关闭其中的 ${terminalCount} 个终端窗格。`}
      </span>
      <label className="wrp-check">
        <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} />
        强制删除（丢弃未提交的更改）
      </label>
      {error && <p className="wrp-inline-error">{error}</p>}
      <div>
        <button type="button" className="wrp-btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button type="button" className="wrp-btn is-danger" onClick={() => void remove()} disabled={busy}>
          {busy ? <LoadingSpinner size={12} /> : <Trash2 size={12} />}
          删除
        </button>
      </div>
    </div>
  );
}
