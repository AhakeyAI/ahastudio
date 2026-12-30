import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  GitBranch,
  Minus,
  Plus,
  Search,
  Bot, Sparkles, Cloud, Trash2,
  Undo2 } from 'lucide-react';
import {
  chunkPaths,
  GIT_CHANGE_GROUP_LABELS,
  GIT_CHANGE_GROUP_ORDER,
  gitStatusLetterLabel,
  gitStatusTone,
  groupGitStatusEntries,
  splitRepoPath,
  validateBranchName,
  type GitChangeGroupId,
  type GitChangeItem,
} from '../lib/git-panel-model';
import { composerTargets } from '../lib/composer-targets';
import { launcherAgents, launcherCatalog } from '../lib/launcher-catalog';
import { gitDraftKey, gitLabels, gitPrimaryAction, gitRepairPrompt } from '../lib/git-primary-action';
import type { AgentPromptTarget, AgentPromptDelivery } from './PanelPreview';
import type { GitBranchInfo, GitStatusResult, GitSyncAction, GitTargets } from '../types';
import { previewKey, type PanelPreviewTarget } from './PanelPreview';
import { BranchPullRequest } from './forge/BranchPullRequest';
import { LoadingSpinner, SelectBox } from './ui';

type ConfirmRequest = {
  message: string;
  confirmLabel: string;
  action: () => Promise<void>;
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const drafts = new Map<string, { message: string; amend: boolean }>();

export function GitChangesPanel({
  agentTargets,
  onAgentPromptSent,
  cwd,
  status,
  refresh,
  onNotify,
  selectedKey,
  onPreview,
  onOpenFile,
}: {
  agentTargets: readonly AgentPromptTarget[];
  onAgentPromptSent: (target: AgentPromptTarget, delivery: AgentPromptDelivery) => void;
  cwd: string;
  status: GitStatusResult | null;
  refresh: () => Promise<void>;
  onNotify: (message: string) => void;
  selectedKey: string;
  onPreview: (target: PanelPreviewTarget) => void;
  onOpenFile: (relativePath: string) => void;
}) {
  const key = gitDraftKey(cwd, status);
  const [message, setMessage] = useState(() => drafts.get(key)?.message ?? '');
  const [amend, setAmend] = useState(() => drafts.get(key)?.amend ?? false);
  // Swap drafts during render so the save effect below never writes the old draft under the new key.
  const [draftKey, setDraftKey] = useState(key);
  if (draftKey !== key) {
    setDraftKey(key);
    setMessage(drafts.get(key)?.message ?? '');
    setAmend(drafts.get(key)?.amend ?? false);
  }
  const [remote, setRemote] = useState('');
  const [targets, setTargets] = useState<GitTargets | null>(null);
  const [targetError, setTargetError] = useState('');
  const [targetsNonce, setTargetsNonce] = useState(0);
  const [menu, setMenu] = useState(false);
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const installed = (id: string) => launcherAgents(catalog, 'session').some(agent => agent.id === id && agent.installed);
  const [cliChoice, setCli] = useState<'codex' | 'claude' | null>(null);
  const cli = cliChoice ?? (!installed('codex') && installed('claude') ? 'claude' : 'codex');
  const [sending, setSending] = useState(false);
  const [recipient, setRecipient] = useState('');
  const sessions = agentTargets.filter(t => t.kind === 'session');
  const agent = recipient ? sessions.find(t => t.key === recipient) : sessions.find(t => t.isActive)
    ?? sessions.find(t => t.role === 'orchestrator') ?? sessions[0];
  const identity = status?.ok ? status.identity : undefined;
  const generating = useRef<string | null>(null);
  const request = useRef<string | null>(null);
  const version = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    drafts.delete(key);
    if (message || amend) drafts.set(key, { message, amend });
    if (drafts.size > 128) drafts.delete(drafts.keys().next().value!);
  }, [key, message, amend]);
  useEffect(() => {
    // A draft from another branch must not receive a generation started before the switch.
    version.current++;
  }, [key]);
  useEffect(() => { launcherCatalog.warm(); }, []);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      version.current++;
      // Changing tabs cancels only generation; a network write must settle independently.
      if (generating.current) void window.vibeMeet.git?.cancel({ requestId: generating.current });
    };
  }, []);
  const targetScope = useRef('');
  useEffect(() => {
    let current = true;
    const scope = JSON.stringify([cwd, identity ?? '', remote]);
    // Keep the last answer while re-reading the same scope so remote buttons do not flicker.
    if (targetScope.current !== scope) {
      targetScope.current = scope;
      setTargets(null);
      setTargetError('');
    }
    if (identity && window.vibeMeet.git?.targets) {
      void window.vibeMeet.git.targets({ cwd, identity, remote: remote || undefined }).then(res => {
        if (!current) return;
        if (res.ok) { setTargets(res); setTargetError(''); }
        else { setTargets(null); setTargetError(res.error); }
      }).catch(err => { if (current) setTargetError(errorText(err)); });
    }
    return () => { current = false; };
  }, [cwd, identity, remote, targetsNonce]);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [collapsed, setCollapsed] = useState<Partial<Record<GitChangeGroupId, boolean>>>({});

  const entries = status?.ok ? status.entries : [];
  const groups = useMemo(() => groupGitStatusEntries(entries), [entries]);
  const stagedCount = groups.staged.length;
  const totalCount = entries.length;

  const firstCwd = useRef(true);
  useEffect(() => {
    if (firstCwd.current) { firstCwd.current = false; return; }
    setError(null);
    setConfirm(null);
    setRemote('');
    setMenu(false);
  }, [cwd]);

  const api = window.vibeMeet.git;

  const run = async (label: string, fn: () => Promise<{ ok: boolean; error?: string } | void>) => {
    if (busy) return false;
    setBusy(label);
    setError(null);
    let ok = true;
    try {
      const res = await fn();
      if (res && !res.ok) {
        ok = false;
        setError(res.error ?? `${label}失败`);
      }
    } catch (err) {
      ok = false;
      setError(errorText(err));
    } finally {
      setBusy(null);
      if (alive.current) await refresh();
    }
    return ok;
  };

  const forChunks = async (
    paths: string[],
    call: (chunk: string[]) => Promise<{ ok: boolean; error?: string }>,
  ) => {
    for (const chunk of chunkPaths(paths)) {
      const res = await call(chunk);
      if (!res.ok) return res;
    }
    return { ok: true };
  };

  const stagePaths = (paths: string[]) =>
    api && run('暂存', () => forChunks(paths, (chunk) => api.stage({ cwd, identity, paths: chunk })));
  const unstagePaths = (paths: string[]) =>
    api && run('取消暂存', () => forChunks(paths, (chunk) => api.unstage({ cwd, identity, paths: chunk })));
  const discardPaths = (paths: string[], untracked: boolean) => {
    if (!api || !paths.length) return;
    const label = paths.length === 1 ? `“${splitRepoPath(paths[0]).name}”` : `${paths.length} 个文件`;
    setConfirm({
      message: untracked
        ? `将永久删除 ${label}（未跟踪），此操作无法撤销。`
        : `将丢弃 ${label} 在工作区中的更改，此操作无法撤销。`,
      confirmLabel: untracked ? '删除' : '丢弃更改',
      action: async () => {
        await run('丢弃更改', () => forChunks(paths, (chunk) => api.discard({ cwd, identity, paths: chunk })));
      },
    });
  };

  const canCommit = Boolean(api) && !groups.conflicts.length && !busy && message.trim().length > 0 && (stagedCount > 0 || amend);

  const commit = async () => {
    if (!api || !canCommit) return;
    const ok = await run('提交', async () => {
      const res = await api.commit({ cwd, identity, stagedHash: status?.ok ? status.stagedHash : undefined, message, amend: amend || undefined });
      if (res.ok) {
        onNotify(`已提交${res.commitHash ? ` ${res.commitHash.slice(0, 7)}` : ''}${res.branch ? ` 到 ${res.branch}` : ''}`);
      }
      return res;
    });
    if (ok) {
      drafts.delete(key);
      setMessage('');
      setAmend(false);
    }
  };

  const handleMessageKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void commit();
    }
  };

  if (!status) {
    return (
      <div className="wrp-empty">
        <LoadingSpinner size={18} />
        <p>正在读取 Git 状态…</p>
      </div>
    );
  }
  if (!status.ok) {
    return (
      <div className="wrp-empty">
        <p className="wrp-error-text">{status.error}</p>
        <button type="button" className="wrp-btn" onClick={() => void refresh()}>
          重试
        </button>
      </div>
    );
  }
  if (!status.isGitRepo) {
    return (
      <div className="wrp-empty">
        <GitBranch size={22} />
        <p>当前目录不是 Git 仓库</p>
        <small>仍可在「文件」标签页中浏览和预览文件。</small>
      </div>
    );
  }

  const primary = gitPrimaryAction(status, amend && !!status.head);
  const repair = async () => {
    if (!agent || busy || sending) return;
    const text = gitRepairPrompt(status, error || targetError);
    const enqueue = window.vibeMeet.agentSessions?.enqueue;
    if (!enqueue) {
      composerTargets.deliver(agent.sessionId, text);
      onAgentPromptSent(agent, 'paste');
      return;
    }
    setSending(true);
    try {
      const res = await enqueue({ id: agent.sessionId, text, hostComposed: true });
      if (!res.ok) return onNotify(res.error);
      composerTargets.pulse(agent.sessionId);
      onAgentPromptSent(agent, 'send');
      onNotify(res.queued ? '已排入会话队列' : '已交给 ' + agent.label);
    } catch (err) { onNotify(errorText(err)); }
    finally { setSending(false); }
  };
  const generate = async () => {
    if (!api || !identity || !status.stagedHash) return;
    const revision = version.current;
    const requestId = crypto.randomUUID();
    generating.current = requestId;
    request.current = requestId;
    try {
      await run('AI 生成', async () => {
        const res = await api.commitMessage({ cwd, identity, stagedHash: status.stagedHash!, cli, requestId });
        if (res.ok && request.current === requestId && alive.current) {
          if (version.current === revision) setMessage(res.message);
          else onNotify('草稿已修改，已保留你的输入');
        }
        return res;
      });
    } finally { request.current = null; generating.current = null; }
  };
  const sync = async (action: GitSyncAction) => {
    if (!api || !identity || !targets || busy) return;
    const requestId = crypto.randomUUID();
    request.current = requestId;
    try {
      const ok = await run(gitLabels[action], () => api.sync({
        cwd, identity, remote: remote || undefined, stamp: targets.stamp, action, requestId,
      }));
      if (ok) { setMenu(false); onNotify(gitLabels[action] + '成功'); }
    } finally {
      request.current = null;
      // The stamp may be stale after any attempt (config edited elsewhere, tracking ref added).
      if (alive.current) setTargetsNonce(n => n + 1);
    }
  };
  const unavailable = (action: GitSyncAction) => {
    if (!targets) return targetError || '正在读取远程';
    if ((action === 'fetch' || action === 'pull') && targets.fetchIssue) return targets.fetchIssue;
    if (action === 'fetch') return targets.fetchUrl ? '' : '请选择远程';
    if (action === 'pull') return targets.upstream && targets.fetch === targets.tracking && targets.fetchUrl && !status.upstreamGone ? '' : '需要可用的上游';
    return targets.pushIssue || (!status.head ? '请先提交' : '');
  };
  const act = () => {
    if (primary === 'commit') return void commit();
    if (primary === 'stage') return void run('暂存全部', () => api!.stage({ cwd, identity, all: true }));
    if (primary === 'repair') return void repair();
    if (primary === 'local' || primary === 'synced') return;
    if (primary === 'gone' || unavailable(primary)) return setMenu(true);
    void sync(primary);
  };
  const branchLabel = status.detached
    ? `分离 HEAD @ ${status.head?.slice(0, 7) ?? '?'}`
    : (status.branch ?? '(无分支)');

  const previewItem = (item: GitChangeItem) =>
    onPreview({
      kind: 'diff',
      cwd,
      path: item.entry.path,
      staged: item.group === 'staged',
      group: item.group,
    });

  const groupActions = (id: GitChangeGroupId, items: GitChangeItem[]) => {
    const paths = items.map((item) => item.entry.path);
    if (id === 'staged') {
      return (
        <IconButton label="全部取消暂存" onClick={() => void unstagePaths(paths)}>
          <Minus size={14} />
        </IconButton>
      );
    }
    if (id === 'conflicts') {
      return (
        <IconButton label="全部标记为已解决（暂存）" onClick={() => void stagePaths(paths)}>
          <Plus size={14} />
        </IconButton>
      );
    }
    return (
      <>
        <IconButton
          label={id === 'untracked' ? '删除全部未跟踪文件' : '放弃全部更改'}
          onClick={() => discardPaths(paths, id === 'untracked')}
        >
          <Undo2 size={14} />
        </IconButton>
        <IconButton label="全部暂存" onClick={() => void stagePaths(paths)}>
          <Plus size={14} />
        </IconButton>
      </>
    );
  };

  const rowActions = (item: GitChangeItem) => {
    const path = item.entry.path;
    const deleted = item.letter === 'D';
    return (
      <>
        {!deleted && (
          <IconButton label="打开文件" onClick={() => onOpenFile(path)}>
            <FileText size={13} />
          </IconButton>
        )}
        {(item.group === 'changes' || item.group === 'untracked') && (
          <IconButton
            label={item.group === 'untracked' ? '删除文件' : '放弃更改'}
            onClick={() => discardPaths([path], item.group === 'untracked')}
          >
            <Undo2 size={13} />
          </IconButton>
        )}
        {item.group === 'staged' ? (
          <IconButton label="取消暂存" onClick={() => void unstagePaths([path])}>
            <Minus size={13} />
          </IconButton>
        ) : (
          <IconButton label={item.group === 'conflicts' ? '标记为已解决' : '暂存更改'} onClick={() => void stagePaths([path])}>
            <Plus size={13} />
          </IconButton>
        )}
      </>
    );
  };

  return (
    <div className="wrp-changes">
      <div className="wrp-branch-bar">
        <BranchMenu cwd={cwd} identity={identity} onDelete={branch => setConfirm({
          message: '删除本地分支 ' + branch.name + '？仅当其已合入 ' + branchLabel + ' 时才会删除。',
          confirmLabel: '删除分支',
          action: async () => {
            if (api && identity && await run('删除分支', () => api.deleteBranch({ cwd, identity, branch: branch.name, oid: branch.commit }))) onNotify('已删除 ' + branch.name);
          },
        })} label={branchLabel} disabled={Boolean(busy)} onCheckedOut={async (name) => {
          onNotify(`已切换到 ${name}`);
          await refresh();
        }} />
        {!status.upstream && status.branch && <span className="wrp-sync">未发布</span>}
        {status.upstreamGone ? <span className="wrp-sync">上游已删除</span> : status.upstream && (
          <span className="wrp-sync" title={`上游 ${status.upstream}`}>
            {status.ahead > 0 && (
              <span>
                <ArrowUp size={11} />
                {status.ahead}
              </span>
            )}
            {status.behind > 0 && (
              <span>
                <ArrowDown size={11} />
                {status.behind}
              </span>
            )}
            {status.ahead === 0 && status.behind === 0 && <span>已同步</span>}
          </span>
        )}
        <IconButton label="远程操作" className={menu ? 'is-active' : ''} onClick={() => {
          // Opening re-reads in the background without clearing the shown targets.
          if (!menu) setTargetsNonce(n => n + 1);
          setMenu(!menu);
        }}>
          <Cloud size={15} />
        </IconButton>
      </div>
      {status.branch && (
        <BranchPullRequest
          cwd={cwd}
          branch={status.branch}
          revision={[identity, status.upstream, status.ahead, status.behind].join('\n')}
        />
      )}
      {!menu && targets?.push && !targets.pushIssue && (primary === 'push' || primary === 'publishBranch') && (
        <small className="wrp-git-destination" title={targets.pushUrl}>推送至 {targets.push}/{targets.target}</small>
      )}
      {menu && (
        <div className="wrp-git-remotes">
          <SelectBox aria-label="远程仓库" disabled={!!busy} value={remote} onChange={e => setRemote(e.target.value)}>
            <option value="">自动选择远程</option>
            {targets?.remotes.map(name => <option key={name}>{name}</option>)}
          </SelectBox>
          {targets?.remotes.length === 0 && <small>尚未配置远程仓库</small>}
          {targets?.fetchIssue && <small>{targets.fetchIssue}</small>}
          {targets && <>
            <small title={targets.fetchUrl}>获取 · {targets.fetch || '未选择'} {targets.fetchUrl}</small>
            <small title={targets.pushUrl}>推送 · {targets.pushIssue || (targets.push + '/' + targets.target + ' ' + targets.pushUrl)}</small>
          </>}
          <div className="wrp-git-remote-actions">
            {(['fetch', 'pull', status.upstream ? 'push' : 'publishBranch'] as const).map(action =>
              <button type="button" key={action} className="wrp-btn" title={unavailable(action)}
                disabled={!!busy || !!unavailable(action)} onClick={() => void sync(action)}>{gitLabels[action]}</button>)}
          </div>
          {remote && <button type="button" className="wrp-btn" onClick={() => setRemote('')}>恢复自动选择</button>}
        </div>
      )}
      {targetError && <div className="wrp-inline-error">远程查询失败 · {targetError}</div>}

      <div className="wrp-commit">
        <div className="wrp-commit-row wrp-git-tools">
          <SelectBox aria-label="提交说明模型" value={cli} disabled={!!busy} onChange={e => setCli(e.target.value as typeof cli)}>
            <option value="codex">Codex</option><option value="claude">Claude Code</option>
          </SelectBox>
          <button className="wrp-btn" type="button" title="使用所选 CLI 的模型额度，仅发送脱敏暂存差异和最近提交标题"
            disabled={!!busy || !status.stagedHash || !stagedCount} onClick={() => void generate()}><Sparkles size={13} /> AI 生成</button>
          {busy && request.current && <button type="button" className="wrp-btn" onClick={() => {
            const requestId = request.current;
            if (requestId) { version.current++; void api?.cancel({ requestId }); }
          }}>取消</button>}
        </div>
        <textarea
          aria-label="提交信息"
          placeholder={`提交信息（Ctrl+Enter 提交到 ${status.branch ?? 'HEAD'}）`}
          value={message}
          rows={Math.min(6, Math.max(2, message.split('\n').length))}
          disabled={!!busy && busy !== 'AI 生成'} onChange={(event) => { version.current++; setMessage(event.target.value); }}
          onKeyDown={handleMessageKey}
        />
        <div className="wrp-commit-row">
          <label className="wrp-check">
            <input type="checkbox" disabled={!!busy || !status.head} checked={amend} onChange={(event) => setAmend(event.target.checked)} />
            修改上次提交
          </label>
          <button
            type="button"
            className="wrp-btn is-primary"
            disabled={!!busy || !identity || primary === 'synced' || primary === 'local' ||
              (primary === 'commit' && !canCommit) || (primary === 'repair' && !agent)}
            onClick={act}
            title={primary === 'commit' ? '提交暂存区 (Ctrl+Enter)' : targets?.pushUrl}
          >
            {busy && <LoadingSpinner size={13} />}
            {busy || (primary === 'commit' && stagedCount ? '提交 (' + stagedCount + ')' : gitLabels[primary])}
          </button>
        </div>
      </div>

      <div className="wrp-git-agent">
        <SelectBox aria-label="处理 Git 问题的会话" value={agent?.key ?? ''} onChange={e => setRecipient(e.target.value)}>
          {!agent && <option value="">请先打开对话</option>}
          {sessions.map(item => <option key={item.key} value={item.key}>{item.role === 'orchestrator' ? '编排 · ' : ''}{item.label}</option>)}
        </SelectBox>
        <button className="wrp-btn" type="button" title="把当前 Git 状态交给所选会话处理" disabled={!agent || !!busy || sending} onClick={() => void repair()}>
          <Bot size={13} /> 交给 Agent 处理
        </button>
      </div>
      {confirm && (
        <div className="wrp-confirm" role="alertdialog" aria-label="确认操作">
          <span>{confirm.message}</span>
          <div>
            <button type="button" className="wrp-btn" onClick={() => setConfirm(null)}>
              取消
            </button>
            <button
              type="button"
              className="wrp-btn is-danger"
              onClick={() => {
                const request = confirm;
                setConfirm(null);
                void request.action();
              }}
            >
              {confirm.confirmLabel}
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="wrp-inline-error" role="alert">
          <span>{error}</span>
          {agent && <button type="button" className="wrp-inline-error-action" disabled={!!busy || sending} onClick={() => void repair()}>交给 Agent 修复</button>}
          <button type="button" className="wrp-inline-error-close" aria-label="关闭错误" onClick={() => setError(null)}>
            ×
          </button>
        </div>
      )}

      <div className="wrp-change-list">
        {totalCount === 0 && <p className="wrp-hint">工作区干净，没有需要提交的更改。</p>}
        {GIT_CHANGE_GROUP_ORDER.map((id) => {
          const items = groups[id];
          if (!items.length) return null;
          const isCollapsed = Boolean(collapsed[id]);
          return (
            <div className="wrp-group" key={id}>
              <div className="wrp-group-header">
                <button
                  type="button"
                  className="wrp-group-toggle"
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [id]: !isCollapsed }))}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <span>{GIT_CHANGE_GROUP_LABELS[id]}</span>
                </button>
                <span className="wrp-group-actions">{groupActions(id, items)}</span>
                <span className="wrp-count">{items.length}</span>
              </div>
              {!isCollapsed &&
                items.map((item) => {
                  const { name, dir } = splitRepoPath(item.entry.path);
                  const key = previewKey({
                    kind: 'diff',
                    cwd,
                    path: item.entry.path,
                    staged: item.group === 'staged',
                    group: item.group,
                  });
                  const tone = gitStatusTone(item.letter);
                  return (
                    <div
                      key={item.key}
                      className={`wrp-file-row ${selectedKey === key ? 'is-selected' : ''}`}
                      title={`${item.entry.origPath ? `${item.entry.origPath} → ` : ''}${item.entry.path} · ${gitStatusLetterLabel(item.letter)}`}
                    >
                      <button type="button" className="wrp-file-main" onClick={() => previewItem(item)}>
                        <span className={`wrp-file-name is-${tone}`}>{name}</span>
                        {dir && <small>{dir}</small>}
                      </button>
                      <span className="wrp-row-actions">{rowActions(item)}</span>
                      <span className={`wrp-letter is-${tone}`} aria-label={gitStatusLetterLabel(item.letter)}>
                        {item.letter}
                      </span>
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
      {busy && busy !== '提交' && (
        <div className="wrp-busy">
          <LoadingSpinner size={12} /> {busy}中…
        </div>
      )}
    </div>
  );
}

export function IconButton({
  label,
  onClick,
  disabled,
  className,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`wrp-icon-btn ${className ?? ''}`}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {children}
    </button>
  );
}

function BranchMenu({
  cwd,
  identity,
  onDelete,
  label,
  disabled,
  onCheckedOut,
}: {
  cwd: string;
  identity?: string;
  onDelete: (branch: GitBranchInfo) => void;
  label: string;
  disabled: boolean;
  onCheckedOut: (name: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [branches, setBranches] = useState<GitBranchInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const api = window.vibeMeet.git;

  useEffect(() => {
    if (!open || !api) return;
    let cancelled = false;
    setBranches(null);
    setError(null);
    api
      .branches({ cwd })
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setBranches(res.branches);
        else setError(res.error);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, cwd, api]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [open]);

  const q = query.trim();
  const filtered = (branches ?? []).filter((b) => b.name.toLowerCase().includes(q.toLowerCase()));
  const local = filtered.filter((b) => b.kind === 'local');
  const remote = filtered.filter((b) => b.kind === 'remote');
  const exists = (branches ?? []).some((b) => b.kind === 'local' && b.name === q);
  const createError = q ? validateBranchName(q) : null;

  const checkout = async (opts: { branch: string; create?: boolean; startPoint?: string }) => {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.checkout({ cwd, identity, ...opts });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setOpen(false);
      setQuery('');
      await onCheckedOut(opts.branch);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const checkoutRemote = (branch: GitBranchInfo) => {
    const slash = branch.name.indexOf('/');
    const localName = slash >= 0 ? branch.name.slice(slash + 1) : branch.name;
    const hasLocal = (branches ?? []).some((b) => b.kind === 'local' && b.name === localName);
    void checkout(hasLocal ? { branch: localName } : { branch: localName, create: true, startPoint: branch.name });
  };

  return (
    <div className="wrp-branch" ref={rootRef}>
      <button
        type="button"
        className="wrp-branch-trigger"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="切换分支"
        onClick={() => setOpen((value) => !value)}
      >
        <GitBranch size={13} />
        <span>{label}</span>
        <ChevronDown size={12} />
      </button>
      {open && (
        <div
          className="wrp-branch-menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
            }
          }}
        >
          <label className="wrp-search">
            <Search size={13} />
            <input
              autoFocus
              aria-label="搜索或新建分支"
              placeholder="搜索或输入新分支名"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && q && !exists && !createError) {
                  event.preventDefault();
                  void checkout({ branch: q, create: true });
                }
              }}
            />
          </label>
          {error && <p className="wrp-error-text">{error}</p>}
          <div className="wrp-branch-list" role="listbox">
            {q && !exists && (
              <button
                type="button"
                className="wrp-branch-item is-create"
                disabled={Boolean(createError) || busy}
                title={createError ?? undefined}
                onClick={() => void checkout({ branch: q, create: true })}
              >
                <Plus size={13} />
                <span>新建分支 “{q}”</span>
                {createError && <small>{createError}</small>}
              </button>
            )}
            {!branches && !error && <p className="wrp-hint">加载分支…</p>}
            {local.length > 0 && <div className="wrp-branch-section">本地分支</div>}
            {local.map((b) => (
              <div key={b.refName} className="wrp-git-local">
              <button
                type="button"
                key={b.refName}
                role="option"
                aria-selected={b.current}
                className={`wrp-branch-item ${b.current ? 'is-current' : ''}`}
                disabled={busy}
                onClick={() => (b.current ? setOpen(false) : void checkout({ branch: b.name }))}
              >
                {b.current ? <Check size={13} /> : <GitBranch size={13} />}
                <span>{b.name}</span>
                <small>{b.commit.slice(0, 7)}</small>
              </button>
              {!b.current && <IconButton label={'删除已合入分支 ' + b.name} disabled={busy || !identity}
                onClick={() => { setOpen(false); onDelete(b); }}><Trash2 size={12} /></IconButton>}
              </div>
            ))}
            {remote.length > 0 && <div className="wrp-branch-section">远程分支</div>}
            {remote.map((b) => (
              <button
                type="button"
                key={b.refName}
                role="option"
                aria-selected={false}
                className="wrp-branch-item"
                disabled={busy}
                onClick={() => checkoutRemote(b)}
              >
                <GitBranch size={13} />
                <span>{b.name}</span>
                <small>{b.commit.slice(0, 7)}</small>
              </button>
            ))}
            {branches && !filtered.length && !q && <p className="wrp-hint">没有分支</p>}
          </div>
        </div>
      )}
    </div>
  );
}
