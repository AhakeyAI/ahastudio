import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowLeft,
  Bug,
  Check,
  Globe,
  ImagePlus,
  SquareMousePointer,
  Trash2,
  X,
  Pencil,
  CircleHelp,
  MessageSquarePlus,
  Copy,
  Camera,
} from 'lucide-react';
import type { BrowserElement, BrowserLayout, BrowserPageState } from '../../types';
import { agentSessionClient } from '../../lib/agent-session-client';
import { isSessionWritable, pickDefaultTarget, type AgentPromptTarget } from '../../lib/agent-prompt-targets';
import { composerTargets } from '../../lib/composer-targets';
import { webImageDrafts } from '../../lib/web-image-drafts';
import {
  elementSelectionKey,
  noteNumbers,
  remapNotes,
  reorderReferences,
  type PageNote,
  elementSummary,
  selectedElementChipLabel,
  toggleSelectedPayload,
  type SelectedElement,
} from '../../lib/browser-selection';
import { Modal } from '../Modal';
import { toast } from '../../lib/toast';
import './feedback.css';

type Tab = BrowserLayout['tabs'][number];
interface Selection {
  annotate: boolean;
  comment: string;
  question: boolean;
  notes: PageNote[];
  editId?: string;
  copying?: { item: BrowserElement; as: 'text' | 'image' };
  tool?: 'copy' | 'image' | 'notes' | 'g' | 'a' | 'd' | 'review' | 'exit' | 'drag';
  instance: number;
  documentId: number;
  request?: string;
  busy: boolean;
  message: string;
  items: SelectedElement[];
  target: string;
  recording: boolean;
  errors: string[];
  attachedErrors: string[];
}
interface Props {
  tab?: Tab;
  page?: BrowserPageState;
  pages: Record<string, BrowserPageState>;
  visible: boolean;
  enabled: boolean;
  targets: readonly AgentPromptTarget[];
  resume: (tool: string) => void;
  draw: () => void;
  menu: () => void;
  onDraft: (t: AgentPromptTarget) => void;
}
const api = () => window.vibeMeet!.browser!;
const matches = (s?: Selection, page?: BrowserPageState) =>
  !!s && !!page && s.instance === page.instance && s.documentId === page.documentId;

export function useElementFeedback({
  tab,
  page,
  pages,
  targets,
  visible,
  enabled,
  onDraft,
  draw,
  menu,
  resume,
}: Props) {
  const [sessions, set] = useState<Record<string, Selection>>({});
  const [scene, setScene] = useState<{ image: string; aspect: number; rects: Map<string, number[]> }>();
  const [review, setReview] = useState('');
  const [enlarged, setEnlarged] = useState('');
  const id = tab?.id ?? '';
  const state = matches(sessions[id], page) ? sessions[id] : undefined;
  const active = !!state?.request;
  const count = state?.items.length ?? 0;
  const locked = useRef(false);
  const pending = useRef(0);
  const [preparing, prepare] = useState(false);
  const closeReview = useCallback(() => {
    if (!locked.current) setReview('');
  }, []);
  const [sending, setSending] = useState(false);
  // Retain frozen choices and their original destination on tab switches. Never rebind a dead target.
  useLayoutEffect(() => {
    set((prev) => {
      const remove = Object.keys(prev).filter((key) => !matches(prev[key], pages[key]) || pages[key]?.error);
      if (!remove.length) return prev;
      const next = { ...prev };
      for (const key of remove) delete next[key];
      return next;
    });
  }, [pages]);
  useLayoutEffect(() => {
    setReview('');
    setEnlarged('');
    pending.current++;
    prepare(false);
    setScene(undefined);
    locked.current = false;
    setSending(false);
  }, [id, page?.instance, page?.documentId, visible]);

  useEffect(
    () =>
      window.vibeMeet?.browser?.onEvent((event) => {
        if (!('grab' in event)) return;
        const { grab: g, id: key } = event;
        const uuid = crypto.randomUUID();
        set((prev) => {
          const s = prev[key];
          if (!s || s.instance !== g.instance) return prev;
          if (g.kind === 'reset') {
            if (s.documentId >= g.documentId) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          }
          if (g.documentId !== s.documentId) return prev;
          if (g.kind === 'errors')
            return {
              ...prev,
              [key]: {
                ...s,
                recording: g.recording,
                errors: g.errors,
                attachedErrors: s.attachedErrors.filter((e) => g.errors.includes(e)),
              },
            };
          if (!s.request || s.request !== g.request) return prev;
          const next = { ...s, busy: g.kind === 'busy', message: '' };
          if (g.kind === 'tool') next.tool = g.tool;
          else if (g.kind === 'picked' && g.copyAs) next.copying = { item: g.item, as: g.copyAs };
          else if (g.kind === 'picked') {
            const picked = s.items.find((i) => elementSelectionKey(i) === elementSelectionKey(g.item));
            const saved = picked && s.notes.find((n) => n.elements.includes(picked.id));
            if (saved) {
              if (s.annotate)
                Object.assign(next, {
                  tool: 'review',
                  editId: saved.id,
                  comment: saved.text,
                  question: saved.question,
                });
              else next.message = '已注释 · 在注释列表中编辑';
              return { ...prev, [key]: next };
            }
            const result = toggleSelectedPayload(s.items, g.item, uuid);
            const other = Object.entries(prev).reduce(
              (sum, [k, v]) => (k === key ? sum : sum + v.items.reduce((n, i) => n + i.dataUrl.length, 0)),
              0,
            );
            if (
              other + result.items.reduce((n, i) => n + i.dataUrl.length, 0) > 48 * 1024 * 1024 &&
              result.items.length > s.items.length
            )
              next.message = '请先清理其他页面的选区';
            else {
              Object.assign(next, result);
              next.notes = remapNotes(s.notes, s.items, result.items);
              next.comment = reorderReferences(s.comment, s.items, result.items);
              if (s.annotate && !g.additive && result.items.length > s.items.length) next.tool = 'review';
              if (!result.items.length) next.comment = '';
            }
          } else {
            if (g.kind === 'stop') next.request = undefined;
            next.message = g.message ?? '';
          }
          return { ...prev, [key]: next };
        });
      }),
    [],
  );

  const update = (change: Partial<Selection>) =>
    set((prev) => {
      if (!matches(prev[id], page)) return prev;
      return { ...prev, [id]: { ...prev[id], ...change } };
    });
  async function command(action: string, request?: string) {
    if (!page) return;
    try {
      const res = await api().command({ id, instance: page.instance, documentId: page.documentId, action, request });
      if (!res.ok) throw Error(res.error);
    } catch (error) {
      if (action === 'pick') update({ request: undefined, busy: false });
      toast.error(error instanceof Error ? error.message : '选取失败');
    }
  }
  function start(annotate = false) {
    if (!page || !enabled || active) return;
    const request = crypto.randomUUID();
    const fresh: Selection = {
      instance: page.instance,
      documentId: page.documentId,
      annotate,
      comment: '',
      question: false,
      notes: [],
      busy: false,
      message: '',
      items: [],
      target: tab?.binding?.targetKey ?? pickDefaultTarget(targets)?.key ?? '',
      recording: false,
      errors: [],
      attachedErrors: [],
    };
    set((prev) => ({
      ...prev,
      [id]: { ...(matches(prev[id], page) ? prev[id] : fresh), request, annotate, message: '', busy: false },
    }));
    void command('pick', request);
  }
  const stop = () => command('cancel-pick', state?.request);
  const ids = state?.items.map((item) => item.key).join(',') ?? '';
  useEffect(() => {
    if (!state?.request || !page) return;
    void api().command({
      id,
      action: 'selection',
      instance: page.instance,
      documentId: page.documentId,
      request: state.request,
      note: state.annotate,
      notes: state.notes.length,
      keys: ids ? ids.split(',').map(Number) : [],
    });
  }, [id, page?.instance, page?.documentId, state?.request, state?.annotate, state?.notes.length, ids]);
  const unassigned = state?.items.filter((item) => !state.notes.some((n) => n.elements.includes(item.id))) ?? [];
  const editing = state?.notes.find((n) => n.id === state.editId);
  const group = editing ? state!.items.filter((item) => editing.elements.includes(item.id)) : unassigned;
  function showReview() {
    if (active) void stop();
    setScene(undefined);
    setReview(id);
  }
  function revise(items: SelectedElement[]) {
    if (!state) return;
    if (!items.length) {
      clear();
      return;
    }
    update({
      items,
      notes: remapNotes(state.notes, state.items, items),
      comment: reorderReferences(state.comment, state.items, items),
    });
  }
  function finish(save: boolean) {
    if (!state) return;
    const text = state.comment.trim();
    if (save && (!text || !group.length)) return;
    const entry: PageNote = {
      id: editing?.id ?? crypto.randomUUID(),
      question: state.question,
      elements: group.map((e) => e.id),
      text,
    };
    const notes = save
      ? editing
        ? state.notes.map((n) => (n === editing ? entry : n))
        : [...state.notes, entry]
      : state.notes;
    update({ notes, comment: '', question: false, editId: undefined });
    setScene(undefined);
    resume('a');
  }
  async function annotate() {
    if (!state || !page || !count || preparing) return;
    if (!group.length) {
      showReview();
      return;
    }
    const token = ++pending.current;
    const base = { id, instance: page.instance, documentId: page.documentId };
    prepare(true);
    try {
      const positions = state.request
        ? await api().command({ ...base, action: 'review-selection', request: state.request })
        : undefined;
      if (token !== pending.current) return;
      if (positions && !positions.ok) {
        await stop();
        setReview(id);
        return;
      }
      const result = await api().command({ ...base, action: 'capture' });
      if (token !== pending.current) return;
      if (!result.ok || !result.shot || !positions?.rects) {
        setReview(id);
        return;
      }
      const rects = new Map<string, number[]>();
      positions.rects.forEach((r, i) => {
        if (r && state.items[i]) rects.set(state.items[i].id, r);
      });
      setScene({ image: result.shot.dataUrl, aspect: result.shot.width / result.shot.height, rects });
    } catch {
      if (token === pending.current) setReview(id);
    } finally {
      if (token === pending.current) prepare(false);
    }
  }
  useEffect(() => {
    if (!state?.tool) return;
    const t = state.tool;
    update({ tool: undefined, ...(t === 'a' || t === 'g' ? { annotate: t === 'a' } : {}) });
    if (!active || !visible) return;
    if (t === 'd') draw();
    if (t === 'notes') showReview();
    if (t === 'copy' || t === 'image') void copy(t === 'copy' ? 'text' : 'image');
    if (t === 'review' || (t === 'a' && count)) void annotate();
  }, [state?.tool]);
  function clear() {
    setScene(undefined);
    void command('discard-feedback');
    set((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setReview('');
  }
  const target = targets.find((t) => t.key === state?.target);
  const session =
    target?.kind === 'session' ? agentSessionClient.getOverview().find((s) => s.id === target.sessionId) : undefined;
  const canImage = !!session?.capabilities?.images;
  const summary = (s: Selection, item: BrowserElement, index: number) =>
    (s.items.length > 1 ? '元素 ' + (index + 1) + ' · ' : '') +
    elementSummary(item, index === 0 ? s.attachedErrors : []);
  async function copy(as: 'image' | 'text', single?: BrowserElement) {
    if (!state || !page || !active) return;
    const list = single ? [single] : state.items;
    if (!list.length) return;
    const result = await api()
      .command({
        id,
        instance: page.instance,
        documentId: page.documentId,
        ...(as === 'text'
          ? { action: 'copy-selection', selectionText: list.map((item) => elementSummary(item, [])).join('\n\n') }
          : { action: 'copy-image', png: list[list.length - 1].dataUrl }),
      })
      .catch(() => null);
    if (result?.ok) update({ message: as === 'text' ? '已复制元素信息' : '已复制截图' });
    else toast.error('复制失败');
  }
  useEffect(() => {
    const job = state?.copying;
    if (!job) return;
    update({ copying: undefined });
    void copy(job.as, job.item);
  }, [state?.copying]);
  const groupNote = !editing && state?.comment.trim();
  const note = [
    ...(state?.notes.map(
      (n) => (n.question ? '提问' : '修改') + ' ' + noteNumbers(n, state.items) + ' · ' + n.text,
    ) ?? []),
    groupNote && (state?.question ? '提问' : '修改') + ' · ' + groupNote,
    state?.items
      .map((item, index) => item.note.trim() && (count > 1 ? '元素 ' + (index + 1) + ' · ' : '') + item.note.trim())
      .filter(Boolean)
      .join('\n'),
  ]
    .filter(Boolean)
    .join('\n');
  async function deliver() {
    if (!state || !target || locked.current || !count) return;
    locked.current = true;
    setSending(true);
    try {
      if (target.kind === 'pty') {
        const text = note.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').trim();
        if (!text) throw Error('请填写说明');
        const result = await window.vibeMeet?.agent?.sendPrompt({ ptyId: target.ptyId, prompt: text, submit: false });
        if (!result?.ok) throw Error(result?.error ?? '终端不可用');
      } else {
        const sessionId = target.sessionId;
        const live = agentSessionClient.getOverview().find((s) => s.id === sessionId);
        if (!isSessionWritable(live) || live?.workstreamId !== session?.workstreamId)
          throw Error('会话不可用，请重新选择');
        if (canImage && !live?.capabilities?.images) throw Error('会话的图片能力已改变，请重新检查');
        webImageDrafts.append(
          sessionId,
          state.items.map((item, i) => ({
            id: item.id,
            sessionId,
            source: item.source,
            capturedAt: item.capturedAt,
            summary: summary(state, item, i),
            dataUrl: item.include && canImage ? item.dataUrl : '',
          })),
        );
        if (note) composerTargets.deliver(sessionId, note);
        else composerTargets.pulse(sessionId);
      }
      clear();
      onDraft(target);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '添加失败');
    } finally {
      locked.current = false;
      setSending(false);
    }
  }
  const tool = (
    <button
      type="button"
      aria-label="选择元素"
      aria-pressed={active}
      title="抓取、注释或绘制 · 右键选择工具"
      className={'grab-toggle' + (active ? ' is-on' : '')}
      onContextMenu={(e) => {
        e.preventDefault();
        menu();
      }}
      disabled={!enabled || preparing}
      onClick={() => (active ? void stop() : start())}
    >
      <SquareMousePointer />
      {!!count && <b>{state?.notes.length || count}</b>}
    </button>
  );
  const bar =
    state && (active || count || state.recording || state.message || state.errors.length) ? (
      <footer className="grab-strip">
        <span title={state.message || '单击选择，再次单击移除，Esc 退出选取'}>
          {state.busy || preparing
            ? '正在截取…'
            : state.message ||
              (active ? (state.annotate ? 'Shift 多选 · 回车注释' : '↑↓ 层级 · C 复制 · S 截图') : '已退出选取')}
        </span>
        {!!count && active && (
          <>
            <button aria-label="复制元素信息" title="复制选中元素信息" onClick={() => void copy('text')}>
              <Copy />
            </button>
            <button aria-label="复制元素截图" title="复制最后一个选区截图" onClick={() => void copy('image')}>
              <Camera />
            </button>
            <button
              aria-label="注释选区"
              title="注释选区 (A)"
              disabled={state.busy || preparing}
              onClick={() => void annotate()}
            >
              <MessageSquarePlus />
            </button>
          </>
        )}
        {page?.developer && (
          <button
            title="只记录当前页后续的错误，最多 12 条"
            aria-label="记录控制台错误"
            aria-pressed={state.recording}
            className={state.recording ? 'is-on' : ''}
            onClick={() => void command(state.recording ? 'mute' : 'listen')}
          >
            <Bug size={13} />
            错误 {state.errors.length}
          </button>
        )}
        {!!state.errors.length && (
          <button title="清空错误" aria-label="清空错误" onClick={() => void command('clear-errors')}>
            <Trash2 size={13} />
          </button>
        )}
        <button
          className="ab-primary"
          disabled={!count || state.busy}
          onClick={() => {
            if (active) void stop();
            setReview(id);
          }}
        >
          查看反馈 ({count})
        </button>
        <button aria-label="清空选择" title="清空选择" onClick={clear}>
          <X size={13} />
        </button>
      </footer>
    ) : null;

  const edit = (item: SelectedElement, patch: Partial<SelectedElement>) =>
    state && update({ items: state.items.map((i) => (i === item ? { ...i, ...patch } : i)) });
  const drag = useRef<{ x: number; y: number }>();
  const lastRect = scene?.rects.get(group[group.length - 1]?.id);
  const quick = visible && state && scene && count > 0 && (
    <div
      role="dialog"
      aria-label="注释选区"
      className="grab-scene"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) finish(false);
      }}
    >
      <div
        className="grab-map"
        style={{ aspectRatio: scene.aspect, width: 'min(100cqw, ' + scene.aspect * 100 + 'cqh)' }}
      >
        <img src={scene.image} alt="当前网页选区" />
        {state.items.map((item, i) => {
          const r = scene.rects.get(item.id);
          return (
            r && (
              <div
                key={item.id}
                style={{
                  left: r[0] * 100 + '%',
                  top: r[1] * 100 + '%',
                  width: r[2] * 100 + '%',
                  height: r[3] * 100 + '%',
                }}
              >
                <b style={r[1] < 0.04 ? { top: 2 } : undefined}>{i + 1}</b>
              </div>
            )
          );
        })}
      </div>
      <section
        className="grab-comment"
        data-left={!!lastRect && lastRect[0] + lastRect[2] / 2 > 0.5}
        data-top={!!lastRect && lastRect[1] + lastRect[3] / 2 > 0.5}
      >
        <header
          onPointerDown={(e) => {
            if ((e.target as Element).closest('button')) return;
            const card = e.currentTarget.parentElement!,
              box = card.getBoundingClientRect();
            drag.current = { x: e.clientX - box.left, y: e.clientY - box.top };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!drag.current) return;
            const card = e.currentTarget.parentElement!,
              area = card.parentElement!.getBoundingClientRect();
            const left = Math.max(
              4,
              Math.min(area.width - card.offsetWidth - 4, e.clientX - area.left - drag.current.x),
            );
            const top = Math.max(
              4,
              Math.min(area.height - card.offsetHeight - 4, e.clientY - area.top - drag.current.y),
            );
            Object.assign(card.style, { left: left + 'px', top: top + 'px', right: 'auto', bottom: 'auto' });
          }}
          onLostPointerCapture={() => (drag.current = undefined)}
        >
          <strong>{editing ? '编辑注释' : '元素注释'}</strong>
          <button title="关闭注释" aria-label="关闭注释" onClick={() => finish(false)}>
            <X />
          </button>
        </header>
        {state.items.map((item, i) => {
          const at = group.indexOf(item);
          if (at < 0) return null;
          const move = (n: number) => {
            const items = [...state.items];
            const to = items.indexOf(group[at + n]);
            [items[i], items[to]] = [items[to], items[i]];
            revise(items);
          };
          return (
            <div className="grab-chip" key={item.id}>
              <b>{i + 1}</b>
              <code>{item.tag}</code>
              <span>{selectedElementChipLabel(item)}</span>
              <button disabled={!at} aria-label={'上移元素 ' + (i + 1)} onClick={() => move(-1)}>
                <ArrowUp />
              </button>
              <button disabled={at === group.length - 1} aria-label={'下移元素 ' + (i + 1)} onClick={() => move(1)}>
                <ArrowDown />
              </button>
              <button
                aria-label={'移除选区 ' + (i + 1)}
                disabled={group.length === 1 || !!editing}
                onClick={() => revise(state.items.filter((x) => x !== item))}
              >
                <X />
              </button>
            </div>
          );
        })}
        <textarea
          autoFocus
          aria-label="选区说明"
          placeholder={group.length > 1 ? '按编号描述调整，例如交换两个元素的位置' : '描述修改或提出问题…'}
          maxLength={1200}
          value={state.comment}
          onChange={(e) => update({ comment: e.target.value })}
          onKeyDown={(e) => {
            if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault();
              finish(true);
            }
          }}
        />
        <div className="grab-intent">
          <button aria-pressed={!state.question} onClick={() => update({ question: false })}>
            <Pencil />
            修改
          </button>
          <button aria-pressed={state.question} onClick={() => update({ question: true })}>
            <CircleHelp />
            提问
          </button>
        </div>
        <footer>
          <button onClick={() => finish(false)}>取消</button>
          <button disabled={!state.comment.trim()} onClick={() => finish(true)}>
            {editing ? '保存' : '添加注释'} <kbd>Ctrl ↵</kbd>
          </button>
        </footer>
      </section>
    </div>
  );
  const dialog =
    visible &&
    state &&
    review === id &&
    count > 0 &&
    tab &&
    createPortal(
      <Modal
        open
        ariaLabel="网页元素反馈"
        className="grab-review"
        backdropClassName="markup-shade"
        closeOnBackdrop={false}
        onClose={closeReview}
      >
        <header>
          <div>
            <h2>
              网页元素反馈 <small>{count} 个元素</small>
            </h2>
            <span title={tab.cwd}>
              <Globe size={13} />
              {new URL(state.items[0].source).host} · {tab.cwd.split(/[\\/]/).pop() || '工作区'} ·{' '}
              {tab.source || '手动打开'}
            </span>
          </div>
          <button aria-label="关闭反馈" disabled={sending} onClick={() => setReview('')}>
            <X size={17} />
          </button>
        </header>
        <div className="grab-list">
          {state.notes.map((entry, i) => (
            <section className="grab-saved" key={entry.id}>
              <div>
                <b>
                  {entry.question ? '提问' : '修改'} {noteNumbers(entry, state.items)}
                </b>
                <button
                  aria-label={'切换注释类型 ' + (i + 1)}
                  onClick={() =>
                    update({ notes: state.notes.map((n) => (n === entry ? { ...n, question: !n.question } : n)) })
                  }
                >
                  {entry.question ? '改为修改' : '改为提问'}
                </button>
                <button
                  aria-label={'删除注释 ' + (i + 1)}
                  onClick={() => update({ notes: state.notes.filter((n) => n !== entry) })}
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <textarea
                aria-label={'编辑注释 ' + (i + 1)}
                maxLength={1200}
                value={entry.text}
                onChange={(e) =>
                  update({ notes: state.notes.map((n) => (n === entry ? { ...n, text: e.target.value } : n)) })
                }
              />
            </section>
          ))}
          {!!state.comment && !editing && (
            <label className="grab-group">
              {state.question ? '提问' : '修改'}
              <textarea
                aria-label="选区说明"
                value={state.comment}
                maxLength={1200}
                onChange={(e) => update({ comment: e.target.value })}
              />
            </label>
          )}
          {state.items.map((item, i) => (
            <article key={item.id} className={enlarged === item.id ? 'is-enlarged' : ''}>
              <button
                type="button"
                className="grab-thumb"
                aria-expanded={enlarged === item.id}
                aria-label={(enlarged === item.id ? '缩小' : '放大') + '元素截图 ' + (i + 1)}
                onClick={() => setEnlarged(enlarged === item.id ? '' : item.id)}
              >
                <img src={item.dataUrl} alt={'元素截图 ' + (i + 1)} />
              </button>
              <div className="grab-body">
                <div className="grab-title">
                  <b>{i + 1}</b>
                  <code>{'<' + item.tag + '>'}</code>
                  <strong>{selectedElementChipLabel(item)}</strong>
                  <small>
                    {Math.round(item.rect.width)} × {Math.round(item.rect.height)} ·{' '}
                    {new Date(item.capturedAt).toLocaleTimeString()}
                  </small>
                  <button
                    aria-label={'移除元素 ' + (i + 1)}
                    disabled={sending}
                    onClick={() => revise(state.items.filter((v) => v !== item))}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
                <code className="grab-selector">{item.selector}</code>
                {item.react && (
                  <div className="grab-hint">
                    React 候选 · {item.react.components} {item.react.source}
                  </div>
                )}
                <textarea
                  aria-label={'元素说明 ' + (i + 1)}
                  placeholder="希望如何修改这个元素？"
                  maxLength={1200}
                  value={item.note}
                  onChange={(e) => edit(item, { note: e.target.value })}
                />
                <div className="grab-options">
                  <details>
                    <summary>查看引用内容</summary>
                    <pre>{summary(state, item, i)}</pre>
                  </details>
                  {canImage && (
                    <label>
                      <input
                        type="checkbox"
                        checked={item.include}
                        onChange={(e) => edit(item, { include: e.target.checked })}
                      />
                      附带截图
                    </label>
                  )}
                </div>
              </div>
            </article>
          ))}
          {state.errors.length > 0 && (
            <section>
              <strong>控制台错误</strong> · 仅附带勾选项，最多 3 条
              {state.errors.map((msg, index) => {
                const checked = state.attachedErrors.includes(msg);
                return (
                  <label key={index}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && state.attachedErrors.length >= 3}
                      onChange={() =>
                        update({
                          attachedErrors: checked
                            ? state.attachedErrors.filter((e) => e !== msg)
                            : [...state.attachedErrors, msg],
                        })
                      }
                    />
                    {msg}
                  </label>
                );
              })}
            </section>
          )}
        </div>
        <footer>
          <div>
            <button disabled={sending} onClick={() => setReview('')}>
              <ArrowLeft size={14} />
              返回网页
            </button>
            <select
              aria-label="反馈目标"
              value={target?.key ?? ''}
              onChange={(e) => update({ target: e.target.value })}
              disabled={sending}
            >
              {!target && <option value="">请选择可用对话</option>}
              {targets.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.kind === 'pty' ? '终端' : t.role === 'orchestrator' ? '协调者' : t.agentName} · {t.label}
                </option>
              ))}
            </select>
            <button
              className="grab-submit"
              disabled={
                sending || !target || state.notes.some((n) => !n.text.trim()) || (target.kind === 'pty' && !note)
              }
              onClick={() => void deliver()}
            >
              {target?.kind === 'pty' ? <Check size={16} /> : <ImagePlus size={16} />}
              {target?.kind === 'pty' ? '仅粘贴说明' : '添加到草稿'}
            </button>
          </div>
          <small>
            {!target
              ? !targets.length
                ? '请先打开可用对话，再回来添加反馈。'
                : state.target
                  ? '原目标不可用，请手动选择。'
                  : '请选择要接收反馈的对话。'
              : target.kind === 'pty'
                ? '只粘贴本人填写的说明，不发送网页内容，不按回车。'
                : canImage
                  ? '请检查图片和文字中的隐私信息。添加到草稿后仍需确认发送。'
                  : '此会话只添加文字引用和说明，不附带截图。'}
          </small>
        </footer>
      </Modal>,
      document.body,
    );
  return {
    tool,
    bar,
    quick,
    dialog,
    stop,
    start,
    switchTool: (key: string) => {
      if (active) update({ tool: key as 'g' | 'a' | 'd' });
    },
    picking: active,
    busy: state?.busy || preparing,
  };
}
