import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FolderInput,
  FolderPlus,
  GitBranch,
  GitFork,
  Lock,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  TriangleAlert,
  Wrench,
  X } from 'lucide-react';
import {
  isPathInside,
  joinHostPath,
  sanitizeBranchForPath,
  suggestWorktreePath,
  validateBranchName,
} from '../lib/git-panel-model';
import { gitDeliveryClient, gitScopeKey, type GitScopeId } from '../lib/git-delivery-client';
import { getDocumentActivity, subscribeDocumentActivity } from '../lib/document-activity';
import { shortRef } from '../lib/git-delivery-ui-model';
import {
  buildOutcomeView,
  dirtyLabel,
  outcomePathKey,
  pendingSnapshotForRepo,
  uniqueCommitsLabel,
  type BranchCompareInfo,
  type OutcomeAgentRef,
  type OutcomeRow,
} from '../lib/git-worktrees-outcome-model';
import type { PanelPreviewTarget } from '../lib/stage-preview';
import type { GitBranchComparison, GitBranchInfo, GitStatusFileEntry, GitWorktreeEntry } from '../types';
import { GitDeliveryChip, GitDeliverySettings, useGitDelivery } from './GitDeliverySettings';
import { GitApprovalBar, GitIntegrationBar, GitPendingBar } from './GitDeliveryBars';
import { IconButton } from './GitChangesPanel';
import { previewKey } from './PanelPreview';
import { LoadingSpinner, SelectBox } from './ui';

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

/** The Workstream / Swarm whose managed delivery this repository view belongs to. */
export interface WorktreeDeliveryScope {
  scope: GitScopeId;
  /** Shown in the header, e.g. the Workstream title. */
  label: string;
  agents: OutcomeAgentRef[];
}

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Branch comparisons per refresh; a repository with more branches shows counts for the first ones. */
const MAX_COMPARED_BRANCHES = 24;
/** Parallel Git reads per refresh; each spawns a process on the host. */
const OUTCOME_READ_CONCURRENCY = 4;


/** Comparisons keyed by (repository, source OID, target OID): the result cannot change for the same pair. */
const compareCache = new Map<string, CompareEntry>();
const COMPARE_CACHE_LIMIT = 200;
function rememberCompare(key: string, entry: CompareEntry) {
  compareCache.delete(key);
  compareCache.set(key, entry);
  while (compareCache.size > COMPARE_CACHE_LIMIT) compareCache.delete(compareCache.keys().next().value as string);
}

/** Runs `fn` over `items` with at most `limit` in flight; stops starting new ones once `cancelled()`. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>, cancelled: () => boolean): Promise<Array<R | null>> {
  const out: Array<R | null> = new Array(items.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !cancelled()) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
type CompareEntry = ({ ok: true } & GitBranchComparison) | { ok: false; error: string };

export function GitWorktreesPanel({
  cwd,
  rootPath,
  currentPath,
  refreshSignal,
  onNotify,
  onChanged,
  actions,
  delivery = null,
  selectedKey = '',
  onPreview,
}: {
  cwd: string;
  rootPath: string;
  /** Directory the workspace is focused on; used to mark the current worktree. */
  currentPath: string;
  refreshSignal: number;
  onNotify: (message: string) => void;
  onChanged: () => void;
  actions: WorktreeHostActions;
  delivery?: WorktreeDeliveryScope | null;
  selectedKey?: string;
  onPreview?: (target: PanelPreviewTarget) => void;
}) {
  const [worktrees, setWorktrees] = useState<GitWorktreeEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<GitWorktreeEntry | null>(null);
  const [localBranches, setLocalBranches] = useState<string[] | null>(null);
  const [compare, setCompare] = useState<Record<string, CompareEntry>>({});
  const [statusBy, setStatusBy] = useState<Record<string, GitStatusFileEntry[] | null>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [takeoverInFlightBy, setTakeoverInFlightBy] = useState<Readonly<Record<string, boolean>>>({});
  const api = window.vibeMeet.git;
  const scope = delivery?.scope ?? null;
  const scopeKey = scope ? gitScopeKey(scope) : '';
  const takeoverInFlight = Boolean(scopeKey && takeoverInFlightBy[scopeKey]);
  const setTakeoverInFlightFor = useCallback((key: string, value: boolean) => {
    setTakeoverInFlightBy((current) => {
      if (Boolean(current[key]) === value) return current;
      const next = { ...current };
      if (value) next[key] = true;
      else delete next[key];
      return next;
    });
  }, []);
  const deliveryEntry = useGitDelivery(scope);
  const snapshot = deliveryEntry?.snapshot ?? null;
  const record = snapshot?.integration ?? null;
  // The integration record belongs to one repository; another repo's Worktrees view ignores it.
  const repoRoot = worktrees?.find((w) => w.isMainWorktree)?.path ?? rootPath;
  const recordHere = record && (isPathInside(record.repoRootPath, repoRoot) || isPathInside(repoRoot, record.repoRootPath)) ? record : null;
  const scopedSnapshot = useMemo(
    () => (snapshot ? (recordHere ? snapshot : { ...snapshot, integration: null }) : null),
    [snapshot, recordHere],
  );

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
    setCompare({});
    setStatusBy({});
    setLocalBranches(null);
    setExpanded(null);
  }, [cwd]);

  useEffect(() => {
    void load();
    if (scope) void gitDeliveryClient.refresh(scope);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, refreshSignal, scope?.kind, scope?.id]);

  // While a takeover waits on a writer's exit, re-read the record until the host confirms it.
  const stopping = takeoverInFlight || recordHere?.pauseReason === 'stopping' || Boolean(recordHere?.paused && snapshot?.integrationWritersLive);
  useEffect(() => {
    if (!scope || !stopping) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const sync = () => {
      if (getDocumentActivity().visible) {
        if (timer === null) timer = setInterval(() => void gitDeliveryClient.refresh(scope), 3_000);
      } else if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    sync();
    let lastVisible = getDocumentActivity().visible;
    const offActivity = subscribeDocumentActivity(() => {
      const visible = getDocumentActivity().visible;
      if (visible === lastVisible) return;
      lastVisible = visible;
      if (visible) void gitDeliveryClient.refresh(scope);
      sync();
    });
    return () => {
      offActivity();
      if (timer !== null) clearInterval(timer);
    };
  }, [scope?.kind, scope?.id, stopping]);

  const mainWorktree = worktrees?.find((w) => w.isMainWorktree) ?? null;
  const targetBranch = recordHere ? shortRef(recordHere.targetRef) : mainWorktree?.branch ?? null;

  // Outcome reads: local branches, working-tree status per worktree, and each branch vs the target.
  // Keyed on what the reads depend on (path / HEAD / branch, target), not on the worktrees array identity.
  const outcomeSeq = useRef(0);
  const worktreesRef = useRef(worktrees);
  worktreesRef.current = worktrees;
  const worktreesKey = worktrees
    ? worktrees.map((w) => `${w.path}|${w.head}|${w.branch ?? ''}|${w.detached ? 'd' : ''}${w.prunable ? 'p' : ''}${w.isBare ? 'b' : ''}${w.isMainWorktree ? 'm' : ''}`).join('\n')
    : null;
  const agentBranchKey = (delivery?.agents ?? []).map((a) => a.branch ?? '').join(',');
  const sourceKey = (recordHere?.sources ?? []).map((s) => `${s.branch}:${s.status}`).join(',');
  useEffect(() => {
    const current = worktreesRef.current;
    if (!api || !current) return;
    const seq = ++outcomeSeq.current;
    const stale = () => seq !== outcomeSeq.current;
    if (!targetBranch) setCompare({});
    void (async () => {
      const branchesRes = await api.branches({ cwd }).catch(() => null);
      const localInfos = branchesRes?.ok ? branchesRes.branches.filter((b) => b.kind === 'local') : null;
      const locals = localInfos ? localInfos.map((b) => b.name) : null;
      const live = current.filter((w) => !w.prunable && !w.isBare);
      const statuses = await mapLimit(live, OUTCOME_READ_CONCURRENCY, (w) => api.status({ cwd: w.path }).catch(() => null), stale);
      if (stale()) return;
      setLocalBranches(locals);
      setStatusBy(Object.fromEntries(live.map((w, i) => {
        const res = statuses[i];
        return [outcomePathKey(w.path), res?.ok && res.isGitRepo ? res.entries : null];
      })));
      if (!targetBranch) return;
      const candidates = new Set<string>();
      for (const w of current) if (w.branch && !w.detached && !w.isMainWorktree) candidates.add(w.branch);
      for (const s of recordHere?.sources ?? []) candidates.add(s.branch);
      for (const a of delivery?.agents ?? []) if (a.branch && locals?.includes(a.branch)) candidates.add(a.branch);
      candidates.delete(targetBranch);
      const list = [...candidates].slice(0, MAX_COMPARED_BRANCHES);
      const tipOf = (branch: string) => localInfos?.find((b) => b.name === branch)?.commit ?? null;
      const repoKey = outcomePathKey(current.find((w) => w.isMainWorktree)?.path ?? cwd);
      const targetOid = tipOf(targetBranch);
      const results = await mapLimit(list, OUTCOME_READ_CONCURRENCY, async (branch): Promise<CompareEntry> => {
        const sourceOid = tipOf(branch);
        const cacheKey = sourceOid && targetOid ? `${repoKey}|${sourceOid}|${targetOid}` : null;
        const cached = cacheKey ? compareCache.get(cacheKey) : undefined;
        if (cached) return cached;
        const res = await api.compare({ cwd, sourceRef: branch, targetRef: targetBranch })
          .catch((err: unknown) => ({ ok: false as const, error: errorText(err) })) as CompareEntry;
        // Only a result for exactly the tips we keyed on is reusable.
        if (cacheKey && res.ok && res.sourceOid === sourceOid && res.targetOid === targetOid) rememberCompare(cacheKey, res);
        return res;
      }, stale);
      if (stale()) return;
      setCompare(Object.fromEntries(list.map((branch, i) => [branch, results[i] as CompareEntry])));
    })();
    // worktreesKey / agentBranchKey / sourceKey stand for worktrees / delivery.agents / recordHere.sources.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, cwd, worktreesKey, targetBranch, agentBranchKey, sourceKey]);
  const view = useMemo(() => {
    const compareInfo: Record<string, BranchCompareInfo> = {};
    for (const [branch, res] of Object.entries(compare)) {
      compareInfo[branch] = res.ok
        ? { uniqueCommits: res.uniqueCommits.length, truncated: res.uniqueCommitsTruncated }
        : { uniqueCommits: null, error: res.error };
    }
    const dirty: Record<string, boolean | null> = {};
    for (const [key, entries] of Object.entries(statusBy)) dirty[key] = entries ? entries.length > 0 : null;
    return buildOutcomeView({
      worktrees: worktrees ?? [],
      localBranches,
      snapshot: scopedSnapshot,
      agents: delivery?.agents ?? [],
      compare: compareInfo,
      dirty,
      targetBranch,
    }, { takeoverInFlight });
  }, [worktrees, localBranches, scopedSnapshot, delivery?.agents, compare, statusBy, targetBranch, takeoverInFlight]);

  // Stuck steps of this repository only: another repo's integration or agent branches are not actionable here.
  const pendingSnapshot = useMemo(
    () => (scopedSnapshot && worktrees ? pendingSnapshotForRepo(scopedSnapshot, { worktreePaths: worktrees.map((w) => w.path), localBranches }) : null),
    [scopedSnapshot, worktrees, localBranches],
  );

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
  const entryOf = (row: OutcomeRow) => (row.path ? worktrees?.find((w) => w.path === row.path) ?? null : null);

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
        <IconButton label="刷新工作树" onClick={() => {
          void load();
          if (scope) void gitDeliveryClient.refresh(scope);
        }}>
          <RefreshCw size={13} />
        </IconButton>
      </div>

      {delivery && (
        <div className="gds-scope-bar">
          <span className="gds-scope-label" title={delivery.label}>{delivery.scope.kind === 'workstream' ? 'Workstream' : 'Swarm'} · {delivery.label}</span>
          <GitDeliveryChip scope={delivery.scope} open={deliveryOpen} onToggle={() => setDeliveryOpen((v) => !v)} />
        </div>
      )}
      {delivery && deliveryOpen && (
        <GitDeliverySettings key={scopeKey} scope={delivery.scope} onClose={() => setDeliveryOpen(false)} onNotify={onNotify} />
      )}
      {delivery && deliveryEntry?.error && !snapshot && <p className="wrp-inline-error">{deliveryEntry.error}</p>}
      {delivery && view.progress && (
        <GitIntegrationBar
          scope={delivery.scope}
          progress={view.progress}
          takeoverInFlight={takeoverInFlight}
          onTakeoverInFlight={(value) => setTakeoverInFlightFor(scopeKey, value)}
        />
      )}
      {delivery && snapshot && <GitApprovalBar key={scopeKey} scope={delivery.scope} snapshot={snapshot} />}
      {delivery && pendingSnapshot && <GitPendingBar scope={delivery.scope} snapshot={pendingSnapshot} />}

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
        {worktrees && view.rows.map((row) => {
          const w = entryOf(row);
          const isCurrent = Boolean(row.path && currentWorktreePath === row.path);
          const uncommitted = row.path ? statusBy[outcomePathKey(row.path)] ?? null : null;
          const cmp = row.branch ? compare[row.branch] : undefined;
          const canExpand = Boolean(onPreview) && ((uncommitted?.length ?? 0) > 0 || (cmp?.ok && cmp.outcomeFiles.length > 0) || row.conflictFiles.length > 0);
          const open = expanded === row.key && canExpand;
          const commits = uniqueCommitsLabel(row);
          const dirty = dirtyLabel(row);
          return (
            <div key={row.key} className={`wrp-wt-item ${isCurrent ? 'is-current' : ''} ${row.kind === 'branch' ? 'is-branch-only' : ''}`}>
              <div className="wrp-wt-head">
                {canExpand ? (
                  <button type="button" className="wrp-wt-expand" aria-expanded={open} aria-label={open ? '收起成果' : '展开成果'}
                    onClick={() => setExpanded(open ? null : row.key)}>
                    {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                ) : null}
                {row.kind === 'branch' ? <GitBranch size={14} /> : <GitFork size={14} />}
                <strong title={row.path ?? row.branch ?? ''}>{row.path ? folderName(row.path) : row.branch}</strong>
                {row.isMain && <span className="wrp-chip">主工作树</span>}
                {isCurrent && <span className="wrp-chip is-accent">当前</span>}
                {row.statusLabel && <span className={`wrp-chip wt-status is-${row.statusTone ?? 'muted'}`}>{row.statusLabel}</span>}
                {row.locked && (
                  <span className="wrp-chip is-warn" title={w?.lockReason ?? '已锁定'}>
                    <Lock size={10} /> 锁定
                  </span>
                )}
              </div>
              {row.kind === 'worktree' && w && (
                <div className="wrp-wt-meta">
                  <GitBranch size={12} />
                  <span>{w.isBare ? '(bare)' : w.detached ? `分离 @ ${w.head.slice(0, 7)}` : (w.branch ?? '?')}</span>
                  <small>{w.head.slice(0, 7)}</small>
                </div>
              )}
              {(commits || dirty || row.agents.length > 0) && (
                <div className="wrp-wt-facts">
                  {commits && <span className={row.uniqueCommits ? 'is-strong' : ''}>{commits}</span>}
                  {dirty && <span className={row.dirty ? 'is-warn' : 'is-ok'}>{dirty}</span>}
                  {row.agents.map((label) => <span key={label} className="wrp-wt-agent">{label}</span>)}
                </div>
              )}
              {row.removedNote && <div className="wrp-wt-removed">{row.removedNote}</div>}
              {row.conflictFiles.length > 0 && (
                <div className="wrp-wt-conflict"><TriangleAlert size={12} /> 冲突中 · {row.conflictFiles.length} 个文件</div>
              )}
              {row.path && (
                <div className="wrp-wt-path" title={row.path}>
                  {row.path}
                </div>
              )}
              {open && onPreview && (
                <OutcomeFiles
                  row={row}
                  repoCwd={cwd}
                  targetBranch={targetBranch}
                  uncommitted={uncommitted}
                  compare={cmp?.ok ? cmp : null}
                  selectedKey={selectedKey}
                  onPreview={onPreview}
                />
              )}
              {w && (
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
                  {!w.isMainWorktree && !row.isIntegration && (
                    <IconButton label="删除工作树" className="is-danger" onClick={() => setRemoving(w)}>
                      <Trash2 size={13} />
                    </IconButton>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const MAX_LISTED_FILES = 60;

function OutcomeFiles({
  row,
  repoCwd,
  targetBranch,
  uncommitted,
  compare,
  selectedKey,
  onPreview,
}: {
  row: OutcomeRow;
  repoCwd: string;
  targetBranch: string | null;
  uncommitted: GitStatusFileEntry[] | null;
  compare: GitBranchComparison | null;
  selectedKey: string;
  onPreview: (target: PanelPreviewTarget) => void;
}) {
  const groups: Array<{ title: string; items: Array<{ label: string; status: string; target: PanelPreviewTarget }> }> = [];
  if (row.conflictFiles.length && row.path) {
    groups.push({
      title: '冲突文件',
      items: row.conflictFiles.map((path) => ({ label: path, status: 'U', target: { kind: 'diff', cwd: row.path!, path, staged: false, group: 'conflicts' } })),
    });
  }
  if (uncommitted?.length && row.path) {
    groups.push({
      title: `未提交修改（${uncommitted.length}）`,
      items: uncommitted.map((entry) => ({
        label: entry.path,
        status: entry.untracked ? 'A' : (entry.worktreeStatus.trim() || entry.indexStatus.trim() || 'M'),
        target: { kind: 'diff', cwd: row.path!, path: entry.path, staged: !entry.unstaged && entry.staged, group: entry.untracked ? 'untracked' : entry.conflicted ? 'conflicts' : 'changes' },
      })),
    });
  }
  if (compare?.mergeBase && compare.outcomeFiles.length) {
    const range = { base: compare.mergeBase, head: compare.sourceOid };
    groups.push({
      title: `分支成果 · 相对 ${targetBranch ?? '目标'}（${compare.outcomeFiles.length}${compare.outcomeTruncated ? '+' : ''}）`,
      items: compare.outcomeFiles.map((file) => ({
        label: file.origPath ? `${file.origPath} → ${file.path}` : file.path,
        status: file.status,
        target: { kind: 'diff', cwd: repoCwd, path: file.path, staged: false, group: 'changes', range },
      })),
    });
  }
  return (
    <div className="wrp-wt-outcome">
      {groups.map((group) => (
        <Fragment key={group.title}>
          <div className="wrp-wt-outcome-title">{group.title}</div>
          {group.items.slice(0, MAX_LISTED_FILES).map((item) => {
            const key = previewKey(item.target);
            return (
              <button
                key={`${group.title}:${item.label}`}
                type="button"
                className={`wrp-wt-file ${selectedKey === key ? 'is-selected' : ''}`}
                title={item.label}
                onClick={() => onPreview(item.target)}
              >
                <span className={`wrp-wt-file-status is-${item.status.toLowerCase()}`}>{item.status}</span>
                <span className="wrp-wt-file-path">{item.label}</span>
              </button>
            );
          })}
          {group.items.length > MAX_LISTED_FILES && <small className="wrp-hint">还有 {group.items.length - MAX_LISTED_FILES} 个文件未列出</small>}
        </Fragment>
      ))}
    </div>
  );
}
function SetupForm({ cwd, onClose, onNotify }: { cwd: string; onClose: () => void; onNotify: (message: string) => void }) {
  const api = window.vibeMeet.git!;
  const [command, setCommand] = useState('');
  const [trust, setTrust] = useState({ setup: false, hooks: false });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    void api.worktreeSetup({ cwd }).then((result) => {
      if (!current) return;
      if (result.ok) {
        setCommand(result.command);
        setTrust({ setup: Boolean(result.setupTrusted), hooks: Boolean(result.hooksTrusted) });
      } else setError(result.error);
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

  async function revoke(kind: 'setup' | 'hooks') {
    setBusy(true);
    setError('');
    try {
      const result = await api.worktreeSetup({ cwd, revoke: kind });
      if (!result.ok) return setError(result.error);
      setTrust({ setup: Boolean(result.setupTrusted), hooks: Boolean(result.hooksTrusted) });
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
      <p className="wrp-hint">本仓库新建工作树后、启动 Agent 前执行。首次运行或版本变更时需确认，也可以在确认时选择此仓库始终信任。限时 10 分钟，请勿填写密钥。</p>
      {trust.setup && (
        <div className="wrp-wt-trust"><span>已始终信任这条命令，修改后失效</span>
          <button type="button" className="wrp-btn" disabled={busy} onClick={() => void revoke('setup')}>撤销</button></div>
      )}
      {trust.hooks && (
        <div className="wrp-wt-trust"><span>已允许子 Agent 提交和推送时运行本仓库的 Git Hook</span>
          <button type="button" className="wrp-btn" disabled={busy} onClick={() => void revoke('hooks')}>撤销</button></div>
      )}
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
          <SelectBox value={existing} onChange={(e) => setExisting(e.target.value)}>
            <option value="">{available.length ? '选择分支…' : '没有可用分支（均已被检出）'}</option>
            {available.map((b) => (
              <option key={b.refName} value={b.name}>
                {b.name}
              </option>
            ))}
          </SelectBox>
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
