import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { offerVerifiedPage } from './VerifiedPageLink';
import { NewTab } from './NewTab';
import { AgentVerification } from './AgentVerification';
import { toast } from '../../lib/toast';
import { useElementFeedback } from './ElementFeedback';
import type { BrowserLinkSource, BrowserShot } from '../../types';
import {
  bindBrowserSource,
  browserFeedbackTargets,
  browserSourceStatus,
  type BrowserContext,
} from '../../lib/browser-source';
import type { AgentPromptTarget } from '../../lib/agent-prompt-targets';
const MarkupEditor = lazy(() => import('../markup/MarkupEditor'));
import {
  ArrowLeft,
  PencilLine,
  Crosshair,
  MessageSquarePlus,
  MousePointer2,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  Globe,
  LockKeyhole,
  Maximize2,
  Minimize2,
  Monitor,
  PanelRightClose,
  Plus,
  RotateCw,
  Search,
  ShieldAlert,
  Smartphone,
  Tablet,
  X,
} from 'lucide-react';
import type { BrowserApi, BrowserLayout, BrowserPageState } from '../../types';
import { browserHidden, watchBrowserVisibility } from '../../lib/browser-store';
import { stageWindowStore } from '../../lib/stage-window-store';
import './browser.css';

export function forgetBrowserTabs(matches: (tab: BrowserLayout['tabs'][number]) => boolean) {
  const state = layout();
  const forgotten = state.tabs.filter(matches);
  if (!forgotten.length) return;
  for (const { id } of forgotten) void window.vibeMeet?.browser?.command({ action: 'close', id });
  save({ tabs: state.tabs.filter((t) => !forgotten.includes(t)) });
}

const empty: BrowserLayout = { tabs: [], engine: 'google', expanded: false, width: 540 };
const layout = () => stageWindowStore.browserLayout() ?? empty;
const save = (patch: Partial<BrowserLayout>) => stageWindowStore.saveBrowser({ ...layout(), ...patch });
type Tab = BrowserLayout['tabs'][number];
type Request = Parameters<BrowserApi['command']>[0];
type Link = { url: string; cwd?: string; source?: BrowserLinkSource };
const api = () => window.vibeMeet!.browser!;
function origin(url: string) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}
function label(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return '新标签页';
  }
}
const presets = [
  [0, 0],
  [1440, 900],
  [768, 1024],
  [390, 844],
];
const zoomSteps = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
function button(title: string, icon: React.ReactNode, click: () => void, disabled = false, active = false) {
  return (
    <button
      type="button"
      className={active ? 'is-on' : ''}
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={click}
    >
      {icon}
    </button>
  );
}

export function useBrowserPanel(
  context: BrowserContext,
  covered: boolean,
  dismiss: () => void,
  targets: readonly AgentPromptTarget[],
  onDraft: (target: AgentPromptTarget) => void,
) {
  const { scope, cwd } = context;
  const [drawing, setDrawing] = useState<{
    id: string;
    instance: number;
    doc: number;
    shot: BrowserShot;
    paused: boolean;
  }>();
  const [capturing, setCapturing] = useState(false);
  const captureToken = useRef(0);
  const [opened, open] = useState(false);
  const [selected, select] = useState('');
  const [pages, setPages] = useState<Record<string, BrowserPageState>>({});
  // Pages the host closed to save memory: their full address stays here until they are selected again.
  const [asleep, setAsleep] = useState<Record<string, { url: string; title: string }>>({});
  const [link, setLink] = useState<Link>();
  const [error, setError] = useState('');
  const [menu, setMenu] = useState('');
  const [backdrop, setBackdrop] = useState('');
  const [pendingTool, queueTool] = useState<{ id: string; doc: number; instance: number; tool: string }>();
  const [recent, remember] = useState<Record<string, string[]>>({});
  const menuToken = useRef(0);

  const [find, setFind] = useState(false);
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState<string>();
  const [device, setDevice] = useState(presets[0]);
  const [dimensions, setDimensions] = useState([1280, 800]);
  const [width, resize] = useState<number>();
  const address = useRef<HTMLInputElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const held = useSyncExternalStore(watchBrowserVisibility, browserHidden);
  const model = useSyncExternalStore(stageWindowStore.subscribe, layout);
  useEffect(() => {
    setPages((prev) => {
      const dead = Object.keys(prev).filter((id) => !model.tabs.some((t) => t.id === id));
      if (!dead.length) return prev;
      const next = { ...prev };
      for (const id of dead) delete next[id];
      return next;
    });
    setAsleep((prev) => {
      const kept = Object.entries(prev).filter(([id]) => model.tabs.some((t) => t.id === id && !t.archived));
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, [model.tabs]);
  const owned = model.tabs.filter((t) => t.scope === scope);
  const tabs = owned.filter((t) => !t.archived);
  const lastByScope = useRef(new Map<string, string>());
  const tab =
    tabs.find((t) => t.id === selected) ?? tabs.find((t) => t.id === lastByScope.current.get(scope)) ?? tabs[0];
  useLayoutEffect(() => {
    if (tab) lastByScope.current.set(scope, tab.id);
  }, [scope, tab]);
  const id = tab?.id;
  const sourceStatus = tab ? browserSourceStatus(tab, context) : 'valid';
  const page = sourceStatus === 'valid' ? pages[id] : undefined;
  const expired = model.tabs
    .filter((t) => pages[t.id] && browserSourceStatus(t, context) === 'expired')
    .map((t) => t.id)
    .join(',');
  useLayoutEffect(() => {
    if (!expired) return;
    const ids = expired.split(',');
    for (const key of ids) void api().command({ action: 'close', id: key });
    setPages((prev) => {
      const next = { ...prev };
      for (const key of ids) delete next[key];
      return next;
    });
  }, [expired]);
  const slept = tab && !page && sourceStatus === 'valid' ? asleep[tab.id] : undefined;
  const url = page?.url ?? slept?.url ?? tab?.origin ?? '';
  const verifying = !!page?.verification;
  const zoom = page?.zoom ?? 1;
  const [narrow, setNarrow] = useState(window.innerWidth < 1020);
  const expanded = model.expanded || narrow;
  const visible = opened && !covered && !!tab;
  const activeTarget = targets.find((t) => t.kind === 'session' && t.isActive && t.key === tab?.binding?.targetKey);
  const sessionId = activeTarget?.kind === 'session' ? activeTarget.sessionId : undefined;
  const sheet =
    drawing && page && drawing.id === id && drawing.instance === page.instance && drawing.doc === page.documentId
      ? drawing
      : undefined;
  const shot = sheet && !sheet.paused ? sheet.shot : undefined;
  const available = visible && !!page && !held && !menu && !link && !error && !page.error && !shot;
  const feedback = useElementFeedback({
    tab,
    page,
    pages,
    targets: browserFeedbackTargets(tab, targets),
    visible,
    draw: () => void capture(),
    menu: () => void showMenu('tools'),
    resume: chooseTool,
    enabled: available && !capturing && !page?.loading && !verifying,
    onDraft(target) {
      if (expanded) closePanel();
      onDraft(target);
    },
  });
  const attached = available && !feedback.quick;
  useLayoutEffect(() => {
    captureToken.current++;
    menuToken.current++;
    setCapturing(false);
  }, [attached, id, page?.instance, page?.documentId]);
  useLayoutEffect(() => {
    if (!menu) setBackdrop('');
  }, [menu]);
  useEffect(() => {
    if (!pendingTool || menu || held || shot) return;
    queueTool(undefined);
    if (
      !attached ||
      !page ||
      id !== pendingTool.id ||
      page.instance !== pendingTool.instance ||
      page.documentId !== pendingTool.doc ||
      verifying
    )
      return;
    if (pendingTool.tool === 'd') void capture();
    else feedback.start(pendingTool.tool === 'a');
  }, [menu, pendingTool, attached, held, shot]);
  function chooseTool(tool: string) {
    if (!page) return;
    setMenu('');
    queueTool({ id, doc: page.documentId, instance: page.instance, tool });
  }
  async function showMenu(which: string) {
    const token = ++menuToken.current;
    if (which === menu) {
      setMenu('');
      return;
    }
    if (attached && page && !page.loading && !verifying) {
      if (feedback.picking) await feedback.stop();
      const result = await api()
        .command({ id, action: 'capture', instance: page.instance, documentId: page.documentId })
        .catch(() => null);
      if (token !== menuToken.current) return;
      setBackdrop(result?.shot?.dataUrl ?? '');
    }
    setMenu(which);
  }
  async function capture() {
    if (!attached || capturing || !page) return;
    const token = ++captureToken.current;
    setCapturing(true);
    try {
      if (feedback.picking) await feedback.stop();
      if (token !== captureToken.current) return;
      if (sheet?.paused) {
        setDrawing({ ...sheet, paused: false });
        return;
      }
      const result = await api().command({
        action: 'capture',
        id,
        instance: page.instance,
        documentId: page.documentId,
      });
      if (token !== captureToken.current) return;
      if (!result.ok || !result.shot) toast.error(result.error ?? '截图失败');
      else setDrawing({ id, doc: page.documentId, instance: page.instance, shot: result.shot, paused: false });
    } catch {
      if (token === captureToken.current) toast.error('截图失败，请重试');
    } finally {
      if (token === captureToken.current) setCapturing(false);
    }
  }
  const closePanel = useCallback(() => {
    open(false);
    setMenu('');
    setLink(undefined);
  }, []);
  const run = async (action: string, extra: Partial<Request> = {}) => {
    const result = await api().command({ action, id, ...extra });
    if (!result.ok) {
      setError(result.error || '浏览器操作失败');
    }
    return result.ok;
  };
  function navigate(value: string, target = tab) {
    if (!value.trim() || !target) return;
    if (browserSourceStatus(target, context) !== 'valid') return;
    setError('');
    setDraft(undefined);
    setMenu('');
    setLink(undefined);
    void run('navigate', { id: target.id, cwd: target.cwd, url: value, engine: layout().engine });
  }
  function add(value?: string, path?: string, source?: BrowserLinkSource) {
    const next: Tab = {
      ...bindBrowserSource(context, source, path, !value),
      id: crypto.randomUUID(),
      origin: '',
    };
    if (layout().tabs.length >= 64) {
      setError('已达到 64 个网页标签，请先关闭部分标签');
      return;
    }
    save({ tabs: [...layout().tabs, next] });
    select(next.id);
    open(true);
    setMenu('');
    setLink(undefined);
    if (value) navigate(value, next);
  }
  function toggle() {
    if (opened && !covered && (tab || link)) {
      closePanel();
      return;
    }
    dismiss();
    if (!tab) add();
    else open(true);
  }
  function remove(target: Tab, archive = false) {
    void run('close', { id: target.id });
    setPages((prev) => {
      const next = { ...prev };
      delete next[target.id];
      return next;
    });
    save({
      tabs: archive
        ? layout().tabs.map((t) => (t.id === target.id ? { ...t, archived: true } : t))
        : layout().tabs.filter((t) => t.id !== target.id),
    });
    if (target.id === id && tabs.length === 1) closePanel();
  }
  function zoomBy(dir: number) {
    const steps = dir > 0 ? zoomSteps : [...zoomSteps].reverse();
    const next = dir === 0 ? 1 : steps.find((z) => (dir > 0 ? z > zoom + 0.001 : z < zoom - 0.001));
    if (next) void run('zoom', { value: next });
  }
  function searchOff() {
    setFind(false);
    setQuery('');
    if (id) void run('end');
  }
  function key(k: string) {
    if (k === 'l') {
      address.current?.focus();
      address.current?.select();
    }
    if (k === 'w') remove(tab);
    if (k === 't') add();
    if (k === 'r') page && !page.error ? void run('refresh') : navigate(url);
    if (k === 'f') {
      setMenu('');
      setFind(true);
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.ab-find input')?.focus());
    }
    if (['+', '=', '-', '0'].includes(k)) zoomBy(k === '0' ? 0 : k === '-' ? -1 : 1);
  }
  const lastVerified = useRef(new Map<string, { id: string; instance: number; doc: number }>());
  const focused = targets.find((t) => t.kind === 'session' && t.isActive);
  const owner = focused?.kind === 'session' ? focused.sessionId : undefined;
  const previous = owner ? lastVerified.current.get(owner) : undefined;
  const original = previous && pages[previous.id];
  const canReturn =
    !!previous &&
    !!original &&
    !original.error &&
    !original.loading &&
    original.instance === previous.instance &&
    original.documentId === previous.doc &&
    (!visible || id !== previous.id) &&
    tabs.some(
      (t) =>
        t.id === previous.id && t.binding?.targetKey === focused?.key && browserSourceStatus(t, context) === 'valid',
    );
  useLayoutEffect(() => {
    if (!owner || !previous || !original || !canReturn) return;
    return offerVerifiedPage({
      session: owner,
      site: label(original.url),
      show: () => {
        if (
          !layout().tabs.some(
            (t) =>
              t.id === previous.id && !t.archived && t.scope === scope && t.binding?.targetKey === 'session:' + owner,
          )
        )
          return;
        actions.current.dismiss();
        setLink(undefined);
        select(previous.id);
        open(true);
      },
    });
  }, [owner, canReturn, previous?.id, original?.url, scope]);
  const titles = useRef<Record<string, string>>({});
  for (const one of Object.values(pages)) if (one.title) titles.current[one.id] = one.title;
  const waking = visible && !!slept;
  useEffect(() => {
    if (waking && id) void run('wake', { id, cwd: tab.cwd });
  }, [waking, id]);
  const actions = useRef({ key, add, dismiss, id, cwd });
  actions.current = { key, add, dismiss, id, cwd };
  useEffect(() => {
    if (!window.vibeMeet?.browser) return;
    const changed = () => setNarrow(window.innerWidth < 1020);
    window.addEventListener('resize', changed);
    const start = () => actions.current.add();
    window.addEventListener('aha:browser-open', start);
    const unsubscribe = api().onLink((url, path, source) => {
      actions.current.dismiss();
      const local = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i.test(url);
      if (local) actions.current.add(url, path, source);
      else {
        open(true);
        setLink({ url, cwd: path, source });
      }
    });
    const off = api().onEvent((event) => {
      if ('grab' in event) return;
      if ('page' in event) {
        const state = event.page;
        if (!layout().tabs.some((t) => t.id === state.id && !t.archived)) return;
        if (state.verification?.opened) {
          const recent = lastVerified.current;
          recent.set(state.verification.sessionId, { id: state.id, instance: state.instance, doc: state.documentId });
          if (recent.size > 64) recent.delete(recent.keys().next().value!);
        }
        setPages((prev) => ({ ...prev, [state.id]: state }));
        setAsleep((prev) => {
          if (!prev[state.id]) return prev;
          const { [state.id]: _awake, ...rest } = prev;
          return rest;
        });
        const site = origin(state.url);
        const owner = layout().tabs.find((t) => t.id === state.id)?.scope;
        if (owner && site && !state.loading && !state.error)
          remember((prev) => {
            const entries = prev[owner] ?? [];
            return entries[0] === site
              ? prev
              : { ...prev, [owner]: [site, ...entries.filter((s) => s !== site)].slice(0, 12) };
          });
        if (site && site.length <= 512 && layout().tabs.some((t) => t.id === state.id && t.origin !== site)) {
          save({ tabs: layout().tabs.map((t) => (t.id === state.id ? { ...t, origin: site } : t)) });
        }
      } else if (event.action === 'sleep') {
        const title = titles.current[event.id] ?? '';
        setAsleep((prev) => ({ ...prev, [event.id]: { url: event.url ?? '', title } }));
        setPages((prev) => {
          const next = { ...prev };
          delete next[event.id];
          return next;
        });
      } else if (event.id === actions.current.id && event.url) {
        if (event.action === 'key') actions.current.key(event.url);
        if (event.action === 'link') setLink({ url: event.url });
      }
    });
    return () => {
      off();
      unsubscribe();
      window.removeEventListener('resize', changed);
      window.removeEventListener('aha:browser-open', start);
    };
  }, []);
  useLayoutEffect(() => {
    setDraft(undefined);
    setError('');
    setMenu('');
    setFind(false);
    setQuery('');
    setDevice(presets[0]);
    if (visible && !page) address.current?.focus();
    document.querySelector('.ab-tab[data-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    return () => {
      if (id && window.vibeMeet?.browser) {
        void api().command({ id, action: 'end' });
        void api().command({ id, action: 'inactive' });
      }
    };
  }, [id, visible]);
  useEffect(() => {
    setLink(undefined);
  }, [scope]);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!attached || !node) return;
    let raf = 0;
    let prev = '';
    const locate = () => {
      const r = node.getBoundingClientRect();
      const bounds = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
      if (device[0]) {
        const scale = Math.min(1, (bounds.width - 32) / device[0], (bounds.height - 32) / device[1]);
        const w = Math.ceil(device[0] * scale),
          h = Math.ceil(device[1] * scale);
        bounds.x += Math.round((bounds.width - w) / 2);
        bounds.y += Math.round((bounds.height - h) / 2);
        bounds.width = w;
        bounds.height = h;
      }
      const next = JSON.stringify(bounds);
      if (next !== prev) {
        prev = next;
        void api().command({
          action: 'show',
          id,
          sessionId,
          bounds,
          device: device[0] ? { width: device[0], height: device[1] } : undefined,
        });
      }
    };
    const observer = new ResizeObserver(locate);
    observer.observe(node);
    const scroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(locate);
    };
    window.addEventListener('resize', scroll);
    const parent = node.closest('.local-terminal-workspace')!;
    parent.addEventListener('transitionend', scroll);
    locate();
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener('resize', scroll);
      parent.removeEventListener('transitionend', scroll);
      void api().command({ action: 'hide', id });
    };
  }, [id, attached, expanded, device, find, width, page?.instance, sessionId]);
  function preset(next: number[]) {
    setMenu('');
    setDevice(next);
    if (page) void run('zoom', { value: 1 });
  }
  const stop = () => {
    setMenu('');
    setLink(undefined);
    if (find) searchOff();
  };
  const external = (value: string) => void run('external', { url: value, id: id || crypto.randomUUID() });
  const openLink = covered ? undefined : link;
  const show = visible || !!openLink;
  const editorHost = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const drawingPage = drawing && pages[drawing.id];
  const validDrawing =
    drawing &&
    drawingPage &&
    drawing.instance === drawingPage.instance &&
    drawing.doc === drawingPage.documentId &&
    !drawingPage.error;
  useLayoutEffect(() => {
    if (drawing && !validDrawing) setDrawing(undefined);
  }, [drawing, validDrawing]);
  const editing = !!shot && visible && !menu && !link && !held;
  useLayoutEffect(() => {
    const node = body.current,
      host = editorHost.current;
    if (!node || !host || !editing) return;
    const place = () => {
      const rect = node.getBoundingClientRect();
      Object.assign(host.style, {
        top: rect.top + 'px',
        left: rect.left + 'px',
        width: rect.width + 'px',
        height: rect.height + 'px',
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(node);
    window.addEventListener('resize', place);
    document.addEventListener('transitionend', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      document.removeEventListener('transitionend', place);
    };
  }, [editing, expanded, find, width]);
  const panel = show ? (
    <section
      className={'ab-pane' + (expanded ? ' ab-full' : '')}
      aria-label="网页浏览器"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        const k = e.key.toLowerCase();
        if (
          feedback.picking &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.repeat &&
          ['g', 'a', 'd'].includes(k) &&
          !(e.target instanceof HTMLInputElement)
        ) {
          e.preventDefault();
          e.stopPropagation();
          feedback.switchTool(k);
          return;
        }
        if (k === 'escape') {
          if (verifying) void run('revoke');
          else if (link || menu) {
            setLink(undefined);
            setMenu('');
          } else if (feedback.picking) void feedback.stop();
          else if (find) searchOff();
          else {
            setDraft(undefined);
            address.current?.blur();
          }
          e.stopPropagation();
        }
        if ((e.ctrlKey || e.metaKey) && ['l', 'w', 't', 'r', 'f', '+', '=', '-', '0'].includes(k) && tab) {
          e.preventDefault();
          e.stopPropagation();
          key(k);
        }
      }}
    >
      {!expanded && (
        <div
          className="ab-grip"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            setMenu('resize');
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              resize(Math.max(340, Math.min(2400, innerWidth - e.clientX)));
          }}
          onLostPointerCapture={() => {
            if (width) save({ width: Math.round(width) });
            resize(undefined);
            setMenu('');
          }}
        />
      )}
      <div className="ab-strip">
        <div className="ab-tabs">
          {tabs.map((t) => (
            <div key={t.id} className="ab-tab" data-selected={t.id === id}>
              <button
                title={(pages[t.id] ?? asleep[t.id])?.title || t.origin}
                onClick={() => {
                  setLink(undefined);
                  select(t.id);
                }}
              >
                {pages[t.id]?.verification ? (
                  <MousePointer2 className="ab-driving" size={14} fill="currentColor" />
                ) : (
                  <Globe size={13} />
                )}
                <span>{(pages[t.id] ?? asleep[t.id])?.title || label(pages[t.id]?.url || t.origin)}</span>
              </button>
              {button('关闭网页', <X />, () => remove(t))}
            </div>
          ))}
        </div>
        {button('新建网页', <Plus />, () => add())}
        <div className="ab-spacer" />
        {!narrow &&
          button(expanded ? '移到右侧' : '在主舞台展开', expanded ? <Minimize2 /> : <Maximize2 />, () =>
            save({ expanded: !expanded }),
          )}
        {button('收起浏览器', <PanelRightClose />, closePanel)}
      </div>
      {tab && (
        <>
          <div className="ab-nav">
            {button('后退', <ArrowLeft />, () => void run('back'), !page?.back)}
            {button('前进', <ArrowRight />, () => void run('forward'), !page?.forward)}
            {button(
              page?.loading ? '停止' : '刷新',
              page?.loading ? <X /> : <RotateCw />,
              () => (page?.loading ? void run('stop') : key('r')),
              !url || sourceStatus !== 'valid',
            )}
            <form
              title={model.engine === 'off' ? '仅输入网址' : '搜索引擎 · ' + model.engine}
              onSubmit={(e) => {
                e.preventDefault();
                navigate(draft ?? url);
                address.current?.blur();
              }}
            >
              {url.startsWith('https:') ? <LockKeyhole /> : url ? <ShieldAlert /> : <Search />}
              <input
                aria-label="网页地址"
                disabled={sourceStatus !== 'valid'}
                ref={address}
                spellCheck={false}
                placeholder={model.engine === 'off' ? '输入网址' : '搜索或输入网址'}
                value={draft ?? url}
                onFocus={(e) => e.target.select()}
                onChange={(e) => setDraft(e.target.value)}
              />
              {device[0] > 0 && button('自适应', <small>{device.join(' × ')}</small>, () => preset(presets[0]))}
              {zoom !== 1 && button('重置缩放', <small>{Math.round(zoom * 100)}%</small>, () => zoomBy(0))}
            </form>
            {!verifying && !shot && !feedback.quick && feedback.tool}
            {sheet?.paused &&
              !feedback.quick &&
              !verifying &&
              button('继续绘制', <PencilLine />, () => void capture(), !attached || feedback.busy, true)}
            {button(
              '浏览器选项',
              <Ellipsis />,
              () => void showMenu('more'),
              verifying || capturing || !!shot || !!feedback.quick,
              !!menu,
            )}
          </div>
          {page?.verification && (
            <AgentVerification
              status={page.verification}
              title={activeTarget?.label ?? '原对话'}
              stop={() => void run('revoke')}
            />
          )}
          {find && (
            <div className="ab-find">
              <Search />
              <input
                autoFocus
                aria-label="在网页中查找"
                value={query}
                onChange={(e) => {
                  const q = e.target.value;
                  setQuery(q);
                  void run(q ? 'find' : 'end', { url: q });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void run(e.shiftKey ? 'previous' : 'next', { url: query });
                }}
              />
              <small>{page?.matches}</small>
              {button('上一个', <ChevronUp />, () => void run('previous', { url: query }))}
              {button('下一个', <ChevronDown />, () => void run('next', { url: query }))}
              {button('关闭查找', <X />, searchOff)}
            </div>
          )}
        </>
      )}
      <div className="ab-body" ref={body}>
        {feedback.quick}
        {page?.loading && <div className="ab-progress" />}
        {menu && menu !== 'resize' && (
          <div className="ab-menu-bg" onClick={stop}>
            {backdrop && <img src={backdrop} alt="" />}
          </div>
        )}
        {openLink ? (
          <div className="ab-card">
            <Globe size={26} />
            <h3>打开网页</h3>
            <p>{openLink.url}</p>
            <div>
              <button className="ab-primary" onClick={() => add(openLink.url, openLink.cwd, openLink.source)}>
                内置浏览器打开
              </button>
              <button
                onClick={() => {
                  external(openLink.url);
                  setLink(undefined);
                }}
              >
                系统浏览器打开
              </button>
              <button onClick={() => setLink(undefined)}>取消</button>
            </div>
          </div>
        ) : menu === 'clear' ? (
          <div className="ab-card ab-clear">
            <ShieldAlert size={25} />
            <h3>清除浏览数据？</h3>
            <p>将关闭所有项目的网页，清除网站登录、缓存和已保存的网页标签。未提交的表单会丢失。</p>
            <div>
              <button onClick={() => setMenu('more')}>取消</button>
              <button
                className="ab-primary"
                onClick={async () => {
                  const ok = await run('clear');
                  setPages({});
                  setAsleep({});
                  remember({});
                  setMenu('');
                  if (ok) {
                    save({ tabs: [] });
                    closePanel();
                  }
                }}
              >
                确认清除
              </button>
            </div>
          </div>
        ) : menu === 'more' || menu === 'device' || menu === 'tools' ? (
          <div className="ab-settings">
            <div>
              <strong>{menu === 'more' ? '浏览器选项' : menu === 'tools' ? '设计工具' : '布局预览'}</strong>
              {button('返回网页', <X />, stop)}
            </div>
            {menu !== 'device' && (
              <>
                <button disabled={!page || page.loading || !!page.error} onClick={() => chooseTool('g')}>
                  <Crosshair />
                  抓取元素<small>G</small>
                </button>
                <button disabled={!page || page.loading || !!page.error} onClick={() => chooseTool('a')}>
                  <MessageSquarePlus />
                  注释元素<small>A</small>
                </button>
                <button
                  aria-label="截图标注"
                  disabled={!page || page.loading || !!page.error}
                  onClick={() => chooseTool('d')}
                >
                  <PencilLine />
                  截图标注<small>D</small>
                </button>
              </>
            )}
            {menu === 'tools' ? null : menu === 'more' ? (
              <>
                <div>
                  <span>网页缩放</span>
                  <div>
                    <button onClick={() => zoomBy(-1)}>−</button>
                    <button onClick={() => zoomBy(0)}>{Math.round(zoom * 100)}%</button>
                    <button onClick={() => zoomBy(1)}>＋</button>
                  </div>
                </div>
                <div>
                  <label htmlFor="ab-engine">搜索引擎</label>
                  <select
                    id="ab-engine"
                    value={model.engine}
                    onChange={(e) => save({ engine: e.target.value as BrowserLayout['engine'] })}
                  >
                    <option value="google">Google</option>
                    <option value="bing">Bing</option>
                    <option value="off">关闭搜索</option>
                  </select>
                </div>
                <button onClick={() => setMenu('device')}>
                  <Smartphone />
                  设备尺寸
                </button>
                <button disabled={!url} onClick={() => external(url)}>
                  在系统浏览器中打开 <ArrowUpRight />
                </button>
                <button onClick={() => remove(tab, true)}>归档当前网页</button>
                {owned
                  .filter((t) => t.archived)
                  .map((t) => (
                    <div key={t.id}>
                      <button
                        onClick={() => {
                          save({
                            tabs: layout().tabs.map((row) => (row.id === t.id ? { ...row, archived: false } : row)),
                          });
                          select(t.id);
                          setMenu('');
                        }}
                      >
                        恢复 · {label(t.origin)}
                      </button>
                      {button('删除归档', <X />, () => remove(t))}
                    </div>
                  ))}
                <button onClick={() => setMenu('clear')}>清除浏览数据…</button>
              </>
            ) : (
              <>
                {presets.map((d, i) => (
                  <button key={i} onClick={() => preset(d)}>
                    {[<Monitor />, <Monitor />, <Tablet />, <Smartphone />][i]}
                    {['自适应', '桌面', '平板', '手机'][i]} <small>{i ? d.join(' × ') : ''}</small>
                  </button>
                ))}
                <div>
                  {dimensions.map((v, i) => (
                    <input
                      key={i}
                      type="number"
                      min={240}
                      max={3000}
                      aria-label={i ? '高度' : '宽度'}
                      value={v}
                      onChange={(e) =>
                        setDimensions(dimensions.map((n, j) => (i === j ? Number(e.target.value) : n)))
                      }
                    />
                  ))}
                  <button
                    disabled={dimensions.some((v) => v < 240 || v > 3000 || !Number.isInteger(v))}
                    onClick={() => preset(dimensions)}
                  >
                    应用
                  </button>
                </div>
              </>
            )}
          </div>
        ) : sourceStatus !== 'valid' ? (
          <div className="ab-card">
            <ShieldAlert size={26} />
            <h3>{sourceStatus === 'pending' ? '正在核对来源' : '原任务或工作树已不可用'}</h3>
            <p>不会自动连接原地址。可在当前项目下新建网页，重新选择反馈目标。</p>
            <button className="ab-primary" onClick={() => add()}>
              新建空白网页
            </button>
          </div>
        ) : error || page?.error ? (
          <div className="ab-card">
            <ShieldAlert size={28} />
            <h3>{error || page?.error}</h3>
            <p>{label(url)}</p>
            <div>
              <button
                className="ab-primary"
                onClick={() => {
                  setError('');
                  if (!error) navigate(url);
                }}
              >
                {error ? '返回' : '重新加载'}
              </button>
              {url && <button onClick={() => external(url)}>系统浏览器打开</button>}
            </div>
          </div>
        ) : slept ? (
          <div className="ab-card">
            <Globe size={26} />
            <p>正在恢复网页…</p>
            <button onClick={() => void run('wake', { cwd: tab.cwd })}>重试</button>
          </div>
        ) : !page ? (
          <NewTab
            current={url}
            sites={[...new Set([...(recent[scope] ?? []), ...owned.map((t) => t.origin).filter(Boolean)])].filter(
              (s) => s !== url,
            )}
            cwd={tab.cwd}
            navigate={navigate}
            edit={() => {
              address.current?.focus();
              setDraft('http://localhost:');
            }}
          />
        ) : (
          <div ref={viewport} className="ab-viewport" data-device={device[0] > 0} />
        )}
      </div>
      {(!shot && !feedback.quick ? feedback.bar : null) ??
        (tab && (
          <footer title={tab.cwd}>
            <span>
              {tab.source || '手动打开'} · {tab.cwd.split(/[\\/]/).pop() || '工作区'}
            </span>
            {url.startsWith('http:') && <span>HTTP 未加密</span>}
            {url && button('系统浏览器打开', <ArrowUpRight />, () => external(url))}
          </footer>
        ))}
    </section>
  ) : null;
  const editor = validDrawing && drawing && (
    <div ref={editorHost} className="ab-draw-host" hidden={!editing}>
      <Suspense fallback={null}>
        <MarkupEditor
          inline
          paused={!editing}
          key={drawing.id + ':' + drawing.doc}
          shot={drawing.shot}
          targets={browserFeedbackTargets(
            model.tabs.find((t) => t.id === drawing.id),
            targets,
          )}
          onClose={() => setDrawing(undefined)}
          onSwitch={(tool, keep) => {
            setDrawing(keep ? { ...drawing, paused: true } : undefined);
            chooseTool(tool);
          }}
          onDraft={(target) => {
            setDrawing(undefined);
            if (expanded) closePanel();
            onDraft(target);
          }}
        />
      </Suspense>
    </div>
  );
  return {
    show,
    expanded,
    width: width ?? model.width,
    toggle,
    closePanel,
    panel: (
      <>
        {panel}
        {feedback.dialog}
        {editor}
      </>
    ),
  };
}
