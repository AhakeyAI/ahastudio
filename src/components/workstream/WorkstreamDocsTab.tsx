import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileArchive,
  FileImage,
  FileText,
  FolderOpen,
  GitCompare,
  MessageSquare,
  Send,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { workstreamClient, WorkstreamScopeContext } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  buildDocTreeGroups,
  computeSimpleLineDiff,
  formatSpaceActorLabel,
  matchHeadingAnchor,
  resolveInitialDocPath,
} from '../../lib/workstream-panel-model';
import { TASK_STATUS_LABELS, TASK_STATUS_TONES } from '../../lib/workstream-ui-model';
import type { SharedDocComment, SharedSpaceDocument, WorkstreamAgentView, WorkstreamTask } from '../../types';
import { SessionMarkdown } from '../agent-session/SessionMarkdown';

interface LoadedDoc {
  doc: SharedSpaceDocument;
  text?: string;
  dataUrl?: string;
  localPath?: string | null;
  versions?: Array<{ version: number; text: string }>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function docIcon(mime: string) {
  if (mime.startsWith('image/')) return <FileImage size={13} />;
  if (mime === 'application/zip' || mime === 'application/pdf') return <FileArchive size={13} />;
  return <FileText size={13} />;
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
  initialSelectedPath,
  onSelectPath,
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
  /** Remembered selection for this Workstream across tab switches. */
  initialSelectedPath?: string | null;
  onSelectPath?: (path: string | null) => void;
  onOpenTask?: (taskId: string) => void;
  onNotify?: (message: string) => void;
}) {
  const groups = useMemo(() => buildDocTreeGroups(docs, comments, tasks), [docs, comments, tasks]);
  const [selectedPath, setSelectedPath] = useState<string | null>(() =>
    resolveInitialDocPath({ requestedPath: requestedDoc?.path, rememberedPath: initialSelectedPath, docs }),
  );
  const [activeAnchor, setActiveAnchor] = useState<string | null>(() => requestedDoc?.heading ?? null);
  const [loaded, setLoaded] = useState<LoadedDoc | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<'render' | 'raw' | 'diff'>('render');
  const [diffBaseVersion, setDiffBaseVersion] = useState<number | null>(null);
  const [zoom, setZoom] = useState(1);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [commentAnchor, setCommentAnchor] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [dispatchingId, setDispatchingId] = useState<string | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const pendingExternalPathRef = useRef<string | null>(requestedDoc?.path ?? null);
  const onSelectPathRef = useRef(onSelectPath);
  onSelectPathRef.current = onSelectPath;

  // Follow external `document://path#heading` navigation requests and immediately mark consumed.
  useEffect(() => {
    if (!requestedDoc?.path) return;
    pendingExternalPathRef.current = requestedDoc.path;
    setSelectedPath(requestedDoc.path);
    setActiveAnchor(requestedDoc.heading ?? null);
    setPreviewMode('render');
    onConsumeRequestedDoc?.(requestedDoc.nonce);
  }, [requestedDoc?.nonce, onConsumeRequestedDoc]);

  useEffect(() => {
    onSelectPathRef.current?.(selectedPath);
  }, [selectedPath]);

  // Keep a valid document selected when switching Workstreams or adding first doc,
  // without clobbering an explicit external `document://` target before docs refresh.
  useEffect(() => {
    if (selectedPath && docs.some((d) => d.path.toLowerCase() === selectedPath.toLowerCase())) {
      if (pendingExternalPathRef.current?.toLowerCase() === selectedPath.toLowerCase()) {
        pendingExternalPathRef.current = null;
      }
      return;
    }
    if (
      selectedPath &&
      pendingExternalPathRef.current &&
      selectedPath.toLowerCase() === pendingExternalPathRef.current.toLowerCase()
    ) {
      return;
    }
    setSelectedPath(docs[0]?.path ?? null);
  }, [docs, selectedPath]);

  const currentDocMeta = useMemo(
    () => (selectedPath ? docs.find((d) => d.path.toLowerCase() === selectedPath.toLowerCase()) ?? null : null),
    [docs, selectedPath],
  );

  const loadSelected = useCallback(async (path: string) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getWorkstreamTransport().readDoc({ workstreamId, path });
      if (loadSeqRef.current !== seq) return;
      if (!res.ok) {
        setLoaded(null);
        setLoadError(res.error);
        return;
      }
      setLoaded({
        doc: res.doc,
        text: res.text,
        dataUrl: res.dataUrl,
        localPath: res.localPath,
        versions: res.versions,
      });
      if (res.text !== undefined && res.doc.mime !== 'text/markdown') {
        setPreviewMode((mode) => (mode === 'render' ? 'raw' : mode));
      }
      setDiffBaseVersion((prev) => {
        if (prev && res.versions?.some((v) => v.version === prev)) return prev;
        return res.versions?.at(-1)?.version ?? null;
      });
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [workstreamId]);

  useEffect(() => {
    if (!selectedPath) {
      loadSeqRef.current += 1;
      setLoaded(null);
      setLoadError(null);
      setLoading(false);
      return;
    }
    setZoom(1);
    void loadSelected(selectedPath);
  }, [selectedPath, currentDocMeta?.version, loadSelected]);

  // Smoothly scroll to `#heading` anchor once the target Markdown document actually finishes loading.
  useEffect(() => {
    if (!activeAnchor || loading || previewMode !== 'render' || !loaded?.text) return;
    if (!selectedPath || loaded.doc.path.toLowerCase() !== selectedPath.toLowerCase()) return;
    const container = previewRef.current;
    if (!container) return;
    const frame = requestAnimationFrame(() => {
      const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'));
      const idx = matchHeadingAnchor(headings.map((el) => el.textContent ?? ''), activeAnchor);
      if (idx >= 0) {
        const el = headings[idx]!;
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('ws-doc-anchor-flash');
        window.setTimeout(() => el.classList.remove('ws-doc-anchor-flash'), 1_800);
      }
      setActiveAnchor(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeAnchor, loading, previewMode, selectedPath, loaded?.doc.path, loaded?.text]);

  const docComments = useMemo(
    () => (currentDocMeta
      ? comments.filter((c) => c.docPath.toLowerCase() === currentDocMeta.path.toLowerCase())
      : []),
    [comments, currentDocMeta],
  );
  const openComments = useMemo(() => docComments.filter((c) => c.status === 'open'), [docComments]);
  const resolvedComments = useMemo(() => docComments.filter((c) => c.status === 'resolved'), [docComments]);

  const diffLines = useMemo(() => {
    if (previewMode !== 'diff' || loaded?.text === undefined || !loaded.versions?.length) return null;
    const base = loaded.versions.find((v) => v.version === diffBaseVersion) ?? loaded.versions.at(-1)!;
    return { baseVersion: base.version, lines: computeSimpleLineDiff(base.text, loaded.text) };
  }, [previewMode, loaded, diffBaseVersion]);

  const handleAddComment = async (dispatch: boolean) => {
    if (!currentDocMeta || readOnly || commentBusy) return;
    const body = commentBody.trim();
    if (!body) return;
    setCommentBusy(true);
    try {
      const res = await getWorkstreamTransport().addDocComment({
        workstreamId,
        path: currentDocMeta.path,
        body,
        ...(commentAnchor.trim() ? { anchorText: commentAnchor.trim() } : {}),
        dispatch,
      });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      setCommentBody('');
      setCommentAnchor('');
      onNotify?.(dispatch ? '批注已添加并派发给 Orchestrator（P0 唤醒）' : '已添加文档批注');
      void workstreamClient.refreshSpace(workstreamId);
      void workstreamClient.refresh();
    } finally {
      setCommentBusy(false);
    }
  };

  const handleResolveComment = async (commentId: string) => {
    if (readOnly) return;
    const res = await getWorkstreamTransport().resolveDocComment({ workstreamId, commentId });
    if (!res.ok) onNotify?.(res.error);
    else {
      onNotify?.('已标记评论为已解决');
      void workstreamClient.refreshSpace(workstreamId);
      void workstreamClient.refresh();
    }
  };

  const handleDispatchComments = async (commentId?: string) => {
    if (!currentDocMeta || readOnly || dispatchingId) return;
    setDispatchingId(commentId ?? '__all__');
    try {
      const res = await getWorkstreamTransport().dispatchDocComment({
        workstreamId,
        path: currentDocMeta.path,
        ...(commentId ? { commentId } : {}),
      });
      if (!res.ok) onNotify?.(res.error);
      else onNotify?.(`已派发 ${res.dispatched} 条评论给 Orchestrator（P0 唤醒）`);
    } finally {
      setDispatchingId(null);
    }
  };

  const handleOpenLocal = async () => {
    if (!loaded?.localPath) return;
    const res = await window.vibeMeet?.shellPty?.openLink?.({ target: loaded.localPath });
    if (res && !res.ok) onNotify?.(res.error || '无法打开本地文件');
  };

  const handleCopyPath = async () => {
    const target = loaded?.localPath ?? currentDocMeta?.path;
    if (!target) return;
    await window.vibeMeet?.writeClipboardText?.(target);
    onNotify?.('已复制文档路径');
  };

  const handleExport = () => {
    if (!loaded) return;
    const filename = loaded.doc.path.split('/').pop() || 'document';
    let href: string | null = null;
    let revoke = false;
    if (loaded.dataUrl) {
      href = loaded.dataUrl;
    } else if (loaded.text !== undefined) {
      href = URL.createObjectURL(new Blob([loaded.text], { type: loaded.doc.mime }));
      revoke = true;
    }
    if (!href) {
      handleOpenLocal();
      return;
    }
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    a.click();
    if (revoke) {
      const blobUrl = href;
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 5_000);
    }
  };

  if (docs.length === 0) {
    return (
      <div className="ws-docs-empty">
        <FolderOpen size={24} />
        <h3>共享文件空间为空</h3>
        <p>Orchestrator 或子 Agent 通过 <code>SpaceDoc</code> 发布的方案、报告、截图与溢出附件都会统一沉淀在这里。</p>
      </div>
    );
  }

  const isMarkdown = loaded?.doc.mime === 'text/markdown';
  const isText = loaded?.text !== undefined;
  const isImage = Boolean(loaded?.doc.mime.startsWith('image/') && loaded.dataUrl);
  const hasVersions = Boolean(loaded?.versions && loaded.versions.length > 0);

  return (
    <WorkstreamScopeContext.Provider value={workstreamId}>
      <div className="ws-docs">
        {/* Light directory tree */}
        <aside className="ws-docs-tree" aria-label="共享文档目录">
          {groups.map((group) => (
            <div key={group.key} className="ws-docs-group">
              <div className="ws-docs-group-head">
                <FolderOpen size={12} />
                <span title={group.taskTitle ? `${group.label} · ${group.taskTitle}` : group.label}>{group.label}</span>
                {group.taskId && group.taskStatus && (
                  <button
                    type="button"
                    className={`ws-status ws-tone-${TASK_STATUS_TONES[group.taskStatus]} ws-docs-task-pill`}
                    onClick={() => onOpenTask?.(group.taskId!)}
                    title={group.taskTitle ?? group.taskId}
                  >
                    <span className="ws-dot" aria-hidden="true" />
                    {TASK_STATUS_LABELS[group.taskStatus]}
                  </button>
                )}
              </div>
              <ul className="ws-docs-list">
                {group.items.map((item) => {
                  const active = currentDocMeta?.path === item.doc.path;
                  const updater = formatSpaceActorLabel(item.doc.updatedByAgentId, agents);
                  return (
                    <li key={item.doc.id}>
                      <button
                        type="button"
                        className={`ws-docs-item${active ? ' is-active' : ''}`}
                        onClick={() => {
                          pendingExternalPathRef.current = null;
                          setActiveAnchor(null);
                          setSelectedPath(item.doc.path);
                          setPreviewMode('render');
                        }}
                        title={`${item.doc.path} · v${item.doc.version} · 更新者 ${updater}`}
                      >
                        <span className="ws-docs-item-icon">{docIcon(item.doc.mime)}</span>
                        <span className="ws-docs-item-body">
                          <span className="ws-docs-item-top">
                            <span className="ws-docs-item-name">{item.name}</span>
                          </span>
                          <span className="ws-docs-item-meta">
                            <span className="swarm-chip swarm-tnum">v{item.doc.version}</span>
                            <span className="ws-docs-item-updater">{updater}</span>
                            {item.openComments > 0 && (
                              <span className="swarm-chip is-warn swarm-tnum" title={`${item.openComments} 条未解决评论`}>
                                <MessageSquare size={9} /> {item.openComments}
                              </span>
                            )}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </aside>

        {/* Main previewer + comment drawer */}
        <div className="ws-docs-main">
          {currentDocMeta && (
            <header className="ws-docs-toolbar">
              <div className="ws-docs-meta">
                <b title={currentDocMeta.path}>{currentDocMeta.path}</b>
                <span className="swarm-muted swarm-tnum">
                  v{currentDocMeta.version} · {formatBytes(currentDocMeta.sizeBytes)} · 更新者 {formatSpaceActorLabel(currentDocMeta.updatedByAgentId, agents)}
                </span>
              </div>
              <div className="ws-docs-actions">
                {isText && (
                  <div className="swarm-segmented" role="tablist" aria-label="文档预览模式">
                    {isMarkdown && (
                      <button type="button" role="tab" aria-selected={previewMode === 'render'} className={previewMode === 'render' ? 'is-active' : ''} onClick={() => setPreviewMode('render')}>
                        预览
                      </button>
                    )}
                    <button type="button" role="tab" aria-selected={previewMode === 'raw'} className={previewMode === 'raw' ? 'is-active' : ''} onClick={() => setPreviewMode('raw')}>
                      <Code2 size={11} /> 源码
                    </button>
                    {hasVersions && (
                      <button type="button" role="tab" aria-selected={previewMode === 'diff'} className={previewMode === 'diff' ? 'is-active' : ''} onClick={() => setPreviewMode('diff')}>
                        <GitCompare size={11} /> Diff
                      </button>
                    )}
                  </div>
                )}
                {isImage && (
                  <div className="ws-docs-zoom">
                    <button type="button" className="swarm-mini-btn" aria-label="缩小" onClick={() => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}><ZoomOut size={11} /></button>
                    <button type="button" className="swarm-mini-btn swarm-tnum" onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
                    <button type="button" className="swarm-mini-btn" aria-label="放大" onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}><ZoomIn size={11} /></button>
                  </div>
                )}
                <button
                  type="button"
                  className={`swarm-mini-btn${commentsOpen ? ' is-active' : ''}`}
                  aria-expanded={commentsOpen}
                  onClick={() => setCommentsOpen((v) => !v)}
                >
                  <MessageSquare size={11} /> 评论 {openComments.length > 0 ? `(${openComments.length})` : docComments.length > 0 ? `(${docComments.length})` : ''}
                </button>
                {loaded?.localPath && (
                  <button type="button" className="swarm-mini-btn" onClick={handleOpenLocal} title="用系统默认程序打开">
                    <ExternalLink size={11} /> 打开
                  </button>
                )}
                <button type="button" className="swarm-mini-btn" onClick={handleExport} title="导出文件">
                  <Download size={11} />
                </button>
              </div>
            </header>
          )}

          <div className="ws-docs-viewport" ref={previewRef}>
            {loading && <div className="swarm-empty">正在读取文档…</div>}
            {!loading && loadError && <div className="swarm-banner">{loadError}</div>}
            {!loading && !loadError && loaded && (
              <>
                {isText && previewMode === 'diff' && diffLines ? (
                  <div className="ws-docs-diff-wrap">
                    <div className="ws-docs-diff-bar">
                      <span>对比历史版本：</span>
                      <select
                        aria-label="选择历史版本"
                        value={diffLines.baseVersion}
                        onChange={(e) => setDiffBaseVersion(Number(e.target.value))}
                      >
                        {loaded.versions!.map((v) => (
                          <option key={v.version} value={v.version}>v{v.version} → 当前 v{loaded.doc.version}</option>
                        ))}
                      </select>
                    </div>
                    <pre className="swarm-diff-body ws-docs-diff-pre">
                      {diffLines.lines.map((line, i) => (
                        <span key={i} className={line.kind === 'add' ? 'is-add' : line.kind === 'del' ? 'is-del' : ''}>
                          {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '} {line.text}{'\n'}
                        </span>
                      ))}
                    </pre>
                  </div>
                ) : isMarkdown && previewMode === 'render' ? (
                  <div className="ws-docs-markdown">
                    <SessionMarkdown text={loaded.text ?? ''} variant="prose" />
                  </div>
                ) : isText ? (
                  <pre className="ws-docs-raw">{loaded.text}</pre>
                ) : isImage ? (
                  <div className="ws-docs-image-stage">
                    <img
                      src={loaded.dataUrl}
                      alt={loaded.doc.path}
                      style={zoom === 1 ? undefined : { width: `${Math.round(zoom * 100)}%`, maxWidth: zoom > 1 ? 'none' : '100%' }}
                    />
                  </div>
                ) : (
                  <div className="ws-docs-binary-card">
                    <FileArchive size={28} />
                    <h4>{loaded.doc.path}</h4>
                    <dl className="ws-td-props">
                      <div><dt>类型</dt><dd><code>{loaded.doc.mime}</code></dd></div>
                      <div><dt>大小</dt><dd className="swarm-tnum">{formatBytes(loaded.doc.sizeBytes)}</dd></div>
                      <div><dt>版本</dt><dd className="swarm-tnum">v{loaded.doc.version}</dd></div>
                      <div><dt>SHA-256</dt><dd><code>{loaded.doc.sha256.slice(0, 16)}…</code></dd></div>
                      <div><dt>更新者</dt><dd>{formatSpaceActorLabel(loaded.doc.updatedByAgentId, agents)}</dd></div>
                      <div><dt>更新时间</dt><dd className="swarm-tnum">{new Date(loaded.doc.updatedAt).toLocaleString()}</dd></div>
                    </dl>
                    <div className="ws-docs-binary-actions">
                      {loaded.localPath && (
                        <button type="button" className="swarm-btn is-primary" onClick={handleOpenLocal}>
                          <ExternalLink size={12} /> 在本地打开
                        </button>
                      )}
                      <button type="button" className="swarm-btn" onClick={handleExport}>
                        <Download size={12} /> 导出副本
                      </button>
                      <button type="button" className="swarm-btn" onClick={() => void handleCopyPath()}>
                        <Copy size={12} /> 复制路径
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Comment drawer */}
          {commentsOpen && currentDocMeta && (
            <section className="ws-docs-comments" aria-label="文档评论">
              <header className="ws-docs-comments-head">
                <b>文档评论（未解决 {openComments.length} / 共 {docComments.length}）</b>
                <span className="swarm-spacer" />
                {openComments.length > 0 && (
                  <button
                    type="button"
                    className="swarm-btn is-primary"
                    disabled={readOnly || dispatchingId !== null}
                    onClick={() => void handleDispatchComments()}
                    title="触发 P0 高优先级唤醒，让 Orchestrator 处理当前文档全部未解决评论"
                  >
                    <Send size={11} /> {dispatchingId === '__all__' ? '派发中…' : '派发给 Orchestrator 处理评论'}
                  </button>
                )}
              </header>

              <div className="ws-docs-comment-list">
                {docComments.length === 0 && <p className="swarm-muted ws-td-hint">还没有批注，可在下方添加。</p>}
                {openComments.map((c) => (
                  <article key={c.id} className="ws-docs-comment">
                    <header>
                      <b>{c.author === 'user' ? '你' : `@${c.author}`}</b>
                      {c.anchorText && <span className="swarm-chip">「{c.anchorText}」</span>}
                      <span className="swarm-spacer" />
                      <span className="swarm-muted swarm-tnum">{new Date(c.createdAt).toLocaleString()}</span>
                    </header>
                    <p>{c.body}</p>
                    <footer>
                      <button
                        type="button"
                        className="swarm-mini-btn"
                        disabled={readOnly}
                        onClick={() => void handleResolveComment(c.id)}
                      >
                        <Check size={11} /> 标记已解决
                      </button>
                      <button
                        type="button"
                        className="swarm-mini-btn"
                        disabled={readOnly || dispatchingId !== null}
                        onClick={() => void handleDispatchComments(c.id)}
                      >
                        <Send size={11} /> 派发给 Orchestrator
                      </button>
                    </footer>
                  </article>
                ))}
                {resolvedComments.length > 0 && (
                  <details className="ws-docs-resolved">
                    <summary className="swarm-muted">已解决评论 ({resolvedComments.length})</summary>
                    {resolvedComments.map((c) => (
                      <article key={c.id} className="ws-docs-comment is-resolved">
                        <header>
                          <b>{c.author === 'user' ? '你' : `@${c.author}`}</b>
                          {c.anchorText && <span className="swarm-chip">「{c.anchorText}」</span>}
                          <span className="swarm-spacer" />
                          <span className="swarm-chip is-auto">已解决</span>
                        </header>
                        <p>{c.body}</p>
                      </article>
                    ))}
                  </details>
                )}
              </div>

              <div className="ws-docs-comment-form">
                <input
                  value={commentAnchor}
                  disabled={readOnly}
                  placeholder="可选：引用段落或标题锚点"
                  onChange={(e) => setCommentAnchor(e.target.value)}
                />
                <textarea
                  rows={2}
                  value={commentBody}
                  disabled={readOnly}
                  placeholder={readOnly ? '当前快照只读，不能添加批注' : '输入文档批注或修改建议…'}
                  onChange={(e) => setCommentBody(e.target.value)}
                />
                <div className="ws-docs-comment-form-actions">
                  <span className="swarm-spacer" />
                  <button
                    type="button"
                    className="swarm-btn"
                    disabled={readOnly || commentBusy || !commentBody.trim()}
                    onClick={() => void handleAddComment(false)}
                  >
                    仅保存批注
                  </button>
                  <button
                    type="button"
                    className="swarm-btn is-primary"
                    disabled={readOnly || commentBusy || !commentBody.trim()}
                    onClick={() => void handleAddComment(true)}
                  >
                    <Send size={11} /> 添加并派发给 Orchestrator
                  </button>
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </WorkstreamScopeContext.Provider>
  );
}
