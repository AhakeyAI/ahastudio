// Collection view adapted from Orca 9632b2a32d1, components/artifacts/ArtifactCollection.tsx.
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  PanelsTopLeft,
  Search,
  ArrowDown,
  ArrowUp,
  Maximize2,
  Minimize2,
  Pin,
  PinOff,
  X,
  PencilLine,
  Download,
  Share2,
  RotateCcw,
  History,
  Code2,
  Eye,
} from 'lucide-react';
import type { AgentSessionInfo, WidgetRecord, WidgetVersion, BrowserShot, WidgetResult } from '../../types';
import { sessionTarget } from '../../lib/agent-prompt-targets';
import { widgetMention } from '../../lib/widget-bridge';
import { canvasPinned, widgetsApi } from '../../lib/widget-client';
import { composerTargets } from '../../lib/composer-targets';
import { WidgetStage } from './WidgetStage';
import { CodeBlock } from '../agent-session/SessionCode';
import { useAgentSession } from '../agent-session/session-context';
import './widgets.css';

const MarkupEditor = lazy(() => import('../markup/MarkupEditor'));

async function unwrap<T>(result: WidgetResult<T>) {
  const response = await result;
  if (!response.ok) throw Error(response.error);
  return response.value;
}

// Bake attribution into a single static document, so image and caption publish together.
async function caption(shot: BrowserShot, title: string, description: string) {
  const image = new Image();
  image.src = shot.dataUrl;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(480, image.naturalWidth);
  const ctx = canvas.getContext('2d')!;
  const font = '16px system-ui';
  ctx.font = font;
  const lines: string[] = [];
  for (const text of [title, '静态副本 · ' + new Date(shot.capturedAt).toLocaleString(), description]) {
    let line = '';
    for (const c of text) {
      if (ctx.measureText(line + c).width > canvas.width - 40 || c === '\n') {
        lines.push(line);
        line = '';
        if (c === '\n') continue;
      }
      line += c;
    }
    lines.push(line);
  }
  const top = 32 + lines.length * 25;
  canvas.height = image.naturalHeight + top;
  ctx.fillStyle = '#f4f6fa';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#192d49';
  ctx.font = font;
  lines.forEach((line, i) => ctx.fillText(line, 20, 30 + i * 25));
  ctx.drawImage(image, 0, top);
  return canvas.toDataURL();
}

type Props = {
  record: WidgetRecord;
  records: WidgetRecord[];
  initial: number | undefined;
  expanded: boolean;
  info: AgentSessionInfo | null | undefined;
  expand: (value: boolean) => void;
  close: () => void;
  pick: (id: string) => void;
};
type Mode = 'snapshot' | 'empty' | 'keep';

export default function WidgetCanvas({ record, records, initial, expanded, info, expand, close, pick }: Props) {
  const { id, name, latest, sessionId } = record;
  const pinned = canvasPinned(record);
  const kept = record.scope === 'workstream';
  const pins = records.filter(canvasPinned);
  const [list, setList] = useState(false);
  const [query, search] = useState('');
  const [onlyPinned, filter] = useState(false);
  const [sort, sortBy] = useState<'name' | 'updatedAt'>('updatedAt');
  const [reverse, flip] = useState(false);
  const visibleRecords = records
    .filter(
      (r) =>
        r.sessionId === sessionId &&
        (!onlyPinned || canvasPinned(r)) &&
        r.name.toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort(
      (a, b) => (reverse ? -1 : 1) * (sort === 'name' ? a.name.localeCompare(b.name) : b.updatedAt - a.updatedAt),
    );
  const api = widgetsApi()!;
  const { onNotify } = useAgentSession();
  const [version, choose] = useState(initial && initial < latest ? initial : null);
  const shown = version ?? latest;
  const historical = shown !== latest;
  const [view, show] = useState<'preview' | 'source' | 'compare'>('preview');
  const [history, toggle] = useState(historical);
  const [details, setDetails] = useState<WidgetVersion>();
  const [current, setCurrent] = useState('');
  const [confirm, ask] = useState<WidgetVersion & { frame: string }>();
  const [mode, setMode] = useState<Mode | ''>('');
  const [error, fail] = useState('');
  const [busy, lock] = useState(false);
  const [refresh, reload] = useState(0);
  const preview = useRef<HTMLDivElement>(null);
  const revealComposer = () => {
    expand(false);
    if ((preview.current?.closest('.canvas-layout')?.clientWidth ?? Infinity) <= 740) close();
  };
  const [mark, edit] = useState<{ shot: BrowserShot; version: number }>();
  const [share, publish] = useState<{ shot: BrowserShot; version: number }>();
  const [description, describe] = useState('');
  const selected = details?.version === shown && details.latest === latest ? details : undefined;
  const targets =
    info && info.id === sessionId
      ? [sessionTarget(info, null, info.sessionRole === 'orchestrator' ? 'orchestrator' : 'session', null)]
      : [];
  const action = async (work: () => Promise<void>) => {
    if (busy) return;
    fail('');
    lock(true);
    try {
      await work();
    } catch (e) {
      fail(e instanceof Error ? e.message : '操作失败，请重试');
    } finally {
      lock(false);
    }
  };
  useEffect(() => {
    let live = true;
    setDetails(undefined);
    setCurrent('');
    void unwrap(api.inspect({ id, version: shown })).then(
      (v) => {
        if (live) setDetails(v);
      },
      () => {
        if (live) fail('读取版本失败');
      },
    );
    return () => {
      live = false;
    };
  }, [api, id, shown, latest, refresh]);
  useEffect(() => {
    if (view !== 'compare') return;
    let live = true;
    void unwrap(api.source({ id, version: latest })).then(
      (v) => {
        if (live) setCurrent(v);
      },
      () => {
        if (live) fail('读取当前版本失败');
      },
    );
    return () => {
      live = false;
    };
  }, [api, id, latest, view]);
  const selectVersion = (n: number) => {
    choose(n === latest ? null : n);
    show('preview');
    fail('');
    ask(undefined);
  };
  const capture = async (purpose: 'png' | 'mark' | 'share') => {
    const el = preview.current?.querySelector('iframe');
    const frame = el?.dataset.widgetFrame;
    if (!el || !frame) throw Error('请等画布加载完成');
    // capturePage reads the composited host window. Let Chromium paint without transient notifications.
    el.setAttribute('data-capturing', '');
    let shot: BrowserShot;
    try {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      const rect = el.getBoundingClientRect();
      const x = Math.ceil(rect.x),
        y = Math.ceil(rect.y);
      const width = Math.floor(rect.right) - x,
        height = Math.floor(rect.bottom) - y;
      const covered = () =>
        !el.isConnected ||
        width < 6 ||
        height < 6 ||
        x < 0 ||
        y < 0 ||
        rect.right > innerWidth + 1 ||
        rect.bottom > innerHeight + 1 ||
        [x + 2, x + width - 2, x + width / 2].some((px) =>
          [y + 2, y + height - 2, y + height / 2].some((py) => document.elementFromPoint(px, py) !== el),
        );
      if (covered()) throw Error('画布被遮挡，请展开后重试');
      shot = await unwrap(api.capture({ frame, id, version: shown, x, y, width, height }));
      const now = el.getBoundingClientRect();
      if (covered() || (['x', 'y', 'width', 'height'] as const).some((k) => now[k] !== rect[k]))
        throw Error('画布位置已变化，请重试');
    } finally {
      el.removeAttribute('data-capturing');
    }
    if (purpose === 'mark') edit({ shot, version: shown });
    else if (purpose === 'share') {
      describe('');
      publish({ shot, version: shown });
    } else {
      const result = await window.vibeMeet!.browser!.command({
        id: crypto.randomUUID(),
        action: 'save-image',
        png: shot.dataUrl,
      });
      if (!result.ok) throw Error(result.error || '图片保存失败');
      if (!result.cancelled) onNotify?.('已导出画布 PNG');
    }
  };
  const previewing = view === 'preview';
  const ready = previewing && !busy && !!selected && !confirm && !share;
  const versions = Array.from({ length: latest }, (_, i) => latest - i);
  return (
    <aside className="widget-canvas" aria-label="成果画布">
      <div className="wc-head">
        <button
          title="本会话的成果"
          aria-label="成果列表"
          disabled={busy}
          aria-expanded={list}
          onClick={() => setList(!list)}
        >
          <PanelsTopLeft size={16} />
        </button>
        {pins.some((p) => p.id !== id) ? (
          <select aria-label="切换画布" value={id} onChange={(e) => pick(e.target.value)}>
            {[record, ...pins.filter((p) => p.id !== id)].map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : (
          <strong title={name}>{name}</strong>
        )}
        <span className="wc-version">v{shown}</span>
        <div className="wc-spacer" />
        {!kept && (
          <button
            title={pinned ? '取消固定' : '固定到此会话'}
            aria-label={pinned ? '取消固定' : '固定到此会话'}
            aria-pressed={!!pinned}
            disabled={busy}
            onClick={() =>
              void action(async () => {
                await unwrap(api.pin({ id, pinned: !pinned }));
              })
            }
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
        )}
        <button
          title={expanded ? '回到侧栏' : '展开到主舞台'}
          aria-label={expanded ? '回到侧栏' : '展开到主舞台'}
          onClick={() => expand(!expanded)}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
        <button aria-label="收起画布" title="收起画布" onClick={close}>
          <X />
        </button>
      </div>
      {list && (
        <section
          className="wc-collection"
          aria-label="本会话的成果"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setList(false);
            }
          }}
        >
          <header>
            <strong>
              我的成果 <small>{visibleRecords.length}</small>
            </strong>
            <button aria-label="关闭列表" onClick={() => setList(false)}>
              <X />
            </button>
          </header>
          <div>
            <label>
              <Search />
              <input
                autoFocus
                aria-label="搜索成果"
                placeholder="搜索成果…"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </label>
            <button aria-pressed={onlyPinned} onClick={() => filter(!onlyPinned)}>
              <Pin />
              已固定
            </button>
          </div>
          <div className="wc-columns">
            {(['name', 'updatedAt'] as const).map((k) => (
              <button
                key={k}
                onClick={() => {
                  flip(sort === k ? !reverse : false);
                  sortBy(k);
                }}
              >
                {k === 'name' ? '名称' : '更新时间'}
                {sort === k && (reverse ? <ArrowUp /> : <ArrowDown />)}
              </button>
            ))}
          </div>
          {visibleRecords.map((r) => (
            <button
              className="wc-entry"
              aria-current={r.id === id}
              key={r.id}
              onClick={() => {
                setList(false);
                if (r.id !== id) pick(r.id);
              }}
            >
              <Code2 />
              <span>{r.name}</span>
              {canvasPinned(r) && <Pin />}
              <small>v{r.latest}</small>
              <time>{new Date(r.updatedAt).toLocaleDateString()}</time>
            </button>
          ))}
          {!visibleRecords.length && <p>没有匹配的成果</p>}
        </section>
      )}
      <div className="wc-tools">
        <button aria-pressed={previewing} onClick={() => show('preview')}>
          <Eye />
          预览
        </button>
        <button
          aria-pressed={view === 'source'}
          onClick={() => {
            ask(undefined);
            show('source');
          }}
        >
          <Code2 />
          源码
        </button>
        <button aria-pressed={history} onClick={() => toggle(!history)}>
          <History />
          历史
        </button>
        <div className="wc-spacer" />
        <button disabled={!ready} onClick={() => void action(() => capture('mark'))}>
          <PencilLine />
          标注
        </button>
        <button disabled={!ready} title="导出当前可见区域" onClick={() => void action(() => capture('png'))}>
          <Download />
          PNG
        </button>
        <button
          disabled={busy}
          onClick={() =>
            void action(async () => {
              if (await unwrap(api.exportHtml({ id, version: shown }))) onNotify?.('已导出 HTML');
            })
          }
        >
          HTML
        </button>
        {info?.workstreamId && (
          <button
            title="发布到本会话的共享空间"
            disabled={!ready}
            onClick={() => void action(() => capture('share'))}
          >
            <Share2 />
            分享
          </button>
        )}
      </div>
      {(history || historical) && (
        <div className="wc-history">
          <select aria-label="版本历史" value={shown} onChange={(e) => selectVersion(Number(e.target.value))}>
            {versions.map((v) => (
              <option key={v} value={v}>
                第 {v} 版{v === latest ? ' · 当前' : ''}
              </option>
            ))}
          </select>
          {historical && (
            <>
              <button
                onClick={() => {
                  ask(undefined);
                  show(view === 'compare' ? 'preview' : 'compare');
                }}
              >
                {view === 'compare' ? '返回预览' : '对比源码'}
              </button>
              <button
                disabled={!ready}
                onClick={() => {
                  const frame = preview.current?.querySelector('iframe')?.dataset.widgetFrame;
                  if (!frame || !selected) {
                    fail('请等预览加载完成');
                    return;
                  }
                  setMode(selected?.snapshotAt ? 'snapshot' : '');
                  ask({ ...selected, frame });
                }}
              >
                <RotateCcw />
                恢复此版
              </button>
              <button onClick={() => selectVersion(latest)}>回到最新</button>
            </>
          )}
        </div>
      )}
      {historical && (
        <div className="wc-note">
          离线只读 ·{' '}
          {selected
            ? selected.snapshotAt
              ? '数据快照 ' + new Date(selected.snapshotAt).toLocaleString()
              : '无数据快照，仅恢复界面'
            : '读取快照中…'}
        </div>
      )}
      {selected?.restoredFrom && <div className="wc-note">由第 {selected.restoredFrom} 版恢复</div>}
      {confirm && (
        <div role="group" aria-label="确认恢复" className="wc-box">
          <strong>
            从第 {confirm.version} 版恢复，生成第 {confirm.latest + 1} 版
          </strong>
          <span>当前界面和数据将保留在第 {confirm.latest} 版。联网设置不变。</span>
          <select aria-label="恢复数据" value={mode} onChange={(e) => setMode(e.target.value as Mode)}>
            {confirm.snapshotAt ? (
              <option value="snapshot">使用第 {confirm.version} 版的数据快照</option>
            ) : (
              <option value="">仅恢复界面，请选择数据</option>
            )}
            <option value="keep">沿用当前数据</option>
            <option value="empty">从空数据开始</option>
          </select>
          <div>
            <button onClick={() => ask(undefined)}>取消</button>
            <button
              className="wc-primary"
              disabled={busy || !mode}
              onClick={() =>
                void action(async () => {
                  if (!mode) return;
                  try {
                    const saved = await unwrap(
                      api.restore({
                        id,
                        frame: confirm.frame,
                        from: confirm.version,
                        latest: confirm.latest,
                        revision: confirm.revision,
                        mode,
                      }),
                    );
                    selectVersion(saved.latest);
                    choose(null);
                    onNotify?.('已恢复为第 ' + saved.latest + ' 版');
                  } finally {
                    ask(undefined);
                    reload((n) => n + 1);
                  }
                })
              }
            >
              确认恢复
            </button>
          </div>
        </div>
      )}
      {share && (
        <div className="wc-box" role="group" aria-label="分享静态副本">
          <strong>发布到本会话的共享空间</strong>
          <span>
            {name} · v{share.version} · {new Date(share.shot.capturedAt).toLocaleString()}
            。仅发布截图和说明，后续修改不会同步。
          </span>
          <img src={share.shot.dataUrl} alt="待发布的截图" />
          <input
            aria-label="分享说明"
            maxLength={300}
            value={description}
            onChange={(e) => describe(e.target.value)}
            placeholder="为协作者写一句说明"
          />
          <div>
            <button onClick={() => publish(undefined)}>取消</button>
            <button
              className="wc-primary"
              disabled={busy || !description.trim()}
              onClick={() =>
                void action(async () => {
                  const png = await caption(share.shot, name + ' · v' + share.version, description.trim());
                  const path = await unwrap(api.share({ id, version: share.version, png }));
                  publish(undefined);
                  onNotify?.('已发布静态副本 ' + path);
                })
              }
            >
              确认发布
            </button>
          </div>
        </div>
      )}
      {error && (
        <div role="alert" className="wc-error">
          {error}
          <button onClick={() => fail('')}>关闭</button>
        </div>
      )}
      <div ref={preview} className="wc-preview" hidden={!previewing}>
        <WidgetStage record={record} version={shown} place="canvas" suspended={!previewing} />
      </div>
      {!previewing && selected && (
        <div className="wc-source">
          <section>
            <strong>第 {shown} 版 · 只读</strong>
            <CodeBlock code={selected.html} info="html" />
          </section>
          {view === 'compare' && (
            <section>
              <strong>第 {latest} 版 · 当前</strong>
              <CodeBlock code={current} info="html" />
            </section>
          )}
        </div>
      )}
      <div className="wc-foot">
        <span>
          {historical ? '历史预览' : record.network ? '已允许联网' : '离线'} ·{' '}
          {kept ? '由 Workstream 保留' : pinned ? '已固定到会话' : '随会话保存'}
        </span>
        <button
          onClick={() => {
            if (!sessionId) return;
            composerTargets.deliver(sessionId, widgetMention(record) + '，参考第 ' + shown + ' 版，请修改：');
            revealComposer();
          }}
        >
          在对话中继续修改
        </button>
      </div>
      {mark && (
        <Suspense fallback={null}>
          <MarkupEditor
            shot={mark.shot}
            targets={targets}
            canvasLabel={widgetMention(record) + ' · 第 ' + mark.version + ' 版'}
            onClose={() => edit(undefined)}
            onDraft={() => {
              edit(undefined);
              revealComposer();
              onNotify?.('已添加到原会话草稿');
            }}
          />
        </Suspense>
      )}
    </aside>
  );
}
