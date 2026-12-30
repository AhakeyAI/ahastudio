import { Fragment, useEffect, useMemo, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { ArrowUpRight, Bot, Check, ChevronDown, ClipboardPaste, Columns2, FileDiff, FileText, RefreshCw, Send, X } from 'lucide-react';
import type { BundledLanguage } from 'shiki/langs';
import { agentStatusLabel, buildDiffSnippet, isAgentStatusVisible } from '../lib/agent-status-view';
import {
  pickDefaultTarget,
  preparePrompt,
  sortPromptTargets,
  targetKindLabel,
  type AgentPromptTarget,
  type PromptContextParts,
} from '../lib/agent-prompt-targets';
import { useCodeHighlight } from '../hooks/useCodeHighlight';
import { detectCodeLanguage } from '../lib/code-language';
import { composerTargets } from '../lib/composer-targets';
import { terminalSessionStore } from '../lib/terminal-session-store';
import { renderLineTokens } from './SyntaxTokens';
import { countDiffStats, formatFileSize, parseUnifiedDiff, splitRepoPath } from '../lib/git-panel-model';
import type { PanelPreviewTarget } from '../lib/stage-preview';
import { DIFF_LINE_HEIGHT, nextLineSelection, type DiffLineSelection } from '../lib/unified-diff-model';
import type { GitDiffResult, WorkspaceFsReadFileResult } from '../types';
import { UnifiedDiffView } from './diff/UnifiedDiffView';
import { useFixedLineWindow } from './diff/useFixedLineWindow';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  LoadingSpinner,
} from './ui';
import { lineIndexAt, selectionBounds, widestLine } from '../lib/virtual-list';
import { TipButton } from './workspace/TipButton';

export type { PanelPreviewTarget } from '../lib/stage-preview';
export type { AgentPromptTarget } from '../lib/agent-prompt-targets';

type LineSelection = DiffLineSelection;

interface PromptContext extends PromptContextParts {
  summary: string;
}

export type AgentPromptDelivery = 'paste' | 'send';

const MAX_DIFF_ROWS = 4000;
const MAX_FILE_LINES = 6000;

function useCodeLanguage(filePath: string): BundledLanguage | null {
  return useMemo(() => detectCodeLanguage(filePath), [filePath]);
}

export function previewKey(target: PanelPreviewTarget | null): string {
  if (!target) return '';
  if (target.kind === 'snapshot-diff') return JSON.stringify(target);
  return target.kind === 'diff'
    ? `diff:${target.range ? `r:${target.range.base}..${target.range.head}` : target.staged ? 's' : 'w'}:${target.path}`
    : `file:${target.relativePath}`;
}

const lineRangeText = (start?: number, end?: number) =>
  start === undefined ? '' : end !== undefined && end !== start ? `第 ${start}–${end} 行` : `第 ${start} 行`;

export function PanelPreview({
  target,
  rootPath,
  refreshToken,
  headerExtra,
  allowAgentPrompt = true,
  agentTargets,
  onAgentPromptSent,
  onOpenInStage,
  onOpenInSplit,
  onClose,
  variant = 'panel',
}: {
  target: PanelPreviewTarget;
  /** Absolute root the target's relative path is resolved against. */
  rootPath: string;
  /** Changes whenever the surrounding status refreshes, so content is refetched. */
  refreshToken: number;
  headerExtra?: ReactNode;
  allowAgentPrompt?: boolean;
  agentTargets: readonly AgentPromptTarget[];
  onAgentPromptSent: (target: AgentPromptTarget, delivery: AgentPromptDelivery) => void;
  /** Opens this preview as a main-stage tab (omitted when already on the stage). */
  onOpenInStage?: () => void;
  /** Opens this preview in the main stage's secondary split pane, beside the active tab. */
  onOpenInSplit?: () => void;
  onClose: () => void;
  /** `stage` fills a main-stage tab; `panel` sits under the right panel's list. */
  variant?: 'panel' | 'stage';
}) {
  const [manualToken, setManualToken] = useState(0);
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [context, setContext] = useState<PromptContext | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const title = target.kind !== 'file' ? target.path : target.relativePath;
  const { name, dir } = splitRepoPath(title);
  const token = `${refreshToken}:${manualToken}`;
  const selectLine = (index: number, extend: boolean) => {
    setSelection((prev) => nextLineSelection(prev, index, extend));
    if (allowAgentPrompt) setComposerOpen(true);
  };
  return (
    <section className={`wrp-preview is-${variant}`} aria-label={`预览 ${title}`}>
      <header className="wrp-preview-header">
        {target.kind !== 'file' ? <FileDiff size={14} /> : <FileText size={14} />}
        <span className="wrp-preview-title" title={title}>
          <strong>{name}</strong>
          {dir && <small>{dir}</small>}
        </span>
        {target.kind === 'snapshot-diff' && <span className="wrp-chip">快照差异</span>}
        {target.kind === 'diff' && (
          <span className="wrp-chip">{target.range ? '分支成果' : target.staged ? '已暂存' : target.group === 'untracked' ? '新文件' : '工作区'}</span>
        )}
        {allowAgentPrompt && <TipButton
          className={composerOpen ? 'is-active' : ''}
          label="发送到 Agent / 桌面会话（点击行号选择行，Shift+点击扩展）"
          aria-expanded={composerOpen}
          onClick={() => setComposerOpen((v) => !v)}
        >
          <Bot size={13} />
        </TipButton>}
        {onOpenInStage && (
          <TipButton label="在主舞台标签页中打开" onClick={onOpenInStage}>
            <ArrowUpRight size={13} />
          </TipButton>
        )}
        {onOpenInSplit && (
          <TipButton label="在分屏中打开（主舞台右侧）" onClick={onOpenInSplit}>
            <Columns2 size={13} />
          </TipButton>
        )}
        {headerExtra}
        <TipButton label="刷新预览" onClick={() => setManualToken((v) => v + 1)}>
          <RefreshCw size={13} />
        </TipButton>
        <TipButton label={variant === 'stage' ? '关闭标签页' : '关闭预览'} onClick={onClose}>
          <X size={14} />
        </TipButton>
      </header>
      {target.kind !== 'file' ? (
        <DiffBody target={target} token={token} selection={selection} onSelectLine={selectLine} onContext={setContext} />
      ) : (
        <FileBody target={target} token={token} selection={selection} onSelectLine={selectLine} onContext={setContext} />
      )}
      {allowAgentPrompt && composerOpen && (
        <AgentComposer
          rootPath={rootPath}
          context={context}
          hasSelection={Boolean(selection)}
          onClearSelection={() => setSelection(null)}
          targets={agentTargets}
          onSent={(sentTo, delivery) => {
            setSelection(null);
            onAgentPromptSent(sentTo, delivery);
          }}
          onClose={() => setComposerOpen(false)}
        />
      )}
    </section>
  );
}

export function DiffBody({
  frozenDiff,
  target,
  token,
  selection,
  onSelectLine,
  onContext,
}: {
  frozenDiff?: string;
  target: Exclude<PanelPreviewTarget, { kind: 'file' }>;
  token: string;
  selection: LineSelection | null;
  onSelectLine: (index: number, extend: boolean) => void;
  onContext: (context: PromptContext | null) => void;
}) {
  const [result, setResult] = useState<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const { cwd, path } = target;
  const staged = target.kind === 'diff' && target.staged;
  const base = target.kind === 'diff' ? target.range?.base : undefined;
  const head = target.kind === 'diff' ? target.range?.head : undefined;
  const from = target.kind === 'snapshot-diff' ? target.fromSnapshotId : null;
  const to = target.kind === 'snapshot-diff' ? target.toSnapshotId : undefined;

  useEffect(() => {
    setResult(null);
  }, [cwd, path, staged, base, head, from, to]);

  useEffect(() => {
    let cancelled = false;
    if (frozenDiff !== undefined) {
      setResult({ok:true,diff:frozenDiff,staged:false,truncated:false,path});
      return;
    }
    const api = window.vibeMeet.git;
    const request = to
      ? window.vibeMeet.snapshots?.diff({ cwd, path, fromSnapshotId: from, toSnapshotId: to }).then(res =>
        res.ok && res.binary ? { ok: false as const, error: '二进制文件无法显示文本差异' } : { ...res, staged: false })
      : base && head ? api?.rangeDiff({ cwd, base, head, path }) : api?.diff({ cwd, path, staged });
    if (!request) {
      setResult({ ok: false, error: '差异接口不可用' });
      return;
    }
    setLoading(true);
    request
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch((error: unknown) => {
        if (!cancelled) setResult({ ok: false, error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, path, staged, base, head, from, to, token, frozenDiff]);

  const rows = useMemo(() => (result?.ok ? parseUnifiedDiff(result.diff) : []), [result]);
  const shown = useMemo(() => rows.slice(0, MAX_DIFF_ROWS), [rows]);
  const stats = useMemo(() => countDiffStats(rows), [rows]);
  const appearance = useSyncExternalStore(terminalSessionStore.subscribe, terminalSessionStore.getAppearance);
  const { lo, hi } = selectionBounds(selection, shown.length);

  useEffect(() => {
    if (!rows.length) {
      onContext(null);
      return;
    }
    const picked = lo >= 0 ? buildDiffSnippet(rows, lo, hi) : buildDiffSnippet(rows);
    const range = lineRangeText(picked.startLine, picked.endLine);
    onContext({
      relativePath: path,
      startLine: picked.startLine,
      endLine: picked.endLine,
      diffSnippet: picked.snippet,
      summary: selection ? `${range || '所选'}（${picked.rowCount} 行差异）` : '整个文件差异',
    });
  }, [rows, selection, lo, hi, path, onContext]);

  if (!result) return <PreviewLoading />;
  if (!result.ok) return <p className="wrp-preview-error">{result.error}</p>;
  if (result.truncated && !result.diff.trim()) return <p className="wrp-preview-error">差异超出预览大小限制。</p>;
  if (!result.diff.trim()) {
    return <p className="wrp-preview-empty">{loading ? '加载中…' : '没有可显示的差异（可能仅为模式变更或已被还原）'}</p>;
  }
  return (
    <UnifiedDiffView
      rows={shown}
      path={path}
      layout="fill"
      appearance={appearance}
      selection={selection}
      onPickLine={onSelectLine}
      ariaLabel="文件差异"
      header={(
        <div className="udiff-stats">
          <span className="is-add">+{stats.added}</span>
          <span className="is-del">−{stats.removed}</span>
          {loading && <LoadingSpinner size={12} />}
          {result.truncated && <span className="is-warn">差异过大，已截断</span>}
        </div>
      )}
      footer={rows.length > MAX_DIFF_ROWS ? <p className="udiff-note">仅显示前 {MAX_DIFF_ROWS} 行差异，共 {rows.length} 行。</p> : null}
    />
  );
}

export function FileBody({
  frozenText, wrap=false, match=-1,
  target,
  token,
  selection,
  onSelectLine,
  onContext,
}: {
  frozenText?: string;wrap?:boolean;match?:number;
  target: Extract<PanelPreviewTarget, { kind: 'file' }>;
  token: string;
  selection: LineSelection | null;
  onSelectLine: (index: number, extend: boolean) => void;
  onContext: (context: PromptContext | null) => void;
}) {
  const [result, setResult] = useState<WorkspaceFsReadFileResult | null>(null);
  const { rootPath, relativePath } = target;

  useEffect(() => {
    setResult(null);
  }, [rootPath, relativePath]);

  useEffect(() => {
    let cancelled = false;
    if(frozenText!==undefined){
      setResult({ok:true,path:relativePath,relativePath,content:frozenText,binary:false,size:new TextEncoder().encode(frozenText).length,mtimeMs:0,truncated:false});
      return;
    }
    const api = window.vibeMeet.workspaceFs;
    if (!api) {
      setResult({ ok: false, error: '文件接口不可用' });
      return;
    }
    api
      .readFile({ rootPath, filePath: relativePath })
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch((error: unknown) => {
        if (!cancelled) setResult({ ok: false, error: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [rootPath, relativePath, token, frozenText]);

  const lines = useMemo(() => {
    if (!result?.ok || result.content === null) return [];
    const all = result.content.replace(/\r\n/g, '\n').split('\n');
    if (all.length > 1 && all.at(-1) === '') all.pop();
    return all;
  }, [result]);

  const shown = useMemo(() => lines.slice(0, MAX_FILE_LINES), [lines]);
  const appearance = useSyncExternalStore(terminalSessionStore.subscribe, terminalSessionStore.getAppearance);
  const codeLang = useCodeLanguage(relativePath);
  const tokenLines = useCodeHighlight('code', shown, codeLang, appearance);
  const widestText = useMemo(() => {
    const widest = widestLine(shown);
    return widest.index >= 0 ? shown[widest.index]! : '';
  }, [shown]);
  const { lo, hi } = selectionBounds(selection, shown.length);
  const { scrollRef, contentRef, items, pad } = useFixedLineWindow(shown.length);

  useEffect(() => {
    if (!result?.ok) {
      onContext(null);
      return;
    }
    if (selection && lo >= 0) {
      onContext({
        relativePath,
        startLine: lo + 1,
        endLine: hi + 1,
        summary: lineRangeText(lo + 1, hi + 1),
      });
    } else {
      onContext({ relativePath, summary: '整个文件' });
    }
  }, [result, selection, lo, hi, relativePath, onContext]);

  if (!result) return <PreviewLoading />;
  if (!result.ok) return <p className="wrp-preview-error">{result.error}</p>;
  if (result.binary) {
    return <p className="wrp-preview-empty">二进制文件（{formatFileSize(result.size)}），不支持预览。</p>;
  }
  if(wrap)return <div className="wrp-preview-scroll art-wrap">
    {shown.map((line,i)=><div key={i} data-line={i} data-selected={i>=lo&&i<=hi} className={i===match?'art-found':''}>
      <button onClick={e=>onSelectLine(i,e.shiftKey)}>{i+1}</button>
      <code>{tokenLines?.[i]?.length?renderLineTokens(tokenLines[i]):line}</code>
    </div>)}
  </div>;
  const onGutter = (event: MouseEvent<HTMLPreElement>) => {
    event.preventDefault();
    // The gutter spans every line (window padding included), so its top is line 0.
    const rect = event.currentTarget.getBoundingClientRect();
    const index = lineIndexAt(event.clientY - rect.top, DIFF_LINE_HEIGHT, shown.length);
    if (index >= 0) onSelectLine(index, event.shiftKey);
  };
  const windowStyle = { paddingTop: pad.top, paddingBottom: pad.bottom };
  const lastShown = items[items.length - 1];
  return (
    <div className="wrp-preview-scroll scrollbar-editor" ref={scrollRef}>
      <div className="udiff-stats">
        <span>{formatFileSize(result.size)}</span>
        <span>{lines.length} 行</span>
        {result.truncated && <span className="is-warn">文件过大，仅显示开头部分</span>}
      </div>
      <div className="wrp-code" ref={contentRef} data-virtual-count={shown.length}>
        {lo >= 0 && (
          <div
            className="wrp-code-pick"
            style={{ top: lo * DIFF_LINE_HEIGHT, height: (hi - lo + 1) * DIFF_LINE_HEIGHT }}
            aria-hidden
          />
        )}
        <pre className="wrp-code-gutter is-pickable" aria-hidden onMouseDown={onGutter} title="点击选择行，Shift+点击扩展" style={windowStyle}>
          <span className="wrp-code-sizer">{shown.length}</span>
          {items.map((i) => (i === lastShown ? `${i + 1}` : `${i + 1}\n`)).join('')}
        </pre>
        <pre className="wrp-code-text" style={windowStyle}>
          <span className="wrp-code-sizer">{widestText}</span>
          {items.length ? items.map((i) => {
            const lineTokens = tokenLines?.[i];
            return (
              <span className={match===i?'art-found':undefined} data-line={i} key={i}>
                {lineTokens?.length && shown[i] ? renderLineTokens(lineTokens) : shown[i]}
                {i !== lastShown ? '\n' : null}
              </span>
            );
          }) : ' '}
        </pre>
      </div>
      {lines.length > MAX_FILE_LINES && (
        <p className="udiff-note">仅显示前 {MAX_FILE_LINES} 行。</p>
      )}
    </div>
  );
}


type Feedback = { kind: 'ok' | 'error'; text: string };

export async function deliverPrompt(
  target: AgentPromptTarget,
  rootPath: string,
  context: PromptContextParts,
  prompt: string,
  submit: boolean,
  artifactGuard?:{instanceId:string;token:string},
): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  const prepared = preparePrompt({ target, rootPath, context, prompt });
  if (!prepared.ok) return prepared;
  const truncated = prepared.truncated ? '（差异过长，已截断）' : '';
  if (target.kind === 'pty') {
    const api = window.vibeMeet.agent;
    if (!api) return { ok: false, error: 'Agent 终端接口不可用' };
    const res = await api.sendPrompt({
      ptyId: target.ptyId,
      ...(artifactGuard ? { artifactGuard } : {}),
      prompt,
      ...(prepared.filePath ? {filePath: prepared.filePath} : {}),
      ...(context.startLine !== undefined ? { startLine: context.startLine } : {}),
      ...(context.endLine !== undefined ? { endLine: context.endLine } : {}),
      ...(prepared.diffSnippet ? { diffSnippet: prepared.diffSnippet } : {}),
      submit,
    });
    return res.ok ? { ok: true, note: truncated } : { ok: false, error: res.error };
  }
  if (!submit) {
    composerTargets.deliver(target.sessionId, prepared.text);
    return { ok: true, note: truncated };
  }
  // The person pressed 发送 here, so this is their own message, exactly as if typed in the composer.
  const sessions = window.vibeMeet.agentSessions;
  if (sessions?.enqueue) {
    const res = await sessions.enqueue({ id: target.sessionId, text: prepared.text,...(artifactGuard?{artifactGuard}:{}) });
    if (!res.ok) return { ok: false, error: res.error };
    composerTargets.pulse(target.sessionId);
    return { ok: true, note: `${res.queued ? '（当前回合结束后发出）' : ''}${truncated}` };
  }
  if (!sessions?.send) return { ok: false, error: '桌面会话接口不可用' };
  const res = await sessions.send({ id: target.sessionId, text: prepared.text,...(artifactGuard?{artifactGuard}:{}) });
  if (!res.ok) return { ok: false, error: res.error };
  composerTargets.pulse(target.sessionId);
  return { ok: true, note: truncated };
}

type TargetGroup = 'orchestrator' | 'session' | 'agent' | 'shell';
const GROUP_LABEL: Record<TargetGroup, string> = { orchestrator: '编排对话', session: '桌面会话', agent: '终端 Agent', shell: 'Shell' };
const groupOf = (t: AgentPromptTarget): TargetGroup => (t.kind === 'session' ? t.role : t.isAgent ? 'agent' : 'shell');

function targetMeta(t: AgentPromptTarget): string {
  const parts = [t.label];
  if (t.kind === 'session' && t.running) parts.push('运行中');
  if (t.kind === 'pty' && isAgentStatusVisible(t.status)) parts.push(agentStatusLabel(t.status));
  if (t.isActive) parts.push('当前');
  return parts.join(' · ');
}

function TargetPicker({ targets, value, onChange }: {
  targets: readonly AgentPromptTarget[];
  value: AgentPromptTarget | undefined;
  onChange: (key: string) => void;
}) {
  const sorted = useMemo(() => sortPromptTargets(targets), [targets]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="wrp-target-trigger" aria-label="选择发送目标" data-kind={value ? groupOf(value) : undefined}>
          <span className="wrp-target-kind">{value ? targetKindLabel(value) : '选择目标'}</span>
          {value && <span className="wrp-target-meta">{value.label}</span>}
          <ChevronDown size={12} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="wrp-target-menu">
        {sorted.map((t, i) => {
          const group = groupOf(t);
          const first = i === 0 || groupOf(sorted[i - 1]!) !== group;
          return (
            <Fragment key={t.key}>
              {first && i > 0 && <DropdownMenuSeparator />}
              {first && <DropdownMenuLabel>{GROUP_LABEL[group]}</DropdownMenuLabel>}
              <DropdownMenuItem className="wrp-target-item" onSelect={() => onChange(t.key)}>
                <span className="wrp-target-check" aria-hidden>{value?.key === t.key ? <Check size={13} /> : null}</span>
                <span className="wrp-target-text">
                  <strong>{targetKindLabel(t)}</strong>
                  <small>{targetMeta(t)}</small>
                </span>
              </DropdownMenuItem>
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AgentComposer({
  rootPath,
  context,
  hasSelection,
  onClearSelection,
  targets,
  onSent,
  onClose,
}: {
  rootPath: string;
  context: PromptContext | null;
  hasSelection: boolean;
  onClearSelection: () => void;
  targets: readonly AgentPromptTarget[];
  onSent: (target: AgentPromptTarget, delivery: AgentPromptDelivery) => void;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const target = targets.find((t) => t.key === chosen) ?? pickDefaultTarget(targets);

  useEffect(() => {
    if (feedback?.kind !== 'ok') return;
    const timer = setTimeout(() => setFeedback(null), 3000);
    return () => clearTimeout(timer);
  }, [feedback]);

  const send = async (submit: boolean) => {
    if (!target || !context || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await deliverPrompt(target, rootPath, context, prompt, submit);
      if (!res.ok) {
        setFeedback({ kind: 'error', text: res.error });
        return;
      }
      setPrompt('');
      const where = target.kind === 'session' ? `${targetKindLabel(target)}「${target.label}」` : target.label;
      setFeedback({ kind: 'ok', text: `${submit ? '已发送到' : '已粘贴到'} ${where}${res.note}` });
      onSent(target, submit ? 'send' : 'paste');
    } catch (error) {
      setFeedback({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(true);
    } else if (event.key === 'Escape') {
      event.stopPropagation();
      onClose();
    }
  };

  const pasteTitle = target?.kind === 'session' ? '写入该会话的输入框草稿，不发送' : '粘贴到终端但不发送';
  return (
    <div className="wrp-composer" aria-label="发送到 Agent">
      <div className="wrp-composer-row">
        <Bot size={13} />
        {targets.length ? (
          <TargetPicker targets={targets} value={target} onChange={setChosen} />
        ) : (
          <span className="wrp-hint is-inline">当前项目没有可写的桌面会话或终端</span>
        )}
        <span className="wrp-composer-context" title={context?.relativePath}>
          {context?.summary ?? '—'}
        </span>
        {hasSelection && (
          <button type="button" className="wrp-link" onClick={onClearSelection}>
            清除选择
          </button>
        )}
        <button type="button" className="wrp-icon-btn" aria-label="关闭" title="关闭" onClick={onClose}>
          <X size={12} />
        </button>
      </div>
      <textarea
        aria-label="给 Agent 的说明"
        rows={2}
        placeholder="补充说明（可选）。Enter 发送，Shift+Enter 换行"
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={onKey}
      />
      <div className="wrp-composer-row">
        {target?.kind === 'pty' && !target.isAgent && <small className="wrp-warn">目标是普通 Shell，内容会粘贴到命令行</small>}
        {feedback && (
          <small className={feedback.kind === 'ok' ? 'wrp-ok' : 'wrp-error-text'} role="status" title={feedback.text}>
            {feedback.text}
          </small>
        )}
        <span className="wrp-composer-spacer" />
        <button
          type="button"
          className="wrp-btn"
          disabled={!target || !context || busy}
          title={pasteTitle}
          onClick={() => void send(false)}
        >
          <ClipboardPaste size={12} /> 仅粘贴
        </button>
        <button
          type="button"
          className="wrp-btn is-primary"
          disabled={!target || !context || busy}
          onClick={() => void send(true)}
        >
          {busy ? <LoadingSpinner size={12} /> : <Send size={12} />} 发送
        </button>
      </div>
    </div>
  );
}

function PreviewLoading() {
  return (
    <p className="wrp-preview-empty">
      <LoadingSpinner size={13} /> 加载中…
    </p>
  );
}
