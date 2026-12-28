// Word-fade settling, inline workspace file path detection, and double-tilde GFM adapted from Orca
// (https://github.com/stablyai/orca, NativeChatMarkdown.tsx, CommentMarkdownWords.tsx, comment-markdown-word-fade.ts).
// Copyright (c) 2026 Lovecast Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import Markdown, { type Components, type ExtraProps, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseFileLinkLocation } from '../../lib/shared/file-links/file-link-location';
import { mayContainWorkspaceFileLink, splitMarkdownBlocks } from '../../lib/markdown-blocks';
import {
  createIncrementalMarkdownController,
  type IncrementalMarkdownController,
} from '../../lib/markdown-incremental';
import {
  registerWordFadeEntry,
  unregisterWordFadeEntry,
  type WordFadeEntry,
} from '../../lib/markdown-word-fade';
import {
  linkNativeChatFilePaths,
  rewriteFileDestinationLinks,
  type FileLinkExists,
  type MarkdownAstNode,
} from '../../lib/shared/native-chat/native-chat-file-link-tree';
import type { NativeChatFileLinkSnapshot } from '../../lib/shared/native-chat/native-chat-file-link-existence';
import { routeNativeChatHref } from '../../lib/shared/native-chat/native-chat-href-routing';
import { markdownWordTokens } from '../../lib/shared/native-chat/native-chat-text-reveal';
import { CodeBlock } from './SessionCode';
import { FileText } from 'lucide-react';
import { openWorkstreamDoc, openWorkstreamTask, workstreamClient, WorkstreamScopeContext } from '../../lib/workstream-client';
import { isWorkstreamHref, linkTaskRefs, parseDocumentHref, parseTaskHref, TASK_STATUS_LABELS, TASK_STATUS_TONES } from '../../lib/workstream-ui-model';
import '../workstream/workstream.css';
import { openSessionFile, openSessionTarget, opensExternally, useAgentSession } from './session-context';

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

/** Elements whose renderers read their text directly or fade as one unit. */
const UNSPLIT_TAGS = new Set(['a', 'code', 'pre', 'kbd', 'svg', 'math']);

type HastNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

function splitWordFadeTree(node: HastNode): void {
  if (!node.children) return;
  for (let index = node.children.length - 1; index >= 0; index -= 1) {
    const child = node.children[index]!;
    if (child.type === 'text') {
      // Skip whitespace-only text nodes (newlines between block/table/list elements) so we never insert invalid <span> siblings.
      if (!(child.value ?? '').trim()) continue;
      node.children[index] = {
        type: 'element',
        tagName: 'span',
        properties: { dataWordGroup: '' },
        children: [{ type: 'text', value: child.value ?? '' }],
      };
    } else if (child.type === 'element' && child.tagName && !UNSPLIT_TAGS.has(child.tagName)) {
      splitWordFadeTree(child);
    }
  }
}

function rehypeWordFade(): (tree: HastNode) => void {
  return splitWordFadeTree;
}

function remarkFileDestinations(): (tree: MarkdownAstNode) => void {
  return rewriteFileDestinationLinks;
}

/** `TASK-N` in prose becomes a `task://` link, rendered as a task chip (never inside code or links). */
function remarkWorkstreamTaskRefs(): (tree: MarkdownAstNode) => void {
  return (tree) => linkTaskRefs(tree as unknown as Parameters<typeof linkTaskRefs>[0]);
}

function createRemarkWorkspaceFileLinks(exists: FileLinkExists): () => (tree: MarkdownAstNode) => void {
  return () => (tree: MarkdownAstNode) => {
    linkNativeChatFilePaths(tree, exists);
  };
}

// Keep double-tilde strikethrough only so numeric ranges like `1~2` stay plain text.
const BASE_REMARK_PLUGINS: NonNullable<Options['remarkPlugins']> = [
  [remarkGfm, { singleTilde: false }],
  remarkFileDestinations,
  remarkWorkstreamTaskRefs,
];

const WORD_FADE_REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [rehypeWordFade];

/** Shares one global selectionchange listener and settle clock across all streaming text nodes. */
const SessionMarkdownWords = memo(function SessionMarkdownWords({
  node,
  children,
  ...props
}: ComponentProps<'span'> & ExtraProps) {
  const isWordGroup = node?.properties?.dataWordGroup !== undefined;
  const text = isWordGroup ? String(children ?? '') : '';
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const groupRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef(text);
  const [settled, setSettled] = useState(0);
  const entryRef = useRef<WordFadeEntry | null>(null);
  if (!entryRef.current) {
    entryRef.current = {
      getElement: () => groupRef.current,
      arrivals: isWordGroup ? [{ end: text.length, at: nowMs() }] : [],
      onSettle: setSettled,
    };
  }

  useIsomorphicLayoutEffect(() => {
    const entry = entryRef.current!;
    if (!isWordGroup || typeof document === 'undefined') {
      unregisterWordFadeEntry(entry);
      return;
    }
    if (textRef.current !== text) {
      if (!text.startsWith(textRef.current)) {
        entry.arrivals = [];
        setSettled(0);
      }
      textRef.current = text;
      entry.arrivals.push({ end: text.length, at: nowMs() });
    }
    registerWordFadeEntry(entry);
  }, [text, isWordGroup]);

  useEffect(() => () => {
    if (entryRef.current) unregisterWordFadeEntry(entryRef.current);
  }, []);

  if (!isWordGroup) {
    return <span {...props}>{children}</span>;
  }
  return (
    <span ref={groupRef} data-word-group="">
      {text.slice(0, settled)}
      {markdownWordTokens(text.slice(settled)).map(({ value, offset }) =>
        value.trim() === '' ? (
          value
        ) : (
          <span key={settled + offset} data-word="">
            {value}
          </span>
        ),
      )}
    </span>
  );
});

/** Arm opacity fade one frame after streaming starts so already-rendered words never flash. */
function useWordFadeArmed(fadeWords: boolean): boolean {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!fadeWords || typeof requestAnimationFrame !== 'function') {
      setArmed(false);
      return;
    }
    const frame = requestAnimationFrame(() => setArmed(true));
    return () => cancelAnimationFrame(frame);
  }, [fadeWords]);
  return armed && fadeWords;
}

const noopSubscribe = () => () => {};
const getNullSnapshot = (): NativeChatFileLinkSnapshot | null => null;

function useWorkspaceFileLinkExists(
  enabled: boolean,
  streaming: boolean,
  explicit?: FileLinkExists,
): FileLinkExists | undefined {
  const { fileLinkExistence } = useAgentSession();
  const watcher = useMemo(
    () => (enabled && !explicit && fileLinkExistence ? fileLinkExistence.watch() : null),
    [enabled, explicit, fileLinkExistence],
  );
  const snapshot = useSyncExternalStore(
    watcher?.subscribe ?? noopSubscribe,
    watcher?.getSnapshot ?? getNullSnapshot,
    getNullSnapshot,
  );
  if (explicit) return explicit;
  if (!snapshot) return undefined;
  // Streaming text can end mid-path: use known answers only until the message settles.
  return streaming ? snapshot.peek : snapshot.check;
}

export interface ResolvedSessionLinkTarget {
  /** Human-readable target shown in the tooltip (retains `:line[:column]` when present). */
  title: string;
  /** Target passed to `shellPty.openLink` (strips `:line[:column]` so Windows/POSIX local path resolution succeeds). */
  openTarget: string;
  isFile: boolean;
  /** 1-based line the link names. */
  line?: number;
}

/** Target handed to the main process, or null when the href is not something we open. */
export function resolveSessionLinkTarget(href: string | undefined): ResolvedSessionLinkTarget | null {
  const route = routeNativeChatHref(href);
  if (route.kind === 'web') return { title: route.url, openTarget: route.url, isFile: false };
  if (route.kind === 'file') {
    const title = route.line ? `${route.pathText}:${route.line}` : route.pathText;
    const location = route.pathKind === 'literal' ? null : parseFileLinkLocation(route.pathText);
    const line = route.line ?? location?.line;
    return { title, openTarget: location?.pathText ?? route.pathText, isFile: true, ...(line ? { line } : {}) };
  }
  return null;
}

/** Hrefs are kept only as data: every link is opened through IPC or an app event and never navigates the window. */
const keepRoutableHref = (url: string): string => (resolveSessionLinkTarget(url) || isWorkstreamHref(url) ? url : '');

const activate = (open: () => void) => (event: KeyboardEvent) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    open();
  }
};

/** A `TASK-N` chip with the task's status dot; clicking asks the right panel to show the task. */
function TaskChip({ taskId }: { taskId: string }) {
  // Resolved in the conversation's own Workstream, never in whichever one the sidebar shows.
  // Per-task subscription only fires when this task's status or title actually changes.
  const scope = useContext(WorkstreamScopeContext);
  const subscribeTask = useMemo(
    () => (scope ? (listener: () => void) => workstreamClient.subscribeTask(scope, taskId, listener) : noopSubscribe),
    [scope, taskId],
  );
  const taskMeta = useSyncExternalStore(
    subscribeTask,
    () => workstreamClient.taskMeta(scope, taskId),
    () => '',
  );
  const sep = taskMeta.indexOf('\0');
  const status = sep > 0 ? (taskMeta.slice(0, sep) as keyof typeof TASK_STATUS_LABELS) : null;
  const title = sep > 0 ? taskMeta.slice(sep + 1) : '';
  const open = () => openWorkstreamTask(taskId, scope);
  return (
    <a
      className="ws-ui ws-inline-chip"
      role="link"
      tabIndex={0}
      title={status ? `${taskId} · ${title}（${TASK_STATUS_LABELS[status]}）` : taskId}
      onClick={open}
      onKeyDown={activate(open)}
    >
      <span className={`ws-dot${status ? ` ws-tone-${TASK_STATUS_TONES[status]}` : ''}`} aria-hidden="true" />
      {taskId}
    </a>
  );
}

/** A Shared File Space document chip: dispatches an app event for the right panel, never navigates. */
function DocumentChip({ path, heading, children }: { path: string; heading: string | null; children?: ReactNode }) {
  const scope = useContext(WorkstreamScopeContext);
  const open = () => openWorkstreamDoc(path, heading, scope);
  return (
    <a className="ws-ui ws-inline-chip is-doc" role="link" tabIndex={0} title={heading ? `${path}#${heading}` : path} onClick={open} onKeyDown={activate(open)}>
      <FileText size={11} aria-hidden="true" />
      {children}
    </a>
  );
}

function SessionLink({ href, children }: { href?: string; children?: ReactNode }) {
  const taskId = parseTaskHref(href);
  if (taskId) return <TaskChip taskId={taskId} />;
  const doc = parseDocumentHref(href);
  if (doc) return <DocumentChip path={doc.path} heading={doc.heading}>{children}</DocumentChip>;
  return <FileOrWebLink href={href}>{children}</FileOrWebLink>;
}

function FileOrWebLink({ href, children }: { href?: string; children?: ReactNode }) {
  const session = useAgentSession();
  const resolved = resolveSessionLinkTarget(href);
  if (!resolved) return <span className="asv-md-deadlink">{children}</span>;
  const hasCodeChild =
    resolved.isFile &&
    Children.toArray(children).some((child) => isValidElement(child) && child.type === 'code');
  const open = (event: { ctrlKey: boolean; metaKey: boolean }) => void (resolved.isFile
    ? openSessionFile(resolved.openTarget, session, { line: resolved.line, external: opensExternally(event) })
    : openSessionTarget(resolved.openTarget, session));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      open(event);
    }
  };
  return (
    <a
      className="asv-md-link"
      data-file-link={resolved.isFile ? 'true' : undefined}
      data-code-link={hasCodeChild ? 'true' : undefined}
      role="link"
      tabIndex={0}
      title={resolved.title}
      onClick={open}
      onKeyDown={onKeyDown}
    >
      {children}
    </a>
  );
}

interface SessionMarkdownMeta {
  rowKey?: string;
  plainCode: boolean;
  lineOffset: number;
}

const SessionMarkdownMetaContext = createContext<SessionMarkdownMeta>({ plainCode: false, lineOffset: 0 });

function extractCodeText(children: ReactNode): string {
  if (typeof children === 'string') return children;
  if (Array.isArray(children)) return children.map((part) => (typeof part === 'string' ? part : String(part ?? ''))).join('');
  return String(children ?? '');
}

const SessionMarkdownAnchor: NonNullable<Components['a']> = ({ href, children }) => (
  <SessionLink href={href}>{children}</SessionLink>
);

// Remote images would fetch on render, so they are shown as a link to open on request.
const SessionMarkdownImage: NonNullable<Components['img']> = ({ src, alt }) => (
  <SessionLink href={typeof src === 'string' ? src : undefined}>{alt || '图片'}</SessionLink>
);

const SessionMarkdownTable: NonNullable<Components['table']> = ({ children }) => (
  <div className="asv-md-table">
    <table>{children}</table>
  </div>
);

const SessionMarkdownPre: NonNullable<Components['pre']> = ({ node, children }) => {
  const { rowKey, plainCode, lineOffset } = useContext(SessionMarkdownMetaContext);
  const child = Children.toArray(children)[0];
  if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) {
    return <pre>{children}</pre>;
  }
  const info = /language-(\S+)/.exec(child.props.className ?? '')?.[1] ?? '';
  const line = node?.position?.start?.line;
  const absoluteLine = line !== undefined ? lineOffset + line : undefined;
  const disclosureKey = rowKey && absoluteLine !== undefined ? `code-wrap:${rowKey}:${absoluteLine}` : undefined;
  return (
    <CodeBlock
      info={info}
      code={extractCodeText(child.props.children).replace(/\n$/, '')}
      disclosureKey={disclosureKey}
      plain={plainCode}
    />
  );
};

// Module-level component maps keep CodeBlock/table/link component identities constant when fadeWords flips.
const STATIC_MARKDOWN_COMPONENTS: Components = {
  a: SessionMarkdownAnchor,
  img: SessionMarkdownImage,
  table: SessionMarkdownTable,
  pre: SessionMarkdownPre,
};

const FADE_MARKDOWN_COMPONENTS: Components = {
  ...STATIC_MARKDOWN_COMPONENTS,
  span: SessionMarkdownWords,
};

const SessionMarkdownBlock = memo(function SessionMarkdownBlock({
  text,
  lineOffset,
  rowKey,
  plainCode,
  fadeWords,
  incremental,
  remarkPlugins,
}: {
  text: string;
  lineOffset: number;
  rowKey?: string;
  plainCode: boolean;
  fadeWords: boolean;
  incremental: boolean;
  remarkPlugins: NonNullable<Options['remarkPlugins']>;
}) {
  const incrementalRef = useRef<IncrementalMarkdownController | null>(null);
  if (incremental && !incrementalRef.current) {
    incrementalRef.current = createIncrementalMarkdownController();
  }
  useEffect(() => {
    if (!incremental && incrementalRef.current) {
      incrementalRef.current.clear();
      incrementalRef.current = null;
    }
  }, [incremental]);
  useEffect(() => () => {
    incrementalRef.current?.clear();
    incrementalRef.current = null;
  }, []);

  const activePlugins = useMemo<NonNullable<Options['remarkPlugins']>>(
    () => (incremental && incrementalRef.current ? [...remarkPlugins, incrementalRef.current.plugin] : remarkPlugins),
    [incremental, remarkPlugins],
  );
  const meta = useMemo<SessionMarkdownMeta>(
    () => ({ rowKey, plainCode, lineOffset }),
    [rowKey, plainCode, lineOffset],
  );
  return (
    <SessionMarkdownMetaContext.Provider value={meta}>
      <Markdown
        remarkPlugins={activePlugins}
        rehypePlugins={fadeWords ? WORD_FADE_REHYPE_PLUGINS : undefined}
        components={fadeWords ? FADE_MARKDOWN_COMPONENTS : STATIC_MARKDOWN_COMPONENTS}
        urlTransform={keepRoutableHref}
      >
        {text}
      </Markdown>
    </SessionMarkdownMetaContext.Provider>
  );
});

/**
 * Agent and task text as GitHub-flavoured Markdown. Raw HTML in the source is never parsed: it
 * is shown as literal text, so model output can only ever produce Markdown's own elements.
 */
export const SessionMarkdown = memo(function SessionMarkdown({
  text,
  variant = 'prose',
  streaming = false,
  fadeWords = false,
  linkifyFilePaths = false,
  fileLinkExists: explicitFileLinkExists,
  rowKey,
}: {
  text: string;
  variant?: 'prose' | 'bubble' | 'muted';
  streaming?: boolean;
  fadeWords?: boolean;
  /** Detect workspace file references in plain text & inline code and turn verified paths into links. */
  linkifyFilePaths?: boolean;
  /** Optional override for workspace file-existence lookup (used in unit tests). */
  fileLinkExists?: FileLinkExists;
  /** Stable row identity so code-block wrap choices outlive unmount/fold cycles. */
  rowKey?: string;
}) {
  const wordFadeArmed = useWordFadeArmed(fadeWords);
  // Once a message has streamed, restrict word-fade to the active tail block (including its 300ms
  // lingering fade after streaming ends) so earlier settled blocks never remount or re-parse.
  const sawStreamingRef = useRef(streaming);
  if (streaming) sawStreamingRef.current = true;
  const tailOnlyFade = sawStreamingRef.current;

  const resolvedExists = useWorkspaceFileLinkExists(
    linkifyFilePaths,
    streaming,
    explicitFileLinkExists,
  );
  const fileLinkRemarkPlugins = useMemo<NonNullable<Options['remarkPlugins']>>(
    () =>
      resolvedExists
        ? [...BASE_REMARK_PLUGINS, createRemarkWorkspaceFileLinks(resolvedExists)]
        : BASE_REMARK_PLUGINS,
    [resolvedExists],
  );
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  const plainCode = variant === 'muted';
  const lastIndex = blocks.length - 1;

  return (
    <div
      className={`asv-md is-${variant}`}
      data-streaming={streaming || undefined}
      data-word-fade={wordFadeArmed ? '' : undefined}
      data-block-fade={wordFadeArmed && streaming ? '' : undefined}
    >
      {blocks.map((block, index) => {
        const isTail = index === lastIndex;
        // Skip workspace file-path regex scanning on the live streaming tail (and on blocks that
        // contain no path separators, inline code, or explicit links) to keep streaming O(tail).
        const blockPlugins =
          !resolvedExists ||
          (streaming && isTail && !explicitFileLinkExists) ||
          !mayContainWorkspaceFileLink(block.text)
            ? BASE_REMARK_PLUGINS
            : fileLinkRemarkPlugins;
        return (
          <SessionMarkdownBlock
            key={index}
            text={block.text}
            lineOffset={block.lineOffset}
            rowKey={rowKey}
            plainCode={plainCode}
            fadeWords={fadeWords && (!tailOnlyFade || isTail)}
            incremental={streaming && isTail}
            remarkPlugins={blockPlugins}
          />
        );
      })}
    </div>
  );
});
