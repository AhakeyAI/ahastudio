// Semantic tool-run sentences, clickable file target pills, call outcome counts, lazy details,
// bounded reasoning disclosure, and notice cards adapted from Orca (https://github.com/stablyai/orca).
// Copyright (c) 2026 Lovecast Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import { memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowRight,
  BookOpen,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  CircleX,
  Eye,
  FileMinus,
  FilePenLine,
  FilePlus,
  Folder,
  Globe,
  Info,
  LayoutDashboard,
  ListChecks,
  ListTodo,
  PencilLine,
  Plug,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  SquareTerminal,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { useDisclosureExit } from '../../hooks/useDisclosureExit';
import { useOffscreenAnimationRef } from '../../hooks/useOffscreenAnimationRef';
import { reasoningDisclosureKey, reasoningMarkdown } from '../../lib/session-turn-model';
import {
  classifyWorkItem,
  describeExploreLine,
  describeWorkItemLine,
  extractFileEdits,
  extractInlineDiffFromText,
  fileEditFromChange,
  fileEditNeedsFullArgs,
  formatFileEditAction,
  formatLazyToolArgs,
  latestCallPreview,
  summarizeCommandTitle,
  summarizeDisplayPath,
  summarizeExploration,
  type FileEditInfo,
  type WorkIconName,
} from '../../lib/session-work-log-model';
import { formatDuration, formatElapsed, unwrapShellCommand, type TimelineBlock } from '../../lib/worker-timeline-model';
import type { WorkerTimelineFileChange, WorkerTimelineItem } from '../../types';
import { ApprovalFacts } from './ApprovalFacts';
import { CopyButton, DiffBlock } from './SessionCode';
import { SessionMarkdown } from './SessionMarkdown';
import { SessionReasoningBody } from './SessionTurnChrome';
import { FILE_OPEN_HINT, openSessionFile, opensExternally, useAgentSession } from './session-context';
import { SessionDisclosureContext, useSessionDisclosure } from './session-disclosure-store';
import { ItemFullTexts, TimelineHistoryContext, useFullText } from './timeline-history';

type Item<K extends WorkerTimelineItem['kind']> = Extract<WorkerTimelineItem, { kind: K }>;

const ICON = { size: 14, strokeWidth: 1.75 } as const;
const LIVE_EDGE_PX = 4;
/** Terminal cards taller than this many lines clamp behind a fade with an expand chevron. */
const TERMINAL_CLAMP_LINES = 12;
/** An open group with more steps than this repeats its collapse control at the bottom. */
const LONG_GROUP_ITEMS = 12;

const firstLine = (text: string) => text.split('\n').find((line) => line.trim())?.trim() ?? '';

/** Count newlines without allocating a split array; stops as soon as `limit` is exceeded. */
function countLinesUpTo(text: string, limit: number): number {
  if (!text) return 0;
  let lines = 1;
  let pos = -1;
  while (lines <= limit && (pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines += 1;
  }
  return lines;
}

function WorkGlyph({ name, size = ICON.size }: { name: WorkIconName; size?: number }) {
  const props = { size, strokeWidth: ICON.strokeWidth, 'aria-hidden': true as const };
  switch (name) {
    case 'brain': return <Brain {...props} />;
    case 'eye': return <Eye {...props} />;
    case 'search': return <Search {...props} />;
    case 'folder': return <Folder {...props} />;
    case 'square-terminal': return <SquareTerminal {...props} />;
    case 'pencil': return <FilePenLine {...props} />;
    case 'globe': return <Globe {...props} />;
    case 'plug': return <Plug {...props} />;
    case 'bot': return <Bot {...props} />;
    case 'list-checks': return <ListChecks {...props} />;
    case 'layout-dashboard': return <LayoutDashboard {...props} />;
    case 'wrench': return <Wrench {...props} />;
  }
}

/** Shared visibility-gated second timer; rows only mount it for work that is still running. */
export function LiveTimer({ startedAt }: { startedAt: number }) {
  const now = useSharedNow(1_000, !useAgentSession().hidden);
  return <span className="asv-row-time">{formatElapsed(startedAt, now)}</span>;
}

/** Clickable workspace file pill inside a work-log row; sits above the row trigger so opening never toggles the row. */
export function SessionToolFileTarget({
  path,
  label,
  openable = true,
}: {
  path: string;
  label?: string;
  openable?: boolean;
}) {
  const session = useAgentSession();
  const shown = label ? summarizeDisplayPath(label) : summarizeDisplayPath(path);
  if (!openable) {
    return (
      <span className="asv-file-pill is-static" title={path}>
        {shown}
      </span>
    );
  }
  return (
    <button
      type="button"
      className="asv-file-pill"
      title={`${path}\n${FILE_OPEN_HINT}`}
      aria-label={`打开文件 ${path}`}
      onClick={(event) => {
        event.stopPropagation();
        void openSessionFile(path, session, { external: opensExternally(event) });
      }}
    >
      {shown}
    </button>
  );
}

function Trailing({
  item,
  bad,
}: {
  item: { status: string; durationMs?: number | null; startedAt: number | null; completedAt: number | null };
  bad?: ReactNode;
}) {
  if (item.status === 'running') return item.startedAt ? <LiveTimer startedAt={item.startedAt} /> : null;
  const duration = item.durationMs ?? (item.startedAt && item.completedAt ? item.completedAt - item.startedAt : null);
  return (
    <>
      {item.status === 'declined' ? <span className="asv-row-note">Declined</span> : bad}
      {duration !== null && duration >= 100 && <span className="asv-row-time">{formatDuration(duration)}</span>}
    </>
  );
}

/** One borderless line of the work log; details mount lazily only when open. */
export function WorkLogRow({
  icon,
  label,
  trailing,
  tone,
  wrap = false,
  defaultOpen = false,
  disclosureKey,
  hasDetail,
  tooltip,
  chevron = true,
  className,
  renderDetail,
  children,
}: {
  icon: ReactNode;
  label: ReactNode;
  trailing?: ReactNode;
  tone?: 'bad' | 'warn';
  wrap?: boolean;
  defaultOpen?: boolean;
  disclosureKey?: string;
  hasDetail?: boolean;
  /** Optional full hover tooltip placed on the overlay expand button. */
  tooltip?: string;
  /** Trailing disclosure chevron; Factory command and exploration lines omit it. */
  chevron?: boolean;
  className?: string;
  /** Lazily evaluated only when the row is expanded, avoiding work on collapsed rows. */
  renderDetail?: () => ReactNode;
  children?: ReactNode;
}) {
  const labelId = useId();
  const { open, setOpen } = useSessionDisclosure(disclosureKey, defaultOpen);
  const expandable = hasDetail ?? Boolean(renderDetail || children);
  const { mounted, closing } = useDisclosureExit(open);
  return (
    <div className={`asv-row${className ? ` ${className}` : ''}`} data-asv-row data-open={open || undefined} data-tone={tone}>
      <div className={`asv-row-line${expandable ? ' is-expandable' : ''}`}>
        {expandable && (
          <button
            type="button"
            className="asv-row-trigger"
            aria-expanded={open}
            aria-labelledby={labelId}
            title={tooltip}
            onClick={() => setOpen(!open)}
          />
        )}
        <span className="asv-row-icon">{icon}</span>
        <span id={labelId} className={`asv-row-label${wrap ? ' is-wrap' : ''}`}>{label}</span>
        {trailing && <span className="asv-row-trailing">{trailing}</span>}
        {expandable && chevron && <ChevronRight size={13} className="asv-row-chevron" aria-hidden="true" />}
      </div>
      {expandable && mounted && <div className="asv-row-detail" data-closing={closing || undefined}>{renderDetail ? renderDetail() : children}</div>}
    </div>
  );
}

type LiveCommand = Item<'command'>['liveOutput'];

async function readCommand(token: string, action: 'read' | 'open') {
  const result = await window.vibeMeet?.agentSessions?.liveOutput?.({ token, action });
  if (!result?.ok || result.output === null) throw new Error('无法读取实时输出');
  return result.output;
}

// Mounted only inside an expanded detail. The initial read fills the preview, then normal
// full patches take over. A late response can never replace a final or newer full patch.
function useCommandOutput(output: string, liveOutput?: LiveCommand) {
  const token = useAgentSession().hidden ? undefined : liveOutput?.token;
  const [initial, setInitial] = useState<{ token: string; text: string | null }>();
  const lastFull = useRef<string | null>(null);
  useEffect(() => {
    if (!token) {
      setInitial(undefined);
      return;
    }
    let active = true;
    void readCommand(token, 'open').then(
      text => { if (active) setInitial({ token, text }); },
      () => { if (active) setInitial({ token, text: null }); },
    );
    return () => {
      active = false;
      void window.vibeMeet?.agentSessions?.liveOutput?.({ token, action: 'close' }).catch(() => {});
    };
  }, [token]);
  const resolved: { text: string; note?: string; full: boolean } = !liveOutput?.preview
    ? { text: output, full: true }
    : initial?.token !== liveOutput.token
      ? lastFull.current !== null
        // Hold already-displayed full output while `open` is in flight so scrollTop does not jump.
        ? { text: lastFull.current, full: true }
        : { text: output, note: '正在加载实时输出…', full: false }
      : initial.text === null
        ? { text: output, note: '暂时只能显示末尾预览，请重新展开', full: false }
        : { text: initial.text, full: true };
  useLayoutEffect(() => {
    lastFull.current = resolved.full ? resolved.text : null;
  }, [resolved.full, resolved.text]);
  return resolved.note ? { text: resolved.text, note: resolved.note } : { text: resolved.text };
}

/** Output that keeps its newest line in view while it streams, unless the reader scrolled up. */
function LiveOutput({ text: preview, live, liveOutput }: { text: string; live: boolean; liveOutput?: LiveCommand }) {
  const { text, note } = useCommandOutput(preview, liveOutput);
  const ref = useRef<HTMLPreElement>(null);
  const atEdge = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (live && atEdge.current && el) el.scrollTop = el.scrollHeight;
  }, [text, live]);
  return (
    <pre
      ref={ref}
      className="asv-output"
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        atEdge.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
      }}
    >
      {note && <span className="asv-detail-note">{note}{'\n'}</span>}{text}
    </pre>
  );
}

function ReasoningRow({
  item,
  turnKey,
  turnRunning,
}: {
  item: Item<'reasoning'>;
  turnKey?: string;
  turnRunning: boolean;
}) {
  const live = turnRunning && item.status === 'running';
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  const body = reasoningMarkdown(item);
  const preview = firstLine(body).replace(/^[#*\s]+|\*+$/g, '');
  const key = turnKey ? reasoningDisclosureKey(turnKey, item.id) : undefined;
  const hasFullText = Boolean(item.fullText && Object.keys(item.fullText).length);
  return (
    <WorkLogRow
      icon={<Brain {...ICON} aria-hidden="true" />}
      className="asv-explore-line"
      chevron={false}
      disclosureKey={key}
      hasDetail={Boolean(body || hasFullText)}
      label={
        <>
          <span ref={shimmerRef} className={`asv-row-verb${live ? ' asv-shimmer' : ''}`}>{live ? 'Thinking' : 'Thought'}</span>
          {preview && <span className="asv-row-dim">{preview}</span>}
        </>
      }
      trailing={live && item.startedAt ? <LiveTimer startedAt={item.startedAt} /> : undefined}
      renderDetail={() => (
        <>
          <SessionReasoningBody markdown={body} disclosureKey={key} streaming={live} />
          {!live && <ItemFullTexts turnKey={turnKey} item={item} />}
        </>
      )}
    />
  );
}

const EXPLORE_ICONS = { read: BookOpen, search: Search, listFiles: Folder, webSearch: Globe } as const;

/** Factory child line inside an `Explored` group: `Read <path>`, `Grepped for "x" in <path>`. */
function ExploreRow({ item, turnKey }: { item: Item<'command' | 'tool_call'>; turnKey?: string }) {
  const session = useAgentSession();
  const line = describeExploreLine(item, session.cwd)!;
  const live = item.status === 'running';
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  const Icon = EXPLORE_ICONS[line.category];
  const output = item.output;
  const error = item.kind === 'tool_call' ? item.error : null;
  const failed = item.kind === 'command'
    ? item.status === 'failed' || (item.exitCode !== null && item.exitCode !== 0)
    : item.status === 'failed' || Boolean(error);
  const hasFullText = Boolean(item.fullText && Object.keys(item.fullText).length);
  return (
    <WorkLogRow
      icon={<Icon {...ICON} aria-hidden="true" />}
      className="asv-explore-line"
      chevron={false}
      disclosureKey={turnKey ? `item:${turnKey}:${item.id}` : undefined}
      hasDetail={Boolean(output || error || hasFullText)}
      tooltip={line.title || undefined}
      label={
        <>
          <span ref={shimmerRef} className={`asv-row-verb${live ? ' asv-shimmer' : ''}`}>{line.verb}</span>
          {line.openPath ? (
            <button
              type="button"
              className="asv-explore-target is-link"
              title={`${line.openPath}\n${FILE_OPEN_HINT}`}
              aria-label={`打开文件 ${line.openPath}`}
              onClick={(event) => {
                event.stopPropagation();
                void openSessionFile(line.openPath!, session, { line: line.openLine, external: opensExternally(event) });
              }}
            >
              {line.target}{line.suffix}
            </button>
          ) : (
            <span className="asv-explore-target" title={line.title}>{line.target}{line.suffix}</span>
          )}
        </>
      }
      trailing={
        item.status === 'declined' ? <span className="asv-row-note">Declined</span>
          : failed ? <span className="asv-row-note">Failed</span> : undefined
      }
      renderDetail={() => (
        <>
          {output && <LiveOutput text={output} live={live} liveOutput={item.kind === 'command' ? item.liveOutput : undefined} />}
          {error && <div className="asv-detail-note">{error}</div>}
          {!live && <ItemFullTexts turnKey={turnKey} item={item} />}
        </>
      )}
    />
  );
}

/** `$ command` terminal card; long output clamps behind a bottom fade with a centered expand chevron. */
function TerminalCard({
  command,
  output,
  live,
  footer,
  disclosureKey,
}: {
  command: string;
  output: string;
  live: boolean;
  footer?: string | null;
  disclosureKey?: string;
}) {
  const ref = useRef<HTMLPreElement>(null);
  const atEdge = useRef(true);
  const wasLive = useRef(live);
  const { open: full, setOpen: setFull } = useSessionDisclosure(disclosureKey ? `${disclosureKey}:full` : undefined, false);
  const body = output.replace(/\r?\n$/, '');
  const clamped = useMemo(() => {
    if (live || full) return false;
    const footerLines = footer ? 1 : 0;
    const cmdLines = countLinesUpTo(command, TERMINAL_CLAMP_LINES - footerLines);
    if (cmdLines + footerLines > TERMINAL_CLAMP_LINES) return true;
    const bodyLines = countLinesUpTo(body, TERMINAL_CLAMP_LINES - cmdLines - footerLines);
    return cmdLines + bodyLines + footerLines > TERMINAL_CLAMP_LINES;
  }, [live, full, command, body, footer]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && live && atEdge.current) el.scrollTop = el.scrollHeight;
    // Settling into the clamp: show the `$ command` at the top, not the tail the live view followed.
    else if (el && wasLive.current && !live) el.scrollTop = 0;
    wasLive.current = live;
  }, [command, body, footer, live]);
  return (
    <div className={`asv-term${clamped ? ' is-clamped' : ''}${live ? ' is-live' : ''}${full ? ' is-full' : ''}`}>
      <pre
        ref={ref}
        className="asv-term-body"
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
          atEdge.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX;
        }}
      >
        <span className="asv-term-cmd"><span className="asv-term-prompt" aria-hidden="true">$ </span>{command}</span>
        {body && <span className="asv-term-out">{body}</span>}
        {footer && <span className="asv-term-foot">{footer}</span>}
      </pre>
      {clamped && (
        <button type="button" className="asv-term-more" aria-expanded={false} aria-label="展开全部输出" title="展开全部输出" onClick={() => setFull(true)}>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** Expanded shell detail: extracts inline diff lazily only while open. */
function ShellRowDetail({
  display,
  output: preview,
  liveOutput,
  live,
  footer,
  disclosureKey,
  outputTruncated,
  full,
}: {
  display: string;
  output: string;
  liveOutput?: LiveCommand;
  live: boolean;
  footer: string | null;
  disclosureKey?: string;
  outputTruncated?: boolean;
  full?: { turnKey?: string; item: { id: string; fullText?: Record<string, number> } };
}) {
  const { text: output, note } = useCommandOutput(preview, liveOutput);
  const inlineDiff = useMemo(() => (!live ? extractInlineDiffFromText(output) : null), [live, output]);
  return (
    <div className="asv-shell-detail">
      {note && <div className="asv-detail-note">{note}</div>}
      <TerminalCard
        command={display}
        output={inlineDiff ? '' : output}
        live={live}
        footer={footer}
        disclosureKey={disclosureKey}
      />
      {inlineDiff && <DiffBlock diff={inlineDiff} />}
      {outputTruncated && !full?.item.fullText?.output && <div className="asv-detail-note">Output truncated</div>}
      {!live && full && <ItemFullTexts turnKey={full.turnKey} item={full.item} />}
    </div>
  );
}

/** Standalone real shell command: `>_` icon, concise title, calm inline `Command failed`. */
function ShellRow({
  id,
  command,
  args,
  output,
  liveOutput,
  status,
  exitCode,
  error,
  cwd,
  outputTruncated,
  startedAt,
  turnKey,
  fullText,
}: {
  id: string;
  command: string;
  args?: string;
  output: string;
  liveOutput?: LiveCommand;
  status: string;
  exitCode: number | null;
  error?: string | null;
  cwd?: string | null;
  outputTruncated?: boolean;
  startedAt: number | null;
  turnKey?: string;
  /** Fields kept in full only in durable history. */
  fullText?: Record<string, number>;
}) {
  const live = status === 'running';
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  const failed = status === 'failed' || (exitCode !== null && exitCode !== 0) || Boolean(error);
  const display = unwrapShellCommand(command);
  const { title, derived } = summarizeCommandTitle(command, args);
  const disclosureKey = turnKey ? `item:${turnKey}:${id}` : undefined;
  const footer = error ? error : failed && exitCode !== null && !output.trim() ? `exit ${exitCode}` : null;
  const history = useContext(TimelineHistoryContext);
  const latestRef = useRef({ output, liveOutput, live, fullText });
  latestRef.current = { output, liveOutput, live, fullText };
  const copyText = async () => {
    let current = latestRef.current;
    let text = current.output;
    if (current.liveOutput?.preview) {
      const token = current.liveOutput.token;
      const result = await window.vibeMeet?.agentSessions?.liveOutput?.({ token, action: 'read' });
      if (!result?.ok) throw new Error('无法读取实时输出');
      if (result.output !== null) {
        text = result.output;
      } else {
        // The command may have just settled on main before its final patch committed in React.
        for (const waitMs of [0, 20]) {
          if (latestRef.current.liveOutput?.token !== token || !latestRef.current.liveOutput.preview) break;
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        current = latestRef.current;
        if (current.liveOutput?.preview) {
          if (current.liveOutput.token === token) throw new Error('无法读取实时输出');
          text = await readCommand(current.liveOutput.token, 'read');
        } else {
          text = current.output;
        }
      }
    }
    // Only an explicit copy of a settled, oversized command loads its durable slices.
    if (!current.live && current.fullText?.output && history && turnKey) {
      const parts: string[] = [];
      let offset = 0;
      let total: number | null = null;
      while (total === null || offset < total) {
        const slice = await history.readText({ turnKey, itemId: id, field: 'output', offset });
        if (total === null) {
          if (slice.total === 0) break;
          total = slice.total;
        }
        if (slice.offset !== offset || slice.total !== total || !slice.text) throw new Error('输出记录不完整');
        parts.push(slice.text);
        offset += slice.text.length;
        if (slice.done && offset < total) throw new Error('输出记录不完整');
      }
      if (parts.length) text = parts.join('');
    }
    return text ? `${display}\n${text}` : display;
  };
  return (
    <WorkLogRow
      icon={<SquareTerminal {...ICON} aria-hidden="true" />}
      className="asv-shell-row"
      chevron={false}
      disclosureKey={disclosureKey}
      hasDetail={Boolean(display)}
      tooltip={cwd ? `${display}\n${cwd}` : display}
      label={
        <>
          <span ref={shimmerRef} className={`${derived ? 'asv-row-verb' : 'asv-row-code'}${live ? ' asv-shimmer' : ''}`}>{title}</span>
          {status === 'declined' ? <span className="asv-row-note">Command declined</span>
            : failed && !live ? <span className="asv-row-note">Command failed</span> : null}
        </>
      }
      trailing={
        <>
          {live && startedAt ? <LiveTimer startedAt={startedAt} /> : null}
          <CopyButton
            text={copyText}
            label="复制命令与输出" className="asv-act asv-row-act"
          />
        </>
      }
      renderDetail={() => (
        <ShellRowDetail
          display={display}
          output={output}
          liveOutput={liveOutput}
          live={live}
          footer={footer}
          disclosureKey={disclosureKey}
          outputTruncated={outputTruncated}
          {...(fullText ? { full: { turnKey, item: { id, fullText } } } : {})}
        />
      )}
    />
  );
}

function ToolDetail({ item, live, filePath, turnKey }: { item: Item<'tool_call'>; live: boolean; filePath?: string; turnKey?: string }) {
  const argsDiff = extractInlineDiffFromText(item.args);
  const outputDiff = !live && !argsDiff ? extractInlineDiffFromText(item.output) : null;
  const inlineDiff = argsDiff ?? outputDiff;
  const formattedArgs = !argsDiff && item.args ? formatLazyToolArgs(item.args) : '';
  return (
    <>
      {inlineDiff && <DiffBlock diff={inlineDiff} path={filePath} />}
      {formattedArgs && <pre className="asv-output is-command">{formattedArgs}</pre>}
      {item.output && !outputDiff && (
        <LiveOutput text={item.output} live={live} />
      )}
      {item.error && <div className="asv-detail-note">{item.error}</div>}
      {!live && <ItemFullTexts turnKey={turnKey} item={item} />}
    </>
  );
}

function ToolRow({ item, turnKey }: { item: Item<'tool_call'>; turnKey?: string }) {
  const live = item.status === 'running';
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  const failed = Boolean(item.error) || item.status === 'failed';
  const line = describeWorkItemLine(item);
  const hasDetail = Boolean(item.args || item.output || item.error);
  const disclosureKey = turnKey ? `item:${turnKey}:${item.id}` : undefined;
  return (
    <WorkLogRow
      icon={<WorkGlyph name={line.icon} />}
      disclosureKey={disclosureKey}
      hasDetail={hasDetail}
      tooltip={line.targetTitle || undefined}
      label={
        <>
          <span ref={shimmerRef} className={`asv-row-verb${live ? ' asv-shimmer' : ''}`}>{line.verb}</span>
          {line.fileTarget ? (
            <SessionToolFileTarget
              path={line.fileTarget.path}
              label={line.fileTarget.label}
              openable={line.fileTarget.openable}
            />
          ) : (
            line.target && <span className="asv-row-dim" title={line.targetTitle}>{line.target}</span>
          )}
        </>
      }
      trailing={<Trailing item={item} bad={failed ? <span className="asv-row-note">Failed</span> : null} />}
      renderDetail={() => <ToolDetail item={item} live={live} filePath={line.fileTarget?.path} turnKey={turnKey} />}
    />
  );
}

const EDIT_ICONS = { add: FilePlus, update: PencilLine, delete: FileMinus } as const;
const EMPTY_FILE_EDIT: FileEditInfo = { change: 'update', path: '', movePath: null, basename: '', added: 0, removed: 0, changedLines: 0, diff: '', truncated: false };

/**
 * Factory single-line file edit: `Edit 11 lines [name | +10 -1] >` with a far-right `→` open button;
 * the row always toggles an inline diff box.
 */
function FileEditRow({
  edit,
  status,
  error,
  disclosureKey,
  toolItem,
  turnKey,
  fullTextItem,
  fullTextField,
  loading = false,
}: {
  edit: FileEditInfo;
  status: string;
  error?: string | null;
  disclosureKey?: string;
  /** Source tool call, shown raw when no diff could be derived from it. */
  toolItem?: Item<'tool_call'>;
  turnKey?: string;
  /** Owning timeline item whose full diff/args/output lives in durable history. */
  fullTextItem?: { id: string; fullText?: Record<string, number> };
  fullTextField?: string;
  /** The diff is still being read from history. */
  loading?: boolean;
}) {
  const session = useAgentSession();
  const labelId = useId();
  const { open, setOpen } = useSessionDisclosure(disclosureKey, false);
  const { mounted, closing } = useDisclosureExit(open);
  const live = status === 'running';
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  const declined = status === 'declined';
  const failed = !declined && (status === 'failed' || Boolean(error));
  const target = edit.movePath ?? edit.path;
  const Icon = EDIT_ICONS[edit.change];
  const showStats = !failed && !declined && (edit.added > 0 || edit.removed > 0);
  return (
    <div className="asv-row asv-edit-row" data-asv-row data-open={open || undefined} data-change={edit.change}>
      <div className="asv-row-line is-expandable">
        <button
          type="button"
          className="asv-row-trigger"
          aria-expanded={open}
          aria-labelledby={labelId}
          title={target || undefined}
          onClick={() => setOpen(!open)}
        />
        <span className="asv-row-icon"><Icon {...ICON} aria-hidden="true" /></span>
        <span id={labelId} className="asv-row-label">
          <span ref={shimmerRef} className={`asv-edit-action${live ? ' asv-shimmer' : ''}`}>{formatFileEditAction(edit, failed || declined)}</span>
          {edit.basename && (
            <span className="asv-edit-pill" title={target}>
              <span className="asv-edit-name">{edit.basename}</span>
              {showStats && (
                <>
                  <span className="asv-edit-sep" aria-hidden="true" />
                  {edit.added > 0 && <span className="asv-edit-add">+{edit.added}</span>}
                  {edit.removed > 0 && <span className="asv-edit-del">-{edit.removed}</span>}
                </>
              )}
            </span>
          )}
          <ChevronRight size={13} className="asv-edit-chevron" aria-hidden="true" />
          {failed && <span className="asv-row-note">Error editing file</span>}
          {declined && <span className="asv-row-note">Edit declined</span>}
        </span>
        {target && edit.change !== 'delete' && (
          <button
            type="button"
            className="asv-row-open"
            aria-label={`打开文件 ${target}`}
            title={`打开文件 ${target}\n${FILE_OPEN_HINT}`}
            onClick={(event) => {
              event.stopPropagation();
              void openSessionFile(target, session, { external: opensExternally(event) });
            }}
          >
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      {mounted && (
        <div className="asv-row-detail asv-edit-detail" data-closing={closing || undefined}>
          {error && <div className="asv-detail-note">{error}</div>}
          {edit.diff.trim() ? (
            <DiffBlock diff={edit.diff} path={target || undefined} change={edit.change} />
          ) : loading ? (
            <div className="asv-detail-note">正在读取完整改动…</div>
          ) : toolItem && (toolItem.args || toolItem.output) ? (
            <ToolDetail item={{ ...toolItem, error: null }} live={live} filePath={target || undefined} turnKey={turnKey} />
          ) : (
            !error && <div className="asv-detail-note">No diff to show</div>
          )}
          {edit.truncated && !(fullTextField && fullTextItem?.fullText?.[fullTextField]) && (
            <div className="asv-detail-note">Diff truncated</div>
          )}
          {!live && fullTextItem && (edit.diff.trim() || !toolItem) && (
            <ItemFullTexts turnKey={turnKey} item={fullTextItem} {...(fullTextField ? { fields: [fullTextField] } : {})} />
          )}
        </div>
      )}
    </div>
  );
}

export function FileChangeRows({ files, keyPrefix }: { files: readonly WorkerTimelineFileChange[]; keyPrefix?: string }) {
  return (
    <div className="asv-row-list">
      {files.map((file, index) => (
        <FileEditRow
          key={`${file.path}:${index}`}
          edit={fileEditFromChange(file)}
          status="completed"
          disclosureKey={keyPrefix ? `${keyPrefix}:file:${file.path}:${index}` : undefined}
        />
      ))}
    </div>
  );
}

/** One Factory edit row per file for a Codex `file_change` or a file-editing tool call. */
function FileEditRows({ item, turnKey }: { item: Item<'file_change' | 'tool_call'>; turnKey?: string }) {
  const base = turnKey ? `item:${turnKey}:${item.id}` : undefined;
  const needsArgs = fileEditNeedsFullArgs(item);
  const { open } = useSessionDisclosure(base, false);
  const full = useFullText({ turnKey, itemId: item.id, field: 'args', enabled: needsArgs && open });
  const edits = useMemo(() => {
    const found = extractFileEdits(needsArgs && full.text !== null && item.kind === 'tool_call' ? { ...item, args: full.text } : item);
    // A streaming or early-failing `file_change` may carry no files yet; keep it visible.
    return found.length === 0 && item.kind === 'file_change' ? [EMPTY_FILE_EDIT] : found;
  }, [item, needsArgs, full.text]);
  const error = item.kind === 'tool_call' || item.kind === 'file_change' ? item.error : null;
  const toolItem = item.kind === 'tool_call' ? item : undefined;
  return (
    <>
      {edits.map((edit, index) => (
        <FileEditRow
          key={index}
          edit={edit}
          status={item.status}
          error={error}
          toolItem={toolItem}
          turnKey={turnKey}
          fullTextItem={needsArgs && full.text !== null ? undefined : item}
          loading={full.loading}
          {...(item.kind === 'file_change' ? { fullTextField: `files.${index}.diff` } : {})}
          disclosureKey={base ? (edits.length > 1 ? `${base}:file:${index}` : base) : undefined}
        />
      ))}
    </>
  );
}

const APPROVAL_STATUS = { pending: 'Waiting', approved: 'Approved', denied: 'Denied', expired: 'Expired' } as const;

function ApprovalRow({ item, turnKey }: { item: Item<'approval'>; turnKey?: string }) {
  // A pending approval the composer's banner answers is shown there in full; this row only points to it.
  const inBanner = item.status === 'pending' && Boolean(useAgentSession().resolveApproval);
  const Icon = item.status === 'approved' ? ShieldCheck : item.status === 'pending' ? ShieldAlert : ShieldX;
  const hasFullText = Boolean(item.fullText && Object.keys(item.fullText).length);
  const hasDetail = !inBanner && Boolean(item.input || item.reason || item.presentation || hasFullText || (item.resolution && item.status !== 'pending'));
  return (
    <WorkLogRow
      icon={<Icon {...ICON} />}
      tone={item.status === 'pending' ? 'warn' : item.status === 'approved' ? undefined : 'bad'}
      disclosureKey={turnKey ? `item:${turnKey}:${item.id}` : undefined}
      hasDetail={hasDetail}
      label={
        <>
          <span className="asv-row-verb">Approval</span>
          <code className="asv-row-code">{item.tool || item.method}</code>
        </>
      }
      trailing={
        <span className={`asv-row-status is-${item.status}`} title={inBanner ? '在输入框上方的授权卡片里处理' : undefined}>
          {APPROVAL_STATUS[item.status]}{inBanner && ' ↓'}
        </span>
      }
      renderDetail={() => (
        <>
          <ApprovalFacts item={item} variant="log" />
          {item.resolution && item.status !== 'pending' && <div className="asv-detail-note">{item.resolution}</div>}
          <ItemFullTexts turnKey={turnKey} item={item} />
        </>
      )}
    />
  );
}

/**
 * A plan in the log is one line (`计划 3/6 · current step`); its steps open on demand. The live plan
 * is docked above the composer, so the log keeps only the record. A plan with prose only starts open.
 */
function PlanBlock({ item, turnKey }: { item: Item<'plan'>; turnKey?: string }) {
  const done = item.steps.filter((step) => step.status === 'completed').length;
  const current = item.steps.find((step) => step.status === 'in_progress');
  return (
    <WorkLogRow
      className="asv-plan"
      icon={<ListTodo {...ICON} />}
      label={
        <>
          <span className="asv-row-verb">Plan</span>
          {item.steps.length > 0 && <span className="asv-row-dim">{done}/{item.steps.length}</span>}
          {current && <span className="asv-row-dim">{current.step}</span>}
        </>
      }
      disclosureKey={turnKey ? `item:${turnKey}:${item.id}` : undefined}
      defaultOpen={item.steps.length === 0}
      hasDetail={Boolean(item.explanation || item.steps.length || item.text)}
      renderDetail={() => (
        <div className="asv-plan-body">
          {item.explanation && <div className="asv-detail-note">{item.explanation}</div>}
          {item.steps.length > 0 && (
            <ul className="asv-plan-steps">
              {item.steps.map((step, i) => (
                <li key={i} className={`is-${step.status}`}>
                  {step.status === 'completed' ? <Check size={13} /> : step.status === 'in_progress' ? <CircleDot size={13} /> : <Circle size={13} />}
                  <span>{step.step}</span>
                </li>
              ))}
            </ul>
          )}
          {item.text && <SessionMarkdown text={item.text} variant="muted" linkifyFilePaths />}
          {item.status !== 'running' && <ItemFullTexts turnKey={turnKey} item={item} />}
        </div>
      )}
    />
  );
}

/** Framed callout for warnings and errors; subtle inline row for informational notices. */
export function SessionNoticeRow({
  level,
  text,
}: {
  level: 'info' | 'warning' | 'error';
  text: string;
}) {
  const Icon = level === 'error' ? CircleX : level === 'warning' ? TriangleAlert : Info;
  if (level === 'info') {
    return (
      <div className="asv-notice is-info" data-asv-row>
        <Icon size={14} className="asv-notice-icon" aria-hidden="true" />
        <span className="asv-notice-text">{text}</span>
      </div>
    );
  }
  return (
    <div
      className={`asv-notice is-${level}`}
      role={level === 'error' ? 'alert' : 'status'}
      data-asv-row
    >
      <Icon size={level === 'warning' ? 14 : 15} className="asv-notice-icon" aria-hidden="true" />
      <p className="asv-notice-text">{text}</p>
    </div>
  );
}

function toolCommandText(item: Item<'tool_call'>): string {
  const args = item.args.trim();
  if (!args.startsWith('{')) return args;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    const value = parsed.command ?? parsed.cmd ?? parsed.script;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.filter((part) => typeof part === 'string').join(' ');
  } catch {
    // Fall through to the raw arguments.
  }
  return args;
}

/** Rows for every item kind that reads as "work" rather than as a message. */
export const WorkItemRow = memo(function WorkItemRow({
  item,
  turnKey,
  turnRunning = false,
}: {
  item: WorkerTimelineItem;
  /** Accepted for older callers; edit rows always carry their own inline diff now. */
  inlineDiff?: boolean;
  turnKey?: string;
  turnRunning?: boolean;
}) {
  switch (item.kind) {
    case 'reasoning': return <ReasoningRow item={item} turnKey={turnKey} turnRunning={turnRunning} />;
    case 'command':
      if (describeExploreLine(item)) return <ExploreRow item={item} turnKey={turnKey} />;
      return (
        <ShellRow
          id={item.id}
          command={item.command}
          output={item.output}
          liveOutput={item.liveOutput}
          status={item.status}
          exitCode={item.exitCode}
          cwd={item.cwd}
          outputTruncated={item.outputTruncated}
          startedAt={item.startedAt}
          turnKey={turnKey}
          {...(item.fullText ? { fullText: item.fullText } : {})}
        />
      );
    case 'tool_call': {
      const category = classifyWorkItem(item);
      if (category === 'fileChange') return <FileEditRows item={item} turnKey={turnKey} />;
      if (describeExploreLine(item)) return <ExploreRow item={item} turnKey={turnKey} />;
      if (category === 'command') {
        return (
          <ShellRow
            id={item.id}
            command={toolCommandText(item)}
            args={item.args}
            output={item.output}
            status={item.status}
            exitCode={null}
            error={item.error}
            startedAt={item.startedAt}
            turnKey={turnKey}
            {...(item.fullText ? { fullText: item.fullText } : {})}
          />
        );
      }
      return <ToolRow item={item} turnKey={turnKey} />;
    }
    case 'file_change': return <FileEditRows item={item} turnKey={turnKey} />;
    case 'approval': return <ApprovalRow item={item} turnKey={turnKey} />;
    case 'plan': return <PlanBlock item={item} turnKey={turnKey} />;
    case 'notice':
      return (
        <>
          <SessionNoticeRow level={item.level} text={item.text} />
          <ItemFullTexts turnKey={turnKey} item={item} />
        </>
      );
    default: return null;
  }
});

/**
 * Factory iconless `Explored 3 files, 2 searches` line; the whole line toggles a guide-lined child list.
 * The newest group of a running turn (`tail`) stays live between two steps and names its latest one.
 */
export const WorkGroup = memo(function WorkGroup({
  block,
  turnKey,
  turnRunning = false,
  tail = false,
}: {
  block: Extract<TimelineBlock, { type: 'group' }>;
  turnKey?: string;
  turnRunning?: boolean;
  tail?: boolean;
}) {
  const session = useAgentSession();
  const store = useContext(SessionDisclosureContext);
  const rootRef = useRef<HTMLDivElement>(null);
  const disclosureKey = turnKey ? `group:${turnKey}:${block.id}` : undefined;
  const isRowOpen = (item: WorkerTimelineItem) => Boolean(turnKey && store
    && (store.read(`item:${turnKey}:${item.id}`) || store.read(`group:${turnKey}:group:${item.id}`)));
  const [initialOpen] = useState(() => block.items.some(isRowOpen));
  const { open, setOpen } = useSessionDisclosure(disclosureKey, initialOpen);
  // A row the reader has open can fold in when a later step joins, even after they closed this group:
  // open the group so it stays in view. Members already seen never reopen a group the reader closed.
  const seenItems = useRef<ReadonlySet<string> | null>(null);
  useLayoutEffect(() => {
    const seen = seenItems.current;
    seenItems.current = new Set(block.items.map((item) => item.id));
    if (seen && block.items.some((item) => !seen.has(item.id) && isRowOpen(item))) setOpen(true);
  }, [block.items]);
  const { mounted, closing } = useDisclosureExit(open);
  const live = block.running || (turnRunning && tail);
  const shimmerRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  const summary = useMemo(() => summarizeExploration(block.items, { live }), [block.items, live]);
  const latest = live && !open ? latestCallPreview(block.items) : null;
  const collapseFromEnd = () => {
    const root = rootRef.current;
    setOpen(false);
    if (!root) return;
    if (session.scrollElementToTop) session.scrollElementToTop(root);
    else root.scrollIntoView({ block: 'nearest' });
  };

  return (
    <div
      ref={rootRef}
      className="asv-group"
      data-asv-row
      data-open={open || undefined}
      data-asv-work-run-state={live ? 'live' : 'settled'}
    >
      <button
        type="button"
        className="asv-group-head"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span ref={shimmerRef} className={live ? 'asv-shimmer' : undefined}>
          <span className="asv-group-prefix">{summary.prefix}</span>
          {summary.rest && <span className="asv-group-rest"> {summary.rest}</span>}
        </span>
        {/* Keyed so each new step fades in; outside the shimmer, whose clipped text ignores opacity. */}
        {latest && <span key={latest} className="asv-group-now"> · {latest}</span>}
      </button>
      {mounted && (
        <div className="asv-group-body" data-closing={closing || undefined}>
          {block.items.map((item) => (
            <WorkItemRow key={item.id} item={item} turnKey={turnKey} turnRunning={turnRunning} />
          ))}
          {block.items.length > LONG_GROUP_ITEMS && (
            <button type="button" className="asv-text-btn asv-group-end" onClick={collapseFromEnd}>收起</button>
          )}
        </div>
      )}
    </div>
  );
});
