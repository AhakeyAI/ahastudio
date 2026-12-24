import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Copy, Download, ExternalLink, FileArchive, FolderOpen, MessageSquare, MoreHorizontal, X, ZoomIn, ZoomOut } from 'lucide-react';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { WorkstreamScopeContext } from '../../lib/workstream-client';
import { docsViewStore, type DocsViewMode } from '../../lib/workstream-docs-state';
import {
  defaultDocPath,
  docDiffRows,
  formatCompactRelativeTime,
  formatSpaceActorLabel,
  matchHeadingAnchor,
} from '../../lib/workstream-panel-model';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import type { SharedDocComment, SharedSpaceDocument, WorkstreamAgentView, WorkstreamTask } from '../../types';
import { SessionMarkdown } from '../agent-session/SessionMarkdown';
import { UnifiedDiffView } from '../diff/UnifiedDiffView';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  LoadingSpinner,
  Segmented,
  SelectBox,
  type SegmentedOption,
} from '../ui';
import { WorkstreamDocComments } from './WorkstreamDocComments';
import { WorkstreamDocsList } from './WorkstreamDocsList';
import './workstream-docs.css';

/** From here the list stays beside the document; below it they are two steps. */
const SPLIT_MIN_WIDTH = 540;
/** From here comments get their own column instead of taking the document's place. */
const COMMENT_COLUMN_MIN_WIDTH = 860;

interface LoadedDoc {
  /** The path that was asked for: the host may answer with another casing. */
  requested: string;
  doc: SharedSpaceDocument;
  text?: string;
  dataUrl?: string;
  localPath?: string | null;
  versions: Array<{ version: number; text: string }>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

const samePath = (a: string | null | undefined, b: string | null | undefined) =>
  a != null && b != null && a.toLowerCase() === b.toLowerCase();

function usePanelWidth(): [(node: HTMLElement | null) => void, number] {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!node) return;
    // A retained panel that is hidden measures 0; keep the last real layout then.
    const measure = () => { if (node.clientWidth > 0) setWidth(node.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return [setNode, width];
}

export function WorkstreamDocsTab({
  workstreamId,
  docs,
  comments,
  tasks,
  agents = [],
  readOnly,
  requestedDoc,
  onConsumeRequestedDoc,
  onOpenTask,
  onNotify,
}: {
  workstreamId: string;
  docs: readonly SharedSpaceDocument[];
  comments: readonly SharedDocComment[];
  tasks: readonly WorkstreamTask[];
  agents?: readonly WorkstreamAgentView[];
  readOnly: boolean;
  /** External navigation target (e.g. clicking a `document://path#heading` chip). */
  requestedDoc?: { path: string; heading: string | null; nonce: number } | null;
  /** Called once `requestedDoc` has been consumed so remounts never replay stale links. */
  onConsumeRequestedDoc?: (nonce: number) => void;
  onOpenTask?: (taskId: string) => void;
  onNotify?: (message: string) => void;
}) {
  const view = useSyncExternalStore(docsViewStore.subscribe, () => docsViewStore.get(workstreamId));
  const appearance = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getAppearance);
  const [rootRef, width] = usePanelWidth();
  const split = width >= SPLIT_MIN_WIDTH;
  const commentColumn = width >= COMMENT_COLUMN_MIN_WIDTH;
  const { selectedPath } = view;

  const [loaded, setLoaded] = useState<LoadedDoc | null>(null);
  const [loadError, setLoadError] = useState<{ path: string; message: string } | null>(null);
  const [activeAnchor, setActiveAnchor] = useState<string | null>(null);
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [update, setUpdate] = useState<{ from: number; to: number; by: string } | null>(null);
  const [zoom, setZoom] = useState(1);
  const viewportRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const loadedRef = useRef<LoadedDoc | null>(null);
  loadedRef.current = loaded;

  const openDoc = useCallback((path: string | null) => {
    setActiveAnchor(null);
    setBaseVersion(null);
    setUpdate(null);
    setZoom(1);
    docsViewStore.update(workstreamId, {
      selectedPath: path,
      mode: 'render',
      ...(commentColumn ? {} : { commentsOpen: false }),
    });
  }, [workstreamId, commentColumn]);

  const openDocRef = useRef(openDoc);
  openDocRef.current = openDoc;
  useEffect(() => {
    if (!requestedDoc?.path) return;
    openDocRef.current(requestedDoc.path);
    setActiveAnchor(requestedDoc.heading ?? null);
    onConsumeRequestedDoc?.(requestedDoc.nonce);
  }, [requestedDoc?.nonce, onConsumeRequestedDoc]);

  // Beside the list there is room for a document, so an untouched panel opens the latest one.
  useEffect(() => {
    if (!split || selectedPath || requestedDoc) return;
    const path = defaultDocPath(docs);
    if (path) openDocRef.current(path);
  }, [split, selectedPath, requestedDoc, docs]);

  // Null for a linked document this snapshot does not list yet, and for one that was deleted.
  const meta = useMemo(() => docs.find((d) => samePath(d.path, selectedPath)) ?? null, [docs, selectedPath]);

  const load = useCallback(async (path: string) => {
    const seq = ++loadSeqRef.current;
    const res = await getWorkstreamTransport().readDoc({ workstreamId, path });
    if (loadSeqRef.current !== seq) return;
    if (!res.ok) {
      setLoaded(null);
      setLoadError({ path, message: res.error });
      return;
    }
    const before = samePath(loadedRef.current?.requested, path) ? loadedRef.current!.doc : null;
    if (before && res.doc.version > before.version && res.doc.updatedByAgentId !== 'user') {
      setUpdate((prev) => ({ from: prev?.from ?? before.version, to: res.doc.version, by: res.doc.updatedByAgentId }));
    }
    setLoadError(null);
    setLoaded({
      requested: path,
      doc: res.doc,
      text: res.text,
      dataUrl: res.dataUrl,
      localPath: res.localPath,
      versions: res.versions ?? [],
    });
  }, [workstreamId]);

  useEffect(() => {
    if (selectedPath) void load(selectedPath);
    return () => { loadSeqRef.current += 1; };
  }, [selectedPath, meta?.version, load]);

  // What was loaded for this path stays up while a newer version is read, so the reader keeps their place.
  const current = samePath(loaded?.requested, selectedPath) ? loaded : null;
  const error = !current && samePath(loadError?.path, selectedPath) ? loadError!.message : null;
  const doc = current?.doc ?? meta;
  const isMarkdown = current?.doc.mime === 'text/markdown';
  const isText = current?.text !== undefined;
  const isImage = Boolean(current?.doc.mime.startsWith('image/') && current.dataUrl);
  const canDiff = isText && current!.versions.length > 0;
  const mode: DocsViewMode = view.mode === 'diff' && canDiff ? 'diff' : isText && (!isMarkdown || view.mode === 'raw') ? 'raw' : 'render';
  const commentsReplaceDoc = view.commentsOpen && !commentColumn;

  const docPath = doc?.path ?? selectedPath;
  const docComments = useMemo(() => comments.filter((c) => samePath(c.docPath, docPath)), [comments, docPath]);
  const openCommentCount = docComments.filter((c) => c.status === 'open').length;
  const commentLabel = openCommentCount > 0 ? `评论 ${openCommentCount}` : '评论';

  useEffect(() => {
    if (!activeAnchor || commentsReplaceDoc || mode !== 'render' || !isMarkdown) return;
    const container = viewportRef.current;
    if (!container) return;
    const frame = requestAnimationFrame(() => {
      const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'));
      const hit = headings[matchHeadingAnchor(headings.map((el) => el.textContent ?? ''), activeAnchor)];
      if (hit) {
        hit.scrollIntoView({ behavior: 'smooth', block: 'start' });
        hit.classList.add('ws-doc-anchor-flash');
        window.setTimeout(() => hit.classList.remove('ws-doc-anchor-flash'), 1_800);
      }
      setActiveAnchor(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeAnchor, commentsReplaceDoc, mode, isMarkdown, current?.text]);

  const diff = useMemo(() => {
    if (mode !== 'diff' || current?.text === undefined) return null;
    const base = current.versions.find((v) => v.version === baseVersion) ?? current.versions.at(-1)!;
    const rows = docDiffRows(base.text, current.text);
    const count = (kind: 'add' | 'del') => rows.filter((row) => row.kind === kind).length;
    return { base: base.version, rows, added: count('add'), removed: count('del') };
  }, [mode, current, baseVersion]);

  const viewportHidden = (commentsReplaceDoc && !error) || diff !== null;
  // The diff covers this pane, which keeps showing the preview (or the source of a plain text file) underneath.
  const pane = isText && (!isMarkdown || mode === 'raw') ? 'raw' : 'render';
  // Scroll anchoring stays on so text added above does not move the reader, but it also shifts the
  // offset when the pane is hidden or its content swapped; put back the last position seen instead.
  const readingPosRef = useRef({ path: docPath, render: 0, raw: 0 });
  if (readingPosRef.current.path !== docPath) readingPosRef.current = { path: docPath, render: 0, raw: 0 };
  useLayoutEffect(() => {
    if (!viewportHidden && viewportRef.current) viewportRef.current.scrollTop = readingPosRef.current[pane];
  }, [viewportHidden, pane]);
  const handleOpenLocal = async () => {
    if (!current?.localPath) return;
    const res = await window.vibeMeet?.shellPty?.openLink?.({ target: current.localPath });
    if (res && !res.ok) onNotify?.(res.error || '无法打开本地文件');
  };

  const handleCopyPath = async () => {
    const target = current?.localPath ?? docPath;
    if (!target) return;
    await window.vibeMeet?.writeClipboardText?.(target);
    onNotify?.('路径已复制');
  };

  const handleExport = () => {
    if (!current) return;
    const blobUrl = !current.dataUrl && current.text !== undefined
      ? URL.createObjectURL(new Blob([current.text], { type: current.doc.mime }))
      : null;
    const href = current.dataUrl ?? blobUrl;
    if (!href) {
      void handleOpenLocal();
      return;
    }
    const a = document.createElement('a');
    a.href = href;
    a.download = current.doc.path.split('/').pop() || 'document';
    a.click();
    if (blobUrl) window.setTimeout(() => URL.revokeObjectURL(blobUrl), 5_000);
  };

  if (docs.length === 0 && !selectedPath && !requestedDoc) {
    return (
      <div className="ws-docs-empty">
        <FolderOpen size={24} aria-hidden />
        <h3>还没有共享文档</h3>
        <p>协调者和子 Agent 用 <code>SpaceDoc</code> 发布的方案、报告、截图和附件会集中在这里。</p>
      </div>
    );
  }

  type ScreenView = DocsViewMode | 'comments';
  const viewOptions: SegmentedOption<ScreenView>[] = [
    ...(isMarkdown || !isText ? [{ value: 'render' as const, label: '预览' }] : []),
    ...(isText ? [{ value: 'raw' as const, label: '源码' }] : []),
    ...(canDiff ? [{ value: 'diff' as const, label: '差异' }] : []),
    ...(commentColumn ? [] : [{ value: 'comments' as const, label: commentLabel }]),
  ];
  const chooseView = (next: ScreenView) => {
    if (next === 'comments') docsViewStore.update(workstreamId, { commentsOpen: true });
    else docsViewStore.update(workstreamId, { mode: next, ...(commentColumn ? {} : { commentsOpen: false }) });
  };
  const name = docPath?.split('/').pop() ?? '';

  const documentBody = () => {
    if (error) {
      return (
        <div className="ws-docs-state">
          <p>{error}</p>
          {!split && <Button size="sm" variant="outline" onClick={() => openDoc(null)}>返回列表</Button>}
        </div>
      );
    }
    if (!current) return <div className="ws-docs-state is-loading"><LoadingSpinner size={16} label="正在打开文档" /></div>;
    if (pane === 'raw') return <pre className="ws-docs-raw">{current.text}</pre>;
    if (isMarkdown) return <div className="ws-docs-markdown"><SessionMarkdown text={current.text ?? ''} variant="prose" /></div>;
    if (isImage) {
      return (
        <img
          className="ws-docs-image"
          src={current.dataUrl}
          alt={current.doc.path}
          style={zoom === 1 ? undefined : { width: `${Math.round(zoom * 100)}%`, maxWidth: 'none' }}
        />
      );
    }
    return (
      <div className="ws-docs-state">
        <FileArchive size={24} aria-hidden />
        <p>这种文件不能在这里预览。</p>
        <dl className="ws-td-props">
          <div><dt>类型</dt><dd>{current.doc.mime}</dd></div>
          <div><dt>大小</dt><dd className="swarm-tnum">{formatBytes(current.doc.sizeBytes)}</dd></div>
          <div><dt>SHA-256</dt><dd>{current.doc.sha256.slice(0, 16)}…</dd></div>
          <div><dt>更新时间</dt><dd className="swarm-tnum">{new Date(current.doc.updatedAt).toLocaleString()}</dd></div>
        </dl>
        {current.localPath && (
          <Button size="sm" variant="outline" onClick={() => void handleOpenLocal()}><ExternalLink size={12} aria-hidden /> 用默认程序打开</Button>
        )}
      </div>
    );
  };

  return (
    <WorkstreamScopeContext.Provider value={workstreamId}>
      <div className={`ws-docs${split ? ' is-split' : ''}`} ref={rootRef}>
        <WorkstreamDocsList
          workstreamId={workstreamId}
          docs={docs}
          comments={comments}
          tasks={tasks}
          agents={agents}
          activePath={meta?.path ?? null}
          view={view}
          hidden={!split && selectedPath !== null}
          onSelect={openDoc}
          onOpenTask={onOpenTask}
        />

        {selectedPath && (
          <div className="ws-docs-main">
            <header className="ws-docs-toolbar">
              <div className="ws-docs-title">
                {!split && (
                  <Button variant="ghost" size="icon" aria-label="返回文档列表" title="返回文档列表" onClick={() => openDoc(null)}><ArrowLeft size={15} /></Button>
                )}
                <b title={docPath ?? undefined}>{name}</b>
                {commentColumn && (
                  <Button
                    size="sm"
                    variant={view.commentsOpen ? 'secondary' : 'ghost'}
                    aria-pressed={view.commentsOpen}
                    onClick={() => docsViewStore.update(workstreamId, { commentsOpen: !view.commentsOpen })}
                  >
                    <MessageSquare size={13} aria-hidden /> {commentLabel}
                  </Button>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label="文档操作" title="文档操作"><MoreHorizontal size={15} /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem disabled={!current?.localPath} onSelect={() => void handleOpenLocal()}><ExternalLink size={13} /> 用默认程序打开</DropdownMenuItem>
                    <DropdownMenuItem disabled={!current} onSelect={handleExport}><Download size={13} /> 导出副本</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void handleCopyPath()}><Copy size={13} /> 复制路径</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              <div className="ws-docs-subline">
                {viewOptions.length > 1 && !error && (
                  <Segmented<ScreenView>
                    size="sm"
                    aria-label="文档视图"
                    value={commentsReplaceDoc ? 'comments' : mode}
                    options={viewOptions}
                    onValueChange={chooseView}
                  />
                )}
                {doc && (
                  <span
                    className="ws-docs-meta swarm-tnum"
                    title={`${doc.path}\nv${doc.version} · ${formatBytes(doc.sizeBytes)}\n${formatSpaceActorLabel(doc.updatedByAgentId, agents)} 更新于 ${new Date(doc.updatedAt).toLocaleString()}`}
                  >
                    v{doc.version} · {formatSpaceActorLabel(doc.updatedByAgentId, agents)} · {formatCompactRelativeTime(doc.updatedAt)}
                  </span>
                )}
                {isImage && !commentsReplaceDoc && (
                  <span className="ws-docs-zoom">
                    <button type="button" className="swarm-mini-btn" aria-label="缩小" onClick={() => setZoom((z) => Math.max(0.25, z - 0.25))}><ZoomOut size={11} /></button>
                    <button type="button" className="swarm-mini-btn swarm-tnum" aria-label="恢复原始缩放" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
                    <button type="button" className="swarm-mini-btn" aria-label="放大" onClick={() => setZoom((z) => Math.min(3, z + 0.25))}><ZoomIn size={11} /></button>
                  </span>
                )}
              </div>
            </header>

            {update && current && !commentsReplaceDoc && (
              <div className="ws-docs-update" role="status">
                <span>{formatSpaceActorLabel(update.by, agents)} 更新到了 v{update.to}</span>
                {current.versions.some((v) => v.version === update.from) && (
                  <button
                    type="button"
                    className="ws-text-btn"
                    onClick={() => {
                      setBaseVersion(update.from);
                      setUpdate(null);
                      chooseView('diff');
                    }}
                  >
                    查看改动
                  </button>
                )}
                <span className="swarm-spacer" />
                <button type="button" className="ws-docs-update-close" aria-label="关闭更新提示" onClick={() => setUpdate(null)}><X size={12} /></button>
              </div>
            )}

            <div className="ws-docs-content">
              {diff && (
                <div className="ws-docs-diff" hidden={commentsReplaceDoc}>
                  <UnifiedDiffView
                    key={docPath}
                    rows={diff.rows}
                    path={docPath}
                    layout="fill"
                    appearance={appearance}
                    ariaLabel={`${name} 的版本差异`}
                    header={(
                      <div className="udiff-stats">
                        <SelectBox size="sm" aria-label="对比哪个旧版本" value={diff.base} onChange={(e) => setBaseVersion(Number(e.target.value))}>
                          {[...current!.versions].reverse().map((v) => (
                            <option key={v.version} value={v.version}>{`v${v.version} → v${current!.doc.version}`}</option>
                          ))}
                        </SelectBox>
                        <span className="is-add">+{diff.added}</span>
                        <span className="is-del">−{diff.removed}</span>
                      </div>
                    )}
                    footer={diff.rows.length === 0 ? <p className="udiff-note">这两个版本内容相同。</p> : null}
                  />
                </div>
              )}
              {/* Stays mounted under the diff and the comments so the reader comes back to the same place. */}
              <div
                className="ws-docs-viewport"
                key={`${pane}:${docPath}`}
                ref={viewportRef}
                hidden={viewportHidden}
                onScroll={(e) => { if (!viewportHidden) readingPosRef.current[pane] = e.currentTarget.scrollTop; }}
              >
                {documentBody()}
              </div>
              {view.commentsOpen && docPath && !error && (
                <WorkstreamDocComments
                  key={`comments:${docPath}`}
                  workstreamId={workstreamId}
                  path={docPath}
                  comments={docComments}
                  view={view}
                  readOnly={readOnly}
                  onNotify={onNotify}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </WorkstreamScopeContext.Provider>
  );
}
