// Palette layout adapted from Orca 9632b2a32d1, browser-pane/annotate/palette/{MarkupPaletteTools,palette-placement}.
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import {
  ArrowUpRight,
  GripVertical,
  Crosshair,
  MessageSquarePlus,
  PenTool,
  Ellipsis,
  Check,
  Circle,
  Copy,
  Crop as CropIcon,
  Download,
  Eraser,
  Globe,
  Highlighter,
  ImagePlus,
  Pencil,
  Redo2,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import type { BrowserShot } from '../../types';
import { agentSessionClient } from '../../lib/agent-session-client';
import { isSessionWritable, pickDefaultTarget, type AgentPromptTarget } from '../../lib/agent-prompt-targets';
import { composerTargets } from '../../lib/composer-targets';
import { webImageDrafts } from '../../lib/web-image-drafts';
import { useMarkupEditor } from '../../lib/markup/useMarkupEditor';
import {
  MARKUP_COLORS,
  MARKUP_WIDTHS,
  MARKUP_FONT_SIZES,
  type MarkupTool,
  type MarkupPoint,
} from '../../lib/markup/markup-drawing-model';
import { composeMarkupDataUrl, type MarkupComposeResult } from '../../lib/markup/markup-screenshot-compose';
import { cropFromDrag, type Crop } from '../../lib/markup/crop';
import { Modal } from '../Modal';

const tools = [
  ['pen', '画笔', Pencil],
  ['highlight', '荧光笔', Highlighter],
  ['arrow', '箭头', ArrowUpRight],
  ['rect', '矩形', Square],
  ['ellipse', '椭圆', Circle],
  ['text', '文字', Type],
  ['eraser', '橡皮擦', Eraser],
] as const;
const colors = ['红色', '橙色', '黄色', '绿色', '蓝色', '黑色', '白色'];
const MAX_BYTES = 10 * 1024 * 1024;
type Props = {
  shot: BrowserShot;
  targets: readonly AgentPromptTarget[];
  onClose: () => void;
  onDraft: (t: AgentPromptTarget) => void;
  canvasLabel?: string;
  onSwitch?: (tool: 'g' | 'a', keep: boolean) => void;
  inline?: boolean;
  paused?: boolean;
};

export default function MarkupEditor({
  shot,
  targets,
  onClose,
  onDraft,
  canvasLabel,
  onSwitch,
  inline = false,
  paused = false,
}: Props) {
  const [options, setOptions] = useState(false);
  const [moreTools, showMore] = useState(false);
  const [seeThrough, fade] = useState(false);
  const [position, place] = useState({ x: 0.5, y: 1 });
  const grip = useRef<{ x: number; y: number }>();
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (inline && !paused) panel.current?.focus({ preventScroll: true });
  }, [inline, paused]);
  const [busy, setBusy] = useState(false);
  const [crop, setCrop] = useState<Crop | null>(null);
  const [cropping, setCropping] = useState(false);
  const [selection, setSelection] = useState<Crop | null>(null);
  const start = useRef<{ id: number; point: MarkupPoint } | null>(null);
  const [result, setResult] = useState<MarkupComposeResult>();
  const [note, setNote] = useState('');
  const [status, message] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [chosen, choose] = useState(() => pickDefaultTarget(targets)?.key ?? '');
  const [deliveryId] = useState(() => crypto.randomUUID());
  const locked = useRef(false);
  const currentTarget = targets.find((t) => t.key === chosen);
  const session =
    currentTarget?.kind === 'session'
      ? agentSessionClient.getOverview().find((s) => s.id === currentTarget.sessionId)
      : undefined;
  const supported = !!session?.capabilities?.images;
  const host = new URL(shot.source).host;
  const editor = useMarkupEditor(paused || busy || !!result || cropping || confirm);
  const { tool, shapes, pendingText } = editor;
  const box = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const [scale, setScale] = useState(1);
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const el = box.current!;
    const measure = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      setScale(
        Math.min(
          1.25,
          Math.max(1, el.clientWidth - (inline ? 0 : 44)) / shot.width,
          Math.max(1, el.clientHeight - (inline ? 0 : 44)) / shot.height,
        ),
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [shot]);
  const dirty = !!(shapes.length || note.trim() || crop || pendingText);
  const switchMode = (next: 'g' | 'a') => {
    if (!onSwitch || busy) return;
    setOptions(false);
    showMore(false);
    fade(false);
    onSwitch(next, dirty || editor.canRedo);
  };
  const cancel = () => {
    if (!busy) {
      if (dirty) setConfirm(true);
      else onClose();
    }
  };
  const cropBox = selection ?? crop;
  const point = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) * shot.width) / rect.width,
      y: ((e.clientY - rect.top) * shot.height) / rect.height,
    };
  };
  function switchTool(t: MarkupTool) {
    setCropping(false);
    editor.setTool(t);
    message('');
  }
  async function render(mode: 'copy-image' | 'save-image' | 'preview') {
    if (locked.current || !image.current || !ready) return;
    locked.current = true;
    setBusy(true);
    message('');
    try {
      const data =
        result ??
        (await composeMarkupDataUrl({
          image: image.current,
          displayCssWidth: shot.width,
          displayCssHeight: shot.height,
          outputScale: shot.dpr,
          shapes,
          ...(crop ? { crop } : {}),
          maxBytes: MAX_BYTES,
          maxPixels: 16_000_000,
        }));
      if (data.byteLength > MAX_BYTES || !data.byteLength || !data.dataUrl.startsWith('data:image/png;base64,'))
        throw Error('图片过大，请缩小裁剪区域');
      if (mode === 'preview') {
        setResult(data);
        return;
      }
      const res = await window.vibeMeet!.browser!.command({ id: deliveryId, action: mode, png: data.dataUrl });
      if (!res.ok) throw Error(res.error);
      if (!res.cancelled) message(mode === 'copy-image' ? '已复制 PNG 图片' : '图片已保存');
    } catch (e) {
      message(e instanceof Error ? e.message : '导出失败，请重试');
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  async function add() {
    if (!currentTarget || !result || locked.current) return;
    locked.current = true;
    try {
      if (currentTarget.kind === 'pty') {
        setBusy(true);
        const text = note.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
        const res = await window.vibeMeet?.agent?.sendPrompt({
          ptyId: currentTarget.ptyId,
          prompt: text,
          submit: false,
        });
        if (!res?.ok) throw Error(res?.error ?? '终端不可用');
        onDraft(currentTarget);
        return;
      }
      const id = currentTarget.sessionId;
      const live = agentSessionClient.getOverview().find((s) => s.id === id);
      if (!isSessionWritable(live) || (currentTarget.windowId && !session)) throw Error('目标已不可用，请重新选择');
      if (supported) {
        if (!live?.capabilities?.images) throw Error('当前会话不再支持图片');
        webImageDrafts.append(id, [
          {
            id: deliveryId,
            sessionId: id,
            source: shot.source,
            capturedAt: shot.capturedAt,
            dataUrl: result.dataUrl,
          },
        ]);
      }
      const text = canvasLabel ? canvasLabel + '\n' + note.trim() : note.trim();
      if (text) composerTargets.deliver(id, text);
      else composerTargets.pulse(id);
      onDraft(currentTarget);
    } catch (e) {
      locked.current = false;
      message(e instanceof Error ? e.message : '添加失败');
    } finally {
      if (currentTarget.kind === 'pty') {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  const size = cropBox ?? shot;
  const text = editor.pendingText;
  const cropMode = () => {
    setSelection(null);
    setCropping(!cropping);
    message('');
  };
  const content = (
    <div
      ref={panel}
      tabIndex={-1}
      className="mk-wrap"
      onKeyUp={(e) => {
        if (e.key === 'Alt') fade(false);
      }}
      onBlur={() => fade(false)}
      onKeyDown={(e) => {
        if (inline) e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (options || moreTools) {
            setOptions(false);
            showMore(false);
          } else if (confirm) setConfirm(false);
          else if (text) editor.cancelPendingText();
          else if (result) {
            setResult(undefined);
            message('');
          } else if (cropping) cropMode();
          else cancel();
        }
        if (
          busy ||
          confirm ||
          result ||
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement
        )
          return;
        const key = e.key.toLowerCase();
        if (key === 'alt') {
          e.preventDefault();
          fade(true);
        }
        if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat && onSwitch && (key === 'g' || key === 'a')) {
          e.preventDefault();
          switchMode(key);
        }
        if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) {
          e.preventDefault();
          e.stopPropagation();
          if (key === 'y' || e.shiftKey) editor.redo();
          else editor.undo();
        }
      }}
    >
      <header>
        <strong>{result ? (canvasLabel ? '确认画布引用' : '确认网页引用') : '截图标注'}</strong>
        <span className="mk-source" title={shot.source}>
          <Globe size={14} />
          {canvasLabel ? canvasLabel.split('(widget:')[0] : host}
        </span>
        <span className="mk-dim">
          {result ? result.width + ' × ' + result.height + ' px' : size.width + ' × ' + size.height}
          {shapes.length ? '  ·  ' + shapes.length + ' 处标注' : ''}
        </span>
        <div className="mk-space" />
        <button disabled={busy || !ready || cropping} onClick={() => void render('copy-image')}>
          <Copy />
          复制
        </button>
        <button disabled={busy || !ready || cropping} onClick={() => void render('save-image')}>
          <Download />
          保存
        </button>
        <button aria-label="关闭标注" title="关闭标注" disabled={busy} onClick={cancel}>
          <X />
        </button>
      </header>
      <div
        className="mk-stage"
        ref={box}
        onPointerDown={(e) => {
          if (!(e.target as Element).closest('.mk-tools')) {
            setOptions(false);
            showMore(false);
          }
        }}
      >
        {!result && (
          <div
            className="mk-tools"
            role="toolbar"
            aria-label="标注工具"
            data-faded={seeThrough}
            data-down={position.y < 0.42}
            style={{
              left: 'calc(' + position.x * 100 + '% + ' + (8 - position.x * 16) + 'px)',
              top: 'calc(' + position.y * 100 + '% + ' + (8 - position.y * 28) + 'px)',
              transform: 'translate(' + -position.x * 100 + '%, ' + -position.y * 100 + '%)',
            }}
          >
            <button
              className="mk-grip"
              aria-label="拖动工具栏"
              title="拖动工具栏 · 双击复位"
              onDoubleClick={() => place({ x: 0.5, y: 1 })}
              onPointerDown={(e) => {
                const b = e.currentTarget.parentElement!.getBoundingClientRect();
                grip.current = { x: e.clientX - b.left, y: e.clientY - b.top };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onLostPointerCapture={() => {
                grip.current = undefined;
              }}
              onPointerMove={(e) => {
                if (!grip.current || !box.current) return;
                const b = box.current.getBoundingClientRect(),
                  bar = e.currentTarget.parentElement!;
                const clamp = (n: number) => Math.max(0, Math.min(1, n));
                const x = clamp(
                  (e.clientX - grip.current.x - b.left - 8) / Math.max(1, b.width - bar.offsetWidth - 16),
                );
                place({
                  x: Math.abs(x - 0.5) < 0.04 ? 0.5 : x,
                  y: clamp((e.clientY - grip.current.y - b.top - 8) / Math.max(1, b.height - bar.offsetHeight - 28)),
                });
              }}
            >
              <GripVertical />
            </button>
            {onSwitch && (
              <>
                <button aria-label="抓取" title="抓取 (G)" onClick={() => switchMode('g')}>
                  <Crosshair />
                  <span>抓取</span>
                </button>
                <button aria-label="注释" title="注释 (A)" onClick={() => switchMode('a')}>
                  <MessageSquarePlus />
                  <span>注释</span>
                </button>
              </>
            )}
            <strong className="mk-active">
              <PenTool />
              <span>绘制</span>
            </strong>
            <i />
            <button title="裁剪区域" aria-label="裁剪区域" aria-pressed={cropping} onClick={cropMode}>
              <CropIcon />
            </button>
            {crop && (
              <button
                onClick={() => {
                  setCrop(null);
                  setCropping(false);
                }}
              >
                取消裁剪
              </button>
            )}
            <i />
            {tools.map(([kind, name, Icon]) => (
              <button
                key={kind}
                className={kind === 'pen' || kind === tool ? 'mk-keep' : 'mk-extra'}
                title={name}
                aria-label={name}
                aria-pressed={!cropping && tool === kind}
                onClick={() => switchTool(kind)}
              >
                <Icon />
              </button>
            ))}
            <i />
            <button
              className="mk-overflow"
              aria-label="更多绘图工具"
              aria-expanded={moreTools}
              onClick={() => {
                showMore(!moreTools);
                setOptions(false);
              }}
            >
              <Ellipsis />
            </button>
            {moreTools && (
              <div className="mk-pop mk-other">
                {tools.map(([kind, name, Icon]) => (
                  <button
                    key={kind}
                    aria-label={name}
                    title={name}
                    onClick={() => {
                      switchTool(kind);
                      showMore(false);
                    }}
                  >
                    <Icon />
                  </button>
                ))}
              </div>
            )}
            <button
              className="mk-color"
              aria-label="颜色和粗细"
              title="颜色和粗细"
              aria-expanded={options}
              onClick={() => {
                setOptions(!options);
                showMore(false);
              }}
            >
              <span style={{ backgroundColor: editor.color }} />
            </button>
            {options && (
              <div className="mk-pop">
                {MARKUP_COLORS.map((color, i) => (
                  <button
                    className="mk-color"
                    key={color}
                    title={colors[i]}
                    aria-label={colors[i]}
                    aria-pressed={editor.color === color}
                    onClick={() => editor.setColor(color)}
                  >
                    <span style={{ backgroundColor: color }} />
                  </button>
                ))}
                <i />
                {tool === 'text' ? (
                  <select
                    aria-label="字号"
                    value={editor.fontSize}
                    onChange={(e) => editor.setFontSize(Number(e.target.value))}
                  >
                    {MARKUP_FONT_SIZES.map((n) => (
                      <option key={n} value={n}>
                        {n} px
                      </option>
                    ))}
                  </select>
                ) : (
                  MARKUP_WIDTHS.map((w) => (
                    <button
                      key={w}
                      title={w + ' px'}
                      aria-label={w + ' px'}
                      aria-pressed={w === editor.width}
                      onClick={() => editor.setWidth(w)}
                    >
                      <span className="mk-weight" style={{ width: w + 2, height: w + 2 }} />
                    </button>
                  ))
                )}
              </div>
            )}
            <i />
            <button title="撤销" aria-label="撤销" disabled={!editor.canUndo} onClick={editor.undo}>
              <Undo2 />
            </button>
            <button title="重做" aria-label="重做" disabled={!editor.canRedo} onClick={editor.redo}>
              <Redo2 />
            </button>
            <button title="清空笔画" aria-label="清空笔画" disabled={!shapes.length} onClick={editor.clear}>
              <Trash2 />
            </button>
          </div>
        )}
        <div
          className="mk-sheet"
          ref={editor.rootRef}
          style={{
            width: shot.width,
            height: shot.height,
            visibility: result ? 'hidden' : 'visible',
            transform: 'translate(-50%, -50%) scale(' + scale + ')',
          }}
        >
          <img
            alt={canvasLabel ? '冻结的画布' : '冻结的网页'}
            draggable={false}
            ref={image}
            src={shot.dataUrl}
            onLoad={() => setReady(true)}
            onError={() => message('截图读取失败，请关闭后重试')}
          />
          <canvas
            aria-label="绘图区域"
            ref={editor.canvasRef}
            style={{ cursor: tool === 'text' ? 'text' : 'crosshair' }}
            onPointerDown={editor.onPointerDown}
            onPointerMove={editor.onPointerMove}
            onPointerUp={editor.onPointerUp}
            onLostPointerCapture={editor.onPointerCancel}
            onPointerCancel={editor.onPointerCancel}
          />
          {text && (
            <input
              className="mk-text"
              aria-label="标注文字"
              ref={editor.textInputRef}
              maxLength={300}
              style={{
                left: text.x,
                top: text.y,
                color: editor.color,
                fontSize: editor.fontSize,
                maxWidth: Math.max(70, shot.width - text.x),
              }}
              onBlur={(e) => editor.commitPendingText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  editor.cancelPendingText();
                }
              }}
            />
          )}
          {cropBox && (
            <div
              className="mk-crop-box"
              style={{ left: cropBox.x, top: cropBox.y, width: cropBox.width, height: cropBox.height }}
            />
          )}
          {cropping && (
            <div
              className="mk-crop"
              aria-label="选择截图区域"
              onPointerDown={(e) => {
                if (e.button !== 0 || start.current) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                start.current = { point: point(e), id: e.pointerId };
              }}
              onPointerMove={(e) => {
                if (start.current?.id === e.pointerId)
                  setSelection(cropFromDrag(start.current.point, point(e), shot.width, shot.height));
              }}
              onPointerCancel={() => {
                setSelection(null);
                start.current = null;
              }}
              onPointerUp={(e) => {
                if (start.current?.id !== e.pointerId) return;
                const next = cropFromDrag(start.current.point, point(e), shot.width, shot.height);
                start.current = null;
                setSelection(null);
                if (next) {
                  setCrop(next);
                  setCropping(false);
                } else message('请拖动选择截图区域');
              }}
            />
          )}
        </div>
        {result && <img className="mk-result" src={result.dataUrl} alt="实际发送图片" />}
      </div>
      <footer>
        {confirm ? (
          <>
            <strong>放弃本次标注和说明？</strong>
            <div className="mk-space" />
            <button onClick={() => setConfirm(false)}>继续编辑</button>
            <button className="mk-danger" onClick={onClose}>
              放弃标注
            </button>
          </>
        ) : result ? (
          <div className="mk-review">
            <div className="mk-row">
              <button
                onClick={() => {
                  setResult(undefined);
                  message('');
                }}
              >
                返回编辑
              </button>
              <label>添加到</label>
              <select aria-label="反馈目标" value={chosen} onChange={(e) => choose(e.target.value)}>
                {!currentTarget && <option value="">请选择可用对话</option>}
                {targets.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.kind === 'pty' ? '终端' : t.role === 'orchestrator' ? '协调者' : t.agentName} · {t.label}
                  </option>
                ))}
              </select>
              <div className="mk-space" />
              <button
                className="mk-primary"
                disabled={busy || !currentTarget || (!supported && !note.trim())}
                onClick={add}
              >
                <ImagePlus />
                {currentTarget?.kind === 'pty' ? '仅粘贴文字到终端' : supported ? '添加到草稿' : '只添加文字'}
              </button>
            </div>
            <textarea
              aria-label="反馈说明"
              placeholder="补充说明，例如：请把框选的按钮右对齐"
              maxLength={8000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <small role="status">
              {status ||
                (!targets.length
                  ? '请先打开一个对话。也可以先复制或保存图片。'
                  : !supported
                    ? currentTarget?.kind === 'pty'
                      ? '只粘贴一行文字，不按回车。图片可以单独复制。'
                      : '目标不接收图片。可单独复制图片并检查文字。'
                    : '仅添加到草稿，不会自动发送。图片不跨重启保留。')}
            </small>
          </div>
        ) : (
          <>
            <span role="status">
              {status ||
                (cropping
                  ? '拖动选择需要保留的区域'
                  : tool === 'text'
                    ? '点击图片添加文字，回车确认'
                    : '画面已冻结，发送前请检查图片中的隐私信息。')}
            </span>
            <div className="mk-space" />
            <button onClick={cancel}>取消</button>
            <button
              className="mk-primary"
              disabled={busy || !ready || cropping}
              onClick={() => void render('preview')}
            >
              <Check />
              预览并添加
            </button>
          </>
        )}
      </footer>
    </div>
  );
  if (inline)
    return (
      <section aria-label="截图标注" className="markup-editor mk-inline" hidden={paused}>
        {content}
      </section>
    );
  return (
    <Modal
      open
      ariaLabel="截图标注"
      closeOnBackdrop={false}
      closeOnEscape={false}
      className="markup-editor"
      backdropClassName="markup-shade"
    >
      {content}
    </Modal>
  );
}
